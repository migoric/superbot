import type { IncomingMessage } from 'node:http';

/** 回环地址判定：本机 127.0.0.0/8、IPv6 ::1 与 IPv4-mapped ::ffff:127.x */
export function isLoopbackAddress(addr: string | null | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr.startsWith('127.') || addr === '::ffff:127.0.0.1';
}

export function isLoopbackRequest(req: IncomingMessage): boolean {
  return isLoopbackAddress(req.socket?.remoteAddress);
}

/**
 * 鉴权策略：
 * - 配了 API_KEY：一律要求 x-api-key 精确匹配（远程/本机一视同仁）；
 * - 未配 API_KEY：只允许回环来源访问，非本机来源直接 403（防止裸奔到局域网）。
 */
export function authorizeRequest(
  req: IncomingMessage,
  apiKey: string | undefined,
): { ok: true } | { ok: false; status: number; error: string } {
  if (apiKey) {
    if (req.headers['x-api-key'] === apiKey) return { ok: true };
    return { ok: false, status: 401, error: '无效凭据：需要 x-api-key' };
  }
  if (isLoopbackRequest(req)) return { ok: true };
  return { ok: false, status: 403, error: '服务未配置 API_KEY，出于安全仅允许本机访问；如需远程调用请先设置 API_KEY' };
}

/** 放权等敏感写操作的额外闸门：配了 API_KEY 必须过 API_KEY，没配必须来自回环 */
export function canMutateTrust(req: IncomingMessage, apiKey: string | undefined): boolean {
  return apiKey ? req.headers['x-api-key'] === apiKey : isLoopbackRequest(req);
}
