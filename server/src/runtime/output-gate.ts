/**
 * 输出分级门控（L0/L1/L2）与短汇报契约（结论先行、正文 ≤450 字）。
 *
 * 借鉴 Bunny Outbox 的三级门控，但映射到 SuperBot 已有的通道与偏好上，不推翻原有设置：
 * - L0 静默：只落库/上看板，不弹横幅、不发远程推送（适合后台批量/低价值自动触发，派活可传 quiet:true）；
 * - L1 只进看板：不主动远程打扰，应用内横幅按用户原有 notifications.scope 偏好决定；
 * - L2 打断：需要你拍板（待审批）或必须知道（失败）时主动远程推送；若用户把远程 events 设为 all，完成也走 L2。
 *
 * 汇报格式契约：结论先行（直接摘最终交付首段结论），自检状态随附，末尾一句引导打开详情，整体 ≤450 字。
 */

export type DeliveryLevel = 'L0' | 'L1' | 'L2';

export type DeliveryKind = 'approval' | 'failed' | 'done' | 'cancelled';

export interface DeliveryDecision {
  level: DeliveryLevel;
  label: string;
  why: string;
  /** 是否允许发 Bark/企微/Webhook 远程推送（还需配置本身 enabled） */
  pushRemote: boolean;
  /** 是否允许弹应用内横幅（还需 notifications.scope 与系统权限放行） */
  inAppBanner: boolean;
}

export function decideDelivery(input: {
  kind: DeliveryKind;
  events: 'attention' | 'all';
  quiet?: boolean;
  importance?: number;
}): DeliveryDecision {
  const { kind, events } = input;
  // 审批与失败永远不能被静默：L0 只静常规完成，否则任务卡在等人批准时无人知晓
  const canSilence = kind !== 'approval' && kind !== 'failed';
  if (canSilence && (input.quiet || (input.importance !== undefined && input.importance < 0.2))) {
    return {
      level: 'L0',
      label: 'L0 静默归档',
      why: input.quiet ? '派活标记为静默任务：常规完成只记录到看板，不主动打扰' : '低重要度信号：按规则静默归档，不主动打扰',
      pushRemote: false,
      inAppBanner: false,
    };
  }
  if (kind === 'approval') {
    return { level: 'L2', label: 'L2 打断拍板', why: '有操作需要你批准，立即推送提醒', pushRemote: true, inAppBanner: true };
  }
  if (kind === 'failed') {
    return { level: 'L2', label: 'L2 打断处理', why: '任务失败需要处理，立即推送提醒', pushRemote: true, inAppBanner: true };
  }
  if (kind === 'done' && events === 'all') {
    return { level: 'L2', label: 'L2 完成交付', why: '你已开启「完成也推送」，交付结果主动送达', pushRemote: true, inAppBanner: true };
  }
  return { level: 'L1', label: 'L1 看板更新', why: '常规进展只更新看板，不远程打扰（应用内横幅按你的通知范围设置）', pushRemote: false, inAppBanner: true };
}

/** 清理 Markdown 噪声、合并空白，保留结论文字 */
export function cleanForReport(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, '（含代码块，详见完整交付）')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 按预算截取结论：优先在句末标点或换行处收口，避免半句截断 */
export function clipAtSentence(text: string, budget: number): string {
  const t = text.trim();
  if (t.length <= budget) return t;
  const slice = t.slice(0, budget);
  let cut = -1;
  for (const sep of ['\n', '。', '！', '？', '；']) {
    const idx = slice.lastIndexOf(sep, budget - 1);
    if (idx > Math.floor(budget * 0.45)) {
      cut = Math.max(cut, idx + (sep === '\n' ? 0 : 1));
    }
  }
  const body = (cut > 0 ? slice.slice(0, cut) : slice.trimEnd()).replace(/[,，、：:；;]\s*$/, '');
  return `${body}…`;
}

export interface ShortReportInput {
  kind: DeliveryKind;
  title: string;
  resultText?: string;
  errorText?: string;
  pendingSummary?: string;
  verificationStatus?: 'passed' | 'issues_found' | 'skipped' | 'unverified';
  revised?: boolean;
  maxChars?: number;
}

export interface ShortReport {
  head: string;
  body: string;
  chars: number;
}

/** 生成 ≤450 字、结论先行的推送正文（head 为通知标题，body 正文也遵守同一长度上限） */
export function formatShortReport(input: ShortReportInput): ShortReport {
  const budget = Math.max(120, Math.min(450, input.maxChars ?? 450));
  const head =
    input.kind === 'approval'
      ? 'SuperBot：有任务等你拍板'
      : input.kind === 'failed'
        ? 'SuperBot：任务执行失败'
        : input.kind === 'cancelled'
          ? 'SuperBot：任务已取消'
          : 'SuperBot：任务已完成';

  let body = '';
  if (input.kind === 'approval') {
    const title = clipAtSentence(cleanForReport(input.title || '一项任务'), 90);
    const pending = input.pendingSummary ? clipAtSentence(cleanForReport(input.pendingSummary), 180) : '';
    body = `${title}${pending ? `\n待批：${pending}` : ''}\n打开 SuperBot 批准或拒绝，批完自动继续。`;
  } else if (input.kind === 'failed') {
    const title = clipAtSentence(cleanForReport(input.title || '一项任务'), 90);
    const err = input.errorText ? clipAtSentence(cleanForReport(input.errorText), budget - title.length - 40) : '执行中断，请打开详情查看原因。';
    body = `${title}\n原因：${err}\n打开 SuperBot 可一键重试或追问。`;
  } else {
    const raw = (input.resultText ?? '').trim();
    const conclusion = raw
      ? clipAtSentence(cleanForReport(raw), budget - 80)
      : input.kind === 'cancelled'
        ? '任务已取消，未产生后续改动。'
        : '任务已完成，打开 SuperBot 查看交付内容。';
    const tags: string[] = [];
    if (input.verificationStatus === 'passed') tags.push(input.revised ? '✅ 自检复核并修订后交付' : '✅ 交付自检通过');
    else if (input.verificationStatus === 'issues_found') tags.push('⚠️ 自检发现疑点，请过目确认');
    else if (input.verificationStatus === 'unverified') tags.push('△ 自检模型暂不可用，结论未经完整复核');
    const footer = tags.length > 0 ? `\n${tags.join(' ')}` : '';
    const guide = '\n打开 SuperBot 查看完整交付';
    body = `${conclusion}${footer}`;
    if (body.length + guide.length <= budget) body += guide;
  }

  if (body.length > budget) body = `${body.slice(0, budget - 1).trimEnd()}…`;
  return { head, body, chars: body.length };
}

/** 从挂起任务记录里提取人类可读的待批工具摘要（工具名 + cwd/why 关键参数，不含巨型 payload） */
export function summarizePendingApprovals(rec: Record<string, unknown> | undefined): string {
  if (!rec) return '';
  const suspended = Array.isArray(rec.suspendedMessages) ? rec.suspendedMessages : [];
  const names: string[] = [];
  for (const m of suspended) {
    const content = (m as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      const blk = b as { type?: string; name?: string; input?: Record<string, unknown> };
      if (blk?.type !== 'tool_use' || typeof blk.name !== 'string') continue;
      const inp = blk.input ?? {};
      const extra =
        typeof inp.cwd === 'string' ? `（${inp.cwd}）` : typeof inp.why === 'string' ? `（${String(inp.why).slice(0, 60)}）` : '';
      const item = `${blk.name}${extra}`;
      if (!names.includes(item)) names.push(item);
    }
  }
  if (names.length > 0) return names.slice(0, 3).join('、');
  const pendingCount = Array.isArray(rec.pendingApprovals) ? rec.pendingApprovals.length : 0;
  return pendingCount > 0 ? `${pendingCount} 项待批准操作` : '';
}
