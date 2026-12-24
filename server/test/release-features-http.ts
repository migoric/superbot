/** 发布前隔离 HTTP 端到端：真实进程验证导出、无密钥备份与局域网动态 rebind 鉴权切换。 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'superbot-release-http-'));
const dataDir = join(tmp, 'data');
const exportDir = join(tmp, 'exports');

const checks: Array<[string, boolean]> = [];
const ok = (name: string, condition: boolean): void => {
  checks.push([name, condition]);
  if (!condition) console.error(`  ✗ ${name}`);
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let proc: ChildProcess | null = null;
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

async function request(path: string, options: { method?: string; body?: unknown; key?: string } = {}) {
  const response = await fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.key ? { 'x-api-key': options.key } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('json')) return { status: response.status, headers: response.headers, data: await response.json() as any, raw: null as Buffer | null };
  const raw = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, data: null as any, raw };
}

async function waitReady(): Promise<void> {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) return;
    } catch { /* wait for listen/rebind */ }
    await sleep(200);
  }
  throw new Error('隔离服务未在预期时间内就绪');
}

try {
  const env = { ...process.env };
  delete env.API_KEY;
  delete env.SUPERDESK_ROUTER_CONFIG;
  env.PORT = String(port);
  env.SUPERDESK_HOST = '127.0.0.1';
  env.SUPERDESK_DATA_DIR = dataDir;
  env.SUPERDESK_EXPORT_DIR = exportDir;
  env.AGENTIA_MOCK = '1';
  proc = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout?.on('data', (d) => { log += String(d); });
  proc.stderr?.on('data', (d) => { log += String(d); });
  try {
    await waitReady();
  } catch (e) {
    throw new Error(`${(e as Error).message}\n${log}`);
  }

  // 1. 导出与备份真实 HTTP 闭环
  const dispatched = await request('/dispatch', { method: 'POST', body: { task: '写一句关于春天的短句' } });
  if (dispatched.status !== 202 || !dispatched.data?.taskId) console.error('  dispatch debug:', dispatched.status, JSON.stringify(dispatched.data));
  ok('初始回环模式无 API Key 可派活', dispatched.status === 202 && Boolean(dispatched.data?.taskId));
  const taskId: string = dispatched.data.taskId;
  let finalText = '';
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    const task = await request(`/tasks/${taskId}`);
    if (['succeeded', 'failed', 'cancelled'].includes(task.data?.status)) {
      finalText = String(task.data.result?.finalText ?? task.data.deliberation?.finalText ?? '');
      break;
    }
  }
  ok('MOCK 任务已完成', Boolean(finalText));

  const savedExport = await request(`/tasks/${taskId}/export`, { method: 'POST' });
  ok('POST 导出写入服务端 Markdown 文件', savedExport.status === 200 && existsSync(savedExport.data.path));
  ok('导出文件权限为 0600 且包含完整结果', (statSync(savedExport.data.path).mode & 0o777) === 0o600 && readFileSync(savedExport.data.path, 'utf8').includes(finalText));

  const downloadExport = await request(`/tasks/${taskId}/export`);
  ok('GET 导出直接返回 Markdown 附件', downloadExport.status === 200
    && String(downloadExport.headers.get('content-disposition')).includes('attachment')
    && String(downloadExport.headers.get('content-type')).includes('text/markdown')
    && Boolean(downloadExport.raw?.toString('utf8').includes(finalText)));

  const routerSaved = await request('/settings/router', {
    method: 'PATCH',
    body: { apiKey: 'sk-backup-must-exclude-9999', baseUrl: 'http://127.0.0.1:9', model: 'secret-model', test: false },
  });
  ok('已写入含密钥的主模型配置用于备份排除验证', routerSaved.status === 200);
  writeFileSync(join(dataDir, '.env'), 'DOTENV_SECRET=dotenv-should-never-ship-123\n', { mode: 0o600 });

  const savedBackup = await request('/backup', { method: 'POST' });
  ok('POST /backup 生成 gzip 备份文件', savedBackup.status === 200 && existsSync(savedBackup.data.path));
  const downloadBackup = await request('/backup');
  ok('GET /backup 返回 application/gzip 附件', downloadBackup.status === 200 && downloadBackup.headers.get('content-type') === 'application/gzip');
  for (let i = 0; i < 30 && !existsSync(join(dataDir, 'tasks.jsonl')); i++) await sleep(100);
  const tarBuf = gunzipSync(downloadBackup.raw!);
  const entryNames: string[] = [];
  for (let offset = 0; offset + 512 <= tarBuf.length;) {
    const name = tarBuf.subarray(offset, offset + 100).toString('utf8').replace(/\0.*$/, '');
    if (!name) break;
    entryNames.push(name);
    const size = parseInt(tarBuf.subarray(offset + 124, offset + 136).toString('utf8').replace(/\0.*$/, '').trim() || '0', 8);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  const tarText = tarBuf.toString('utf8');
  ok('备份包含清单但不包含 router-config.json、.env 或其密钥内容',
    entryNames.includes('backup-manifest.json')
    && entryNames.includes('tasks.jsonl')
    && !entryNames.includes('router-config.json')
    && !entryNames.includes('.env')
    && !tarText.includes('sk-backup-must-exclude-9999')
    && !tarText.includes('dotenv-should-never-ship-123'));

  // 2. 局域网动态切换端到端（真实 rebind 到 0.0.0.0 再切回 127.0.0.1）
  const enabled = await request('/settings/remote-access', { method: 'POST', body: { enabled: true } });
  ok('本机回环可开启局域网配对并拿到一次性完整密钥', enabled.status === 200 && String(enabled.data?.apiKey).startsWith('sbp_'));
  const lanKey = enabled.data.apiKey as string;
  await sleep(600);
  await waitReady();

  const noKeyAfterEnable = await request('/settings/router');
  const withKeyAfterEnable = await request('/settings/router', { key: lanKey });
  ok('切到 0.0.0.0 后无密钥请求返回 401、持配对密钥返回 200', noKeyAfterEnable.status === 401 && withKeyAfterEnable.status === 200);
  const getRemote = await request('/settings/remote-access', { key: lanKey });
  ok('开启后 GET 只回尾号不回完整 token', getRemote.status === 200 && getRemote.data.remoteAccess.preview === `••••${lanKey.slice(-4)}` && !JSON.stringify(getRemote.data).includes(lanKey));

  // 从真实局域网网卡地址访问（非 127.0.0.1 源），即使持有效 API Key 也不能改配对开关
  const lanUrl = (getRemote.data.remoteAccess.urls as string[]).find((u) => !u.includes('127.0.0.1'));
  if (lanUrl) {
    try {
      const remoteMutate = await fetch(`${lanUrl}/settings/remote-access`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': lanKey },
        body: JSON.stringify({ enabled: false }),
      });
      ok('非回环来源持有效密钥改配对开关仍返回 403', remoteMutate.status === 403);
    } catch {
      ok('非回环来源持有效密钥改配对开关仍返回 403', false);
    }
  } else {
    ok('非回环来源检查（本机无可用局域网网卡，跳过）', true);
  }

  const disabled = await request('/settings/remote-access', { method: 'POST', key: lanKey, body: { enabled: false } });
  ok('开启状态下修改开关仍只能由本机回环发起并成功', disabled.status === 200 && disabled.data.remoteAccess.listeningHost === '127.0.0.1');
  await sleep(600);
  await waitReady();
  const noKeyAfterDisable = await request('/settings/router');
  ok('关闭局域网配对后恢复回环无密钥访问', noKeyAfterDisable.status === 200);
} finally {
  if (proc && !proc.killed) proc.kill('SIGTERM');
  await sleep(400);
  rmSync(tmp, { recursive: true, force: true });
}

for (const [name, condition] of checks) if (condition) console.log(`✓ ${name}`);
const failed = checks.filter(([, condition]) => !condition);
if (failed.length) {
  console.error(`\n${failed.length}/${checks.length} 项失败`);
  process.exit(1);
}
console.log(`\n${checks.length}/${checks.length} 项发布特性 HTTP 端到端用例通过`);
