/**
 * 圆桌探讨（deliberate）专项测试：
 *   npx tsx test/deliberate.ts
 *
 * 覆盖：
 * 1. 意图预判：显式 deliberate 开关与强讨论关键词触发；普通含「讨论」句不被误劫持
 * 2. 真实编排语义（注入假 callModel 记录每次收到的 prompt）：
 *    - 第 1 轮互相看不到对方（独立提案，保多样性）
 *    - 第 2 轮每位都拿到其他所有人的第 1 轮原文，并带上自己的上一轮原文
 *    - 定稿轮拿到全部交锋原文，最终 finalText 写进任务结果
 *    - trace 事件对（delegate 的 tool.input / tool.output）与 totalUsage 精确累计
 * 3. 容错：某位专员本轮调用失败不拖垮整场圆桌
 * 4. 进程内端到端 HTTP：/route → /dispatch(deliberate) → 轮询 /board 拿到实时与终稿 deliberation
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeliberateText, runRoundtable, type CallModelInput } from '../src/router/deliberate.js';
import { planRoute } from '../src/router/routing.js';
import { listBots } from '../src/bots/bots.js';

const bots = listBots();

// 1) 意图预判
assert.equal(isDeliberateText('圆桌探讨一下要不要重构计费模块'), true);
assert.equal(isDeliberateText('帮我写一篇关于团队讨论文化的文章'), false);
assert.equal(planRoute('帮我写一篇关于团队讨论文化的文章', bots).intent === 'deliberate', false);
{
  const plan = planRoute('要不要先把桌面端做透再碰移动端', bots, undefined, undefined, true);
  assert.equal(plan.intent, 'deliberate');
  assert.ok(plan.steps.length >= 2, '圆桌预判至少两位专员');
  assert.equal(plan.approvals, 0);
  assert.match(plan.summary, /圆桌探讨/);
}
{
  const auto = planRoute('圆桌探讨一下：先补全还是直接做自动执行？', bots);
  assert.equal(auto.intent, 'deliberate');
}
{
  const custom = planRoute('先做信任还是先做市场？', bots, 'research', undefined, true, ['translator', 'writer']);
  assert.deepEqual(custom.steps.map((s) => s.botId), ['translator', 'writer'], '自选席位优先于点名且顺序保留');
  const nonText = planRoute('先做信任还是先做市场？', bots, undefined, undefined, true, ['ops', 'coder']);
  assert.ok(nonText.steps.every((s) => ['research', 'writer', 'translator'].includes(s.botId)), '本机/代码类非纯文本席位自动回落默认三席');
}

// 2) 编排语义：prompt 隔离与交叉可见性
const calls: Array<{ index: number; prompt: string; system: string }> = [];
let modelSeq = 0;
const fakeModel = async (input: CallModelInput) => {
  const index = ++modelSeq;
  calls.push({ index, prompt: input.prompt, system: input.system });
  return {
    text: `发言${index}：核心判断来自第${input.prompt.includes('交叉质询') ? '质询' : input.prompt.includes('定稿人') ? '定稿' : '提案'}视角`,
    usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheCreationTokens: 0 },
  };
};

const result = await runRoundtable({
  seed: { id: 'rt_unit_1', botIds: ['research', 'writer', 'translator'], critiqueRounds: 1 },
  topic: '新产品先做精一个场景还是快速铺功能',
  callModel: fakeModel,
});

assert.equal(result.stopReason, 'end_turn');
assert.equal(calls.length, 7, '3 提案 + 3 质询 + 1 定稿 = 7 次模型调用');

// 前 3 次是并行提案：每个 prompt 里都不该出现任何一次提案产出的文本
const proposals = calls.slice(0, 3).map((c) => c.index);
for (const c of calls.slice(0, 3)) {
  for (const other of proposals) {
    const marker = `发言${other}：`;
    assert.equal(c.prompt.includes(marker), false, '独立提案轮不能偷看别人的提案');
  }
}
// 第 4–6 次质询：必须包含全部三位第 1 轮提案原文
for (const c of calls.slice(3, 6)) {
  for (const other of proposals) {
    assert.ok(c.prompt.includes(`发言${other}：`), `质询 prompt 缺少第 ${other} 次提案原文`);
  }
}
// 第 7 次定稿：拿到全部质询原文，并带三个固定标题
const synth = calls[6]!.prompt;
for (let n = 4; n <= 6; n++) assert.ok(synth.includes(`发言${n}：`), '定稿必须看到所有质询发言');
assert.ok(synth.includes('## 共识') && synth.includes('## 分歧与取舍') && synth.includes('## 建议行动'));

// trace 事件对、delegate 归属与用量累计
assert.equal(result.trace.totalUsage.inputTokens, 700);
assert.equal(result.trace.totalUsage.outputTokens, 350);
const events = result.trace.spans.flatMap((s) => s.events);
const toolInputs = events.filter((e) => e.name === 'tool.input');
const toolOutputs = events.filter((e) => e.name === 'tool.output');
assert.equal(toolInputs.length, 7);
assert.equal(toolOutputs.length, 7);
assert.ok(toolInputs.every((e) => (e.body as { tool?: string }).tool === 'delegate'));
const rootSpan = result.trace.spans.find((s) => s.spanId === result.trace.rootSpanId)!;
const persisted = JSON.parse(String(rootSpan.attributes.deliberation)) as { rounds: unknown[]; finalText: string };
assert.equal(persisted.rounds.length, 3);
assert.equal(persisted.finalText, result.finalText);

// 3) 容错：一位专员挂了，其他人继续
let failSeq = 0;
const partialFail = await runRoundtable({
  seed: { id: 'rt_unit_fail', botIds: ['research', 'writer'], critiqueRounds: 1 },
  topic: '容错测试议题',
  callModel: async (input) => {
    failSeq++;
    if (failSeq === 2) throw new Error('模拟小墨网络超时');
    return { text: `正常回复 ${failSeq}`, usage: { inputTokens: 10, outputTokens: 5 } };
  },
});
assert.equal(partialFail.stopReason, 'end_turn');
{
  const failEvents = partialFail.trace.spans
    .flatMap((s) => s.events)
    .filter((e) => e.name === 'tool.output' && (e.body as { ok?: boolean }).ok === false);
  assert.equal(failEvents.length, 1, '只有失败那一轮记一条失败的 tool.output');
  const okEvents = partialFail.trace.spans
    .flatMap((s) => s.events)
    .filter((e) => e.name === 'tool.output' && (e.body as { ok?: boolean }).ok !== false);
  assert.equal(okEvents.length, 4, '其余 4 次发言（1 提案 + 2 质询 + 1 定稿）全部成功');
}

// 4) HTTP 端到端（mock 模式子进程，不碰 8788 与真实 .superdesk）
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const tempDir = mkdtempSync(join(tmpdir(), 'superdesk-deliberate-test-'));
let child: ChildProcess | undefined;

try {
  child = spawn('node_modules/.bin/tsx', ['src/main.ts'], {
    env: {
      ...process.env,
      AGENTIA_MOCK: '1',
      PORT: String(port),
      SUPERDESK_TASKS: join(tempDir, 'tasks.jsonl'),
      SUPERDESK_AUDIT: join(tempDir, 'audit.jsonl'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) break;
    } catch {
      // 等启动
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  const routeRes = await fetch(`${base}/route`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: '要不要先收窄产品线', deliberate: true }),
  });
  const routeBody = (await routeRes.json()) as { intent: string; steps: unknown[] };
  assert.equal(routeBody.intent, 'deliberate');

  const dispRes = await fetch(`${base}/dispatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: '要不要先收窄产品线？请各位圆桌讨论', deliberate: true, botIds: ['research', 'writer'] }),
  });
  assert.equal(dispRes.status, 202);
  const dispBody = (await dispRes.json()) as { taskId: string; deliberate: boolean; participantIds: string[] };
  assert.equal(dispBody.deliberate, true);
  assert.equal(dispBody.participantIds.length, 2);

  let finalRec: Record<string, unknown> | undefined;
  const pollUntil = Date.now() + 20_000;
  while (Date.now() < pollUntil) {
    const b = (await (await fetch(`${base}/board`)).json()) as { recent: Array<Record<string, unknown>> };
    const rec = b.recent.find((r) => r.taskId === dispBody.taskId);
    if (rec?.status === 'succeeded') {
      finalRec = rec;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(finalRec, '圆桌任务应在超时前 succeeded');
  const delib = finalRec.deliberation as { status: string; rounds: Array<{ speeches: unknown[] }>; finalText: string };
  assert.equal(delib.status, 'succeeded');
  assert.equal(delib.rounds.length, 3);
  assert.equal(delib.rounds[0]!.speeches.length, 2);
  assert.ok(delib.finalText.length > 0);

  const single = (await (await fetch(`${base}/tasks/${dispBody.taskId}`)).json()) as Record<string, unknown>;
  assert.ok(single.deliberation, 'GET /tasks/:id 也附带 deliberation');

  // 关键词自动触发（不带 deliberate 字段）
  const autoRes = await fetch(`${base}/dispatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: '圆桌探讨一下：远程办公利大于弊吗' }),
  });
  const autoBody = (await autoRes.json()) as { deliberate?: boolean };
  assert.equal(autoBody.deliberate, true);

  // /route 预判支持自选席位
  const customRouteRes = await fetch(`${base}/route`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: '先做信任还是先做市场？', deliberate: true, botIds: ['translator', 'writer'] }),
  });
  const customRoute = (await customRouteRes.json()) as { intent: string; steps: Array<{ botId: string }> };
  assert.equal(customRoute.intent, 'deliberate');
  assert.deepEqual(customRoute.steps.map((s) => s.botId), ['translator', 'writer']);
} finally {
  if (child && child.exitCode === null) {
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGTERM');
    await Promise.race([exited, new Promise<void>((r) => setTimeout(() => { child.kill('SIGKILL'); r(); }, 2000))]);
  }
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log('✓ deliberate 测试全部通过（意图预判 / 提案隔离与质询交叉可见 / trace 与用量 / 容错 / HTTP 端到端）');
