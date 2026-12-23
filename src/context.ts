/**
 * 上下文续接（追问 / 接着交代 / 再辩一轮）的纯函数。
 *
 * 为什么不用 agentia 的 options.sessionId：未给 AsyncRunner 配 sessionStore 时，
 * submit 会当场抛 TaskInputError（框架设计如此，防「以为接了历史其实没接」）。
 * 这里把同一承接链（contextId）上的历史任务原始要求与交付结果显式拼成上下文块，
 * 来源是 FileTaskStore 持久化记录，重启后照样有效，也不依赖框架内部 session 行为。
 */

export function contextIdOfRecord(r: Record<string, unknown>): string | undefined {
  const spec = r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined;
  const cid = spec?.options?.blackboard?.contextId;
  return typeof cid === 'string' && cid.length > 0 ? cid : undefined;
}

function userAskOf(r: Record<string, unknown>): string {
  const msgs = (r.spec as { messages?: Array<{ content?: unknown }> } | undefined)?.messages ?? [];
  return msgs
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .filter(Boolean)
    .join('\n')
    .replace(/^@\S+\s+/, '')
    .slice(0, 600);
}

export function buildContextText(records: Array<Record<string, unknown>>, contextId: string): string | undefined {
  const related = records
    .filter((r) => contextIdOfRecord(r) === contextId || r.taskId === contextId)
    .sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0));
  const pieces: string[] = [];
  let budget = 24_000;
  const usable = related.filter((r) => r.status !== 'failed' && r.status !== 'cancelled');
  for (const r of usable.slice(-8)) {
    const result = r.result as { finalText?: unknown } | undefined;
    const finalText = typeof result?.finalText === 'string' ? result.finalText.trim() : '';
    if (!finalText) continue;
    const piece = `用户此前：${userAskOf(r)}\n已交付：${finalText.slice(0, 4500)}`;
    if (budget - piece.length < 0) break;
    pieces.push(piece);
    budget -= piece.length;
  }
  if (pieces.length === 0) return undefined;
  return `【承接上下文：同一话题此前的交代与已交付结果，供理解指代与在此基础上继续；本轮只执行上面的新要求】\n${pieces.join('\n\n')}`;
}
