/**
 * 对照 Mira 深评后的修复专项回归：
 *   npx tsx test/completeness-fixes.ts
 * 全部使用临时目录与随机空闲端口，绝不碰项目 .superdesk/。
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { authorizeRequest, canMutateTrust, isLoopbackAddress } from '../src/auth.js';
import {
  addAutomation,
  nextOccurrence,
  normalizeSchedule,
  parseAutomation,
  recordAutomationRun,
  settleAutomationRun,
  skipMissedAutomation,
  updateAutomation,
  resetAutomationCache,
} from '../src/automations/automations.js';
import { ResearchTools } from '../src/workers/research-tools.js';
import { liveStepsFor, startLiveStep, finishLiveStep, bindRunToken, childSignalForRun, abortChildrenForToken } from '../src/tasks/live.js';
import { buildContextText } from '../src/tasks/context.js';

function fakeReq(remoteAddress: string, apiKeyHeader?: string): IncomingMessage {
  return {
    socket: { remoteAddress },
    headers: apiKeyHeader ? { 'x-api-key': apiKeyHeader } : {},
  } as unknown as IncomingMessage;
}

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

// ---------- 1. 鉴权纯函数 ----------
{
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.50'), false);
  assert.equal(authorizeRequest(fakeReq('127.0.0.1'), undefined).ok, true);
  const denied = authorizeRequest(fakeReq('192.168.1.50'), undefined);
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.status, 403);
  const withKey = authorizeRequest(fakeReq('192.168.1.50', 'secret'), 'secret');
  assert.equal(withKey.ok, true);
  assert.equal(authorizeRequest(fakeReq('127.0.0.1', 'wrong'), 'secret').ok, false);
  assert.equal(canMutateTrust(fakeReq('192.168.1.50'), undefined), false);
  console.log('✓ 鉴权纯函数：未设 API_KEY 拒绝非回环、放权接口保护');
}

// ---------- 2. 自动化治理纯函数（隔离临时目录通过子进程 HTTP 另测，这里用进程内 env） ----------
const T0 = new Date('2026-12-23T10:00:00').getTime();
{
  assert.equal(nextOccurrence({ freq: 'interval', hour: 0, minute: 0, intervalMinutes: 30 }, T0), T0 + 30 * 60_000);
  assert.throws(() => normalizeSchedule({ freq: 'interval', intervalMinutes: 0 }));
  const ivAuto = parseAutomation('每 30 分钟提醒我喝水');
  assert.ok(ivAuto && ivAuto.schedule.freq === 'interval' && ivAuto.human === '每 30 分钟');

  // 在临时目录下跑 CRUD（清模块缓存前 FILE 常量已按模块加载时 env 固定，因此用独立子进程测文件持久化部分）
}

// ---------- 3. live 实时步骤与取消信号 ----------
{
  const token = 'tok_test_1';
  bindRunToken('task_live_1', token);
  const id = startLiveStep(token, 'read_file', '读取 package.json', 'package.json')!;
  assert.equal(liveStepsFor('task_live_1').length, 1);
  assert.equal(liveStepsFor('task_live_1')[0].status, 'running');
  finishLiveStep(token, id, true);
  assert.equal(liveStepsFor('task_live_1')[0].status, 'done');

  const child = childSignalForRun(token)!;
  assert.equal(child.aborted, false);
  abortChildrenForToken(token);
  assert.equal(child.aborted, true);
  console.log('✓ 实时步骤记录与取消信号传导');
}

// ---------- 4. 上下文预算与失败记录过滤 ----------
{
  const recs = [
    { taskId: 'a', createdAt: 1, status: 'succeeded', spec: { messages: [{ content: '第一问' }] }, result: { finalText: '第一次答案' } },
    { taskId: 'b', createdAt: 2, status: 'failed', spec: { messages: [{ content: '失败问' }] }, result: { finalText: '失败残文' } },
  ];
  const ctx = buildContextText(recs, 'a')!;
  assert.ok(ctx.includes('第一次答案'));
  assert.ok(!ctx.includes('失败残文'), '失败任务的残文不应作为已交付上下文续接');
}

// ---------- 5. 只读工具安全护栏 ----------
{
  const rt = new ResearchTools();
  const d = mkdtempSync(join(tmpdir(), 'sb-rt-'));
  const secretFile = join(d, 'notes.md');
  writeFileSync(secretFile, '暗号：蓝鲸鱼在跳舞\n第二行', 'utf8');
  writeFileSync(join(d, '.env'), 'API_KEY=super_secret_value', 'utf8');
  const readOk = await rt.read_text_file({ path: secretFile });
  assert.ok(readOk.includes('蓝鲸鱼在跳舞'));
  await assert.rejects(() => rt.read_text_file({ path: join(d, '.env') }), /凭据安全/);
  await assert.rejects(() => rt.read_text_file({ path: '/etc/passwd' }), /凭据安全/);
  const ls = await rt.list_directory({ path: d });
  assert.ok(ls.includes('notes.md'));
  const gitNon = await rt.git_changes({ cwd: d, days: 1 });
  assert.ok(gitNon.includes('不是一个 git 仓库'));
  await assert.rejects(() => rt.fetch_webpage({ url: 'http://127.0.0.1:8788/dispatch' }), /安全限制/);
  await assert.rejects(() => rt.fetch_webpage({ url: 'http://localhost:8788/' }), /安全限制/);
  rmSync(d, { recursive: true, force: true });
  console.log('✓ 只读工具护栏：正常读取可用，.env/passwd/SSRF 被拦截');
}

// ---------- 6. HTTP 集成：mock 服务（meta/search/cancel/automation CRUD）+ 非 mock 妙手拦截 ----------
async function runHttpServer(mockMode: boolean, extraEnv: Record<string, string> = {}) {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), 'sb-cf-'));
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    SUPERDESK_HOST: '127.0.0.1',
    AGENTIA_MOCK: mockMode ? '1' : '0',
    SUPERDESK_TASKS: join(dir, 'tasks.jsonl'),
    SUPERDESK_BOTS: join(dir, 'bots.json'),
    SUPERDESK_RULES: join(dir, 'rules.json'),
    SUPERDESK_AUTOMATIONS: join(dir, 'automations.json'),
    SUPERDESK_AUDIT: join(dir, 'audit.jsonl'),
    SUPERDESK_MEMORY: join(dir, 'memory.json'),
    API_KEY: '',
    ...extraEnv,
  };
  const child: ChildProcess = spawn('npx', ['tsx', 'src/main.ts'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) return { base, dir, child, port };
    } catch { /* retry */ }
    await sleep(200);
  }
  child.kill('SIGKILL');
  throw new Error('临时服务未启动');
}
async function stopChild(c: ChildProcess) {
  c.kill('SIGTERM');
  await new Promise<void>((r) => {
    const t = setTimeout(() => { c.kill('SIGKILL'); r(); }, 3000);
    c.once('exit', () => { clearTimeout(t); r(); });
  });
}
async function call(base: string, path: string, method = 'GET', body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
}

{
  const s = await runHttpServer(true);
  try {
    // 取消 suspended 任务 → cancelled；取消已终态幂等；不存在 404
    const d = await call(s.base, '/dispatch', 'POST', { task: '帮我在电脑上点开邮件并设置唯一标记' });
    const tid = String(d.body.taskId);
    for (let i = 0; i < 40; i++) {
      const p = await call(s.base, `/tasks/${tid}`);
      if (p.body.status === 'suspended') break;
      await sleep(100);
    }
    const c1 = await call(s.base, `/tasks/${tid}/cancel`, 'POST');
    assert.equal(c1.status, 200);
    assert.equal(c1.body.status, 'cancelled');
    const c2 = await call(s.base, `/tasks/${tid}/cancel`, 'POST');
    assert.equal(c2.status, 200);
    assert.equal(c2.body.alreadyFinished, true);
    assert.equal((await call(s.base, `/tasks/no_such/cancel`, 'POST')).status, 404);
    console.log('✓ POST /tasks/:id/cancel：挂起任务真取消为 cancelled，重复取消幂等');

    // 派发一条翻译任务并等完成，用 finalText 内容做全文搜索
    const tr = await call(s.base, '/dispatch', 'POST', { task: '把“风清扬”翻译成英文' });
    const trId = String(tr.body.taskId);
    let detail: Record<string, any> = {};
    for (let i = 0; i < 50; i++) {
      detail = (await call(s.base, `/tasks/${trId}`)).body;
      if (detail.status === 'succeeded') break;
      await sleep(120);
    }
    const finalText = String(detail.result?.finalText ?? '');
    assert.ok(finalText.length > 0);

    // 置顶 + 重命名 + 归档
    const meta1 = await call(s.base, `/tasks/${trId}/meta`, 'POST', { pinned: true, title: '自定义翻译标题' });
    assert.equal(meta1.body.meta.customTitle, '自定义翻译标题');
    const boardPin = await call(s.base, '/board?limit=10');
    assert.equal(boardPin.body.recent[0].taskId, trId, '置顶任务排最前');

    await call(s.base, `/tasks/${trId}/meta`, 'POST', { archived: true });
    const boardDefault = await call(s.base, '/board?limit=10');
    assert.ok(!boardDefault.body.recent.some((r: any) => r.taskId === trId), '归档后默认列表不再显示');
    const boardArch = await call(s.base, '/board?archived=1');
    assert.ok(boardArch.body.recent.some((r: any) => r.taskId === trId && r.customTitle === '自定义翻译标题'));
    await call(s.base, `/tasks/${trId}/meta`, 'POST', { archived: false });

    // 全文搜索：匹配 finalText 中的词，也匹配自定义标题
    const tokenWord = finalText.replace(/\s+/g, '').slice(0, 4);
    const qRes = await call(s.base, `/board?q=${encodeURIComponent(tokenWord)}`);
    if (tokenWord) assert.ok(qRes.body.recent.some((r: any) => r.taskId === trId), '按 finalText 内容能全文搜到');
    const qCustom = await call(s.base, `/board?q=${encodeURIComponent('自定义翻译标题')}`);
    assert.equal(qCustom.body.recent.length, 1);
    console.log('✓ 任务置顶/重命名/归档与后端全文搜索');

    // 结构化自动化：interval / once / PATCH / 运行历史 / 连续失败暂停与错过跳过（进程内模块级在子进程里无法注入 FILE，走 HTTP 测 CRUD）
    const aIv = await call(s.base, '/automations', 'POST', {
      title: '汇总测试仓库改动',
      botId: 'research',
      schedule: { freq: 'interval', intervalMinutes: 45 },
    });
    assert.equal(aIv.status, 201);
    assert.equal(aIv.body.automation.human, '每 45 分钟');
    const aId = String(aIv.body.automation.id);
    const aPatch = await call(s.base, `/automations/${aId}`, 'PATCH', { title: '改后的自动化标题', enabled: false });
    assert.equal(aPatch.body.automation.title, '改后的自动化标题');
    assert.equal(aPatch.body.automation.enabled, false);

    // 立即运行两次（第二次模拟 run 历史累积），runs 数组最新在前
    await call(s.base, `/automations/${aId}/run`, 'POST');
    await call(s.base, `/automations/${aId}/run`, 'POST');
    const aList = (await call(s.base, '/automations')).body.automations as Array<Record<string, any>>;
    const found = aList.find((a) => a.id === aId)!;
    assert.equal(found.runs.length, 2, '运行历史记录最近多次而不是只存最后一次');
    assert.equal(found.runs[0].trigger, 'manual');
    console.log('✓ 自动化结构化新建/PATCH 编辑/interval 频率/运行历史');
  } finally {
    await stopChild(s.child);
    rmSync(s.dir, { recursive: true, force: true });
  }

  // 非 mock 且显式关闭桥（SUPERDESK_AX_BRIDGE=0）：妙手点名 409 拦截（不发任何模型请求），监听地址绑定 127.0.0.1
  const s2 = await runHttpServer(false, { SUPERDESK_AX_BRIDGE: '0' });
  try {
    const r = await call(s2.base, '/dispatch', 'POST', { botId: 'ops', task: '帮我点开设置' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'OPS_BRIDGE_UNAVAILABLE');
    const lsof = (await import('node:child_process')).spawnSync('lsof', ['-nP', `-iTCP:${s2.port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
    if (!lsof.error && lsof.status === 0) {
      const netOut = String(lsof.stdout ?? '');
      assert.ok(netOut.includes('127.0.0.1:') || netOut.includes('localhost:'), `必须只监听回环：${netOut}`);
    }
    console.log('✓ 非 mock 且桥关闭时妙手保护性拒绝，端口仅绑定 127.0.0.1');
  } finally {
    await stopChild(s2.child);
    rmSync(s2.dir, { recursive: true, force: true });
  }
}

// ---------- 7. 自动化治理纯状态推进（独立子进程指定临时 SUPERDESK_AUTOMATIONS） ----------
{
  const dir = mkdtempSync(join(tmpdir(), 'sb-automod-'));
  const code = `
    import assert from 'node:assert/strict';
    import { addAutomation, updateAutomation, recordAutomationRun, settleAutomationRun, skipMissedAutomation, findAutomation } from ${JSON.stringify(join(process.cwd(), 'src/automations/automations.ts'))};
    const now = Date.now();
    const a = addAutomation({ title: '测试连续失败治理', schedule: { freq: 'interval', intervalMinutes: 5 }, now });
    // 连续 3 次失败自动暂停
    for (let n = 1; n <= 3; n++) {
      recordAutomationRun(a.id, 't_fail_' + n, true, now + n * 1000, 'auto');
      settleAutomationRun(a.id, 't_fail_' + n, 'failed');
    }
    const after3 = findAutomation(a.id)!;
    assert.equal(after3.consecutiveFailures, 3);
    assert.equal(after3.enabled, false, '连续 3 次失败必须自动暂停');
    assert.equal(after3.needsAttention, true);
    // 手动重新启用后成功一次清零
    updateAutomation(a.id, { enabled: true });
    recordAutomationRun(a.id, 't_ok', false, now + 5000, 'manual');
    settleAutomationRun(a.id, 't_ok', 'succeeded');
    assert.equal(findAutomation(a.id)!.consecutiveFailures, 0);
    assert.equal(findAutomation(a.id)!.needsAttention, false);
    // 单次任务到点跑完自动停用；错过则跳过不补跑
    const once = addAutomation({ title: '单次提醒喝水', schedule: { freq: 'once', runAt: now + 60000, hour: 0, minute: 0 }, now });
    const dueTime = now + 61000;
    recordAutomationRun(once.id, 't_once', true, dueTime, 'auto');
    assert.equal(findAutomation(once.id)!.enabled, false, '单次任务跑完自动停用');
    const miss = addAutomation({ title: '每天九点汇总', schedule: { freq: 'daily', hour: 9, minute: 0 }, now });
    const beforeNext = findAutomation(miss.id)!.nextRunAt;
    skipMissedAutomation(miss.id, beforeNext + 3600_000);
    assert.ok(findAutomation(miss.id)!.nextRunAt > beforeNext + 3600_000, '跳过补跑后 nextRunAt 必须推到未来');
    assert.equal(findAutomation(miss.id)!.runs.length, 0, '跳过的补跑不产生运行记录');
    console.log('✓ 自动化连续 3 败暂停 / 成功清零恢复 / 单次跑完停用 / 错过不补跑');
  `;
  const r = (await import('node:child_process')).spawnSync(process.execPath, ['--import', 'tsx', '-e', code], {
    env: { ...process.env, SUPERDESK_AUTOMATIONS: join(dir, 'automations.json') },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  process.stdout.write(r.stdout);
  rmSync(dir, { recursive: true, force: true });
}

console.log('\n全部新修复专项测试通过。');
