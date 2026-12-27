/**
 * 私有认证 API 的浏览器跨源与 DNS rebinding 防护（只挂在 publicRoutes 之后、authedRouter 之前）：
 * - Host 白名单：仅放行 127.* / localhost / ::1 / 本机各网卡 IP / 本机主机名(.local) 以及显式 SUPERDESK_ALLOWED_HOSTS，
 *   阻断浏览器经攻击者域名解析到 127.0.0.1 后的同源读取与写操作（DNS rebinding）；
 * - 拒绝 `Sec-Fetch-Site: cross-site` 与任意外站 http(s) `Origin`（含 `Origin: null`）；
 * - 非 GET/HEAD 若带 Content-Type 必须是 `application/json`（或 `+json`）：堵死 `text/plain` / 表单等免预检简单请求 CSRF。
 * 公开 Webhook（/hooks，自带独立 token）与 /mcp 反向桥不在本闸门范围内，避免误伤外部回调与隧道自定义域名。
 */
import type { IncomingMessage } from 'node:http';
import { networkInterfaces, hostname } from 'node:os';

/** 从 Host 头或 Origin URL 中提取纯主机名（小写、去端口、去 IPv6 方括号、去 zone id） */
export function extractHostname(raw: string | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s || /[\s/@\\]/.test(s)) return null;
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    return end > 1 ? s.slice(1, end).split('%')[0]! : null;
  }
  const colons = s.split(':').length - 1;
  if (colons === 1) return s.slice(0, s.indexOf(':'));
  if (colons > 1) return s.split('%')[0]!;
  return s;
}

export function trustedLocalHosts(): Set<string> {
  const out = new Set<string>(['localhost', '::1']);
  const add = (h: string | null | undefined) => { if (h) out.add(h.split('%')[0]!.toLowerCase()); };
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const item of list ?? []) {
        const fam = String(item.family);
        if (fam === 'IPv4' || fam === '4' || fam === 'IPv6' || fam === '6') add(item.address);
      }
    }
  } catch { /* 网卡枚举失败时仍保留回环白名单 */ }
  out.add('127.0.0.1');
  const hn = hostname().trim().toLowerCase();
  if (hn) {
    out.add(hn);
    if (!hn.endsWith('.local')) out.add(`${hn}.local`);
  }
  const extra = process.env.SUPERDESK_ALLOWED_HOSTS ?? '';
  for (const part of extra.split(',')) {
    const h = extractHostname(part);
    if (h) out.add(h);
  }
  return out;
}

export function isLoopbackHost(h: string | null): boolean {
  return Boolean(h && (h === 'localhost' || h === '::1' || h === '127.0.0.1' || h.startsWith('127.')));
}

export function checkPrivateApiRequest(req: IncomingMessage):
  | { ok: true }
  | { ok: false; status: number; error: string } {
  const hostHeaderName = extractHostname(req.headers.host);
  const allowed = trustedLocalHosts();
  if (!hostHeaderName || !allowed.has(hostHeaderName)) {
    return { ok: false, status: 403, error: 'Host 头不在本机白名单内（防 DNS rebinding；如需反向代理自定义域名请配置 SUPERDESK_ALLOWED_HOSTS）' };
  }

  const fetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  if (fetchSite === 'cross-site') {
    return { ok: false, status: 403, error: '拒绝跨站浏览器请求（Sec-Fetch-Site: cross-site）' };
  }

  const originRaw = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
  const origin = (originRaw ?? '').trim();
  if (origin) {
    if (/^https?:\/\//i.test(origin)) {
      let originHost: string | null = null;
      try { originHost = extractHostname(new URL(origin).host); } catch { originHost = null; }
      if (!originHost || (!allowed.has(originHost) && originHost !== hostHeaderName)) {
        return { ok: false, status: 403, error: '拒绝非同源 Origin 访问本机私有 API' };
      }
    } else if (origin === 'null') {
      return { ok: false, status: 403, error: '拒绝 null Origin 访问本机私有 API' };
    }
    // 自定义客户端 scheme（nsh://、app:// 等桌面/原生壳）放行
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    const ctRaw = Array.isArray(req.headers['content-type']) ? req.headers['content-type'][0] : req.headers['content-type'];
    const ct = (ctRaw ?? '').split(';')[0]!.trim().toLowerCase();
    // 浏览器跨源「简单请求」只可能带 text/plain、表单三类 MIME；要求显式 JSON 或留空（非浏览器客户端）即可彻底拦截
    if (ct && ct !== 'application/json' && !ct.endsWith('+json')) {
      return { ok: false, status: 415, error: '本机 API 仅接受 application/json 请求体' };
    }
  }
  return { ok: true };
}
