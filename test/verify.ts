/**
 * 一键验证：自己起一个临时服务（mock 模式），跑完整链路，断言，然后关掉。
 *
 *   npm run verify
 *
 * 验证项：
 * 1. 统一入口派活 → 返回 taskId
 * 2. Router 分派 + 本地工具触发审批 → status=suspended
 * 3. 待办面板列出该任务
 * 4. 批准 → 任务完成，finalText 非空
 * 5. 重启后任务仍在（FileTaskStore 持久化）
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 拿一个真正空闲的端口，避免和机器上别的服务冲突 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const TEMP_DIR = mkdtempSync(join(tmpdir(), 'superdesk-verify-'));
const TASKS_FILE = join(TEMP_DIR, 'tasks.jsonl');
const BOTS_FILE = join(TEMP_DIR, 'bots.json');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(path: string, opts?: RequestInit): Promise<Record<string, unknown>> {
  const r = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts?.headers ?? {}) },
  });
  return (await r.json()) as Record<string, unknown>;
}

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error('服务未在 10 秒内就绪');
}

async function waitForStatus(taskId: string, want: string, timeoutMs = 8000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = await api(`/tasks/${taskId}`);
    if (rec.status === want) return rec;
    if (rec.status === 'failed') throw new Error(`任务失败：${JSON.stringify(rec)}`);
    await sleep(200);
  }
  throw new Error(`等待 status=${want} 超时`);
}

let proc: ChildProcess | undefined;

function startServer(): ChildProcess {
  const child = spawn('npx', ['tsx', 'src/main.ts'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, AGENTIA_MOCK: '1', PORT: String(PORT), SUPERDESK_TASKS: TASKS_FILE, SUPERDESK_BOTS: BOTS_FILE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => process.stdout.write(`[server] ${d}`));
  child.stderr?.on('data', (d) => process.stderr.write(`[server:err] ${d}`));
  return child;
}

async function main(): Promise<void> {
  const checks: Array<[string, boolean]> = [];
  proc = startServer();
  await waitForHealth();

  try {
    // 1. 派活
    const dispatched = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '帮我打开邮件写一封测试邮件', source: 'verify' }),
    });
    const taskId = dispatched.taskId as string;
    checks.push(['统一入口返回 taskId', typeof taskId === 'string' && taskId.startsWith('task_')]);
    checks.push(['派活被接受', dispatched.accepted === true]);

    // 2. 挂起待审批
    const suspended = await waitForStatus(taskId, 'suspended');
    const result = suspended.result as Record<string, unknown>;
    checks.push(['Router 分派后挂起', suspended.status === 'suspended']);
    checks.push(['返回待审批项', Array.isArray(result?.pendingApprovals) && (result.pendingApprovals as string[]).includes('tu_click')]);

    // 3. 待办面板
    const board = await api('/board');
    const needsAction = board.needsAction as Array<Record<string, unknown>>;
    checks.push(['待办面板列出该任务', needsAction.some((t) => t.taskId === taskId)]);

    // 4. 批准续跑
    await api(`/tasks/${taskId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ decisions: { tu_click: true }, decidedBy: 'verify' }),
    });
    const done = await waitForStatus(taskId, 'succeeded');
    const doneResult = done.result as Record<string, unknown>;
    checks.push(['批准后任务完成', done.status === 'succeeded']);
    checks.push(['有最终文本', typeof doneResult?.finalText === 'string' && doneResult.finalText.length > 0]);

    // 5. bot 定义：读名单 → 新建 → 持久化（重启后还在）→ 校验拒绝
    const beforeBots = (await api('/bots')).bots as Array<Record<string, unknown>>;
    checks.push(['GET /bots 列出 3 个内置 bot', beforeBots.length === 3 && beforeBots.every((b) => b.builtin === true)]);
    const created = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({ name: '小译', role: '翻译', brief: '把中英文材料互译，保留术语。', hue: 4 }),
    });
    const newBot = created.bot as Record<string, unknown>;
    checks.push(['POST /bots 返回新 bot', typeof newBot?.id === 'string' && newBot.name === '小译' && newBot.kind === 'text']);
    const afterCreate = (await api('/bots')).bots as Array<Record<string, unknown>>;
    checks.push(['新 bot 进了 GET /bots 名单', afterCreate.some((b) => b.id === newBot.id)]);
    const dup = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({ name: '小译', brief: '重复的名字' }),
    });
    checks.push(['同名 bot 被拒绝', typeof dup.error === 'string' && dup.error.includes('小译')]);
    const opsTry = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({ name: '小刃', brief: '想自己点鼠标', kind: 'ops' }),
    });
    checks.push(['自建 ops bot 被拒绝（需审批闸的能力不能自建）', typeof opsTry.error === 'string']);
    const health = await api('/healthz');
    checks.push(['/healthz 带上 bot 数', health.bots === 4]);

    // 6. 重启持久化（任务 + bot 定义）
    proc?.kill('SIGTERM');
    await sleep(500);
    proc = startServer();
    await waitForHealth();
    const afterRestart = await api(`/tasks/${taskId}`);
    checks.push(['重启后任务仍在', afterRestart.status === 'succeeded']);
    const botsAfterRestart = (await api('/bots')).bots as Array<Record<string, unknown>>;
    checks.push(['重启后新建的 bot 仍在', botsAfterRestart.some((b) => b.name === '小译')]);
  } finally {
    proc?.kill('SIGTERM');
    await sleep(200);
    rmSync(TEMP_DIR, { recursive: true, force: true });
  }

  console.log('\n=== 验证结果 ===');
  let failed = 0;
  for (const [name, ok] of checks) {
    console.log(`  ${ok ? '✓' : '✗'} ${name}`);
    if (!ok) failed++;
  }
  console.log(`\n${checks.length - failed}/${checks.length} 通过`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('验证失败：', err);
  proc?.kill('SIGTERM');
  process.exit(1);
});
