/**
 * 私有 HTTP API 跨源 CSRF / DNS rebinding 防护与路由单次解码回归测试。
 * 包含单元矩阵（无需端口）+ 真实子进程后端（无 API_KEY 默认回环配置下实测攻击载荷被拦截）。
 */
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { checkPrivateApiRequest } from '../src/http/origin-guard.js';
import { createRouter } from '../src/http/router.js';

let passed = 0;
function ok(name: string, cond: boolean, detail = ''): void {
  assert.ok(cond, `断言失败：${name}${detail ? ` — ${detail}` : ''}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

function fakeReq(opts: { method?: string; host?: string; origin?: string; fetchSite?: string; contentType?: string }): IncomingMessage {
  const headers: Record<string, string> = {};
  if (opts.host !== undefined) headers.host = opts.host;
  if (opts.origin !== undefined) headers.origin = opts.origin;
  if (opts.fetchSite !== undefined) headers['sec-fetch-site'] = opts.fetchSite;
  if (opts.contentType !== undefined) headers['content-type'] = opts.contentType;
  return { method: opts.method ?? 'POST', headers } as unknown as IncomingMessage;
}

// ---- 1. 单元矩阵 ----
{
  ok('伪造 Host（evil.example）拒绝 403', (checkPrivateApiRequest(fakeReq({ host: 'evil.example:8788' })) as { status?: number }).status === 403);
  ok('evil Origin + text/plain POST 拒绝', !checkPrivateApiRequest(fakeReq({ host: '127.0.0.1:8788', origin: 'http://evil.example', contentType: 'text/plain' })).ok);
  ok('Sec-Fetch-Site: cross-site 一律拒绝 403', (checkPrivateApiRequest(fakeReq({ host: '127.0.0.1:8788', fetchSite: 'cross-site', contentType: 'application/json' })) as { status?: number }).status === 403);
  ok('Origin: null 拒绝', !checkPrivateApiRequest(fakeReq({ host: '127.0.0.1:8788', origin: 'null', contentType: 'application/json' })).ok);
  ok('无 Origin 但 Content-Type: text/plain 拒绝 415', (checkPrivateApiRequest(fakeReq({ host: '127.0.0.1:8788', contentType: 'text/plain' })) as { status?: number }).status === 415);
  ok('表单 content-type 拒绝 415', (checkPrivateApiRequest(fakeReq({ host: '127.0.0.1:8788', contentType: 'application/x-www-form-urlencoded' })) as { status?: number }).status === 415);
  ok('正常本机回环无 Origin JSON POST 放行', checkPrivateApiRequest(fakeReq({ host: '127.0.0.1:8788', contentType: 'application/json; charset=utf-8' })).ok);
  ok('localhost Host + 同源 Origin 放行', checkPrivateApiRequest(fakeReq({ host: 'localhost:8788', origin: 'http://localhost:8788', contentType: 'application/json' })).ok);
  ok('自定义桌面壳 scheme Origin（nsh://...）放行', checkPrivateApiRequest(fakeReq({ host: '127.0.0.1:8788', origin: 'nsh://app', contentType: 'application/json' })).ok);
  ok('本机主机名 .local 与 Host 端口组合放行', checkPrivateApiRequest(fakeReq({ host: `${process.env.HOSTNAME || 'localhost'}:8788`, contentType: 'application/json' })).ok);

  const prevExtra = process.env.SUPERDESK_ALLOWED_HOSTS;
  try {
    process.env.SUPERDESK_ALLOWED_HOSTS = 'tunnel.example.com';
    ok('显式 SUPERDESK_ALLOWED_HOSTS 自定义反代域名放行', checkPrivateApiRequest(fakeReq({ host: 'tunnel.example.com', origin: 'https://tunnel.example.com', contentType: 'application/json' })).ok);
  } finally {
    if (prevExtra === undefined) delete process.env.SUPERDESK_ALLOWED_HOSTS;
    else process.env.SUPERDESK_ALLOWED_HOSTS = prevExtra;
  }
}

// ---- 2. 路由参数只解码一次 + 畸形 URI 返回 400 状态码语义 ----
{
  let captured = '';
  const r = createRouter([{
    method: 'GET',
    pattern: '/items/:id',
    handler: (_req, res, ctx) => {
      captured = ctx.params.id!;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: captured }));
    },
  }]);
  const fakeRes = (): { res: ServerResponse; status: () => number } => {
    let status = 0;
    return {
      res: { writeHead(s: number) { status = s; }, end() {} } as unknown as ServerResponse,
      status: () => status,
    };
  };
  const doubleEncoded = fakeRes();
  const handled = await r.dispatch(fakeReq({ method: 'GET' }), doubleEncoded.res, { url: new URL('http://127.0.0.1/items/a%252Fb'), pathname: '/items/a%252Fb', params: {} });
  ok('双重编码参数只解码一次（a%252Fb -> a%2Fb，不二次变成 a/b）', handled && doubleEncoded.status() === 200 && captured === 'a%2Fb', `实际 ${captured}`);

  let errStatus = 0;
  try {
    await r.dispatch(fakeReq({ method: 'GET' }), fakeRes().res, { url: new URL('http://127.0.0.1/items/%E0%A4%A'), pathname: '/items/%E0%A4%A', params: {} });
  } catch (e) {
    errStatus = Number((e as { status?: number }).status ?? 0);
  }
  ok('畸形 URI 编码抛出带 status=400 的错误（不再裸 500）', errStatus === 400, `实际 status=${errStatus}`);
}

// ---- 3. 真实子进程后端：默认无 API_KEY 回环配置下的端到端攻击链 ----
/** 用 node:http 发送原始 Host 头（undici fetch 会忽略/覆盖自定义 host 头） */
function rawHttp(port: number, opts: { method?: string; path: string; host: string; origin?: string; contentType?: string; body?: string }): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      method: opts.method ?? 'GET',
      path: opts.path,
      headers: {
        Host: opts.host,
        ...(opts.origin ? { Origin: opts.origin } : {}),
        ...(opts.contentType ? { 'Content-Type': opts.contentType } : {}),
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(p));
    });
  });
}

const tmp = mkdtempSync(join(tmpdir(), 'sb-origin-http-'));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const env: Record<string, string | undefined> = { ...process.env };
delete env.API_KEY;
Object.assign(env, {
  PORT: String(port),
  SUPERDESK_HOST: '127.0.0.1',
  SUPERDESK_TASKS: join(tmp, 'tasks.jsonl'),
  SUPERDESK_DATA_DIR: join(tmp, 'data'),
  SUPERDESK_REMOTE_CONFIG: join(tmp, 'remote-access.json'),
  SUPERDESK_TRUST: join(tmp, 'trust-policy.json'),
  AGENTIA_MOCK: '1',
});

const proc = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { env, cwd: process.cwd(), detached: true, stdio: 'ignore' });
try {
  let up = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) { up = true; break; }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  ok('隔离测试后端启动就绪（默认无 API_KEY 回环模式）', up);
  const preBoard = await fetch(`${base}/board?limit=1`);
  ok('确认默认无密钥配置下回环直连确实可访问（验证测试前提成立）', preBoard.status === 200);

  // A. 浏览器简单跨源 POST 开启放权
  const trustBefore = await (await fetch(`${base}/gateway/policy`)).json();
  const csrf1 = await fetch(`${base}/gateway/trust`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ tool: 'screen_click', enabled: true, ttlMinutes: 15 }),
  });
  ok('跨源 text/plain 开启 screen_click 免批被拦截（403）', csrf1.status === 403, `实际 ${csrf1.status}`);

  // B. 老浏览器无 Sec-Fetch-Site 但带 Origin + text/plain
  const csrf2 = await fetch(`${base}/gateway/trust`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', origin: 'http://evil.example' },
    body: JSON.stringify({ tool: 'screen_click', enabled: true }),
  });
  ok('无 Sec-Fetch-Site 的 evil Origin + text/plain 也被拦截', csrf2.status === 403 || csrf2.status === 415, `实际 ${csrf2.status}`);

  // C. 无 Origin 但 text/plain 表单型简单请求仍被 415 挡住
  const csrf3 = await fetch(`${base}/gateway/trust`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'tool=screen_click&enabled=true',
  });
  ok('无 Origin 的表单 MIME POST 也被 415 拦截（纵深防御）', csrf3.status === 415, `实际 ${csrf3.status}`);

  // D. 放权未被以上攻击改变
  const trustAfter = await (await fetch(`${base}/gateway/policy`)).json();
  ok('攻击后放权策略与初始完全一致（零副作用落盘）', JSON.stringify(trustBefore) === JSON.stringify(trustAfter));

  // E. DNS rebinding：原始 Host 头为攻击者域名读取 /board 与改 router baseUrl 均被拦截
  const rebRead = await rawHttp(port, { path: '/board?limit=1', host: `evil.example:${port}` });
  ok('DNS rebinding 伪造原始 Host 读取私有 /board 返回 403', rebRead.status === 403, `实际 ${rebRead.status}`);

  const rebWrite = await rawHttp(port, {
    method: 'PATCH',
    path: '/settings/router',
    host: `evil.example:${port}`,
    origin: `http://evil.example:${port}`,
    contentType: 'application/json',
    body: JSON.stringify({ baseUrl: 'http://evil.example/steal', model: 'kimi-k2.5' }),
  });
  ok('DNS rebinding 同源伪装 PATCH 改模型 baseUrl 返回 403', rebWrite.status === 403, `实际 ${rebWrite.status}`);

  // F. 仅 isLoopbackRequest 守卫的配对开关在 rebinding 下也无法关闭局域网配对
  const toggleRemote = await rawHttp(port, {
    method: 'POST',
    path: '/settings/remote-access',
    host: `evil.example:${port}`,
    origin: `http://evil.example:${port}`,
    contentType: 'application/json',
    body: JSON.stringify({ enabled: false }),
  });
  ok('rebinding 伪造原始 Host 关闭局域网配对被 403 拦截', toggleRemote.status === 403, `实际 ${toggleRemote.status}`);

  // G. 畸形 URI 在真实 HTTP 服务上返回 400 而非 500
  const badUri = await fetch(`${base}/tasks/%E0%A4%A/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  ok('真实后端畸形路径编码返回 400（非 500）', badUri.status === 400, `实际 ${badUri.status}`);

  // H. 正常本机客户端写入仍正常
  const legit = await fetch(`${base}/gateway/trust`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'screen_click', enabled: true, ttlMinutes: 2 }),
  });
  ok('本机合法 JSON 写请求正常工作（不误伤桌面/手机客户端）', legit.status === 200, `实际 ${legit.status}`);
  await fetch(`${base}/gateway/trust`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'screen_click', enabled: false }) });
} finally {
  try { process.kill(-proc.pid, 'SIGKILL'); } catch { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} 项 HTTP 跨源/Host 防护与路由解码用例全部通过`);
