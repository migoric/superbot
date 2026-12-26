/**
 * 真后端契约对拍测试（针对评审指出「假后端测试桩掩盖真实 bug」的三件套之一）：
 * - 启动真实编译后的后端进程（隔离临时目录 + AGENTIA_MOCK=1，不碰用户 ~/.superdesk，也不依赖任何外部模型网关）；
 * - 用与前端完全一致的入参形态打真实 HTTP：
 *   1) 规矩撤销传 `entry.id`（`m_xxx`，而非 `rule:` 前缀的 key）→ 200 且 removedRule=true、rules.json 同步删除、重启后规矩不复活；
 *   2) `/dispatch` 的 RouteDef.validate 接线生效：`botIds` 传字符串返回 400 类型错误文案；
 *   3) `/audit` 分页字段（hasMore / nextBeforeSeq / limit / beforeSeq）真实可用，且 `count === events.length`；
 *   4) `/healthz` 暴露 protocolVersion；
 *   5) 进程内对拍 `collab-events` 空间过滤：B 空间事件不唤醒 A 空间长轮询，A 空间事件立即唤醒。
 * - 另对每个响应做协议字段存在性/类型断言（等价于客户端 `res.json()` 消费契约的最小运行时校验集）。
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { currentCollabSeq, publishCollabEvent, waitCollabEvents } from '../src/collab/collab-events.js';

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'sb-contract-real-'));
const DATA_DIR = join(TMP, 'data');
const RULES_FILE = join(DATA_DIR, 'rules.json');

const env = {
  ...process.env,
  HOME: TMP,
  PORT: String(PORT),
  SUPERDESK_HOST: '127.0.0.1',
  AGENTIA_MOCK: '1',
  API_KEY: '',
  SUPERDESK_AX_BRIDGE: '0',
  SUPERDESK_DATA_DIR: DATA_DIR,
  SUPERDESK_TASKS: join(DATA_DIR, 'tasks.jsonl'),
  SUPERDESK_AUTOMATION_SCHEDULER: '0',
};

let child: ChildProcess | null = null;
let serverLog = '';
async function startServer(): Promise<void> {
  const distMain = join(process.cwd(), 'dist', 'main.js');
  const cmd = existsSync(distMain) ? process.execPath : process.execPath;
  const args = existsSync(distMain) ? [distMain] : [join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'src/main.ts'];
  child = spawn(cmd, args, { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', (d) => { serverLog = (serverLog + String(d)).slice(-12_000); });
  child.stderr?.on('data', (d) => { serverLog = (serverLog + String(d)).slice(-12_000); });
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch { /* retry */ }
    await sleep(150);
  }
  throw new Error(`真实后端启动超时：\n${serverLog}`);
}
async function stopServer(): Promise<void> {
  if (!child) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* */ } resolve(); }, 4000);
    child!.once('exit', () => { clearTimeout(t); resolve(); });
  });
  child = null;
}
async function req(path: string, method = 'GET', body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
}

let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, `契约断言失败：${name}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

try {
  await startServer();

  // 1. /healthz 协议契约
  const hz = await req('/healthz');
  ok('/healthz 返回 ok=true 且暴露 protocolVersion 数字字段', hz.status === 200 && hz.json.ok === true && typeof hz.json.protocolVersion === 'number');

  // 2. 显式 @writer 以后…沉淀规矩 → 前端按 entry.id（m_xxx）撤销 → 同步删 rules.json → 重启不复活
  const r0 = await req('/dispatch', 'POST', { task: '以后写周报都用三句话收口', botId: 'writer' });
  ok('「以后…」派活返回 202 并带规矩归属 writer', r0.status === 202 && Boolean((r0.json.rule as { botId?: string } | undefined)?.botId === 'writer'));
  await sleep(300);

  const mem = await req('/memory');
  const entries = mem.json.entries as Array<{ id?: string; key: string; revoked?: boolean }>;
  const ruleEntry = entries.find((e) => e.key.startsWith('rule:writer:') && !e.revoked);
  ok('GET /memory 返回的规矩记忆同时有 m_xxx 实例 id 与 rule: 前缀 key', Boolean(ruleEntry && typeof ruleEntry.id === 'string' && ruleEntry.id.startsWith('m_') && ruleEntry.id !== ruleEntry.key));

  const onDiskBefore = JSON.parse(readFileSync(RULES_FILE, 'utf8')) as Record<string, Array<{ id: string }>>;
  const ruleIdSuffix = ruleEntry!.key.slice('rule:writer:'.length);
  ok('撤销前 rules.json 真实存有该条规矩（真值账本）', (onDiskBefore.writer ?? []).some((r) => r.id === ruleIdSuffix));

  // 前端真实传参：key 字段里放的是 entry.id（m_xxx）！这正是假后端测试桩漏测的场景
  const rev = await req('/memory/revoke', 'POST', { key: ruleEntry!.id });
  ok('传 m_xxx 实例 id 撤销规矩记忆返回 200 且 removedRule=true', rev.status === 200 && rev.json.ok === true && rev.json.removedRule === true);
  const onDiskAfter = JSON.parse(readFileSync(RULES_FILE, 'utf8')) as Record<string, Array<{ id: string }>>;
  ok('撤销后 rules.json 真值同步删除（不留复活种子）', !(onDiskAfter.writer ?? []).some((r) => r.id === ruleIdSuffix));

  await stopServer();
  writeFileSync(join(DATA_DIR, '.keep'), '1');
  await startServer();
  const memAfterRestart = await req('/memory');
  const ruleResurrected = (memAfterRestart.json.entries as Array<{ key: string; revoked?: boolean }>).some((e) => e.key.startsWith(`rule:writer:${ruleIdSuffix}`) && !e.revoked);
  const rulesAfterRestart = JSON.parse(readFileSync(RULES_FILE, 'utf8')) as Record<string, Array<{ id: string }>>;
  ok('服务重启后规矩既不复活进 rules.json 也不复活进画像记忆', !ruleResurrected && !(rulesAfterRestart.writer ?? []).some((r) => r.id === ruleIdSuffix));

  // 3. RouteDef.validate 真接线
  const badDispatch = await req('/dispatch', 'POST', { task: '校验测试', botIds: 'writer' });
  ok('POST /dispatch 传非数组 botIds 被 validate 前置拦截返回 400 类型提示', badDispatch.status === 400 && String(badDispatch.json.error).includes('botIds'));
  const badSteerTask = await req('/dispatch', 'POST', { task: '帮我润色一句话：今天天气不错', botId: 'writer' });
  if (badSteerTask.status === 202 && typeof badSteerTask.json.taskId === 'string') {
    const badSteer = await req(`/tasks/${badSteerTask.json.taskId}/steer`, 'POST', { text: 12345 });
    ok('POST /tasks/:id/steer 传数字 text 被 validate 拦截返回 400', badSteer.status === 400 && String(badSteer.json.error).includes('text'));
  }

  // 4. /audit 分页契约
  await req('/dispatch', 'POST', { task: '再派一单以产生更多审计记录', botId: 'research' });
  await sleep(200);
  const a1 = await req('/audit?limit=2');
  const ev1 = a1.json.events as Array<{ seq: number }>;
  ok('GET /audit?limit=2 分页大小生效且 count 与 events 长度一致', a1.status === 200 && ev1.length <= 2 && a1.json.count === ev1.length && typeof a1.json.hasMore === 'boolean');
  if (a1.json.hasMore && a1.json.nextBeforeSeq) {
    const a2 = await req(`/audit?limit=2&beforeSeq=${a1.json.nextBeforeSeq}`);
    const ev2 = a2.json.events as Array<{ seq: number }>;
    ok('GET /audit 游标 beforeSeq 翻页只返回更早的审计事件且不重复', ev2.every((e) => e.seq < Number(a1.json.nextBeforeSeq)));
  }

  await stopServer();
} finally {
  await stopServer();
  rmSync(TMP, { recursive: true, force: true });
}

// 5. 进程内 collab 事件空间过滤契约（不依赖定时器碰运气：检查 settled 状态）
{
  const baseSeq = currentCollabSeq();
  let settled = false;
  const waiting = waitCollabEvents(baseSeq, 5000, { spaceId: 'space_alpha' }).then((b) => { settled = true; return b; });
  publishCollabEvent('board', 'task_from_beta', 'space_beta');
  await sleep(50);
  ok('B 空间发布 board 事件不会唤醒 A 空间的长轮询（消除跨空间全量刷新风暴）', settled === false);
  publishCollabEvent('board', 'task_from_alpha', 'space_alpha');
  const batch = await Promise.race([waiting, sleep(1000).then(() => null)]);
  ok('A 空间自身事件立即唤醒同空间长轮询且事件列表非空', batch !== null && batch.events.some((e) => e.taskId === 'task_from_alpha'));
  publishCollabEvent('board', undefined, undefined);
}

console.log(`\n真后端契约对拍测试全部通过（${passed} 项断言）`);
