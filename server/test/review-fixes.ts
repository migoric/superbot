/**
 * 评审问题落地回归测试：
 *   npx tsx test/review-fixes.ts
 * 覆盖：审计派活/审批落账 + 重启回放、记忆持久化与多条规矩互不覆盖、撤销记忆同步删规矩、
 * 网关策略取自真实 TOOL_RULES、无时间自动化拒绝静默 09:00、周一至周五排期、
 * /board 剥离 result.trace + limit/offset、contextId 承接链与上下文拼接纯函数。
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildContextText, contextIdOfRecord } from '../src/tasks/context.js';
import { nextOccurrence, parseAutomation } from '../src/automations/automations.js';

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

// ---------- 1. 纯函数：上下文拼接 ----------
{
  const recs = [
    { taskId: 't1', createdAt: 100, spec: { messages: [{ role: 'user', content: '@小研 查一下 A' }] }, result: { finalText: 'A 的结论' } },
    { taskId: 't2', createdAt: 200, spec: { messages: [{ role: 'user', content: '那 B 呢' }], options: { blackboard: { contextId: 't1' } } }, result: { finalText: 'B 的补充' } },
    { taskId: 't3', createdAt: 300, spec: { messages: [{ role: 'user', content: '无关任务' }] }, result: { finalText: '无关结果' } },
    { taskId: 't4', createdAt: 400, spec: { messages: [{ role: 'user', content: '还在跑' }], options: { blackboard: { contextId: 't1' } } }, result: {} },
  ];
  assert.equal(contextIdOfRecord(recs[1]), 't1');
  const ctx = buildContextText(recs, 't1');
  assert.ok(ctx && ctx.includes('查一下 A') && ctx.includes('A 的结论') && ctx.includes('B 的补充'));
  assert.ok(!ctx.includes('无关结果'), '不能把别的上下文链拼进来');
  assert.ok(ctx.indexOf('A 的结论') < ctx.indexOf('B 的补充'), '按时间顺序拼接');
  assert.equal(buildContextText(recs, 'missing'), undefined);
  console.log('✓ 上下文拼接纯函数（同链按序、排除他链、空历史不拼）');
}

// ---------- 2. 纯函数：周一至周五与无时间标记 ----------
{
  const wd = parseAutomation('每周一到周五早上 8 点半汇总晨报');
  assert.ok(wd);
  assert.equal(wd!.human, '周一至周五 08:30');
  assert.deepEqual(wd!.schedule.days, [1, 2, 3, 4, 5]);
  assert.equal(wd!.hasTime, true);
  assert.equal(wd!.title, '汇总晨报');
  // 从一个周六 10:00 起算，下一次应该落在下周一 08:30
  const sat = new Date('2026-12-26T10:00:00').getTime();
  const next = new Date(nextOccurrence(wd!.schedule, sat));
  assert.equal(next.getDay(), 1);
  assert.equal(next.getHours(), 8);
  assert.equal(next.getMinutes(), 30);
  const noTime = parseAutomation('每天早上汇总邮件');
  assert.ok(noTime && noTime.hasTime === false);
  const workday = parseAutomation('每个工作日早上 9 点站会提醒');
  assert.ok(workday && workday.human === '周一至周五 09:00' && workday.hasTime);
  console.log('✓ 定时区间 / 工作日排期与无时间标记');
}

// ---------- 3. HTTP 端到端（含进程重启） ----------
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const TEMP_DIR = mkdtempSync(join(tmpdir(), 'superdesk-review-'));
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
};

let child: ChildProcess | null = null;
async function startServer() {
  child = spawn('npx', ['tsx', 'src/main.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch { /* wait */ }
    await sleep(200);
  }
  throw new Error('server not ready');
}
async function stopServer() {
  if (!child) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    child!.once('exit', resolve);
    setTimeout(resolve, 3000);
  });
  child = null;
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
  for (let i = 0; i < 40; i++) {
    const { body } = await req(`/tasks/${id}`);
    if (body.status === want) return body;
    await sleep(150);
  }
  throw new Error(`timeout waiting ${want} for ${id}`);
}

try {
  await startServer();

  // 普通派活（会挂起审批）→ 批准完成
  const d1 = await req('/dispatch', 'POST', { task: '帮我在电脑上点开邮件', source: 'review-test' });
  assert.equal(d1.status, 202);
  const t1 = String(d1.body.taskId);
  await waitStatus(t1, 'suspended');
  const ap = await req(`/tasks/${t1}/approve`, 'POST', { decisions: { tu_click: true }, decidedBy: 'mac' });
  assert.equal(ap.status, 200);
  await waitStatus(t1, 'succeeded');

  // 普通派活与审批都进了审计
  const audit1 = await req('/audit');
  const ev1 = audit1.body.events as Array<{ action: string; decision: string }>;
  assert.ok(ev1.some((e) => e.action.startsWith('派活：') && e.action.includes('点开邮件')));
  assert.ok(ev1.some((e) => e.decision === 'allow' && e.action.includes('批准')));

  // 两条同主规矩：记忆 key 不同、互不覆盖
  await req('/dispatch', 'POST', { task: '以后写邮件都用短句', source: 'review-test' });
  await req('/dispatch', 'POST', { task: '以后写邮件先给结论', source: 'review-test' });
  const mem1 = await req('/memory');
  const ruleEntries = (mem1.body.entries as Array<{ key: string; value: string; revoked?: boolean; source: string }>)
    .filter((e) => !e.revoked && e.key.startsWith('rule:'));
  const shortRule = ruleEntries.find((e) => e.value.includes('写邮件都用短句'));
  const conclRule = ruleEntries.find((e) => e.value.includes('写邮件先给结论'));
  assert.ok(shortRule && conclRule, '两条规矩都应写入画像记忆');
  assert.notEqual(shortRule!.key, conclRule!.key, '同一专员的规矩 key 不能互相覆盖');

  // 撤销记忆 → 同步从 rules.json 真值删掉该规矩
  const rv = await req('/memory/revoke', 'POST', { key: shortRule!.key });
  assert.equal(rv.status, 200);
  assert.equal(rv.body.removedRule, true);
  const botsAfter = await req('/bots');
  const botRules = (botsAfter.body.bots as Array<{ rules?: Array<{ text: string }> }>).flatMap((b) => b.rules ?? []);
  assert.ok(!botRules.some((r) => r.text.includes('写邮件都用短句')), '撤销后专员档案里也不再有这条规矩');
  assert.ok(botRules.some((r) => r.text.includes('写邮件先给结论')));

  // 无时间「每天……」/dispatch 拒绝静默建 09:00
  const autoBefore = (await req('/automations')).body.automations as unknown[];
  const badAuto = await req('/dispatch', 'POST', { task: '每天早上汇总一下邮件' });
  assert.equal(badAuto.status, 400);
  assert.ok(String(badAuto.body.error).includes('几点'));
  const autoAfter = (await req('/automations')).body.automations as unknown[];
  assert.equal(autoAfter.length, autoBefore.length, '无时间拒绝时不能落一条默认 9 点的自动化');

  // 带时间的周一至周五自动化：human 正确、/automations 带 lastStatus 字段
  const okAuto = await req('/dispatch', 'POST', { task: '每周一到周五早上 8 点半汇总晨报' });
  assert.equal(okAuto.status, 202);
  const autoObj = okAuto.body.automation as { id: string; human: string };
  assert.equal(autoObj.human, '周一至周五 08:30');
  const autoList = (await req('/automations')).body.automations as Array<Record<string, unknown>>;
  const foundAuto = autoList.find((a) => a.id === autoObj.id);
  assert.ok(foundAuto && 'lastStatus' in foundAuto);

  // 网关策略来自真实 TOOL_RULES
  const policy = await req('/gateway/policy');
  const tools = policy.body.tools as Array<{ name: string; level: string; why: string }>;
  assert.ok(tools.length >= 8 && tools.every((t) => typeof t.why === 'string' && t.why.length > 0));
  assert.ok(tools.some((t) => t.name === 'bash' && t.level === 'L2'), 'bash 出现在工具权限分级列表且为 L2');

  // 临时放权 API：ttlMinutes 生效、参数边界 400、收回立即清除
  const tmpTrust = await req('/gateway/trust', 'POST', { tool: 'screen_click', enabled: true, ttlMinutes: 30 });
  assert.equal(tmpTrust.status, 200);
  assert.ok(((tmpTrust.body.trust.tempGrants as Record<string, number> | undefined)?.screen_click ?? 0) > Date.now(), '临时放权返回到期时间');
  const tmpBad = await req('/gateway/trust', 'POST', { tool: 'screen_click', enabled: true, ttlMinutes: 0 });
  assert.equal(tmpBad.status, 400);
  const tmpOff = await req('/gateway/trust', 'POST', { tool: 'screen_click', enabled: false });
  assert.equal(tmpOff.status, 200);
  assert.equal((tmpOff.body.trust.tempGrants as Record<string, number> | undefined)?.screen_click, undefined);

  // 显式点名硬路由契约：消息带指定工具映射块
  const named = await req('/dispatch', 'POST', { task: '把这段介绍润色成正式的商务邮件措辞', botId: 'writer' });
  assert.equal(named.status, 202);
  const namedDetail = await req(`/tasks/${named.body.taskId}`);
  const namedMsg = String((namedDetail.body.spec as { messages?: Array<{ content?: unknown }> } | undefined)?.messages?.[0]?.content ?? '');
  assert.ok(namedMsg.includes('【指定专员执行】') && namedMsg.includes('writer'), '点名专员消息带指定工具映射块');

  // 小附件全文内联；大附件落盘瘦身且文件权限 0600、全文完整
  const smallAtt = await req('/dispatch', 'POST', { task: '根据附件写一句摘要', attachments: [{ name: 'small.txt', text: '小附件标记XYZ' }] });
  const smallMsg = String(((await req(`/tasks/${smallAtt.body.taskId}`)).body.spec as { messages?: Array<{ content?: unknown }> } | undefined)?.messages?.[0]?.content ?? '');
  assert.ok(smallMsg.includes('小附件标记XYZ'), '小附件全文内联');
  const bigText = `${'开头段落。'.repeat(2000)}UNIQUE_TAIL_MARKER_98765`;
  const bigAtt = await req('/dispatch', 'POST', { task: '根据附件写一份摘要', attachments: [{ name: 'big.txt', text: bigText }] });
  const bigMsg = String(((await req(`/tasks/${bigAtt.body.taskId}`)).body.spec as { messages?: Array<{ content?: unknown }> } | undefined)?.messages?.[0]?.content ?? '');
  assert.ok(bigMsg.length < 4000 && !bigMsg.includes('UNIQUE_TAIL_MARKER_98765'), '大附件 prompt 只带预览不带全文');
  const m = bigMsg.match(/完整内容保存在本地文件：(\/[^\s）]+)/);
  assert.ok(m, '大附件给出落盘绝对路径');
  const savedPath = m![1]!;
  assert.equal(readFileSync(savedPath, 'utf8'), bigText, '落盘文件保留附件全文');
  assert.equal(statSync(savedPath).mode & 0o777, 0o600, '落盘素材权限仅本人可读写');
  console.log('✓ 权限清单 bash / 临时放权 HTTP / 显式点名约束 / 大小附件分流');

  // contextId 承接链落盘到 blackboard 并经 /board 与 /tasks/:id 透出；source 也透出
  const f1 = await req('/dispatch', 'POST', { task: '接着上面继续展开第二点', contextId: t1, source: 'review-test' });
  assert.equal(f1.status, 202);
  const f1Id = String(f1.body.taskId);
  const f1Detail = await req(`/tasks/${f1Id}`);
  assert.equal(f1Detail.body.contextId, t1, '跟进任务透出 contextId 承接链');
  assert.equal(f1Detail.body.source, 'review-test');
  const detail1 = await req(`/tasks/${t1}`);
  assert.equal(detail1.body.source, 'review-test', '任务透出 source');

  // /board 瘦身：剥掉 result.trace、支持 limit/offset 与 hasMore
  const boardSlim = await req('/board?limit=2&offset=0');
  const recent = boardSlim.body.recent as Array<Record<string, unknown>>;
  assert.equal(recent.length, 2);
  assert.equal(recent[0]?.taskId, f1Id, '/board 分页第一页第一条必须是最新任务，不能切到最旧的记录');
  const boardPage2 = await req('/board?limit=2&offset=2');
  const recent2 = boardPage2.body.recent as Array<{ taskId: string }>;
  assert.ok(recent2.every((r) => !recent.some((x) => x.taskId === r.taskId)), '第二页与第一页不重叠');
  assert.equal(typeof boardSlim.body.hasMore, 'boolean');
  for (const item of recent) {
    const res = item.result as Record<string, unknown> | undefined;
    assert.ok(!res || res.trace === undefined, '/board 列表项不应携带 result.trace');
  }
  const detailTrace = await req(`/tasks/${t1}`);
  const dRes = detailTrace.body.result as Record<string, unknown>;
  assert.ok(dRes.trace !== undefined, '/tasks/:id 仍保留 result.trace 供步骤与归因');

  const auditBeforeRestart = (await req('/audit')).body.events as unknown[];
  await stopServer();
  await startServer();

  // 重启后：审计回放、记忆持久化
  const auditAfter = await req('/audit');
  assert.equal(auditAfter.body.count, auditAfter.body.onDisk);
  assert.equal((auditAfter.body.events as unknown[]).length, auditBeforeRestart.length, '重启后审计内存回放与磁盘一致');
  const seqs = (auditAfter.body.events as Array<{ seq: number }>).map((e) => e.seq);
  assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => i + 1), '回放后 seq 连续唯一，前端 key 不撞车');
  // 重启后再写一条审计，seq 继续递增不重复
  await req('/dispatch', 'POST', { task: '重启后验证审计序号' });
  const auditMore = await req('/audit');
  const seqsAfterAppend = (auditMore.body.events as Array<{ seq: number }>).map((e) => e.seq);
  assert.equal(new Set(seqsAfterAppend).size, seqsAfterAppend.length, '重启后新入账 seq 不与历史重复');
  const memAfter = await req('/memory');
  const activeAfter = (memAfter.body.entries as Array<{ key: string; revoked?: boolean }>).filter((e) => !e.revoked && e.key.startsWith('rule:'));
  assert.equal(activeAfter.length, activeAfter.filter((e) => e.key !== shortRule!.key).length);
  assert.ok(activeAfter.some((e) => e.key === conclRule!.key), '重启后未撤销的规矩记忆仍在');

  console.log('✓ 审计落账与重启回放 / 记忆持久化与撤销联动 / 无时间拦截 / /board 瘦身 全部通过');
} finally {
  await stopServer();
  rmSync(TEMP_DIR, { recursive: true, force: true });
}
