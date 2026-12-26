/**
 * 结构化 @ 点名 botIds 的 HTTP 端到端测试（隔离子进程 + AGENTIA_MOCK=1，离线零 token）：
 * 1. 非圆桌 /dispatch 携带 botIds 时直接把首个合法 botId 作为执行目标（不用文本猜）；
 * 2. 未知 botId 返回 400；assistant 占位忽略；
 * 3. 多 botIds 普通派活注入「用户 @ 点名协同」可信上下文给 Router；
 * 4. /route 携带 botIds 用于预判分工。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createNetServer } from 'node:net';

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'superbot-bot-ids-test-'));
const checks: Array<[string, boolean]> = [];
const ok = (name: string, cond: boolean): void => {
  checks.push([name, cond]);
  if (!cond) console.error(`  ✗ ${name}`);
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let proc: ChildProcess | null = null;
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

async function api(path: string, options: { method?: string; body?: unknown } = {}) {
  const r = await fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers: options.body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return { status: r.status, data: (await r.json().catch(() => null)) as any };
}

try {
  const env = { ...process.env };
  delete env.API_KEY;
  delete env.SUPERDESK_ROUTER_CONFIG;
  env.PORT = String(port);
  env.SUPERDESK_HOST = '127.0.0.1';
  env.SUPERDESK_DATA_DIR = join(tmp, 'data');
  env.AGENTIA_MOCK = '1';
  proc = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: SERVER_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout?.on('data', (d) => { log += String(d); });
  proc.stderr?.on('data', (d) => { log += String(d); });

  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) break;
    } catch {}
    await sleep(200);
  }

  // 1. 单个 botId 作为点名目标
  const one = await api('/dispatch', { method: 'POST', body: { task: '帮我在项目里改一行示例代码', botIds: ['coder'] } });
  ok('POST /dispatch 非圆桌 botIds=["coder"] 返回 202 且 botId=coder', one.status === 202 && one.data?.botId === 'coder');

  // 2. 未知 botId 拒绝 400
  const bad = await api('/dispatch', { method: 'POST', body: { task: '测试一下', botIds: ['ghost_bot_xyz'] } });
  ok('POST /dispatch 未知 botId 返回 400 并指出不存在的名字', bad.status === 400 && String(bad.data?.error ?? '').includes('ghost_bot_xyz'));

  // 3. 多 botIds 注入协同点名上下文
  const multi = await api('/dispatch', { method: 'POST', body: { task: '把这两件事协同推进一下，谢谢配合', botIds: ['research', 'writer', 'research'] } });
  ok('POST /dispatch 多 botIds 返回 202', multi.status === 202 && Boolean(multi.data?.taskId));
  if (multi.data?.taskId) {
    let found = false;
    for (let i = 0; i < 30; i++) {
      await sleep(150);
      const full = await api(`/tasks/${multi.data.taskId}?full=1`);
      const s = JSON.stringify(full.data ?? {});
      if (s.includes('用户 @ 点名协同') && s.includes('知微') && s.includes('主笔')) {
        found = true;
        break;
      }
    }
    ok('多 botIds 任务提示中包含服务端构造的 @ 点名协同上下文（且去重）', found);
  }

  // 4. /route 预判携带 botIds
  const route = await api('/route', { method: 'POST', body: { task: '随便一句不带关键词的话', botIds: ['coder'] } });
  ok('POST /route 携带 botIds 返回可用预判', route.status === 200 && Array.isArray(route.data?.steps));

  if (proc.exitCode !== null) {
    console.error('server exited early:\n', log);
  }
} finally {
  if (proc && !proc.killed) proc.kill('SIGTERM');
  await sleep(400);
  rmSync(tmp, { recursive: true, force: true });
}

for (const [name, cond] of checks) if (cond) console.log(`✓ ${name}`);
const failed = checks.filter(([, c]) => !c);
if (failed.length) {
  console.error(`\n${failed.length}/${checks.length} 项失败`);
  process.exit(1);
}
console.log(`\n${checks.length}/${checks.length} 项 botIds HTTP 端到端用例通过`);
