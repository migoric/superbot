/**
 * IM 文本命令与审批动作的统一桥接逻辑（/status、/approve、/reject、/cancel 的底层实现）。
 */
import { titleOfRecord } from '../../bots/hive.js';
import { taskSpaceOfRecord } from '../../tasks/task-space.js';
import { maybeTaskViewOf } from '../../tasks/task-view.js';
import { publishCollabEvent } from '../../collab/collab-events.js';
import { runtime } from '../../runtime/index.js';
import type { ChannelBridgeDeps } from './types.js';

export type ResolvedTaskRef =
  | { kind: 'resolved'; taskId: string }
  | { kind: 'ambiguous'; ref: string }
  | { kind: 'unmatched'; ref: string };

/**
 * 解析任务号引用：支持完整 taskId、前缀（含省略 `task_` 前缀的短号）。
 * 前缀不唯一时返回 ambiguous，绝不误批别的任务。
 */
export async function resolveTaskRef(listTasks: () => Promise<Array<Record<string, unknown>>>, ref: string): Promise<ResolvedTaskRef> {
  const q = ref.trim();
  try {
    const all = await listTasks();
    if (all.some((r) => String(r.taskId) === q)) return { kind: 'resolved', taskId: q };
    const matchPrefix = (id: string) => id.startsWith(q) || (id.startsWith('task_') && id.slice(5).startsWith(q));
    const matches = all.filter((r) => matchPrefix(String(r.taskId ?? '')));
    if (matches.length === 1) return { kind: 'resolved', taskId: String(matches[0]!.taskId) };
    if (matches.length > 1) return { kind: 'ambiguous', ref: q };
  } catch { /* listTasks 失败时回退原始 ref 交给 pollTask 判断 */ }
  return { kind: 'unmatched', ref: q };
}

export interface ChannelApproveOptions {
  /** approveTask 的 decidedBy 文案（如 'Telegram(本人账号)'、'飞书(1234)'） */
  decidedBy: string;
  /** 拒绝原因 */
  rejectReason: string;
  /** 审计 action 前缀（如 'Telegram'、'Telegram Bot'、'飞书一键'） */
  auditActionPrefix: string;
  extraAuditDetail?: Record<string, unknown>;
  /** 各通道定制文案（保留原有用户体验与指令提示格式） */
  text: {
    multiMatch(ref: string): string;
    notFound: string;
    notPending: string;
  };
}

export interface ChannelApproveResult {
  ok: boolean;
  title: string;
  message: string;
}

export async function approveTaskByRef(
  deps: ChannelBridgeDeps,
  ref: string,
  approved: boolean,
  opts: ChannelApproveOptions,
): Promise<ChannelApproveResult> {
  const resolved = await resolveTaskRef(deps.listTasks, ref);
  const taskId = resolved.kind === 'resolved' ? resolved.taskId : resolved.ref;
  if (resolved.kind === 'ambiguous') {
    return { ok: false, title: taskId, message: opts.text.multiMatch(ref) };
  }

  const rec = maybeTaskViewOf(await deps.pollTask(taskId));
  const title = rec ? titleOfRecord(rec) : taskId;
  if (!rec) return { ok: false, title, message: opts.text.notFound };
  const rawPending = Array.isArray(rec.pendingApprovals) ? rec.pendingApprovals : [];
  const pendingIds = rawPending.map((x) => (typeof x === 'string' ? x : String((x as { id?: unknown })?.id ?? ''))).filter(Boolean);
  if (String(rec.status) !== 'suspended' || pendingIds.length === 0) {
    return { ok: false, title, message: opts.text.notPending };
  }
  const decisions = Object.fromEntries(pendingIds.map((id) => [id, { approved, ...(approved ? {} : { reason: opts.rejectReason }) }]));
  await deps.approveTask(taskId, decisions, { decidedBy: opts.decidedBy });
  const spaceId = taskSpaceOfRecord(rec);
  publishCollabEvent('board', taskId, spaceId);
  runtime().audit.append({
    traceId: taskId,
    actor: 'human',
    action: `${opts.auditActionPrefix}${approved ? '批准' : '拒绝'} ${pendingIds.length} 项操作`,
    decision: approved ? 'allow' : 'deny',
    detail: {
      approvedCount: approved ? pendingIds.length : 0,
      rejectedCount: approved ? 0 : pendingIds.length,
      ...(opts.extraAuditDetail ?? {}),
    },
  });
  return {
    ok: true,
    title,
    message: `${approved ? '✅ 已批准' : '🚫 已拒绝'}：「${title.slice(0, 40)}」的 ${pendingIds.length} 项待批操作已提交。`,
  };
}

/** 统一的 /status 看板文本摘要 */
export async function buildChannelStatusText(
  listTasks: () => Promise<Array<Record<string, unknown>>>,
  opts?: { idLength?: number; codeId?: boolean; nonEmptyHint?: string },
): Promise<string> {
  const idLength = opts?.idLength ?? 8;
  const wrap = (id: string) => (opts?.codeId === false ? id : `\`${id}\``);
  try {
    const records = await listTasks();
    const count = (s: string) => records.filter((r) => String(r.status) === s).length;
    const pending = records
      .filter((r) => String(r.status) === 'suspended' && Array.isArray(r.pendingApprovals) && r.pendingApprovals.length > 0)
      .slice(0, 5);
    const lines = [
      `当前看板：进行中 ${count('running') + count('queued')} · 待审批 ${pending.length} · 成功 ${count('succeeded')} · 失败 ${count('failed')}`,
    ];
    for (const r of pending) {
      lines.push(`- 待批：${titleOfRecord(r).slice(0, 40)}（${wrap(String(r.taskId).slice(0, idLength))}）`);
    }
    if (pending.length === 0) lines.push('现在没有等你拍板的审批。');
    else if (opts?.nonEmptyHint) lines.push(opts.nonEmptyHint);
    return lines.join('\n');
  } catch {
    return '暂时读不到看板状态，请稍后重试。';
  }
}
