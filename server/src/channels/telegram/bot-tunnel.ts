/**
 * Bot API 隧道传输：SOCKS5 / HTTP CONNECT 代理握手 + 原始 socket 上的 HTTP/1.1 请求与响应解析。
 * 独立成模块是为了与 Bot API 协议语义（getUpdates / sendMessage 等）解耦，也避免双重 TLS 包装。
 */
import net from 'node:net';
import tls from 'node:tls';
import { parseTelegramProxyUrl } from './proxy.js';

export interface TunnelInfo {
  type: 'socks5' | 'http';
  host: string;
  port: number;
  auth?: string;
}

export function parseTunnelProxy(raw: string): TunnelInfo {
  const s = raw.trim();
  if (/^https?:\/\//i.test(s)) {
    const u = new URL(s);
    const port = Number(u.port || 8080);
    const info: TunnelInfo = { type: 'http', host: u.hostname, port };
    if (u.username || u.password) info.auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
    return info;
  }
  const p = parseTelegramProxyUrl(s); // socks5/socks4 统一按 socks5 隧道握手（socks4 少见，提示改用 socks5）
  if (p.socksType !== 5) throw new Error('Bot 模式代理请使用 socks5:// 或 http:// 地址');
  return {
    type: 'socks5',
    host: p.ip,
    port: p.port,
    ...(p.username ? { auth: Buffer.from(`${p.username}:${p.password ?? ''}`).toString('base64') } : {}),
  };
}

/** 建立到目标 host:port 的原始隧道 socket（SOCKS5 CONNECT 或 HTTP CONNECT） */
function openTunnelSocket(proxy: TunnelInfo, targetHost: string, targetPort: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: proxy.host, port: proxy.port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('连接代理服务器超时'));
    }, timeoutMs);
    let buf = Buffer.alloc(0);
    let stage = 0;

    const fail = (e: Error) => {
      clearTimeout(timer);
      sock.destroy();
      reject(e);
    };

    sock.on('error', fail);

    if (proxy.type === 'socks5') {
      sock.on('connect', () => {
        // VER=5, NMETHODS=2: [no-auth(0), user/pass(2)]
        sock.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
      });
      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        let progressed = true;
        while (progressed) {
          progressed = false;
          if (stage === 0 && buf.length >= 2) {
            const method = buf[1]!;
            buf = buf.subarray(2);
            if (method === 0xff) { sock.off('data', onData); fail(new Error('代理不支持免密或账号密码认证')); return; }
            if (method === 0x02) {
              stage = 1;
              if (!proxy.auth) { sock.off('data', onData); fail(new Error('代理需要账号密码认证')); return; }
              const plain = Buffer.from(proxy.auth, 'base64').toString('utf8');
              const sep = plain.indexOf(':');
              const user = sep >= 0 ? plain.slice(0, sep) : plain;
              const pass = sep >= 0 ? plain.slice(sep + 1) : '';
              const uBuf = Buffer.from(user, 'utf8');
              const pBuf = Buffer.from(pass, 'utf8');
              sock.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
            } else {
              stage = 2;
              sendSocksConnect();
            }
            progressed = true;
          } else if (stage === 1 && buf.length >= 2) {
            if (buf[1] !== 0) { sock.off('data', onData); fail(new Error('代理用户名或密码错误')); return; }
            buf = buf.subarray(2);
            stage = 2;
            sendSocksConnect();
            progressed = true;
          } else if (stage === 2 && buf.length >= 5) {
            const atyp = buf[3]!;
            const need = atyp === 1 ? 10 : atyp === 3 ? 7 + buf[4]! : atyp === 4 ? 22 : 0;
            if (need === 0) { sock.off('data', onData); fail(new Error('代理返回了无法识别的地址类型')); return; }
            if (buf.length < need) break;
            if (buf[1] !== 0) { sock.off('data', onData); fail(new Error(`代理 CONNECT 失败（rep=${buf[1]}），目标可能不可达`)); return; }
            sock.off('data', onData);
            sock.removeListener('error', fail);
            clearTimeout(timer);
            resolve(sock);
            return;
          }
        }
      };
      sock.on('data', onData);
      function sendSocksConnect() {
        const isIp4 = net.isIP(targetHost) === 4;
        const isIp6 = net.isIP(targetHost) === 6;
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort);
        if (isIp6) {
          sock.off('data', onData);
          fail(new Error('代理目标暂不支持 IPv6 字面量，请使用域名或 IPv4'));
          return;
        }
        const addrPart = isIp4
          ? Buffer.from(targetHost.split('.').map(Number))
          : Buffer.concat([Buffer.from([Buffer.byteLength(targetHost)]), Buffer.from(targetHost, 'utf8')]);
        const atypByte = isIp4 ? 1 : 3;
        sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atypByte]), addrPart, portBuf]));
      }
    } else {
      // HTTP CONNECT
      sock.on('connect', () => {
        const lines = [`CONNECT ${targetHost}:${targetPort} HTTP/1.1`, `Host: ${targetHost}:${targetPort}`];
        if (proxy.auth) lines.push(`Proxy-Authorization: Basic ${proxy.auth}`);
        lines.push('Connection: keep-alive', '', '');
        sock.write(lines.join('\r\n'));
      });
      sock.on('data', function onHttpData(chunk: Buffer) {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) {
          if (buf.length > 16_384) { sock.off('data', onHttpData); fail(new Error('代理响应头过大')); }
          return;
        }
        const head = buf.subarray(0, idx).toString('utf8');
        sock.off('data', onHttpData);
        sock.removeListener('error', fail);
        clearTimeout(timer);
        const statusLine = head.split('\r\n')[0] ?? '';
        if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
          sock.destroy();
          reject(new Error(`HTTP 代理 CONNECT 被拒：${statusLine.slice(0, 80)}`));
          return;
        }
        sock.resume();
        resolve(sock);
      });
    }
  });
}


function tryDecodeChunked(buf: Buffer): string | null {
    let pos = 0;
    const parts: Buffer[] = [];
    while (pos < buf.length) {
      const lineEnd = buf.indexOf('\r\n', pos);
      if (lineEnd < 0) return null;
      const hex = buf.subarray(pos, lineEnd).toString('ascii').split(';')[0]!.trim();
      const size = parseInt(hex, 16);
      if (!Number.isFinite(size) || size < 0) throw new Error('代理响应 chunked 格式异常');
      pos = lineEnd + 2;
      if (size === 0) {
        // trailer 结束空行（若已包含则校验，包含与否都不影响）
        return Buffer.concat(parts).toString('utf8');
      }
      if (pos + size + 2 > buf.length) return null;
      parts.push(buf.subarray(pos, pos + size));
      pos += size + 2;
    }
    return null;
  }

export async function socketHttpCall<T>(
    method: string,
    url: URL,
    bodyJson: Record<string, unknown>,
    timeoutMs: number,
    externalSignal: AbortSignal | undefined,
    proxyInfo: TunnelInfo,
    isHttps: boolean,
  ): Promise<T> {
    const targetPort = Number(url.port || (isHttps ? 443 : 80));
    let raw: net.Socket = await openTunnelSocket(proxyInfo, url.hostname, targetPort, Math.min(timeoutMs, 15_000));
    if (externalSignal?.aborted) { raw.destroy(); throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }
    let sock: net.Socket = raw;
    if (isHttps) {
      const tlsSock = tls.connect({ socket: raw, servername: url.hostname, rejectUnauthorized: true });
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => { tlsSock.destroy(); reject(new Error('代理通道 TLS 握手超时')); }, Math.min(timeoutMs, 12_000));
        tlsSock.once('secureConnect', () => { clearTimeout(t); resolve(); });
        tlsSock.once('error', (e) => { clearTimeout(t); reject(e); });
      });
      sock = tlsSock;
    }

    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      let buf = Buffer.alloc(0);
      let headerEnd = -1;
      let contentLength = -1;
      let chunked = false;
      let statusCode = 0;

      const cleanup = () => {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onAbort);
        sock.off('data', onData);
        sock.off('end', onEnd);
        sock.off('error', onErr);
        try { sock.destroy(); } catch { /* ignore */ }
        if (sock !== raw) { try { raw.destroy(); } catch { /* ignore */ } }
      };
      const finish = (err?: Error, result?: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(result as T);
      };
      const parseBody = (text: string) => {
        let json: { ok?: boolean; description?: string; result?: unknown } | null = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        if (!json || json.ok !== true) {
          finish(new Error(`${json?.description ?? `HTTP ${statusCode}`}`));
          return;
        }
        finish(undefined, json.result as T);
      };
      const checkComplete = () => {
        if (headerEnd < 0) return;
        const bodyStart = headerEnd + 4;
        const avail = buf.subarray(bodyStart);
        if (chunked) {
          const decoded = tryDecodeChunked(avail);
          if (decoded !== null) parseBody(decoded);
          return;
        }
        if (contentLength >= 0) {
          if (avail.length >= contentLength) parseBody(avail.subarray(0, contentLength).toString('utf8'));
        }
      };
      const onData = (c: Buffer) => {
        try {
          buf = Buffer.concat([buf, c]);
          if (buf.length > 16 * 1024 * 1024) { finish(new Error('响应体过大')); return; }
          if (headerEnd < 0) {
            const idx = buf.indexOf('\r\n\r\n');
            if (idx >= 0) {
              headerEnd = idx;
              const head = buf.subarray(0, idx).toString('utf8');
              const lines = head.split('\r\n');
              statusCode = Number((lines[0] ?? '').split(' ')[1] ?? 0);
              for (const line of lines.slice(1)) {
                const m = line.match(/^content-length\s*:\s*(\d+)/i);
                if (m) contentLength = Number(m[1]);
                if (/^transfer-encoding\s*:\s*chunked/i.test(line)) chunked = true;
              }
            }
          }
          checkComplete();
        } catch (e) {
          finish(e instanceof Error ? e : new Error(String(e)));
        }
      };
      const onEnd = () => {
        if (headerEnd >= 0 && contentLength < 0 && !chunked) parseBody(buf.subarray(headerEnd + 4).toString('utf8'));
        else finish(new Error('代理隧道在响应完成前断开'));
      };
      const onErr = (e: Error) => finish(e);
      const onAbort = () => finish(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      const timer = setTimeout(() => finish(new Error(`${method} 请求超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);

      sock.resume();
      sock.on('data', onData);
      sock.on('end', onEnd);
      sock.on('error', onErr);
      externalSignal?.addEventListener('abort', onAbort, { once: true });

      const payload = Buffer.from(JSON.stringify(bodyJson), 'utf8');
      const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;
      const pathPart = url.pathname + url.search;
      const head = [
        `POST ${pathPart} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Content-Type: application/json',
        'Accept: application/json',
        `Content-Length: ${payload.length}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      sock.write(head);
      sock.write(payload);
    });
  }

