/**
 * Coding 工具 `code_agent` —— 挂在 Router 顶层（approval:'required' 的工具只能放顶层，
 * 原因见 workers/index.ts：agentia 不把 @SubAgent 内部的挂起冒泡到 run）。
 *
 * 统一承接多引擎编程任务：Claude Code（本机 CLI）/ Codex（本机 Codex CLI）/
 * Kimi Code（内置模型编程 Agent）/ DeepSeek（内置模型编程 Agent）。
 * 除模型传入的参数外，还支持：
 * - 用户在派活框显式指定的 codeOpts（引擎 / 模式 / 目录，强制优先于模型猜测）；
 * - 鲁班的 effort（推理预算与迭代上限）与长期规矩 rulesOf('coder')；
 * - 同一 contextId 下的会话续接（Claude --resume sessionId / 其余引擎历史对话回放）；
 * - 结束后用 git 实测工作区改动，保存快照供详情页查看与下载 diff。
 */
import { RunContext, Tool } from '@migor/agentia';
import { CODE_AGENT_TOOL_CTX_KEY } from '../runtime/coding-context-middleware.js';
import { resolveCoderEngine, runCodingTask, type CodingMode, type CoderEngine } from '../coding/coders.js';
import type { CodingSessionRecord, CodingSessionTurn } from '../coding/coding-sessions.js';
import { findBot } from '../bots/bots.js';
import { rulesOf } from '../bots/rules.js';
import { childSignalForRun, currentRunToken, finishLiveStep, startLiveStep, taskIdForToken } from '../tasks/live.js';
import { collectGitChanges } from '../coding/git-inspect.js';
import { getCodingSession, recordCodingSession } from '../coding/coding-sessions.js';
import { saveCodingRun } from '../coding/coding-runs.js';
import { normalizeCwd } from '../lib/path-utils.js';

/**
 * 计算本次编程任务怎么续接上轮会话（纯函数，便于单测）：
 * - 必须同一工作目录（cwd 变了不跨项目串会话）；
 * - 目标引擎为 claude 且上轮也是 claude 且有 sessionId：用原生 `--resume`（auto 解析到 claude 时也走这条）；
 * - 其余情况（Codex CLI 只支持历史回放、API 内置引擎、跨引擎交接）：传近期对话 `history`。
 */
export function planCodingContinuation(opts: {
  cwd: string;
  resolvedEngineId: string;
  prev?: CodingSessionRecord;
}): { resumeSessionId?: string; history?: CodingSessionTurn[] } {
  const { prev, cwd, resolvedEngineId } = opts;
  if (!prev || prev.cwd.trim() === '') return {};
  if (normalizeCwd(prev.cwd) !== normalizeCwd(cwd)) return {};
  const sameEngine = prev.engine === resolvedEngineId;
  if (sameEngine && resolvedEngineId === 'claude' && prev.sessionId) {
    return { resumeSessionId: prev.sessionId };
  }
  return prev.turns.length > 0 ? { history: prev.turns } : {};
}

interface ExplicitCodeOpts {
  engine?: CoderEngine;
  mode?: CodingMode;
  cwd?: string;
}

function rulesPrefix(botId: string): string {
  const rules = rulesOf(botId).map((r) => r.text);
  if (rules.length === 0) return '';
  return `【该专员的长期规矩（用户明确要求，必须遵守）】\n${rules.map((r) => `- ${r}`).join('\n')}\n\n【本次任务】\n`;
}

export class CodingTools {
  @Tool({
    name: 'code_agent',
    description:
      '把一项 coding 任务交给编程 Agent（支持 Claude Code / Codex / Kimi / DeepSeek / DeepSeek Harness 多引擎），在指定项目目录里读代码、改代码、跑测试。' +
      'cwd 优先填 system 里「可编码的项目」列出的绝对路径（用户明确给出其他具体项目目录绝对路径时也可填，但必须是项目子目录，不能是 / 或家目录）；mode=edit 直接改文件并验证，mode=plan 只读分析给方案。' +
      'engine 默认 auto（自动挑当前已安装/已配置好密钥的就绪引擎）；只有用户明确点名「用 Claude / 用 Codex / 用 Kimi / 用 DeepSeek / 用 DeepSeek Harness」时才填对应值。' +
      '有副作用，调用前会先让用户批准。',
    schema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '项目目录的绝对路径（不能是 / 或家目录根），例如 /Users/migor/Documents/development/software/botfloor' },
        task: { type: 'string', description: '要完成的 coding 任务：目标、验收标准、相关线索（文件/报错）' },
        mode: { type: 'string', enum: ['edit', 'plan'], description: 'edit = 直接改文件并跑命令；plan = 只读分析给方案' },
        engine: {
          type: 'string',
          enum: ['auto', 'claude', 'codex', 'kimi', 'deepseek', 'dsh'],
          description: '编程引擎：auto 自动挑选已就绪引擎；claude=Claude Code CLI；codex=Codex CLI；kimi=Kimi 内置编程 Agent；deepseek=DeepSeek 内置编程 Agent；dsh=DeepSeek Harness 本机 CLI（需 DEEPSEEK_API_KEY）',
        },
      },
      required: ['cwd', 'task', 'mode', 'engine'],
      additionalProperties: false,
    },
    strict: true,
    approval: 'required',
  })
  async code_agent(input: { cwd: string; task: string; mode?: CodingMode; engine?: CoderEngine }): Promise<string> {
    const rc = RunContext.current();
    const rd = rc?.get('routeDecision') as { codeOpts?: ExplicitCodeOpts } | undefined;
    const explicit = rd?.codeOpts ?? (rc?.get('codeOpts') as ExplicitCodeOpts | undefined);
    const runToken = currentRunToken() ?? (typeof rc?.get('runToken') === 'string' ? String(rc?.get('runToken')) : undefined);
    const cwd = explicit?.cwd || input.cwd;
    const mode: CodingMode = explicit?.mode ?? (input.mode === 'plan' ? 'plan' : 'edit');
    const engine = explicit?.engine ?? input.engine ?? 'auto';
    const effort = findBot('coder')?.effort ?? 'high';
    const contextIdRaw = rc?.get('contextId');
    const contextId = typeof contextIdRaw === 'string' && contextIdRaw ? contextIdRaw : undefined;
    const prevSession = getCodingSession(contextId);
    const resolved = await resolveCoderEngine(engine);
    const continuation = planCodingContinuation({ cwd, resolvedEngineId: resolved.id, ...(prevSession ? { prev: prevSession } : {}) });

    const taskWithRules = `${rulesPrefix('coder')}${input.task}`;
    const outerStepToken = runToken;
    const codingStepId = startLiveStep(outerStepToken, 'coding_engine', `启动编程引擎（${engine === 'auto' ? '自动选择' : engine} · ${mode === 'plan' ? '只读方案' : '直接修改'}）`, cwd);

    try {
      const sharedToolCtx = rc?.get(CODE_AGENT_TOOL_CTX_KEY) as import('@migor/agentia').ToolRunContext | undefined;
      const r = await runCodingTask(
        {
          engine,
          cwd,
          task: taskWithRules,
          mode,
          effort,
          ...(runToken ? { runToken, signal: childSignalForRun(runToken) } : {}),
        },
        {
          ...(sharedToolCtx ? { toolCtx: sharedToolCtx } : {}),
        },
        {
          ...(continuation.resumeSessionId ? { resumeSessionId: continuation.resumeSessionId } : {}),
          ...(continuation.history ? { history: continuation.history } : {}),
        },
      );
      finishLiveStep(outerStepToken, codingStepId, true, `${r.engineLabel} 完成（${(r.durationMs / 1000).toFixed(1)}s）`);

      if (contextId) {
        recordCodingSession(contextId, {
          engine: r.engine,
          sessionId: r.sessionId,
          cwd,
          user: input.task,
          assistant: r.text,
        });
      }

      let gitSummary = '';
      if (mode === 'edit') {
        const snap = await collectGitChanges(cwd).catch(() => null);
        if (snap) {
          saveCodingRunTask(r, snap, mode, engine);
          if (snap.isGit && snap.files.length > 0) {
            const list = snap.files.slice(0, 15).map((f) => `- ${f.path}（+${f.added}/-${f.removed}）`).join('\n');
            gitSummary = `\n\n---\nGit 实测当前工作区改动（共 ${snap.files.length} 个文件，相对 HEAD，可能包含此前未提交改动）：\n${list}${snap.files.length > 15 ? `\n…另有 ${snap.files.length - 15} 个` : ''}`;
          }
        }
      } else {
        const snap = await collectGitChanges(cwd).catch(() => null);
        if (snap) saveCodingRunTask(r, snap, mode, engine);
      }

      return `${r.text}${gitSummary}`;
    } catch (e) {
      finishLiveStep(outerStepToken, codingStepId, false, e instanceof Error ? e.message : String(e));
      throw e;
    }
  }
}

function saveCodingRunTask(
  r: { engine: string },
  snap: Awaited<ReturnType<typeof collectGitChanges>>,
  mode: string,
  requestedEngine: string,
): void {
  void requestedEngine;
  const token = currentRunToken();
  if (!token) return;
  const taskId = taskIdForToken(token);
  if (!taskId) return;
  saveCodingRun(taskId, { taskId, engine: r.engine, mode, updatedAt: Date.now(), git: snap });
}
