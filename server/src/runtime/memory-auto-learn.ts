/**
 * 自动记忆沉淀（无需用户手动点「提炼」，但 fail-closed 先经人确认）：
 * - 正常完成的任务：从用户交代原文提炼可复用偏好/事实/规矩候选（不混入 AI 交付结果，防止把模型自己的话误记成用户偏好）；
 * - 赞踩反馈附带文字说明：提炼用户的纠正或偏好（优先绑定专员 scope）；
 * - 门控铁律：自动提炼一律 forceConfirm=true 写入 needConfirm 待确认区，**确认前绝不注入 prompt**。
 *   只有用户亲口说的「以后…/记住…」显式规矩走 addRule + writeFact 直通生效，不经过自动推测管线；
 * - 作用域：优先绑定执行专员 bot scope（跨项目/跨任务安全且子代理能召回），无明确专员时绑当前 workspace spaceId，绝不默认污染全局；
 * - 自动优化：每次写入后跑 memory.optimize()（去重、近义合并、置信度强化与生命周期晋升）。
 */
import type { SuperdeskRuntime } from './index.js';
import { titleOfRecord } from '../bots/hive.js';
import { taskSpaceOfRecord } from '../tasks/task-space.js';
import type { MemoryScope } from './types.js';

const inflightTasks = new Set<string>();
/** guardrail 提炼按 taskId 串行：裸点踩遇到在途自动复盘时排队而不是直接丢弃，出锁后再判去重 */
const verifyLocks = new Map<string, Promise<unknown>>();
/** 本进程已成功产出 guardrail 候选的任务（无产出/失败不标记，允许后续带新证据的点踩重试） */
const guardrailDistilledTasks = new Set<string>();

function markGuardrailDistilled(taskId: string): void {
  guardrailDistilledTasks.add(taskId);
  while (guardrailDistilledTasks.size > 2_000) {
    const oldest = guardrailDistilledTasks.values().next().value;
    if (oldest === undefined) break;
    guardrailDistilledTasks.delete(oldest);
  }
}

/** 跨重启持久去重：待确认区或已生效区已存在该任务来源的未撤销记忆时，不再重复调模型 */
function hasPersistedGuardrailSource(memory: SuperdeskRuntime['memory'], taskId: string): boolean {
  const sources = new Set([`verify-fail:${taskId}`, `feedback-down:${taskId}`]);
  return memory.list({ limit: 2_000 }).some((e) => !e.revoked && sources.has(e.source));
}

async function runExclusiveVerify<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
  const prev = verifyLocks.get(taskId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const tail = prev.catch(() => undefined).then(() => gate);
  verifyLocks.set(taskId, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (verifyLocks.get(taskId) === tail) verifyLocks.delete(taskId);
  }
}

export function buildTaskAutoLearnMaterial(rec: Record<string, unknown>): { material: string; taskText: string } | null {
  if (String(rec.status) !== 'succeeded') return null;
  const bb = (rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
  const rawText = typeof bb.taskText === 'string' && bb.taskText.trim() ? bb.taskText : titleOfRecord(rec);
  const taskText = rawText.trim().slice(0, 1500);
  if (taskText.length < 4) return null;
  // 只提炼用户本人交代的内容：不混入 AI 交付结果，避免把模型自己说的话误记成「用户偏好/规矩」
  const material = `【用户本次任务交代】\n${taskText}`;
  return { material, taskText };
}

function autoScopeForTask(rec: Record<string, unknown>, botIdHint?: string): MemoryScope {
  const bb = (rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
  const botId = botIdHint ?? (typeof bb.botId === 'string' ? bb.botId : '');
  if (botId && botId !== 'assistant') return { kind: 'bot', id: botId };
  const spaceId = taskSpaceOfRecord(rec);
  return spaceId ? { kind: 'workspace', id: spaceId } : { kind: 'workspace', id: 'default' };
}

export async function autoLearnFromTask(rt: SuperdeskRuntime, rec: Record<string, unknown>): Promise<void> {
  const taskId = String(rec.taskId ?? '');
  if (!taskId || inflightTasks.has(taskId)) return;
  const built = buildTaskAutoLearnMaterial(rec);
  if (!built) return;
  inflightTasks.add(taskId);
  try {
    const r = await rt.memory.writePathAsync(built.material, 'user', `auto-task:${taskId}`, {
      persistPending: true,
      gateClaims: true,
      forceConfirm: true,
      scope: autoScopeForTask(rec),
    });
    const opt = rt.memory.optimize();
    if (r.needConfirm.length > 0 || opt.merged > 0) {
      rt.audit.append({
        traceId: taskId,
        actor: 'system',
        action: `任务自动记忆候选：待确认 ${r.needConfirm.length} 条（确认前不注入）${opt.merged > 0 ? `、合并重复 ${opt.merged} 条` : ''}`,
        decision: 'record',
        detail: {
          taskId,
          written: 0,
          pending: r.needConfirm.length,
          superseded: 0,
          merged: opt.merged,
        },
      });
    }
  } catch {
    // 记忆沉淀失败绝不影响任务终态与交付
  } finally {
    inflightTasks.delete(taskId);
  }
}

export interface VerificationFailureMaterial {
  material: string;
  taskText: string;
  issues: string[];
}

/**
 * 构建「外部验收失败 / 执行打转」的精确提炼材料（纯函数）：
 * - 把具体的 `verification.issues` 子项、原定验收判据、复核方式（确定性规则 vs 模型复核）和重复工具/报错计数放进材料，
 *   不再只给模型一句「交付验收存在未满足项」的空话；
 * - 明确标注来源是外部验收反馈而非用户亲口偏好，引导提炼 kind=guardrail 的可执行避坑规矩。
 */
export function buildVerificationFailureMaterial(rec: Record<string, unknown>): VerificationFailureMaterial | null {
  if (String(rec.status) === 'cancelled') return null;
  const bb = (rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
  const rawText = typeof bb.taskText === 'string' && bb.taskText.trim() ? bb.taskText : titleOfRecord(rec);
  const taskText = rawText.trim().slice(0, 400);

  const resObj = (rec.result ?? {}) as Record<string, unknown>;
  const ver = (resObj.verification ?? {}) as { status?: unknown; mode?: unknown; criteria?: unknown; issues?: unknown; notes?: unknown };
  const issues = Array.isArray(ver.issues)
    ? ver.issues.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim().slice(0, 200)).slice(0, 5)
    : [];
  const verFailed = ver.status === 'issues_found' && issues.length > 0;

  const struggle = (resObj.struggle ?? {}) as { notable?: unknown; repeatedInputs?: unknown; toolErrors?: unknown };
  const struggleNotable = struggle.notable === true;
  if (!verFailed && !struggleNotable) return null;

  const lines: string[] = [
    verFailed ? '【外部交付验收未通过的具体检查反馈（非用户亲口偏好）】' : '【任务执行打转信号复盘（非用户亲口偏好）】',
    `任务要求：${taskText}`,
  ];
  if (Array.isArray(ver.criteria)) {
    const criteria = ver.criteria.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim().slice(0, 160)).slice(0, 5);
    if (criteria.length > 0) lines.push(`原定验收判据：${criteria.map((c, i) => `${i + 1}. ${c}`).join('；')}`);
  }
  if (verFailed) {
    const sourceLabel = ver.mode === 'rules' ? '本地确定性规则实测' : '外部复核';
    lines.push(`具体未通过项（${sourceLabel}）：${issues.map((x, i) => `${i + 1}. ${x}`).join('；')}`);
    if (typeof ver.notes === 'string' && ver.notes.trim()) lines.push(`验收备注：${ver.notes.trim().slice(0, 160)}`);
  }
  if (struggleNotable) {
    const repeated = Number(struggle.repeatedInputs ?? 0);
    const errors = Number(struggle.toolErrors ?? 0);
    const counts = new Map<string, number>();
    const spans = (resObj.trace as { spans?: Array<{ events?: Array<{ name?: string; body?: unknown }> }> } | undefined)?.spans ?? [];
    for (const sp of spans) {
      for (const ev of sp.events ?? []) {
        if (ev.name !== 'tool.input') continue;
        const t = String((ev.body as { tool?: unknown })?.tool ?? '').trim();
        if (t) counts.set(t, (counts.get(t) ?? 0) + 1);
      }
    }
    const hotTools = [...counts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => t);
    lines.push(`过程指标：重复工具调用 ${repeated} 次、工具报错 ${errors} 次${hotTools.length ? `；高频重复工具：${hotTools.join('、')}` : ''}`);
  }
  lines.push('请只提炼 1–3 条 kind="guardrail" 的下次同类任务可执行避坑规矩（例如交付前先做的具体核对动作、参数/格式红线、重复检索换关键词与收口阈值）。不要记成用户偏好（preference），不要照抄一次性差值数字当作通用硬编码阈值；若纯属个案无可泛化经验，返回空 items。');
  return { material: lines.join('\n'), taskText, issues };
}

/** 外部验收未通过 / 打转 → guardrail 记忆候选（origin=inferred、forceConfirm 待确认，确认前绝不注入模型） */
export async function autoLearnFromVerificationFailure(
  rt: SuperdeskRuntime,
  rec: Record<string, unknown>,
  botIdHint?: string,
): Promise<void> {
  const taskId = String(rec.taskId ?? '');
  if (!taskId || guardrailDistilledTasks.has(taskId) || hasPersistedGuardrailSource(rt.memory, taskId)) return;
  const built = buildVerificationFailureMaterial(rec);
  if (!built) return;
  await runExclusiveVerify(taskId, async () => {
    if (guardrailDistilledTasks.has(taskId) || hasPersistedGuardrailSource(rt.memory, taskId)) return;
    try {
      const r = await rt.memory.writePathAsync(built.material, 'inferred', `verify-fail:${taskId}`, {
        persistPending: true,
        gateClaims: true,
        forceConfirm: true,
        kind: 'guardrail',
        scope: autoScopeForTask(rec, botIdHint),
      });
      if (r.needConfirm.length > 0 || r.written.length > 0) {
        markGuardrailDistilled(taskId);
        rt.audit.append({
          traceId: taskId,
          actor: 'system',
          action: `根据验收未通过项沉淀避坑规矩候选：待确认 ${r.needConfirm.length} 条（确认前不注入）`,
          decision: 'record',
          detail: {
            taskId,
            written: 0,
            pending: r.needConfirm.length,
            issues: built.issues.slice(0, 5),
            origin: 'inferred',
          },
        });
      }
    } catch {
      // 记忆沉淀失败绝不影响任务终态与交付
    }
  });
}

export interface BareCriticismResult {
  learned: boolean;
  pendingCount: number;
  reason?: 'missing_task_id' | 'cancelled' | 'already_processed' | 'no_failure_evidence';
}

/**
 * 用户点👎且未写说明（或说明不足 4 字）时：
 * - 若该任务已有客观验收未通过子项（verification.issues）或明显打转信号（struggle.notable），把「用户明确不满意」（及短备注原话）与证据合并提炼 guardrail；
 * - 若没有任何客观失败证据，不凭空让模型编避坑规矩（避免浪费模型调用与制造泛泛套话），仅保留反馈账本中的点踩记录；
 * - 纯裸点踩与验收失败自动提炼按 taskId 去重（含重启后按 source 持久去重）；带短备注的新信息不因前序自动提炼而被丢弃。
 */
export async function autoLearnFromBareCriticism(
  rt: SuperdeskRuntime,
  input: { taskId: string; botId?: string; spaceId?: string; note?: string; record: Record<string, unknown> },
): Promise<BareCriticismResult> {
  const taskId = input.taskId.trim();
  if (!taskId) return { learned: false, pendingCount: 0, reason: 'missing_task_id' };
  if (String(input.record.status) === 'cancelled') return { learned: false, pendingCount: 0, reason: 'cancelled' };
  const shortNote = (input.note ?? '').trim().slice(0, 60);
  if (!shortNote && (guardrailDistilledTasks.has(taskId) || hasPersistedGuardrailSource(rt.memory, taskId))) {
    return { learned: false, pendingCount: 0, reason: 'already_processed' };
  }
  const built = buildVerificationFailureMaterial(input.record);
  if (!built) return { learned: false, pendingCount: 0, reason: 'no_failure_evidence' };

  return runExclusiveVerify(taskId, async () => {
    if (!shortNote && (guardrailDistilledTasks.has(taskId) || hasPersistedGuardrailSource(rt.memory, taskId))) {
      return { learned: false, pendingCount: 0, reason: 'already_processed' as const };
    }
    try {
      const material = [
        shortNote
          ? `【用户对本次交付点了「不满意/需要返工」并补充短备注，请结合其意见与下列客观验收疑点复盘，不要把点踩本身记成用户偏好】\n用户点踩短备注原话：「${shortNote}」`
          : '【用户对本次交付明确点了「不满意/需要返工」，但未附文字说明；请结合下列客观验收疑点或过程异常复盘，不要把点踩本身记成用户偏好】',
        built.material,
      ].join('\n');
      const r = await rt.memory.writePathAsync(material, 'inferred', `feedback-down:${taskId}`, {
        persistPending: true,
        gateClaims: true,
        forceConfirm: true,
        kind: 'guardrail',
        scope: autoScopeForTask(input.record, input.botId),
      });
      if (r.needConfirm.length > 0 || r.written.length > 0) markGuardrailDistilled(taskId);
      if (r.needConfirm.length > 0) {
        rt.audit.append({
          traceId: taskId,
          actor: 'system',
          action: `点踩结合客观失败证据沉淀避坑规矩候选：待确认 ${r.needConfirm.length} 条（确认前不注入）`,
          decision: 'record',
          detail: { taskId, pending: r.needConfirm.length, issues: built.issues.slice(0, 5), origin: 'inferred' },
        });
      }
      return { learned: r.needConfirm.length > 0, pendingCount: r.needConfirm.length };
    } catch {
      return { learned: false, pendingCount: 0 };
    }
  });
}

export async function autoLearnFromFeedbackNote(
  rt: SuperdeskRuntime,
  input: { taskId: string; note: string; rating: 'up' | 'down'; botId?: string; taskText?: string; spaceId?: string },
): Promise<void> {
  const note = input.note.trim().slice(0, 400);
  if (note.length < 4) return;
  try {
    const material = [
      `【用户对刚完成的交付给出${input.rating === 'down' ? '批评/返工意见' : '表扬并补充偏好'}】`,
      note,
      input.taskText ? `\n【原任务背景】\n${input.taskText.slice(0, 600)}` : '',
    ].filter(Boolean).join('\n');
    const scope: MemoryScope = input.botId
      ? { kind: 'bot', id: input.botId }
      : { kind: 'workspace', id: input.spaceId || 'default' };
    const r = await rt.memory.writePathAsync(material, 'user', `feedback:${input.taskId}`, {
      persistPending: true,
      gateClaims: true,
      forceConfirm: true,
      scope,
    });
    const opt = rt.memory.optimize();
    if (r.needConfirm.length > 0 || opt.merged > 0) {
      rt.audit.append({
        traceId: input.taskId,
        actor: 'system',
        action: `根据用户反馈沉淀记忆候选：待确认 ${r.needConfirm.length} 条（确认前不注入）`,
        decision: 'record',
        detail: { taskId: input.taskId, rating: input.rating, written: 0, pending: r.needConfirm.length },
      });
    }
  } catch {
    // 忽略：反馈记录本身已落库
  }
}
