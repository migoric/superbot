/**
 * 失败任务「可归因于模型手艺」判定（纯函数、零副作用）：
 *
 * 避坑手艺 / 自动专员只能解决「模型正常跑完但交付不达标」的问题；
 * 配额欠费（如 403 insufficient balance）、鉴权失败、限流 429、5xx、网络断连或超时
 * 属于运行链路/计费故障——即使炼出手艺，换个有余额的模型沙盒重放时基线照样全对，
 * 只会污染蒸馏上下文并制造「基线恒 100%、候选成本必涨」的无效提案。
 */

const INFRA_MESSAGE_RE = /HTTP\s*(?:401|403|407|408|409|425|429|5\d{2})\b|\bstatus(?:\s*code)?\s*[:=]?\s*(?:401|403|429|5\d{2})\b|insufficient\s*balance|usage\s*limit|billing\s*cycle|resource_exhausted|rate\s*limit|too\s*many\s*requests|quota\s*(?:exceeded|exhaust|limit)|insufficient_quota|unauthorized|invalid\s*(?:api\s*)?key|authentication\s*(?:failed|error)|permission_error|access\s*denied|overloaded|temporarily\s*unavailable|bad\s*gateway|service\s*unavailable|gateway\s*timeout|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch\s*failed|socket\s*hang\s*up|network\s*(?:error|unreachable)|request\s+timed\s*out|request\s+timeout|deadline\s+exceeded/i;

function errorFieldsOf(r: Record<string, unknown>): { type: string; message: string; stopReason: string; hasText: boolean } {
  const res = r.result as { error?: unknown; stopReason?: unknown; finalText?: unknown; output?: unknown; text?: unknown } | undefined;
  const topErr = (r as { error?: unknown }).error;
  const rawErr = res?.error !== undefined && res?.error !== null ? res.error : topErr;
  let type = '';
  let message = '';
  if (typeof rawErr === 'string') message = rawErr;
  else if (rawErr && typeof rawErr === 'object') {
    const o = rawErr as { type?: unknown; message?: unknown };
    type = typeof o.type === 'string' ? o.type.toLowerCase() : '';
    message = typeof o.message === 'string' ? o.message : '';
  }
  const stopReason = typeof res?.stopReason === 'string' ? res.stopReason : '';
  const text = [res?.finalText, res?.output, res?.text].find((x): x is string => typeof x === 'string' && x.trim().length > 0);
  return { type, message, stopReason, hasText: Boolean(text) };
}

/** 返回 true 表示该任务是配额/鉴权/限流/网络/运行报错类失败，不应作为「避坑手艺 / 新专员」的失败来源或评测题 */
export function isInfrastructureFailureRecord(r: Record<string, unknown>): boolean {
  if (r.status !== 'failed') return false;
  const { type, message, stopReason, hasText } = errorFieldsOf(r);
  if (INFRA_MESSAGE_RE.test(message)) return true;
  if (type === 'network' || type === 'rate_limit' || type === 'auth' || type === 'authentication' || type === 'timeout') return true;
  if (type === 'api' && /limit|quota|balance|403|401|429|5\d{2}|forbidden|denied/i.test(message)) return true;
  // 运行期直接报错且没有任何交付正文产出：失败发生在执行链路而非成品质量
  if (stopReason === 'error' && !hasText) return true;
  return false;
}
