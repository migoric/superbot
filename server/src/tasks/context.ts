/**
 * 上下文续接（追问 / 接着交代 / 再辩一轮）的纯函数。
 *
 * 为什么不用 agentia 的 options.sessionId：未给 AsyncRunner 配 sessionStore 时，
 * submit 会当场抛 TaskInputError（框架设计如此，防「以为接了历史其实没接」）。
 * 这里把同一承接链（contextId）上的历史任务原始要求与交付结果显式拼成上下文块，
 * 来源是 FileTaskStore 持久化记录，重启后照样有效，也不依赖框架内部 session 行为。
 *
 * 注意：spec.messages 里是拼过「承接上下文 + 附件 + 记忆 + 判据」的完整输入，
 * 用户原话必须优先读 blackboard.taskText（旧记录兜底也要剥离注入块，防止逐轮嵌套复制）。
 */

function blackboardOf(r: Record<string, unknown>): Record<string, unknown> | undefined {
  const spec = r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined;
  return spec?.options?.blackboard;
}

export function contextIdOfRecord(r: Record<string, unknown>): string | undefined {
  const cid = blackboardOf(r)?.contextId;
  return typeof cid === 'string' && cid.length > 0 ? cid : undefined;
}

function userAskOf(r: Record<string, unknown>): string {
  const bb = blackboardOf(r);
  if (typeof bb?.taskText === 'string' && bb.taskText.trim()) return bb.taskText.trim().slice(0, 800);
  const msgs = (r.spec as { messages?: Array<{ content?: unknown }> } | undefined)?.messages ?? [];
  const raw = msgs.map((m) => (typeof m.content === 'string' ? m.content : '')).find((s) => s.trim()) ?? '';
  const beforeInjected =
    raw.split(/\n*\s*【(?:HANDOFF 交接状态|承接上下文|用户随任务附带的参考资料|与本次任务可能相关的用户偏好|交付验收判据|交付判据)/)[0] ?? '';
  const clean = beforeInjected.split(/\n*\s*（用户已在面板指定编程参数/)[0] ?? '';
  return clean.replace(/^@\S+\s+/, '').trim().slice(0, 800);
}

function failureBrief(r: Record<string, unknown>): string {
  const result = r.result as { error?: unknown } | undefined;
  const raw = result?.error ?? r.error;
  const text = typeof raw === 'string' ? raw : raw ? JSON.stringify(raw) : '';
  return (text.trim() || '模型/工具执行异常').replace(/\s+/g, ' ').slice(0, 240);
}

export function buildContextText(records: Array<Record<string, unknown>>, contextId: string): string | undefined {
  if (!contextId) return undefined;
  const related = records
    .filter((r) => contextIdOfRecord(r) === contextId || r.taskId === contextId)
    .sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0));
  const pieces: string[] = [];
  let budget = 24_000;
  // 取消的任务不带入；失败的任务带一行简要原因（用户追问「刚才为什么挂了 / 换个方式」时模型有上下文）
  const usable = related.filter((r) => r.status !== 'cancelled');
  // 最新轮次优先装入预算：旧的单条放不下时 continue 继续找更早的短条目，绝不 break 丢掉最新几轮
  let omittedOlder = 0;
  const recent = usable.slice(-8).reverse();
  for (const r of recent) {
    let body = '';
    if (r.status === 'failed') {
      body = `那次执行失败（未完成，仅供避坑）：${failureBrief(r)}`;
    } else {
      const result = r.result as { finalText?: unknown } | undefined;
      const finalText = typeof result?.finalText === 'string' ? result.finalText.trim() : '';
      if (!finalText) continue;
      body = `已交付：${finalText.slice(0, 4500)}`;
    }
    const piece = `用户此前：${userAskOf(r)}\n${body}`;
    if (budget - piece.length < 0) {
      omittedOlder += 1;
      continue;
    }
    pieces.unshift(piece);
    budget -= piece.length;
  }
  if (pieces.length === 0) return undefined;
  const omittedNote = omittedOlder > 0 ? `（另有 ${omittedOlder} 轮更早的较大记录未展开，需要细节可 read_text_file 读取 HANDOFF）\n` : '';
  return `【承接上下文：同一话题此前的交代与已交付结果，供理解指代与在此基础上继续；本轮只执行上面的新要求】\n${omittedNote}${pieces.join('\n\n')}`;
}
