/**
 * 按工具逐项显式放权（信任梯度）回归测试：
 *   npx tsx test/trust-policy.ts
 *
 * 覆盖：
 *  - 默认空集：未开启时任务挂起后一直等人批，绝不偷偷放行；
 *  - 目录与校验：只支持三类 L2 审批工具，未知/L3 工具与非法参数 400；
 *  - 挂起中开启：当前正在等人批的任务立即被自动批准并跑完（无需再点批准）；
 *  - 审计与身份：rec.approvals[id].decidedBy === 'trust-policy'，自动批准与放权/收回全部落审计；
 *  - 持久化：重启后放权清单不丢，仍继续自动放行；
 *  - 收回放权：收回后新任务重新挂起等人工；
 *  - 纯函数部分挂起：同一回合混有已放权与未放权工具时，只自动批已放权的那几项。
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TrustPolicyStore, planAutoApprovals } from '../src/runtime/trust-policy.js';

// ---------- 1. 纯函数：TrustPolicyStore 与部分挂起判定 ----------
{
  const store = new TrustPolicyStore({ file: ':memory:' });
  assert.deepEqual(store.list(), []);
  assert.equal(store.isAutoApproved('screen_click'), false);
  assert.throws(() => store.setAutoApprove('danger_delete_all', true), /不在可放权清单/);
  assert.throws(() => store.setAutoApprove('screen_clickk', true), /不在可放权清单/);

  store.setAutoApprove('screen_click', true);
  store.setAutoApprove('screen_set_text', true);
  assert.deepEqual(store.list(), ['screen_click', 'screen_set_text']);
  store.setAutoApprove('screen_click', false);
  assert.deepEqual(store.list(), ['screen_set_text']);

  const rec = {
    status: 'suspended',
    suspendedReason: 'approval',
    suspendedSince: 1000,
    pendingApprovals: ['tu_a', 'tu_b', 'tu_ghost'],
    approvals: {},
    spec: {
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_a', name: 'screen_click', input: { id: 'e02', why: '点写邮件' } },
            { type: 'tool_use', id: 'tu_b', name: 'code_agent', input: { cwd: '/tmp/x', task: '改代码', mode: 'edit', engine: 'auto' } },
          ],
        },
      ],
    },
  };
  const plan = planAutoApprovals(rec, (t) => t === 'screen_click');
  assert.deepEqual(Object.keys(plan.decisions), ['tu_a'], '混合批次只批已放权的工具');
  assert.equal(plan.calls.length, 1);
  assert.match(plan.decisions.tu_a.reason ?? '', /免审批放权/);

  // 未知/找不到 tool_use 的 id 绝不自动批；非 approval 挂起不批
  assert.equal(Object.keys(planAutoApprovals({ ...rec, pendingApprovals: ['tu_ghost'] }, () => true).decisions).length, 0);
  assert.equal(Object.keys(planAutoApprovals({ ...rec, status: 'running' }, () => true).decisions).length, 0);
  assert.equal(Object.keys(planAutoApprovals({ ...rec, suspendedReason: 'timer' }, () => true).decisions).length, 0);

  // code_agent 目录范围放权：拒绝无 cwd 全局开启与相对路径
  assert.throws(() => store.setAutoApprove('code_agent', true), /绝对路径/);
  assert.throws(() => store.setAutoApprove('code_agent', true, 'relative/proj'), /绝对路径/);
  store.setAutoApprove('code_agent', true, '/Users/test/projA/');
  assert.equal(store.isAutoApproved('code_agent', { cwd: '/Users/test/projA' }), true);
  assert.equal(store.isAutoApproved('code_agent', { cwd: '/Users/test/projA/' }), true, '尾斜杠归一后视为同一目录');
  assert.equal(store.isAutoApproved('code_agent', { cwd: '/Users/test/projA/sub' }), false, '子目录不连带');
  assert.equal(store.isAutoApproved('code_agent', { cwd: '/Users/test/projA/../projB' }), false, '.. 越界到其他目录不放行');
  assert.equal(store.isAutoApproved('code_agent', { cwd: 'projA' }), false, '相对路径入参不放行');
  assert.equal(store.isAutoApproved('code_agent', {}), false);
  assert.ok(store.list().includes('code_agent'));

  // 同一回合两次 code_agent：只批落在已放权目录的那一次
  const twoCodeRec = {
    status: 'suspended',
    suspendedReason: 'approval',
    pendingApprovals: ['code_ok', 'code_no'],
    spec: {
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'code_ok', name: 'code_agent', input: { cwd: '/Users/test/projA', task: 'A', mode: 'edit' } },
            { type: 'tool_use', id: 'code_no', name: 'code_agent', input: { cwd: '/Users/test/projB', task: 'B', mode: 'edit' } },
          ],
        },
      ],
    },
  };
  const twoPlan = planAutoApprovals(twoCodeRec, (n, input) => store.isAutoApproved(n, input));
  assert.deepEqual(Object.keys(twoPlan.decisions), ['code_ok']);
  assert.match(twoPlan.decisions.code_ok.reason ?? '', /限定目录 \/Users\/test\/projA/);

  store.setAutoApprove('code_agent', false, '/Users/test/projA');
  assert.ok(!store.list().includes('code_agent'), '最后一个放权目录收回后 code_agent 不再是已放权工具');
  // 旧版 trust-policy.json 无损迁移：claudeCodeCwds 目录保留，但旧裸 claude_code / code_agent 布尔放权不迁移
  const legacyDir = join(mkdtempSync(join(tmpdir(), 'trust-legacy-')), 'trust-policy.json');
  writeFileSync(legacyDir, JSON.stringify({ autoApprove: ['claude_code', 'code_agent', 'screen_click'], claudeCodeCwds: ['/Users/test/legacy-proj'], updatedAt: 123 }), 'utf8');
  const migrated = new TrustPolicyStore({ file: legacyDir });
  assert.deepEqual(migrated.list(), ['screen_click', 'code_agent']);
  assert.equal(migrated.isAutoApproved('code_agent', { cwd: '/Users/test/legacy-proj' }), true);
  assert.equal(migrated.isAutoApproved('code_agent', { cwd: '/Users/test/legacy-proj/sub' }), false);
  assert.equal(JSON.parse(readFileSync(legacyDir, 'utf8')).autoApprove.includes('claude_code'), true, '未写盘前原文件不动');
  migrated.setAutoApprove('code_agent', false, '/Users/test/legacy-proj');
  const rewritten = JSON.parse(readFileSync(legacyDir, 'utf8')) as { codeCwds: string[]; autoApprove: string[] };
  assert.deepEqual(rewritten.codeCwds, []);
  assert.deepEqual(rewritten.autoApprove, ['screen_click']);
  rmSync(dirname(legacyDir), { recursive: true, force: true });
  console.log('✓ 纯函数：默认空集、非法工具拒写、混合挂起只批已放权项、code_agent 目录精确匹配');
}

// ---------- 1b. 临时放权（时限到期自动恢复人工审批 + 落盘重启不复活） ----------
{
  const dir = mkdtempSync(join(tmpdir(), 'trust-temp-'));
  const file = join(dir, 'trust.json');
  let clock = 1_000_000;
  const s1 = new TrustPolicyStore({ file, now: () => clock });
  s1.grantTemp('screen_click', undefined, 30 * 60_000);
  s1.grantTemp('code_agent', '/Users/test/projTemp/', 30 * 60_000);
  assert.equal(s1.isAutoApproved('screen_click'), true);
  assert.equal(s1.isAutoApproved('code_agent', { cwd: '/Users/test/projTemp' }), true);
  assert.equal(s1.isAutoApproved('code_agent', { cwd: '/Users/test/projTemp/sub' }), false, '临时放权同样不连带子目录');
  assert.deepEqual(s1.list().sort(), ['code_agent', 'screen_click']);

  clock += 20 * 60_000;
  const s2 = new TrustPolicyStore({ file, now: () => clock });
  assert.equal(s2.isAutoApproved('screen_click'), true, '20 分钟后重启未过期临时放权仍在');
  assert.ok(s2.snapshot().tempGrants?.screen_click);

  clock += 11 * 60_000;
  const s3 = new TrustPolicyStore({ file, now: () => clock });
  assert.equal(s3.isAutoApproved('screen_click'), false, '31 分钟后到期自动失效');
  assert.equal(s3.isAutoApproved('code_agent', { cwd: '/Users/test/projTemp' }), false);
  assert.equal(s3.list().length, 0);

  const s4 = new TrustPolicyStore({ file: ':memory:', now: () => clock });
  s4.grantTemp('screen_click', undefined, 60_000);
  s4.setAutoApprove('screen_click', false);
  assert.equal(s4.isAutoApproved('screen_click'), false, '手动收回立即清除临时放权');
  assert.throws(() => s4.grantTemp('screen_click', undefined, 1000), /1 分钟/);
  assert.throws(() => s4.grantTemp('bash', undefined, 60_000), /不在可放权清单/);
  rmSync(dir, { recursive: true, force: true });
  console.log('✓ 临时放权：到期自动恢复、重启不复活已过期授权、手动收回立即生效');
}

// ---------- 2. HTTP 端到端（含进程重启与挂起中开启） ----------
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
const TEMP_DIR = mkdtempSync(join(tmpdir(), 'superdesk-trust-'));
const env = {
  ...process.env,
  PORT: String(PORT),
  AGENTIA_MOCK: '1',
  SUPERDESK_TASKS: join(TEMP_DIR, 'tasks.jsonl'),
  SUPERDESK_BOTS: join(TEMP_DIR, 'bots.json'),
  SUPERDESK_RULES: join(TEMP_DIR, 'rules.json'),
  SUPERDESK_AUTOMATIONS: join(TEMP_DIR, 'automations.json'),
  SUPERDESK_AUDIT: join(TEMP_DIR, 'audit.jsonl'),
  SUPERDESK_MEMORY: join(TEMP_DIR, 'memory.json'),
  SUPERDESK_TRUST: join(TEMP_DIR, 'trust-policy.json'),
};

let child: ChildProcess | null = null;
let childLog = '';
async function startServer() {
  childLog = '';
  child = spawn('npx', ['tsx', 'src/main.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', (d) => { childLog += String(d); });
  child.stderr?.on('data', (d) => { childLog += String(d); });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch { /* wait */ }
    await sleep(200);
  }
  throw new Error(`server not ready:\n${childLog}`);
}
async function stopServer() {
  if (!child) return;
  const c = child;
  child = null;
  c.kill('SIGTERM');
  await new Promise((resolve) => {
    c.once('exit', resolve);
    setTimeout(resolve, 3000);
  });
}
async function req(path: string, method = 'GET', body?: unknown) {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
async function waitStatus(id: string, want: string) {
  for (let i = 0; i < 50; i++) {
    const { body } = await req(`/tasks/${id}`);
    if (body.status === want) return body;
    await sleep(150);
  }
  throw new Error(`timeout waiting ${want} for ${id}\n${childLog.slice(-1500)}`);
}
async function assertStaysSuspended(id: string, ms: number) {
  await sleep(ms);
  const { body } = await req(`/tasks/${id}`);
  assert.equal(body.status, 'suspended', `任务 ${id} 不应在未放权/收回放权后自动通过`);
}

try {
  await startServer();

  // 初始策略：3 个候选工具全部未放权
  const pol0 = await req('/gateway/policy');
  const trust0 = pol0.body.trust as { autoApprove: string[]; candidates: Array<{ name: string; autoApprove: boolean }> };
  assert.deepEqual(trust0.autoApprove, []);
  assert.equal(trust0.candidates.length, 3);
  assert.ok(trust0.candidates.every((c) => c.autoApprove === false));

  // 非法入参一律 400，不改配置
  assert.equal((await req('/gateway/trust', 'POST', { tool: 'danger_delete', enabled: true })).status, 400);
  assert.equal((await req('/gateway/trust', 'POST', { tool: 'screen_click', enabled: 'yes' })).status, 400);
  // 编程工具不支持不带目录的全局开启
  assert.equal((await req('/gateway/trust', 'POST', { tool: 'code_agent', enabled: true })).status, 400);
  assert.equal((await req('/gateway/trust', 'POST', { tool: 'code_agent', enabled: true, cwd: 'not-abs' })).status, 400);

  // 默认未放权：派活挂起后多等几拍也不自动批
  const d1 = await req('/dispatch', 'POST', { task: '帮我在电脑上点开邮件', source: 'trust-test' });
  assert.equal(d1.status, 202);
  const t1 = String(d1.body.taskId);
  await waitStatus(t1, 'suspended');
  await assertStaysSuspended(t1, 2300);
  console.log('✓ 默认未放权：挂起任务持续等待人工，不偷偷放行');

  // 任务正挂起时开启放权 → 当前挂起项立即被自动批准并跑完
  const en1 = await req('/gateway/trust', 'POST', { tool: 'screen_click', enabled: true });
  assert.equal(en1.status, 200);
  assert.deepEqual((en1.body.trust as { autoApprove: string[] }).autoApprove, ['screen_click']);
  const done1 = await waitStatus(t1, 'succeeded');
  const approvals1 = done1.approvals as Record<string, { approved: boolean; decidedBy?: string; reason?: string }>;
  assert.equal(approvals1.tu_click?.approved, true);
  assert.equal(approvals1.tu_click?.decidedBy, 'trust-policy');
  console.log('✓ 挂起中开启：既有待审批立即按放权自动批准并跑完（decidedBy=trust-policy）');

  // 审计含放权动作与自动批准记录
  const audit1 = await req('/audit');
  const ev1 = audit1.body.events as Array<{ action: string; detail?: Record<string, unknown> }>;
  assert.ok(ev1.some((e) => e.action.includes('放权免审批：点击屏幕元素')));
  const autoEv = ev1.find((e) => e.action.includes('按放权自动批准：点击屏幕元素'));
  assert.ok(autoEv && autoEv.detail?.autoApproved === true);
  console.log('✓ 审计如实记录放权开启与每次自动批准');

  // code_agent 按目录放权：只加目录进白名单，接口 200 且返回 projects 列表
  const dirA = join(TEMP_DIR, 'proj-a');
  const enCwd = await req('/gateway/trust', 'POST', { tool: 'code_agent', enabled: true, cwd: dirA });
  assert.equal(enCwd.status, 200);
  const enTrust = enCwd.body.trust as { autoApprove: string[]; codeCwds: string[]; claudeCodeCwds: string[]; projects: unknown[]; candidates: Array<{ name: string; cwds?: string[] }> };
  assert.deepEqual(enTrust.codeCwds, [dirA]);
  assert.deepEqual(enTrust.claudeCodeCwds, [dirA]);
  assert.ok(enTrust.autoApprove.includes('code_agent'));
  assert.ok(Array.isArray(enTrust.projects));
  assert.deepEqual(enTrust.candidates.find((c) => c.name === 'code_agent')?.cwds, [dirA]);

  // 重启服务：放权持久化且继续生效
  await stopServer();
  await startServer();
  const pol2 = await req('/gateway/policy');
  assert.deepEqual((pol2.body.trust as { autoApprove: string[] }).autoApprove, ['screen_click', 'code_agent']);
  assert.deepEqual((pol2.body.trust as { codeCwds: string[] }).codeCwds, [dirA]);
  assert.deepEqual((pol2.body.trust as { claudeCodeCwds: string[] }).claudeCodeCwds, [dirA]);
  // 收回 code_agent 目录放权，保持其余用例的 autoApprove 断言清晰
  const disCwd = await req('/gateway/trust', 'POST', { tool: 'code_agent', enabled: false, cwd: dirA });
  assert.deepEqual((disCwd.body.trust as { codeCwds: string[] }).codeCwds, []);
  assert.deepEqual((disCwd.body.trust as { autoApprove: string[] }).autoApprove, ['screen_click']);
  const d2 = await req('/dispatch', 'POST', { task: '再帮我点一下写邮件', source: 'trust-test' });
  const t2 = String(d2.body.taskId);
  const done2 = await waitStatus(t2, 'succeeded');
  assert.equal((done2.approvals as Record<string, { decidedBy?: string }>).tu_click?.decidedBy, 'trust-policy');
  console.log('✓ 重启持久化：放权清单落盘不丢，重启后仍自动批准');

  // 收回放权：回到每次人工批准
  const dis = await req('/gateway/trust', 'POST', { tool: 'screen_click', enabled: false });
  assert.equal(dis.status, 200);
  assert.deepEqual((dis.body.trust as { autoApprove: string[] }).autoApprove, []);
  const d3 = await req('/dispatch', 'POST', { task: '第三次点开邮件', source: 'trust-test' });
  const t3 = String(d3.body.taskId);
  await waitStatus(t3, 'suspended');
  await assertStaysSuspended(t3, 2300);
  const audit3 = await req('/audit');
  assert.ok((audit3.body.events as Array<{ action: string }>).some((e) => e.action.includes('收回放权：点击屏幕元素')));
  // 收尾拒绝掉挂起项，不留悬挂任务
  await req(`/tasks/${t3}/approve`, 'POST', { decisions: { tu_click: false }, reason: '测试结束拒绝' });
  console.log('✓ 收回放权：立即恢复每次人工批准，审计同步记录');

  console.log('\n全部信任梯度用例通过');
} finally {
  await stopServer();
  rmSync(TEMP_DIR, { recursive: true, force: true });
}
