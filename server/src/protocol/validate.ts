/**
 * 关键写接口的运行时字段类型校验（纯函数，返回错误文案或 undefined）。
 * 只拦截明显错误的 JSON 类型（如 botIds 传字符串、deliberate 传数字），不改动既有业务规则文案。
 */
export function validateDispatchBody(body: Record<string, unknown>): string | undefined {
  if (body.deliberate !== undefined && typeof body.deliberate !== 'boolean') return 'deliberate 必须是布尔值';
  if (body.quiet !== undefined && typeof body.quiet !== 'boolean') return 'quiet 必须是布尔值';
  if (body.contextId !== undefined && typeof body.contextId !== 'string') return 'contextId 必须是字符串';
  if (body.idempotencyKey !== undefined && typeof body.idempotencyKey !== 'string') return 'idempotencyKey 必须是字符串';
  if (body.source !== undefined && typeof body.source !== 'string') return 'source 必须是字符串';
  if (body.botIds !== undefined) {
    if (!Array.isArray(body.botIds) || body.botIds.some((x) => typeof x !== 'string')) return 'botIds 必须是字符串数组';
  }
  if (body.critiqueRounds !== undefined && (typeof body.critiqueRounds !== 'number' || !Number.isFinite(body.critiqueRounds))) {
    return 'critiqueRounds 必须是数字';
  }
  if (body.codeOpts !== undefined) {
    if (body.codeOpts === null || typeof body.codeOpts !== 'object' || Array.isArray(body.codeOpts)) return 'codeOpts 必须是 JSON 对象';
  }
  return undefined;
}
