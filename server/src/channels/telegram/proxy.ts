/**
 * Telegram 代理解析与系统 SOCKS 代理自动探测：
 * - 配置值约定：空串 '' = 自动检测 macOS 系统 SOCKS 代理（且校验端口正在监听，避免代理软件未开时把连接带进死代理）；
 *   'off' = 强制直连不用代理；其余支持 socks5:// / socks5h:// / socks4:// / host:port（默认按 SOCKS5）；
 * - teleproto 原生支持 socksType 4/5 代理，这里只产出纯参数，不做任何网络调用（端口可达性探测走注入函数）。
 */
import { execFile as nodeExecFile } from 'node:child_process';
import net from 'node:net';

export interface TelegramProxyOption {
  socksType: 4 | 5;
  ip: string;
  port: number;
  username?: string;
  password?: string;
  timeout?: number;
}

export function parseTelegramProxyUrl(rawInput: string): TelegramProxyOption {
  const raw = rawInput.trim();
  if (!raw) throw new Error('代理地址为空');
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `socks5://${raw}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw new Error('代理地址格式不正确，示例：socks5://127.0.0.1:10808');
  }
  const proto = u.protocol.toLowerCase();
  let socksType: 4 | 5;
  if (proto === 'socks5:' || proto === 'socks5h:') socksType = 5;
  else if (proto === 'socks4:' || proto === 'socks4a:') socksType = 4;
  else throw new Error('仅支持 SOCKS4 / SOCKS5 代理（如 socks5://127.0.0.1:10808）；HTTP 代理请换成代理软件对应的 SOCKS 端口');

  const host = u.hostname.trim();
  if (!host || /[^\w.:-]/.test(host)) throw new Error('代理主机地址无效');
  const port = Number(u.port || (socksType === 5 ? 1080 : 1080));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口必须在 1-65535 之间');

  const out: TelegramProxyOption = { socksType, ip: host, port };
  if (u.username) out.username = decodeURIComponent(u.username);
  if (u.password) out.password = decodeURIComponent(u.password);
  return out;
}

export function maskTelegramProxyUrl(rawInput: string): string {
  const raw = rawInput.trim();
  if (!raw || raw.toLowerCase() === 'off') return raw;
  try {
    const u = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `socks5://${raw}`);
    if (u.password) u.password = '••••';
    return u.toString().replace(/\/$/, '');
  } catch {
    return raw;
  }
}

export function checkTcpPortListening(host: string, port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: timeoutMs });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    s.once('connect', () => finish(true));
    s.once('timeout', () => finish(false));
    s.once('error', () => finish(false));
  });
}

export interface SystemProxyDetection {
  proxy: TelegramProxyOption | null;
  note: string;
}

export async function detectMacSystemSocksProxy(opts?: {
  platform?: string;
  execScutil?: () => Promise<string>;
  checkPort?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
}): Promise<SystemProxyDetection> {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'darwin') return { proxy: null, note: '' };

  let text = '';
  try {
    if (opts?.execScutil) {
      text = await opts.execScutil();
    } else {
      text = await new Promise<string>((resolve, reject) => {
        nodeExecFile('scutil', ['--proxy'], { timeout: 2_000 }, (err, stdout) => {
          if (err) reject(err);
          else resolve(stdout);
        });
      });
    }
  } catch {
    return { proxy: null, note: '' };
  }

  const readKey = (k: string): string => {
    const m = text.match(new RegExp(`\\b${k}\\s*:\\s*([^\\n\\r]+)`));
    return m ? m[1]!.trim() : '';
  };
  if (readKey('SOCKSEnable') !== '1') return { proxy: null, note: '' };
  const host = readKey('SOCKSProxy');
  const port = Number(readKey('SOCKSPort'));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return { proxy: null, note: '' };

  const check = opts?.checkPort ?? checkTcpPortListening;
  const alive = await check(host, port, 600).catch(() => false);
  if (alive) {
    return {
      proxy: { socksType: 5, ip: host, port, timeout: 6 },
      note: `自动使用系统 SOCKS 代理 ${host}:${port}`,
    };
  }
  return {
    proxy: null,
    note: `系统配置了 SOCKS 代理 ${host}:${port} 但该端口未在监听（代理软件未启动？），已回退直连`,
  };
}

/** 计算自动代理提示文案（纯函数式：手动配置了代理则提示为空串） */
export async function detectTelegramProxyNotice(
  proxyUrl: string,
  detector?: (() => Promise<SystemProxyDetection>) | null,
): Promise<string> {
  if (proxyUrl.trim()) return '';
  const det = await (detector ? detector() : detectMacSystemSocksProxy());
  return det.proxy ? '' : det.note;
}
