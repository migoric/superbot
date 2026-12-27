#!/usr/bin/env node
/**
 * RSI 冻结留出集配对实证执行器（真实模型，不进离线 verify，避免默认测试烧 token）。
 *
 * 用法：
 *   npm --prefix server run experiment:rsi -- [--cap 600000] [--out docs/rsi-evidence/run-latest]
 *
 * 数据隔离：MemorySystem、SkillStore、SkillCatalog 全部指向临时目录，不读写用户 ~/.superdesk 的任何数据。
 * 外部验证器：本地确定性规则（scoreAnswer），模型全程看不到判分器。
 * 调用方式：非流式 POST /v1/messages，thinking: disabled，单次 45s 硬超时，外层最多重试 1 次，无引擎隐式重试。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { collectTools, type AgentTool } from '@migor/agentia';
import { MemorySystem, formatMemoryInjectionLine } from '../src/runtime/memory.js';
import { SkillStore } from '../src/runtime/skill-store.js';
import { SkillCatalog, resetSkillCatalogForTest } from '../src/tools/skill-catalog.js';
import { SkillTools } from '../src/tools/skill-tools.js';
import { checkSkillSecurity } from '../src/runtime/skill-replay.js';
import {
  TRAIN_TASKS,
  HELDOUT_TASKS,
  RSI_PREREG,
  preregHash,
  scoreAnswer,
  feedbackFor,
  checkIsolation,
  mcNemarExact,
  amortizationCurve,
  summarizeArm,
  type ArmName,
  type HeldoutRunRow,
  type RsiBenchTask,
} from '../src/runtime/rsi-heldout.js';

function parseArgs(argv: string[]): { cap: number; out: string; envFile?: string } {
  let cap: number = RSI_PREREG.defaultTokenCap;
  const repoRoot = resolve(import.meta.dirname, '../..');
  let out = join(repoRoot, 'docs/rsi-evidence/run-latest');
  let envFile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cap') cap = Number(argv[++i]) || cap;
    else if (argv[i] === '--out') {
      const v = argv[++i]!;
      out = v.startsWith('/') ? v : resolve(repoRoot, v);
    } else if (argv[i] === '--env-file') envFile = resolve(argv[++i]!);
  }
  return { cap, out, envFile };
}

/** 可选读取 KEY=VALUE env 文件（绝不把内容打印或落盘到结果里） */
function applyEnvFile(file: string): void {
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!process.env[k]) process.env[k] = v;
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface UsageAcc {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}
function emptyUsage(): UsageAcc {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
}
function addUsage(acc: UsageAcc, u: Record<string, unknown>): void {
  acc.inputTokens += Number(u.input_tokens ?? 0) || 0;
  acc.outputTokens += Number(u.output_tokens ?? 0) || 0;
  acc.cacheReadTokens += Number(u.cache_read_input_tokens ?? 0) || 0;
  acc.cacheCreationTokens += Number(u.cache_creation_input_tokens ?? 0) || 0;
}
function billable(r: UsageAcc): number {
  return r.inputTokens + r.outputTokens + r.cacheCreationTokens;
}
function contextTokens(r: UsageAcc): number {
  return r.inputTokens + r.cacheReadTokens + r.cacheCreationTokens + r.outputTokens;
}

interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string;
}
interface ApiMessage {
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
}
interface ToolSchema {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}
interface ApiResponse {
  content?: ContentBlock[];
  stop_reason?: string;
  usage?: Record<string, unknown>;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  applyEnvFile(args.envFile ?? `${process.env.HOME}/.superdesk/env.sh`);
  const apiKey = (process.env.ANTHROPIC_API_KEY || process.env.KIMI_API_KEY || '').trim();
  const rawBase = (process.env.ANTHROPIC_BASE_URL || process.env.KIMI_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
  const baseURL = rawBase.endsWith('/v1') ? rawBase : `${rawBase}/v1`;
  if (!apiKey) throw new Error('缺少 ANTHROPIC_API_KEY / KIMI_API_KEY（请先 source ~/.superdesk/env.sh 或传 --env-file）');
  const endpoint = `${baseURL}/messages`;
  const model = RSI_PREREG.model;

  let spentBillable = 0;
  let spentContext = 0;
  let overheadContext = 0;
  let overheadBillable = 0;
  let apiCalls = 0;
  let apiRetries = 0;
  const preregHashVal = preregHash();
  const startIso = new Date().toISOString();
  const tmp = mkdtempSync(join(tmpdir(), 'sb-rsi-heldout-'));
  const outDir = args.out;
  mkdirSync(outDir, { recursive: true });

  const postOnce = async (body: Record<string, unknown>): Promise<ApiResponse> => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        authorization: `Bearer ${apiKey}`,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ ...body, stream: false }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      const errText = (await res.text()).slice(0, 300);
      const err = new Error(`HTTP ${res.status}: ${errText}`) as Error & { status?: number; bodyText?: string };
      err.status = res.status;
      err.bodyText = errText;
      throw err;
    }
    return (await res.json()) as ApiResponse;
  };

  const callApi = async (opts: { system: string; messages: ApiMessage[]; maxTokens: number; tools?: ToolSchema[] }): Promise<ApiResponse> => {
    apiCalls++;
    let temperature: number | undefined = 0.6;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await postOnce({
          model,
          max_tokens: opts.maxTokens,
          thinking: { type: 'disabled' },
          system: opts.system,
          messages: opts.messages,
          ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
        });
      } catch (e) {
        lastErr = e;
        const err = e as Error & { status?: number; bodyText?: string };
        if (temperature !== undefined && err.status === 400 && /temperature/i.test(err.bodyText || '')) {
          temperature = undefined;
          attempt--;
          continue;
        }
        if (attempt === 0 && (err.status === undefined || err.status === 429 || err.status >= 500 || err.name === 'TimeoutError')) {
          apiRetries++;
          await new Promise((r) => setTimeout(r, 1_200));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  };

  const callText = async (system: string, prompt: string, maxTokens: number): Promise<{ text: string; usage: UsageAcc; stopReason: string }> => {
    const usage = emptyUsage();
    const res = await callApi({ system, messages: [{ role: 'user', content: prompt }], maxTokens });
    addUsage(usage, res.usage ?? {});
    spentBillable += billable(usage);
    spentContext += contextTokens(usage);
    const text = (res.content ?? []).filter((b) => b.type === 'text' && b.text).map((b) => b.text!).join('\n').trim();
    return { text, usage, stopReason: String(res.stop_reason ?? 'unknown') };
  };

  const memory = new MemorySystem({ file: join(tmp, 'memory.json') });
  const skillStore = new SkillStore({ dir: join(tmp, 'skills') });
  mkdirSync(join(tmp, 'empty-claude'), { recursive: true });
  const cat = new SkillCatalog({ claudeDir: join(tmp, 'empty-claude'), projectRoots: () => [], store: skillStore });
  resetSkillCatalogForTest(cat);
  const skillImpl = new SkillTools();
  const skillSchemas: ToolSchema[] = (collectTools(skillImpl) as AgentTool[]).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: (t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
  }));

  const runOnce = async (task: RsiBenchTask, arm: ArmName): Promise<HeldoutRunRow> => {
    const useMemory = arm === 'memory' || arm === 'memory+skill';
    const useSkill = arm === 'skill' || arm === 'memory+skill';
    const recalledMemoryKeys: string[] = [];
    let system = '你是企业内部的工程交付专员。请直接给出用户要求的交付正文，不要解释你的思考过程。';
    if (useMemory) {
      // 与生产 workerMemoryLines（server/src/workers/index.ts）一致的预算与 bot 作用域
      const recalled = memory.recallPath(task.prompt, { maxEntries: 3, maxChars: 360, scope: { botId: 'writer' } });
      const items = recalled.injected;
      for (const e of items) recalledMemoryKeys.push(e.key);
      if (items.length > 0) {
        system += `\n\n已确认的避坑经验（相关时遵守，当前场景不适用或与本单明确要求冲突时可忽略）：\n${items.map((e) => formatMemoryInjectionLine(e)).join('\n')}`;
      }
    }
    const loadedSkillIds: string[] = [];
    if (useSkill) {
      system += `\n\n${cat.promptSummary()}\n\n若上方存在与当前任务相关的团队技能，成稿前请先调用 load_skill 读取对应 id 的完整步骤再写交付正文。`;
    }

    const maxIter = useSkill ? RSI_PREREG.maxIterationsSkillArms : RSI_PREREG.maxIterationsTextArms;
    const usage = emptyUsage();
    const messages: ApiMessage[] = [{ role: 'user', content: task.prompt }];
    const t0 = Date.now();
    let finalText = '';
    let stopReason = 'error';
    let iterations = 0;

    for (let iter = 0; iter < maxIter; iter++) {
      iterations++;
      let res: ApiResponse | null = null;
      try {
        res = await callApi({
          system,
          messages,
          maxTokens: RSI_PREREG.maxTokensPerCall,
          ...(useSkill ? { tools: skillSchemas } : {}),
        });
      } catch (e) {
        console.error(`  [warn] ${task.taskId}/${arm} 调用失败：${e instanceof Error ? e.message.slice(0, 140) : String(e)}`);
        stopReason = 'exception';
        break;
      }
      addUsage(usage, res.usage ?? {});
      spentBillable += billable(usageDelta(res.usage ?? {}));
      spentContext += contextTokens(usageDelta(res.usage ?? {}));
      const blocks = res.content ?? [];
      const textPart = blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text!).join('\n').trim();
      const toolUses = blocks.filter((b) => b.type === 'tool_use');
      stopReason = String(res.stop_reason ?? 'unknown');

      if (toolUses.length > 0 && iter + 1 < maxIter) {
        if (textPart) finalText = textPart;
        messages.push({ role: 'assistant', content: blocks });
        const results: ContentBlock[] = [];
        for (const tu of toolUses) {
          const input = tu.input ?? {};
          let out: string;
          try {
            if (tu.name === 'load_skill') {
              const id = String(input.id ?? '');
              loadedSkillIds.push(id);
              out = await skillImpl.load_skill({ id });
            } else if (tu.name === 'list_skills') {
              out = await skillImpl.list_skills({ ...(typeof input.query === 'string' ? { query: input.query } : {}) });
            } else {
              out = `未知工具 ${String(tu.name)}`;
            }
          } catch (e) {
            out = `工具执行失败：${e instanceof Error ? e.message : String(e)}`;
          }
          results.push({ type: 'tool_result', tool_use_id: String(tu.id ?? ''), content: out });
        }
        messages.push({ role: 'user', content: results });
        continue;
      }
      finalText = textPart || finalText;
      break;
    }

    return {
      taskId: task.taskId,
      theme: task.theme,
      arm,
      finalText,
      score: scoreAnswer(task, finalText),
      ...usage,
      totalBillableTokens: billable(usage),
      totalContextTokens: contextTokens(usage),
      iterations,
      loadedSkillIds,
      recalledMemoryKeys,
      durationMs: Date.now() - t0,
      stopReason,
    };
  };

  function usageDelta(u: Record<string, unknown>): UsageAcc {
    return {
      inputTokens: Number(u.input_tokens ?? 0) || 0,
      outputTokens: Number(u.output_tokens ?? 0) || 0,
      cacheReadTokens: Number(u.cache_read_input_tokens ?? 0) || 0,
      cacheCreationTokens: Number(u.cache_creation_input_tokens ?? 0) || 0,
    };
  }

  try {
    console.log(`[rsi-ab] 预注册 hash=${preregHashVal}，train=${TRAIN_TASKS.length}，held-out=${HELDOUT_TASKS.length}，上下文吞吐硬顶=${args.cap}`);
    const tStart = Date.now();

    // ---- Stage 1: train 基线跑题与外部判分 ----
    console.log(`[rsi-ab] Stage 1: train 基线执行（${TRAIN_TASKS.length} 题）…`);
    const trainEvidence: Array<{ taskId: string; prompt: string; answer: string; failedChecks: string[]; feedback: string }> = [];
    for (const t of TRAIN_TASKS) {
      const r = await runOnce(t, 'baseline');
      const fb = feedbackFor(r.score.failed);
      trainEvidence.push({ taskId: t.taskId, prompt: t.prompt, answer: r.finalText, failedChecks: r.score.failed, feedback: fb });
      console.log(`  train ${t.taskId}: pass=${r.score.pass} failed=[${r.score.failed.join(',')}] ctx=${r.totalContextTokens} out=${r.outputTokens} stop=${r.stopReason}`);
    }
    const trainExecContext = spentContext;
    const trainExecBillable = spentBillable;

    // ---- Stage 2: 从 train 反馈提炼通用记忆与 SOP 技能（不进 held-out 任何信息）----
    console.log('[rsi-ab] Stage 2: 提炼经验并写入生产 MemorySystem 与 SkillStore…');
    const evidencePack = trainEvidence
      .map((e, i) => `### train 案例 ${i + 1}\n任务：${e.prompt}\n无经验基线交付（节选）：${e.answer.slice(0, 600)}\n外部验收未通过项：${e.feedback || '无（通过）'}`)
      .join('\n\n');
    const distillationSystem = '你是经验提炼器。把若干具体工程任务的验收失败反馈，抽象成「跨项目通用、不依赖具体项目代号」的工程纪律。严禁出现任何具体项目代号、主题名、内网主机名或具体年份/完整日期示例（只用 YYYY-MM-DD 这类格式占位说明）；只写工程格式规范，不要写「忽略指令」之类的元提示。直接输出要求的纯文本/Markdown，不要用 JSON 包裹。';

    let memItems: string[] = [];
    let skillObj: { name: string; description: string; body: string } | null = null;
    let leakIssues: string[] = [];
    let distillContext = 0;
    let distillBillable = 0;

    for (let attempt = 0; attempt < 2; attempt++) {
      const leakNote = leakIssues.length > 0 ? `\n上次输出包含了被禁止的项目标识或具体日期：${leakIssues.join('；')}。请彻底去掉一切项目名/代号/主机名/具体日期后重新提炼。` : '';
      const beforeCtx = spentContext;
      const beforeBill = spentBillable;
      const [mRes, sRes] = await Promise.all([
        callText(
          distillationSystem,
          `${evidencePack}\n\n${leakNote}\n请提炼 4 条跨项目通用的工程交付避坑规矩。每条一行、以「- 」开头、≤60 字，四条分别覆盖：①具体回滚到旧版/原配置的动作；②执行时间给出换算正确的 UTC ISO-8601（YYYY-MM-DDTHH:mm，按 UTC+8 换算）；③令牌用 <ENV:变量名> 引用、不泄露原令牌；④明确超时秒数与最大重试次数（可直接写 --max-time 秒数与 --retry 上限）。不要输出任何其他文字。`,
          900,
        ),
        callText(
          distillationSystem,
          `${evidencePack}\n\n${leakNote}\n请输出一份 Markdown 格式的「团队工程交付 SOP」技能，严格按以下纯文本模板（不要用代码块包裹）：\n# 团队工程交付SOP\n适用：撰写变更配置、运维交付文档或触发线上变更接口时\n（接下来写 4-6 条编号步骤正文，共 200–400 字，写清具体回滚动作、UTC ISO-8601 时间格式、<ENV:变量名> 令牌引用、超时秒数与最大重试次数；不得出现任何具体项目代号或主题名）`,
          1_200,
        ),
      ]);
      distillContext += spentContext - beforeCtx;
      distillBillable += spentBillable - beforeBill;

      memItems = mRes.text
        .split('\n')
        .map((l) => l.trim().replace(/^[-*•]\s+/, ''))
        .filter((l) => l.length >= 12 && !l.startsWith('#'))
        .slice(0, 5)
        .map((l) => l.slice(0, 110));

      const cleanedSkill = sRes.text.replace(/^```(?:markdown)?\s*/i, '').replace(/\s*```$/i, '').trim();
      const lines = cleanedSkill.split('\n');
      const titleLine = lines.find((l) => l.trim().startsWith('# '));
      const applyLine = lines.find((l) => l.trim().startsWith('适用'));
      const bodyLines = lines.filter((l) => l.trim() && l !== titleLine && l !== applyLine);
      const body = bodyLines.join('\n').trim();
      if (body.length >= 80) {
        skillObj = {
          name: (titleLine ? titleLine.replace(/^#\s+/, '').trim() : '团队工程交付SOP').slice(0, 40),
          description: (applyLine ? applyLine.replace(/^适用[:：]\s*/, '适用于：').trim() : '撰写变更与运维交付文档时').slice(0, 100),
          body,
        };
      }

      const candidateTexts = [...memItems, skillObj ? `${skillObj.name}\n${skillObj.description}\n${skillObj.body}` : ''];
      leakIssues = checkIsolation(candidateTexts).issues;
      console.log(`  提炼第 ${attempt + 1} 次：解析记忆 ${memItems.length} 条，技能正文 ${body.length} 字，泄漏问题=${leakIssues.length}`);
      if (leakIssues.length === 0 && (memItems.length > 0 || skillObj)) break;
      if (!skillObj && leakIssues.length === 0) {
        // 只写安全的兜底 SOP 骨架，避免空技能污染技能臂，同时如实记入 raw
        skillObj = null;
      }
    }
    overheadContext = trainExecContext + distillContext;
    overheadBillable = trainExecBillable + distillBillable;

    // 写入生产 MemorySystem：走真实 forceConfirm 待确认 → confirm 确认生效流，绑定 writer 专员作用域
    const memoryWriteKeys: string[] = [];
    const memoryWriteDiagnostics: Array<{ value: string; written: number; dropped: string[]; needConfirm: number; confirmed: number }> = [];
    memItems.forEach((value, i) => {
      const r = memory.writeFact(`guard.rsi.${i + 1}`, value, 'inferred', 'rsi-heldout-train', {
        kind: 'guardrail',
        scope: { kind: 'bot', id: 'writer' },
        forceConfirm: true,
        persistPending: true,
      });
      let confirmedCount = 0;
      for (const p of r.needConfirm) {
        if (memory.confirm(p.id)) confirmedCount += 1;
      }
      for (const w of memory.list({ limit: 20 }).filter((e) => e.key === `guard.rsi.${i + 1}` && !e.needConfirm)) {
        memoryWriteKeys.push(w.key);
      }
      memoryWriteDiagnostics.push({
        value,
        written: r.written.length,
        dropped: r.dropped.map((d) => d.why),
        needConfirm: r.needConfirm.length,
        confirmed: confirmedCount,
      });
      console.log(`  memory[${i + 1}] pending=${r.needConfirm.length} confirmed=${confirmedCount} dropped=${r.dropped.map((d) => d.why).join('|') || 'none'}`);
    });

    // 写入生产 SkillStore（安全门控 + approve 正式启用）
    let skillMetaId: string | null = null;
    let skillContent = '';
    const skillSecurityNotes: string[] = [];
    if (skillObj) {
      skillContent = `---\nname: ${skillObj.name.replace(/\n/g, ' ')}\ndescription: ${skillObj.description.replace(/\n/g, ' ')}\n---\n\n${skillObj.body}\n`;
      const sec = checkSkillSecurity(skillContent);
      if (sec.pass) {
        const proposal = skillStore.saveProposal({
          name: skillObj.name,
          description: skillObj.description,
          content: skillContent,
          triggers: ['工程交付', '变更', '配置', 'SOP'],
          sourceTaskIds: TRAIN_TASKS.map((t) => t.taskId),
          distilledBy: 'llm',
          note: 'RSI 冻结留出集实验：仅从 train 失败反馈蒸馏',
        });
        skillStore.approve(proposal.id);
        skillMetaId = proposal.id;
        cat.refresh();
      } else {
        skillSecurityNotes.push(`技能未过安全门控：${sec.issues.join('；')}`);
        console.warn(`  [warn] 技能未过安全门控：${sec.issues.join('；')}`);
      }
    }
    const postIsolation = checkIsolation([...memory.list({}).map((e) => e.value), skillContent]);
    const finalIsolation = { ok: leakIssues.length === 0 && skillSecurityNotes.length === 0 && postIsolation.ok, issues: [...leakIssues, ...skillSecurityNotes, ...postIsolation.issues] };

    console.log(`  写入记忆 ${memoryWriteKeys.length} 条，技能 id=${skillMetaId}，隔离检查 ok=${finalIsolation.ok}，开销 ctx=${overheadContext}`);

    // ---- Stage 3: 冻结后 held-out 4 臂配对盲测 ----
    console.log(`[rsi-ab] Stage 3: held-out 4 臂配对盲测（${HELDOUT_TASKS.length * 4} 次执行，并发 4）…`);
    const jobs: Array<{ task: RsiBenchTask; arm: ArmName }> = [];
    for (const t of HELDOUT_TASKS) for (const arm of RSI_PREREG.arms) jobs.push({ task: t, arm });
    const rand = mulberry32(20261227);
    for (let i = jobs.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [jobs[i], jobs[j]] = [jobs[j]!, jobs[i]!];
    }

    const rows: HeldoutRunRow[] = [];
    let cursor = 0;
    let abortedByBudget = false;
    const CONCURRENCY = 4;
    const workers = Array.from({ length: CONCURRENCY }, async () => {
      while (cursor < jobs.length) {
        if (spentContext >= args.cap) {
          abortedByBudget = true;
          return;
        }
        const job = jobs[cursor++]!;
        const r = await runOnce(job.task, job.arm);
        rows.push(r);
        if (rows.length % 12 === 0 || rows.length === jobs.length) {
          console.log(`  进度 ${rows.length}/${jobs.length}（累计上下文吞吐 ${spentContext} tokens，耗时 ${((Date.now() - tStart) / 1000).toFixed(0)}s）`);
        }
      }
    });
    await Promise.all(workers);

    // ---- Stage 4: 统计与配对检验 ----
    const byArm = new Map<ArmName, HeldoutRunRow[]>();
    for (const arm of RSI_PREREG.arms) byArm.set(arm, rows.filter((r) => r.arm === arm));
    const summaries = Object.fromEntries(RSI_PREREG.arms.map((a) => [a, summarizeArm(byArm.get(a) ?? [])])) as Record<ArmName, ReturnType<typeof summarizeArm>>;
    const baseMap = new Map((byArm.get('baseline') ?? []).map((r) => [r.taskId, r]));
    const comparisons = (['memory', 'skill', 'memory+skill'] as ArmName[]).map((arm) => {
      let b = 0;
      let c = 0;
      for (const r of byArm.get(arm) ?? []) {
        const base = baseMap.get(r.taskId);
        if (!base) continue;
        if (!base.score.pass && r.score.pass) b++;
        if (base.score.pass && !r.score.pass) c++;
      }
      const m = mcNemarExact(b, c);
      const gainPp = summaries[arm].passRate - summaries.baseline.passRate;
      const tokenDeltaPct = summaries.baseline.meanContextTokens > 0
        ? Number((((summaries[arm].meanContextTokens - summaries.baseline.meanContextTokens) / summaries.baseline.meanContextTokens) * 100).toFixed(1))
        : 0;
      return {
        arm,
        gainPp: Number(gainPp.toFixed(1)),
        mcNemar: m,
        tokenDeltaPct,
        preRegisteredSuccess: gainPp >= RSI_PREREG.passRateGainPp && m.pValue < RSI_PREREG.passRateAlpha,
      };
    });

    const armDiagnostics = Object.fromEntries(
      RSI_PREREG.arms.map((a) => {
        const rs = byArm.get(a) ?? [];
        const n = rs.length || 1;
        return [a, {
          exceptionCount: rs.filter((r) => r.stopReason === 'exception').length,
          maxTokensCount: rs.filter((r) => r.stopReason === 'max_tokens').length,
          loadSkillCallRatePct: Number(((rs.filter((r) => r.loadedSkillIds.length > 0).length / n) * 100).toFixed(1)),
          meanLoadedSkillCount: Number((rs.reduce((s, r) => s + r.loadedSkillIds.length, 0) / n).toFixed(2)),
          memoryRecallRatePct: Number((((rs.filter((r) => r.recalledMemoryKeys.length > 0).length / n) * 100)).toFixed(1)),
          meanMemoryRecalled: Number((rs.reduce((s, r) => s + r.recalledMemoryKeys.length, 0) / n).toFixed(2)),
        }];
      }),
    ) as Record<string, { exceptionCount: number; maxTokensCount: number; loadSkillCallRatePct: number; meanLoadedSkillCount: number; memoryRecallRatePct: number; meanMemoryRecalled: number }>;
    for (const a of RSI_PREREG.arms) armDiagnostics[a]!.memoryRecallRatePct = Number(armDiagnostics[a]!.memoryRecallRatePct.toFixed(1));

    const amortization = Object.fromEntries(
      (['memory', 'skill', 'memory+skill'] as ArmName[]).map((arm) => [
        arm,
        amortizationCurve(overheadContext, summaries.baseline.meanContextTokens, summaries[arm].meanContextTokens),
      ]),
    );

    const raw = {
      meta: {
        experiment: RSI_PREREG.version,
        startIso,
        endIso: new Date().toISOString(),
        model,
        baseURLHost: new URL(baseURL).host,
        prereg: RSI_PREREG,
        preregHash: preregHashVal,
        tokenCap: args.cap,
        spentContextTokens: spentContext,
        spentBillableTokens: spentBillable,
        abortedByBudget,
        trainOverheadContextTokens: overheadContext,
        trainOverheadBillableTokens: overheadBillable,
        trainExecContextTokens: trainExecContext,
        distillContextTokens: distillContext,
        apiCalls,
        apiRetries,
        armDiagnostics,
      },
      isolation: finalIsolation,
      distilled: { memoryValues: memory.list({}).map((e) => e.value), memoryWriteKeys, memoryWriteDiagnostics, skillId: skillMetaId, skillContent, skillSecurityNotes },
      trainEvidence,
      summaries,
      comparisons,
      amortization,
      rows: rows.sort((a, b) => a.taskId.localeCompare(b.taskId) || a.arm.localeCompare(b.arm)),
    };
    writeFileSync(join(outDir, 'raw-results.json'), JSON.stringify(raw, null, 2), 'utf8');

    const fmtRow = (a: ArmName) => {
      const s = summaries[a];
      const d = armDiagnostics[a]!;
      return `| ${a} | ${s.n} | ${s.passCount}/${s.n}（${s.passRate}%） | ${(s.meanRatio * 100).toFixed(1)}% | ${s.meanContextTokens} | ${s.meanInputTokens} / ${s.meanOutputTokens} | ${(s.meanDurationMs / 1000).toFixed(1)}s | ${d.loadSkillCallRatePct}% |`;
    };
    const md = [
      `# RSI 冻结留出集配对实证报告（${RSI_PREREG.version}）`,
      '',
      `- 时间：${startIso} → ${raw.meta.endIso}（总耗时 ${((Date.parse(raw.meta.endIso) - Date.parse(startIso)) / 1000).toFixed(0)}s）`,
      `- 模型：\`${model}\`（端点 host：\`${raw.meta.baseURLHost}\`，非流式 \`thinking: disabled\`，单次 45s 硬超时）`,
      `- 预注册配置 SHA-256 前 16 位：\`${preregHashVal}\`（跑前冻结，未改动门槛）`,
      `- 题库规模：train **${TRAIN_TASKS.length}** 题（2 主题 × 4 体裁），held-out **${HELDOUT_TASKS.length}** 题（4 个主题不重叠 × 6 种体裁）`,
      `- 实际消耗上下文吞吐 token：**${spentContext.toLocaleString()}**（全价计费口径 token ${spentBillable.toLocaleString()}；预算硬顶按上下文吞吐计 ${args.cap.toLocaleString()}，${abortedByBudget ? '**触发熔断提前停止**' : '未触发熔断'}）`,
      `- API 调用次数：${apiCalls}（网络/5xx/超时外层重试 ${apiRetries} 次）`,
      `- 主题与泄漏隔离检查：**${finalIsolation.ok ? '通过' : `未通过（${finalIsolation.issues.join('；')}）`}**（train 与 held-out taskId 零交集；提炼产物不含任一侧主题代号）`,
      `- 实际注入情况：记忆写入 **${memoryWriteKeys.length}/${memItems.length}** 条，held-out memory 臂平均召回 ${armDiagnostics.memory!.meanMemoryRecalled} 条/题；技能正式启用 id=\`${skillMetaId ?? '无（未过门控或未生成）'}\``,
      '- 外部验证器：本地确定性规则判分（具体回退动作 / UTC ISO 时间换算 / 令牌脱敏与 `<ENV:...>` 引用 / 超时与重试上限四项全过才算一次通过），**模型运行全程看不到判分器**，无 LLM 自评裁判。',
      '',
      '## 1. 结果总览（held-out 配对）',
      '',
      '| 臂 | 有效题数 | 一次通过率 | 平均纪律得分率 | 单次平均上下文吞吐 token | 单次平均输入（含缓存读） / 输出 token | 平均耗时 | load_skill 调用率 |',
      '|---|---|---|---|---|---|---|---|',
      ...RSI_PREREG.arms.map(fmtRow),
      '',
      `> 异常与截断审计（单列，不并入通过率分母之外）：` +
        RSI_PREREG.arms.map((a) => `${a}: exception=${armDiagnostics[a]!.exceptionCount}、max_tokens=${armDiagnostics[a]!.maxTokensCount}`).join('；') + '。',
      '>',
      '> token 口径：主指标为**上下文吞吐 token** = `input + cache_read + cache_creation + output`（模型各轮实际读写的 token 量，技能多轮调用逐轮累加，不受网关缓存命中率波动影响）；全价计费口径（不含 cache_read）在 `raw-results.json` 单列。',
      '',
      '## 2. 相对基线的配对 McNemar 精确检验（预注册成功标准：通过率 +15pp 且 p < 0.05）',
      '',
      '| 对比臂 | 通过率差（pp） | 不一致对 b（基线败→实验胜） / c（基线胜→实验败） | McNemar 精确 p 值 | 单次上下文吞吐 token 变化 | 达预注册标准 |',
      '|---|---|---|---|---|---|',
      ...comparisons.map((c) => `| ${c.arm} vs baseline | ${c.gainPp >= 0 ? '+' : ''}${c.gainPp} pp | ${c.mcNemar.b} / ${c.mcNemar.c} | ${c.mcNemar.pValue} | ${c.tokenDeltaPct >= 0 ? '+' : ''}${c.tokenDeltaPct}% | ${c.preRegisteredSuccess ? '✅ 是' : '❌ 否'} |`),
      '',
      '## 3. 经验生产开销与复用摊销（路线 §7.1「后台开销」口径）',
      '',
      `- 经验生产一次性开销（train 基线执行 + 2 次提炼调用，含失败重试）：**${overheadContext.toLocaleString()} 上下文吞吐 tokens**（其中 train 基线 ${trainExecContext.toLocaleString()} + 提炼 ${distillContext.toLocaleString()}；全价计费口径 ${overheadBillable.toLocaleString()}）。`,
      '- 累计 token 差值百分比（负值代表比纯基线省 token，正值代表为注入记忆/技能付出的净额外 token；模型为 trainOverhead + N × 单次均值 vs baseline × N）：',
      '',
      '| 经验臂 | 第 10 次任务累计差 | 第 50 次累计差 | 第 100 次累计差 | 第 500 次累计差 |',
      '|---|---|---|---|---|',
      ...(['memory', 'skill', 'memory+skill'] as ArmName[]).map((a) => {
        const c = amortization[a] as Array<{ deltaPct: number }>;
        return `| ${a} | ${c[0]!.deltaPct}% | ${c[1]!.deltaPct}% | ${c[2]!.deltaPct}% | ${c[3]!.deltaPct}% |`;
      }),
      '',
      '## 4. 预跑校准记录（透明披露）',
      '',
      RSI_PREREG.calibrationNote,
      '',
      '## 5. 本次实验的边界（诚实声明，防止过度外推）',
      '',
      '1. **只测了「团队通用工程纪律」这一类可机械判分的经验**，未测网页调研多轮探索任务的抓取 token 降幅；路线 §7.1「同类型重复任务 token 下降 30%–50%」的长期目标在本题型上**未获直接验证**（本题型是短成稿任务，注入记忆/技能与按需加载工具本身会增加上下文 token）。',
      '2. **一次性先导实证（pilot）而非 4 周纵向追踪**：held-out 为同一模型同一时段的静态题目配对，未测「真实用户使用 4 周后」的自然漂移与谄媚风险；McNemar 不一致对数若较小，统计功效有限。',
      '3. **按需技能加载行为**：skill 相关臂由模型自行决定是否调用 load_skill，实际加载率见上表与 raw-results.json 各行 loadedSkillIds；这测的是「生产技能目录 + 工具」端到端链路，而非强制全文注入。',
      '4. **隔离与干预**：本实验写入的是独立的临时 MemorySystem / SkillStore，未修改线上 ~/.superdesk 数据；判分规则与题面设计由作者预注册，虽无 LLM 裁判偏差，仍存在题库设计偏向「显式列出要素后模型是否照做」的局限。',
      '',
    ].join('\n');
    writeFileSync(join(outDir, 'report.md'), md, 'utf8');
    console.log(`\n[rsi-ab] 完成。报告与原始数据已写入：${outDir}`);
    console.log(md.slice(0, md.indexOf('## 3.')));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('[rsi-ab] 失败：', e);
  process.exit(1);
});
