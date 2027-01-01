/**
 * DispatchService —— 派活唯一提交口（替代原 main.ts 内的 submitTask 闭包）。
 *
 * 所有派活入口（/dispatch、手动跑自动化、定时调度、HTTP webhook）统一走这里。
 * 执行顺序显式分阶段，决策结果写入 blackboard.routeDecision：
 *   CoalesceGate（零模型合批）→ HardRoute（确定性代码路由）→ Acceptance（验收标准）
 *   → Context（承接上下文 / HANDOFF / 记忆 / 附件组装）→ Submit（交 AsyncRunner 持久化调度）
 */
import { randomUUID } from 'node:crypto';
import type { AsyncRunner, TaskRecord } from '@migor/agentia';
import { findBot } from '../bots/bots.js';
import { extractRule } from '../bots/rules.js';
import { flowForBot, mockClient, resetMockScript } from '../mock.js';
import { runtime, formatMemoryInjectionLine } from '../runtime/index.js';
import { findCoalescibleRecord } from '../runtime/resource-scheduler.js';
import { deriveAcceptanceCriteria, formatCriteriaBlock } from '../runtime/acceptance.js';
import { getCodeDefaults } from '../settings/settings.js';
import { DEFAULT_SPACE_ID, checkMemberQuota, recordTaskRequester } from '../collab/collab-store.js';
import type { CollabIdentity } from '../collab/collab-store.js';
import { publishCollabEvent } from '../collab/collab-events.js';
import { markMockTask } from './task-meta.js';
import { bindRunToken } from './live.js';
import { buildContextText } from './context.js';
import { buildHandoffBlock, handoffFilePath } from './handoff.js';
import { buildChainContextForDispatch } from './chain-compact.js';
import { resolveHardCodeRoute, buildHardCodeBlock } from '../coding/hard-route.js';
import { localBridgeAvailable } from '../bridge/mac.js';
import type { DeliberateSeed } from '../router/deliberate.js';
import type { CodeOptsInput, TaskAttachmentInput } from './task-input.js';
import { buildAttachmentBlock } from './task-input.js';
import { taskSpaceOfRecord } from './task-space.js';
import type { DispatchRouteDecision } from './route-decision.js';
import { taskViewsOf } from './task-view.js';

export interface DispatchSubmitOptions {
  source: string;
  botId?: string;
  contextId?: string;
  idempotencyKey?: string;
  deliberateSeed?: DeliberateSeed;
  codeOpts?: CodeOptsInput;
  attachments?: TaskAttachmentInput[];
  spaceId?: string;
  /** L0 静默归档：不弹横幅、不远程推送，只在看板留痕 */
  quiet?: boolean;
  /** 零模型合批：同一 coalesceKey 已有在跑/排队/挂起待批任务时直接复用，不再起新模型轮次 */
  coalesce?: boolean;
  coalesceKey?: string;
  /** 额外上下文块（如 steer 插话交接的已抓来源与正文摘录），插在承接上下文之后 */
  extraContext?: string;
  /** 该任务由哪条旧任务 steer 插话接管而来（写入 blackboard 便于溯源） */
  steeredFromTaskId?: string;
  /** 发起人身份：在唯一提交口统一查月度配额并记录用量归属（定时/手动跑/插话/队列续派都不绕过） */
  requester?: CollabIdentity;
}

export interface DispatchServiceDeps {
  runner: AsyncRunner;
  tasksFile: string;
  mock: boolean;
  projectRefs: () => Array<{ name: string; path: string }>;
}

export class DispatchService {
  constructor(private readonly deps: DispatchServiceDeps) {}

  private get runner(): AsyncRunner {
    return this.deps.runner;
  }

  async buildContextBlock(contextId: string, spaceId = DEFAULT_SPACE_ID): Promise<string | undefined> {
    const records = taskViewsOf(await this.runner.list());
    return buildContextText(records.filter((r) => taskSpaceOfRecord(r) === spaceId), contextId);
  }

  /** 显式点名专员的硬路由契约：Router 无单次 allowedTools 参数，故用强制工具映射 + 禁改派指令钉死交付路径 */
  private buildExplicitTargetBlock(target: NonNullable<ReturnType<typeof findBot>>): string {
    const how =
      target.id === 'writer'
        ? '必须调用 writer 工具（brief 写清写作要求与素材），不得改派给 researcher 或 translator'
        : target.id === 'research'
          ? '必须调用 researcher 工具（question 写清要找的文件/关键词线索与目录），不要自己泛泛回答或改派 writer'
          : target.id === 'translator'
            ? '必须调用 translator 工具（text 传原文，target 传目标语言），不要自己代翻'
            : target.kind === 'ops'
              ? this.deps.mock || localBridgeAvailable()
                ? '直接用本机 screen_snapshot / screen_click / screen_set_text 工具完成界面操作（写操作照常请求批准），不要派给纯文本专员'
                : '本机界面桥未接入：直接用一句话如实说明界面操作暂未开放，不要调用不存在的执行桥'
              : target.kind === 'code'
                ? '必须调用 code_agent 工具完成编程任务（按用户要求填 engine/mode/cwd），不要自己只写建议代码了事'
                : target.autoAgent
                  ? `必须调用 ${target.autoAgent.spec.subagentName} 工具（${target.autoAgent.spec.inputKey} 写清背景、材料与交付要求；若菜单无此工具说明该专员已暂停，如实说明），不得改派给 delegate 或其它专员`
                  : `必须调用 delegate 工具（botId 严格填 "${target.id}"，task 写清背景、材料与交付要求），不得传给其它 botId`;
    const verbatimNote =
      target.kind !== 'ops' && target.kind !== 'code'
        ? '交付纪律：调用一次上述专员工具后，把该专员返回的正文原样作为你的最终回复直接输出——不加「以下是…」之类的前言，不做二次润色、扩写或缩写（除非用户本次明确要求你汇总多份材料或压缩篇幅）。'
        : '';
    return `\n\n【指定专员执行】用户在输入框明确点名了专员「${target.name}」（id=${target.id}）。本轮${how}。若该工具/引擎当前未就绪、不可用，或执行审批被用户拒绝，请如实说明原因与下一步建议后结束，绝不允许偷换路径、改派其它专员冒充已交付。${verbatimNote}`;
  }

  /** 按任务文本召回非「规矩」类的长期偏好与事实（规矩已由 rules.ts 单独注入，避免重复） */
  private buildMemoryBlock(taskText: string, scope?: { spaceId?: string; botId?: string; projectId?: string }): string {
    try {
      const recalled = runtime().memory.recallPath(taskText, {
        maxEntries: 4,
        maxChars: 600,
        scope: {
          ...(scope?.spaceId ? { spaceId: scope.spaceId } : {}),
          ...(scope?.botId ? { botId: scope.botId } : {}),
          ...(scope?.projectId ? { projectId: scope.projectId } : {}),
        },
      });
      const usable = recalled.injected.filter((e) => !e.key.startsWith('rule:'));
      if (usable.length === 0) return '';
      return `\n\n【与本次任务可能相关的用户偏好与长期记忆（个人偏好若与本次要求冲突以本次要求为准；标注为「用户此前观点/主张」的仅供参考；执行专员也会按需自动召回自己作用域内的记忆，无需重复转抄）】\n${usable.map((e) => formatMemoryInjectionLine(e)).join('\n')}`;
    } catch {
      return '';
    }
  }

  async submitTask(
    task: string,
    opts: DispatchSubmitOptions,
  ): Promise<TaskRecord & { coalesced: boolean }> {
    const { mock, tasksFile, projectRefs } = this.deps;
    const spaceId = opts.spaceId ?? DEFAULT_SPACE_ID;

    // 配额收口：所有传入 requester 的派活入口在真正起新任务前统一校验额度（合批复用已有任务不重复扣新额度检查也合理，但超额成员不允许借合批绕入，故放在合批前）
    if (opts.requester) {
      const quota = checkMemberQuota(opts.requester);
      if (!quota.ok) {
        const err = new Error(quota.error) as Error & { status?: number; statusCode?: number };
        err.status = quota.status;
        err.statusCode = quota.status;
        throw err;
      }
    }

    // ---- Stage 1: CoalesceGate（零模型合批：同 coalesceKey 已有在跑任务直接复用） ----
    if (opts.coalesce && opts.coalesceKey) {
      const records = taskViewsOf(await this.runner.list());
      const existing = findCoalescibleRecord(records, {
        coalesceKey: opts.coalesceKey,
        spaceId,
        defaultSpaceId: DEFAULT_SPACE_ID,
      });
      if (existing) {
        try {
          runtime().audit.append({
            traceId: String(existing.taskId ?? ''),
            actor: 'system',
            action: `零模型门禁：合批去重（${opts.coalesceKey} 已有在跑任务，合并本次触发）`,
            decision: 'allow',
            detail: { coalesceKey: opts.coalesceKey, source: opts.source, reusedTaskId: existing.taskId },
          });
        } catch { /* 审计异常不影响合批 */ }
        return { ...(existing as unknown as TaskRecord), coalesced: true };
      }
    }

    const target = opts.botId && opts.botId !== 'assistant' ? findBot(opts.botId) : undefined;
    if (mock && !opts.deliberateSeed) {
      const forced = target ? flowForBot(target.id) ?? 'delegate' : null;
      resetMockScript(0, task, forced, target?.id);
    }

    // ---- Stage 2: HardRoute（代码确定性硬路由 + 显式 codeOpts 合并） ----
    // 「以后…/记住…」是沉淀规矩确认，不是执行任务：绝不触发代码硬路由，也不注入「必须调用某专员工具」指令
    const ruleConfirmOnly = !opts.deliberateSeed && opts.source !== 'steer' && Boolean(extractRule(task));
    const hardRoute = opts.deliberateSeed || ruleConfirmOnly
      ? { hard: false as const, cwdSource: 'unset' as const, lockCwd: false, codeOpts: undefined, reason: 'none' as const }
      : resolveHardCodeRoute({
          task,
          ...(target ? { botId: target.id } : {}),
          ...(opts.codeOpts ? { codeOpts: opts.codeOpts } : {}),
          codeDefaults: getCodeDefaults(),
          projects: projectRefs(),
        });
    const mergedCodeOpts = hardRoute.hard && hardRoute.codeOpts ? hardRoute.codeOpts : opts.codeOpts;

    // ---- Stage 3: Acceptance（交付验收标准） ----
    const criteria = deriveAcceptanceCriteria(task, {
      source: opts.source,
      ...(mergedCodeOpts?.cwd ? { codeCwd: mergedCodeOpts.cwd } : {}),
      ...(opts.botId ? { botId: opts.botId } : {}),
      ...(opts.deliberateSeed ? { deliberate: true } : {}),
    });

    // ---- Stage 4: Context（承接上下文 / HANDOFF / 附件 / 记忆组装） ----
    // 首轮也生成承接链 ID（chainContextId）：保证首轮编程会话就能按 contextId 记录，第一次追问即可续上
    const contextChainId = opts.contextId?.trim() || `chain_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const tasksFileForHandoff = tasksFile === ':memory:' ? undefined : tasksFile;
    const handoffFile = handoffFilePath(contextChainId, tasksFileForHandoff);
    // 定时/自动化每次是独立周期任务，不把上一次周期结果拼进 prompt（避免「汇总今日」混入昨日结论）
    const carryContext = opts.source !== 'automation';
    const contextRecords = opts.contextId && carryContext
      ? (taskViewsOf(await this.runner.list())).filter((r) => taskSpaceOfRecord(r) === spaceId)
      : [];
    const compactedBlock = opts.contextId && carryContext ? buildChainContextForDispatch(contextChainId, contextRecords, tasksFileForHandoff) : undefined;
    const contextBlock = opts.contextId && carryContext ? (compactedBlock ?? buildContextText(contextRecords, opts.contextId!)) : undefined;
    // 压缩备忘已把 HANDOFF 摘要写进备忘正文，存在压缩上下文时不重复注入同一份 HANDOFF
    const handoffBlock = !compactedBlock && opts.contextId && carryContext ? buildHandoffBlock(opts.contextId, tasksFileForHandoff) : undefined;
    const attachmentBlock = buildAttachmentBlock(opts.attachments ?? [], tasksFile);
    const memoryBlock = this.buildMemoryBlock(task, {
      spaceId,
      ...(target ? { botId: target.id } : {}),
      ...(mergedCodeOpts?.cwd ? { projectId: mergedCodeOpts.cwd } : {}),
    });
    const criteriaBlock = !opts.deliberateSeed && criteria.length > 0 ? formatCriteriaBlock(criteria) : '';
    const prefix = target && !mock && !opts.deliberateSeed ? `@${target.name} ` : '';
    const codeHint = hardRoute.hard
      ? buildHardCodeBlock(hardRoute)
      : opts.codeOpts
        ? `\n\n（用户已在面板指定编程参数：engine=${opts.codeOpts.engine ?? 'auto'}，mode=${opts.codeOpts.mode ?? 'edit'}${opts.codeOpts.cwd ? `，cwd=${opts.codeOpts.cwd}` : ''}。若本任务调用 code_agent 请严格使用这组参数；纯文本任务忽略。）`
        : '';
    const baseContent = `${prefix}${task}${opts.deliberateSeed ? '' : codeHint}`;
    const targetBlock = target && !opts.deliberateSeed && !ruleConfirmOnly ? this.buildExplicitTargetBlock(target) : '';
    const handoffTail = handoffBlock ? `\n\n${handoffBlock}` : '';
    const extraContextBlock = opts.extraContext ? `\n\n${opts.extraContext}` : '';
    const tail = `${handoffTail}${contextBlock ? `\n\n${contextBlock}` : ''}${extraContextBlock}${attachmentBlock}${memoryBlock}${criteriaBlock}${targetBlock}`;
    const content = !opts.deliberateSeed ? `${baseContent}${tail}` : baseContent;
    // 圆桌只把干净 topic 交给 Roundtable（topic 决定议题标题与 blackboard 持久化摘要），额外上下文走 contextText
    const mergedContextText = [handoffBlock, contextBlock, attachmentBlock.trim(), memoryBlock.trim()].filter(Boolean).join('\n\n');

    const routeDecision: DispatchRouteDecision = {
      kind: opts.deliberateSeed ? 'deliberate' : hardRoute.hard || mergedCodeOpts ? 'code' : target ? 'target' : 'router',
      hardCode: hardRoute.hard,
      ...(mergedCodeOpts ? { codeOpts: mergedCodeOpts } : {}),
      ...(target ? { botId: target.id } : {}),
      contextId: contextChainId,
      reason: hardRoute.hard
        ? `hard_route:${hardRoute.reason}`
        : opts.deliberateSeed
          ? 'deliberate'
          : target
            ? 'explicit_target'
            : opts.codeOpts
              ? 'explicit_code_opts'
              : 'router_default',
      stages: ['coalesce', 'hard_route', 'acceptance', 'context', 'submit'],
    };

    // ---- Stage 5: Submit（持久化并交 AsyncRunner） ----
    const runToken = `rt_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const rec = this.runner.submit(
      [{ role: 'user', content }],
      {
        source: opts.source,
        ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}),
        options: {
          ...(mock && !opts.deliberateSeed ? { client: mockClient } : {}),
          blackboard: {
            runToken,
            spaceId,
            routeDecision,
            taskText: task.slice(0, 4000),
            taskSource: opts.source,
            ...(opts.steeredFromTaskId ? { steeredFromTaskId: opts.steeredFromTaskId } : {}),
            acceptanceCriteria: criteria,
            ...(opts.quiet ? { quiet: true } : {}),
            ...(opts.coalesceKey ? { coalesceKey: opts.coalesceKey } : {}),
            ...(opts.deliberateSeed ? { deliberate: opts.deliberateSeed } : {}),
            contextId: contextChainId,
            ...(opts.botId && target ? { botId: target.id } : {}),
            ...(mergedCodeOpts ? { codeOpts: mergedCodeOpts } : {}),
            ...(hardRoute.hard
              ? { codeHardRoute: { hard: true, reason: hardRoute.reason, cwdSource: hardRoute.cwdSource, lockCwd: hardRoute.lockCwd } }
              : {}),
            ...(handoffFile ? { handoffFile } : {}),
            ...(opts.attachments && opts.attachments.length > 0 ? { attachmentInputs: opts.attachments } : {}),
            ...(opts.attachments && opts.attachments.length > 0
              ? { attachments: opts.attachments.map((a) => ({ name: a.name, chars: a.text.length, ...(a.path ? { path: a.path } : {}) })) }
              : {}),
            ...(mergedContextText && opts.deliberateSeed ? { contextText: mergedContextText } : {}),
          },
        },
      },
    );
    if (mock) markMockTask(rec.taskId);
    if (opts.requester) recordTaskRequester(rec.taskId, opts.requester, spaceId);
    bindRunToken(rec.taskId, runToken);
    if (!mock && opts.contextId && opts.source !== 'automation' && opts.source !== 'steer') {
      try {
        runtime().feedback.record({
          signal: 'task_followup',
          taskId: rec.taskId,
          chainId: contextChainId,
          ...(target ? { botId: target.id } : {}),
          text: task.slice(0, 400),
          meta: { source: opts.source },
        });
        // 改派专员检测：同一承接链上一条已执行任务的显式专员与本次不同 → task_rerouted
        const all = taskViewsOf(await this.runner.list());
        const prevOnChain = all
          .filter((r) => String(r.taskId ?? '') !== rec.taskId && (r.spec as { options?: { blackboard?: Record<string, unknown> } })?.options?.blackboard?.contextId === contextChainId)
          .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))[0];
        const prevBb = (prevOnChain?.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard;
        const prevBot = typeof prevBb?.botId === 'string' ? prevBb.botId : (prevBb?.routeDecision as { botId?: string } | undefined)?.botId;
        const curBot = target?.id ?? opts.botId;
        if (prevBot && curBot && prevBot !== curBot && opts.botId) {
          runtime().feedback.record({
            signal: 'task_rerouted',
            taskId: rec.taskId,
            chainId: contextChainId,
            botId: prevBot,
            text: `用户从 ${prevBot} 改派给 ${curBot}`,
            meta: { fromBotId: prevBot, toBotId: curBot },
          });
        }
      } catch { /* 反馈账本异常不影响派活 */ }
    }
    publishCollabEvent('board', rec.taskId, spaceId);
    return { ...rec, coalesced: false };
  }
}
