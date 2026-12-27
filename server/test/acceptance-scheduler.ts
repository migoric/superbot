/**
 * Bunny 思路吸收专项验证：
 * ① 资源级串行锁（同 cwd / 同桌面串行、跨资源并行、超时与取消不死锁）与零模型门禁（模型冷却熔断、在跑合批）；
 * ② L0/L1/L2 输出门控与 ≤450 字结论先行短汇报；
 * ③ 验收判据提炼、规则自检与轻量模型复核（纯文本可自动修订、有副作用工具绝不改写、故障降级）；
 * ④ MOCK 真服务端到端：quiet 任务 L0 不远程推送，普通任务 L2 收到短汇报，视图带判据/自检/门控等级。
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ModelCircuitBreaker,
  ResourceLockManager,
  findCoalescibleRecord,
  resourceKeysForTool,
  resourceLockMiddleware,
} from '../src/runtime/resource-scheduler.js';
import { decideDelivery, formatShortReport, summarizePendingApprovals } from '../src/runtime/output-gate.js';
import {
  anthropicTextModel,
  deriveAcceptanceCriteria,
  formatCriteriaBlock,
  runDeterministicChecks,
  shouldSkipModelReview,
  verifyDelivery,
} from '../src/runtime/acceptance.js';
import { buildTaskMarkdown } from '../src/tasks/export-backup.js';
import { buildContextText } from '../src/tasks/context.js';
import { CheckpointLog } from '../src/runtime/checkpoint.js';
import { AuditLog } from '../src/runtime/audit.js';
import { planCodingContinuation } from '../src/workers/coding.js';
import { actualModelFromResult, nativeFallbackLinks } from '../src/router/model-chain.js';

const checks: Array<[string, boolean, string?]> = [];
async function check(name: string, fn: () => unknown | Promise<unknown>): Promise<void> {
  try {
    await fn();
    checks.push([name, true]);
  } catch (e) {
    checks.push([name, false, e instanceof Error ? e.message : String(e)]);
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

// ---- ① 资源锁与零模型门禁 ----
await check('工具资源映射：code_agent 按 cwd、screen_* 共用桌面锁、只读工具不占锁', () => {
  assert.deepEqual(resourceKeysForTool('code_agent', { cwd: '/tmp/proj-a' }), ['code:/tmp/proj-a']);
  assert.deepEqual(resourceKeysForTool('screen_click', { elementId: 'e1' }), ['mac-desktop']);
  assert.deepEqual(resourceKeysForTool('screen_snapshot', {}), ['mac-desktop']);
  assert.deepEqual(resourceKeysForTool('researcher', { question: 'x' }), []);
});

await check('同资源互斥串行、不同资源并行、释放后按序唤醒', async () => {
  const mgr = new ResourceLockManager();
  const order: string[] = [];
  const r1 = await mgr.acquire(['code:/repo']);
  const second = mgr.acquire(['code:/repo'], { label: 't2' }).then((rel) => {
    order.push('second');
    rel();
  });
  const other = await mgr.acquire(['code:/repo-b']);
  order.push('other');
  await sleep(40);
  assert.deepEqual(order, ['other'], '持锁未放时同 key 第二个请求不能进入，不同 key 可并行');
  assert.equal(mgr.snapshot().waiting.length, 1);
  r1();
  await second;
  assert.deepEqual(order, ['other', 'second']);
  other();
  assert.equal(mgr.snapshot().active.length, 0);
});

await check('锁等待超时与取消信号不泄漏锁，后续请求仍能拿到', async () => {
  const mgr = new ResourceLockManager();
  const rel = await mgr.acquire(['mac-desktop']);
  await assert.rejects(mgr.acquire(['mac-desktop'], { timeoutMs: 40 }), /超过/);
  const ac = new AbortController();
  const aborted = assert.rejects(mgr.acquire(['mac-desktop'], { signal: ac.signal }), /取消/);
  setTimeout(() => ac.abort(), 20);
  await aborted;
  rel();
  const rel2 = await mgr.acquire(['mac-desktop'], { timeoutMs: 200 });
  rel2();
});

await check('中间件：无资源工具直通，有资源工具在锁内执行 next()', async () => {
  const mgr = new ResourceLockManager();
  const mw = resourceLockMiddleware(mgr);
  let ran = 0;
  const call = (name: string, input: unknown) => ({ capability: { name } as never, input, ctx: undefined });
  const out = await mw(call('researcher', {}), () => 'ok');
  assert.equal(out, 'ok');
  const held = await mgr.acquire(['code:/locked']);
  const pending = mw(call('code_agent', { cwd: '/locked' }), () => {
    ran++;
    return 'done';
  });
  await sleep(30);
  assert.equal(ran, 0, '锁未释放前工具体不应执行');
  held();
  assert.equal(await pending, 'done');
  assert.equal(ran, 1);
});

await check('模型冷却熔断：403/429 立即冷却并跳过走备用；全冷却保底探针；成功清除冷却', () => {
  let now = 1_000_000;
  const cb = new ModelCircuitBreaker({ now: () => now, quotaCooldownMs: 300_000, rateCooldownMs: 60_000 });
  cb.recordFailure('primary', 'HTTP 403 Request not allowed');
  const f1 = cb.filterCandidates(['primary', 'backup-a']);
  assert.deepEqual(f1.usable, ['backup-a']);
  assert.equal(f1.skipped.length, 1);

  cb.recordFailure('backup-a', 'HTTP 429 rate_limit');
  const allCooling = cb.filterCandidates(['primary', 'backup-a']);
  assert.equal(allCooling.usable.length, 1, '全冷却时必须保底一个探针模型');

  cb.recordSuccess('primary');
  now += 61_000; // rate cooldown 已过期
  const after = cb.filterCandidates(['primary', 'backup-a']);
  assert.deepEqual(after.usable.sort(), ['backup-a', 'primary']);
});

await check('零模型合批匹配：合并 queued/running/suspended 同空间同 coalesceKey 的任务（挂起不重复重派），优先在跑任务', () => {
  const recs = [
    { taskId: 't_done', status: 'succeeded', spec: { options: { blackboard: { coalesceKey: 'auto:1', spaceId: 's1' } } } },
    { taskId: 't_susp', status: 'suspended', createdAt: 10, spec: { options: { blackboard: { coalesceKey: 'auto:1', spaceId: 's1' } } } },
    { taskId: 't_other_space', status: 'running', spec: { options: { blackboard: { coalesceKey: 'auto:1', spaceId: 's2' } } } },
    { taskId: 't_active', status: 'running', createdAt: 50, spec: { options: { blackboard: { coalesceKey: 'auto:1', spaceId: 's1' } } } },
  ];
  const found = findCoalescibleRecord(recs, { coalesceKey: 'auto:1', spaceId: 's1', defaultSpaceId: 'default' });
  assert.equal(found?.taskId, 't_active');
  // 只有挂起待批任务时也合并复用，不再叠加一条新的挂起任务形成审批风暴
  const suspOnly = recs.filter((r) => r.taskId !== 't_active');
  assert.equal(findCoalescibleRecord(suspOnly, { coalesceKey: 'auto:1', spaceId: 's1', defaultSpaceId: 'default' })?.taskId, 't_susp');
  assert.equal(findCoalescibleRecord(recs, { coalesceKey: 'auto:2', spaceId: 's1', defaultSpaceId: 'default' }), undefined);
});

// ---- ② 输出门控与短汇报 ----
await check('L0/L1/L2 门控语义准确', () => {
  assert.equal(decideDelivery({ kind: 'done', events: 'all', quiet: true }).level, 'L0');
  assert.equal(decideDelivery({ kind: 'done', events: 'all', quiet: true }).pushRemote, false);
  assert.equal(decideDelivery({ kind: 'done', events: 'all', quiet: true }).inAppBanner, false);
  assert.equal(decideDelivery({ kind: 'done', events: 'attention' }).level, 'L1');
  assert.equal(decideDelivery({ kind: 'done', events: 'attention' }).pushRemote, false);
  assert.equal(decideDelivery({ kind: 'done', events: 'all' }).level, 'L2');
  assert.equal(decideDelivery({ kind: 'done', events: 'all' }).pushRemote, true);
  assert.equal(decideDelivery({ kind: 'approval', events: 'attention' }).level, 'L2');
  assert.equal(decideDelivery({ kind: 'failed', events: 'attention' }).pushRemote, true);
});

await check('短汇报 ≤450 字、结论先行、带自检标签；审批与失败摘要可读', () => {
  const longResult = `## 结论\n${'建议优先上线最小可用版本并观察一周转化数据。'.repeat(45)}`;
  const rep = formatShortReport({
    kind: 'done',
    title: '产品方案评审汇报',
    resultText: longResult,
    verificationStatus: 'passed',
    revised: true,
  });
  assert.ok(rep.body.length <= 450, `实际 ${rep.body.length} 字`);
  assert.ok(rep.body.startsWith('结论'), '正文第一段应是交付结论而非「请打开查看」');
  assert.ok(rep.body.includes('自检复核并修订后交付'));

  const apprRec = {
    pendingApprovals: ['tu_1'],
    suspendedMessages: [{ role: 'assistant', content: [{ type: 'tool_use', name: 'code_agent', input: { cwd: '/Users/migor/proj', task: '改代码' } }] }],
  };
  const pendingSummary = summarizePendingApprovals(apprRec);
  assert.ok(pendingSummary.includes('code_agent') && pendingSummary.includes('/Users/migor/proj'));
  const appr = formatShortReport({ kind: 'approval', title: '修改订单服务逻辑并跑测试', pendingSummary });
  assert.ok(appr.body.includes('待批：code_agent') && appr.body.length <= 450);

  const failed = formatShortReport({ kind: 'failed', title: '同步数据', errorText: `HTTP 403 ${'网关拒绝'.repeat(200)}` });
  assert.ok(failed.body.length <= 450 && failed.body.includes('原因：'));
});

// ---- ③ 验收判据与自检复核 ----
await check('判据提炼：显式约束优先，按领域补默认判据，控制在 2–4 条', () => {
  const codeC = deriveAcceptanceCriteria('修复登录页 bug，必须跑通单测，不超过 200 字说明', { codeCwd: '/repo/x' });
  assert.ok(codeC.length >= 2 && codeC.length <= 4);
  assert.ok(codeC.some((c) => c.includes('必须跑通单测')));
  assert.ok(codeC.some((c) => c.includes('/repo/x')));

  const confirm = deriveAcceptanceCriteria('以后回复都要简短，不要客套话');
  assert.equal(confirm.length, 1);
  assert.ok(formatCriteriaBlock(codeC).includes('1. '));
  assert.ok(formatCriteriaBlock(codeC).includes('不写进交付正文') && formatCriteriaBlock(codeC).includes('严禁把'), '判据块必须声明内部核对不外写自证备注');

  assert.ok(runDeterministicChecks({ taskText: '总结控制在 20 字以内', finalText: '这是一段明显超过二十个汉字的汇报正文内容，专门用来触发字数上限自检。' }).some((x) => x.includes('字数要求')));
  assert.deepEqual(runDeterministicChecks({ taskText: '简短确认', finalText: '记下了', confirmOnly: true }), []);
  assert.deepEqual(runDeterministicChecks({ taskText: '直接回答：2+3等于几？只写答案，不超过10个字', finalText: '5' }), []);
});

await check('复核模型请求默认 temperature=0.6，遇到通道温度限制自动去温度重试', async () => {
  const seen: Array<Record<string, unknown>> = [];
  let reject06 = false;
  const srv = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      seen.push(parsed);
      if (parsed.temperature !== undefined && (!reject06 || 'temperature' in parsed)) {
        if (parsed.temperature === 0.2 || (reject06 && parsed.temperature === 0.6)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid temperature value' } }));
          return;
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: '{"pass":true,"issues":[]}' }] }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  const prev = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
  try {
    const text = await anthropicTextModel()({ model: 'k3d2-flash', system: 's', prompt: 'p', maxTokens: 100, timeoutMs: 5000 });
    assert.ok(text.includes('"pass":true'));
    assert.equal(seen[0]?.temperature, 0.6);
    reject06 = true;
    await anthropicTextModel()({ model: 'k3d2-flash', system: 's', prompt: 'p', maxTokens: 100, timeoutMs: 5000 });
    assert.equal(seen[1]?.temperature, 0.6);
    assert.ok(!('temperature' in seen[2]!));
  } finally {
    if (prev === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = prev;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

await check('自检复核：纯文本不过则一次无工具修订并替换正文；复核通过原样保留', async () => {
  const prompts: string[] = [];
  const revised = '方案 A 上线快、成本低，适合先验证需求；方案 B 扩展性强、但周期长。建议先用方案 A 跑通一周再评估迁移。';
  const out = await verifyDelivery(
    {
      taskText: '对比一下方案 A 和方案 B，不超过 500 字',
      finalText: '方案 A 挺好的，方案 B 也不错，你们看着办吧。',
      criteria: ['对比 A 与 B 的取舍', '给出明确建议'],
      toolNames: ['researcher'],
    },
    {
      modelName: 'fake-verifier',
      callModel: async (req) => {
        prompts.push(req.prompt);
        if (req.prompt.includes('待修订草稿')) return revised;
        if (req.prompt.includes(revised)) return '{"pass":true,"issues":[],"note":"修订后已给出明确建议"}';
        return '{"pass":false,"issues":["只给了和稀泥结论，没有对比取舍"],"note":"缺少明确建议"}';
      },
    },
  );
  assert.equal(prompts.length, 3, '初审 + 纯文本修订 + 修订后模型复查共 3 次调用');
  assert.equal(out.verification.status, 'passed');
  assert.equal(out.verification.revised, true);
  assert.equal(out.finalText, revised);

  // 修订稿只过了规则，但模型复查仍判不过：不替换原稿、不标 passed
  const stillBad = await verifyDelivery(
    { taskText: '对比一下方案 A 和方案 B，不超过 500 字', finalText: '原稿没有明确建议，需要补充说明。', criteria: ['给出明确建议'] },
    {
      modelName: 'fake-verifier',
      callModel: async (req) => {
        if (req.prompt.includes('待修订草稿')) return '这是长度足够十五字以上的修订稿正文内容，供规则复检。';
        return '{"pass":false,"issues":["仍缺可执行建议"],"note":"复查不过"}';
      },
    },
  );
  assert.equal(stillBad.verification.status, 'issues_found');
  assert.equal(stillBad.verification.revised, false);
  assert.equal(stillBad.finalText, '原稿没有明确建议，需要补充说明。');
  assert.ok(stillBad.verification.issues.includes('仍缺可执行建议'));

  // 修订稿规则复检通过，但复查模型异常：降级 unverified 并保留原稿，绝不冒充 passed
  const recheckDown = await verifyDelivery(
    { taskText: '对比一下方案 A 和方案 B，不超过 500 字', finalText: '原稿缺少明确对比取舍结论。', criteria: ['给出明确建议'] },
    {
      modelName: 'fake-verifier',
      callModel: async (req) => {
        if (req.prompt.includes('待修订草稿')) return '这是修订后的正文，长度足够十五个字以上。';
        if (req.prompt.includes('修订后的正文')) throw new Error('critic 503');
        return '{"pass":false,"issues":["缺少取舍"],"note":"初审不过"}';
      },
    },
  );
  assert.equal(recheckDown.verification.status, 'unverified');
  assert.equal(recheckDown.finalText, '原稿缺少明确对比取舍结论。');

  const passOut = await verifyDelivery(
    { taskText: '写一句口号', finalText: '把复杂留给自己，把简单留给用户。', criteria: ['一句话口号'] },
    { callModel: async () => '{"pass":true,"issues":[],"note":"符合要求"}' },
  );
  assert.equal(passOut.verification.status, 'passed');
  assert.equal(passOut.finalText, '把复杂留给自己，把简单留给用户。');
});

await check('自检复核：简单短回答与规矩确认跳过模型复核，长报告/副作用工具照常复核', async () => {
  assert.equal(shouldSkipModelReview({ taskText: '2+3等于几', finalText: '2+3=5。', criteria: ['直接回答'] }), true);
  assert.deepEqual(runDeterministicChecks({ taskText: '2+3等于几？只给数字答案', finalText: '5' }), [], '只给数字答案的短数字结果不误判过短');
  assert.equal(shouldSkipModelReview({ taskText: '2+3等于几？只给数字答案', finalText: '5', criteria: ['a', 'b'] }), true, '数字短答也可免模型复核');
  assert.equal(shouldSkipModelReview({ taskText: '以后回复简短', finalText: '好的，以后简短回复。', criteria: ['简短确认'] }), true);
  assert.equal(shouldSkipModelReview({ taskText: '写一封邮件', finalText: '短邮件正文', criteria: ['文体对'] , toolNames: ['code_agent'] }), false, '有副作用工具绝不跳过复核');
  assert.equal(shouldSkipModelReview({ taskText: '对比两个方案', finalText: '长'.repeat(500), criteria: ['给结论'] }), false);

  let calls = 0;
  const shortOut = await verifyDelivery(
    { taskText: '2+3等于几', finalText: '2+3=5。', criteria: ['直接回答'], skipModelReview: true },
    { callModel: async () => { calls++; return '{"pass":false}'; } },
  );
  assert.equal(calls, 0, 'skipModelReview 时绝不调用模型');
  assert.equal(shortOut.verification.status, 'passed');
  assert.equal(shortOut.verification.mode, 'rules');
});

await check('有副作用工具交付绝不自动改写正文；复核超时/报错降级为规则自检不拖挂任务', async () => {
  let calls = 0;
  const original = '已在项目里修改 calc.js 并跑了 npm test，全部通过。';
  const out = await verifyDelivery(
    {
      taskText: '修 calc.js 的加法 bug',
      finalText: original,
      criteria: ['改动在目标目录', '说明测试结果'],
      toolNames: ['code_agent', 'bash'],
    },
    {
      callModel: async () => {
        calls++;
        return '{"pass":false,"issues":["未贴测试输出片段"],"note":"证据略少"}';
      },
    },
  );
  assert.equal(calls, 1, '有副作用任务只复核不发起修订调用');
  assert.equal(out.finalText, original);
  assert.equal(out.verification.status, 'issues_found');
  assert.equal(out.verification.revised, undefined);

  const down = await verifyDelivery(
    { taskText: '总结这段话', finalText: '这是一段足够长度的正常交付总结，内容完整。', criteria: ['完整'] },
    { callModel: async () => { throw new Error('HTTP 503 upstream down'); } },
  );
  assert.equal(down.verification.status, 'unverified');
  assert.equal(down.verification.mode, 'rules');

  const mockOut = await verifyDelivery(
    { taskText: '写摘要', finalText: '演示模式输出摘要正文', criteria: ['完整'], mock: true },
    { callModel: async () => { throw new Error('MOCK 不应调模型'); } },
  );
  assert.equal(mockOut.verification.mode, 'rules');
});

await check('导出 Markdown 带验收判据与自检结论', () => {
  const md = buildTaskMarkdown({
    taskId: 't_exp',
    status: 'succeeded',
    spec: {
      messages: [{ role: 'user', content: '整理周报' }],
      options: { blackboard: { acceptanceCriteria: ['结构完整', '数据有依据'] } },
    },
    result: { finalText: '本周完成……', verification: { status: 'passed', issues: [], notes: '核对无误', mode: 'model+rules' } },
  });
  assert.ok(md.includes('## 验收判据与交付自检') && md.includes('- [x] 结构完整') && md.includes('自检结论：通过'));
});

await check('bash 工具按 cwd 与同目录 code_agent 共用互斥锁，无 cwd 归入默认 bash 锁', () => {
  assert.deepEqual(resourceKeysForTool('bash', { cwd: '/tmp/proj-a' }), ['code:/tmp/proj-a']);
  assert.deepEqual(resourceKeysForTool('bash', { command: 'ls' }), ['bash:default']);
});

await check('L0 门控绝不豁免待审批与失败：quiet 下仍 L2 推送并弹横幅', () => {
  for (const kind of ['approval', 'failed'] as const) {
    const d = decideDelivery({ kind, events: 'all', quiet: true });
    assert.equal(d.level, 'L2');
    assert.equal(d.pushRemote, true);
    assert.equal(d.inAppBanner, true);
  }
});

await check('承接上下文优先用干净 taskText、剥离旧注入块嵌套、保留失败摘要且排除已取消', () => {
  const ctxId = 'chain_ctx_unit';
  const recs = [
    {
      taskId: 'r1', status: 'succeeded', createdAt: 1,
      spec: { options: { blackboard: { contextId: ctxId, taskText: '第一轮：分析订单超时' } }, messages: [{ role: 'user', content: '订单超时' }] },
      result: { finalText: '订单超时主要在支付回调重试' },
    },
    {
      taskId: 'r2', status: 'succeeded', createdAt: 2,
      spec: {
        options: { blackboard: { contextId: ctxId } },
        messages: [{ role: 'user', content: '第二轮：给优化方案\n\n【承接上下文：同一话题此前的交代】\n用户此前：订单超时\n\n【交付验收判据】\n1. 干净' }],
      },
      result: { finalText: '建议引入幂等键与指数退避' },
    },
    {
      taskId: 'r3', status: 'failed', createdAt: 3,
      spec: { options: { blackboard: { contextId: ctxId, taskText: '第三轮：按方案改代码' } }, messages: [{ role: 'user', content: '改代码' }] },
      result: { error: 'bash: command not found: pnpm' },
    },
    {
      taskId: 'r4', status: 'cancelled', createdAt: 4,
      spec: { options: { blackboard: { contextId: ctxId, taskText: '被取消的指令' } } },
    },
  ];
  const text = buildContextText(recs, ctxId)!;
  assert.ok(text.includes('用户此前：第一轮：分析订单超时'));
  assert.ok(text.includes('用户此前：第二轮：给优化方案\n'));
  assert.ok(text.includes('那次执行失败（未完成，仅供避坑）：bash: command not found: pnpm'));
  assert.ok(!text.includes('【交付验收判据】') && !text.includes('被取消的指令'));
});

await check('编程会话续接：同 cwd 同 Claude 走 resume；Codex 与跨引擎走 history；换 cwd 不续接', () => {
  const prev = {
    engine: 'claude' as const, sessionId: 'sess-123', cwd: '/repo/a', updatedAt: 1,
    turns: [{ user: '修登录', assistant: '已修' }],
  };
  assert.deepEqual(planCodingContinuation({ cwd: '/repo/a/', resolvedEngineId: 'claude', prev }), { resumeSessionId: 'sess-123' });
  assert.deepEqual(planCodingContinuation({ cwd: '/repo/a', resolvedEngineId: 'codex', prev }), { history: prev.turns });
  assert.deepEqual(planCodingContinuation({ cwd: '/repo/b', resolvedEngineId: 'claude', prev }), {});
  const codexPrev = { ...prev, engine: 'codex' as const };
  const cross = planCodingContinuation({ cwd: '/repo/a', resolvedEngineId: 'claude', prev: codexPrev });
  assert.deepEqual(cross, { history: prev.turns });
});

await check('模型熔断落盘恢复、coolingModelSet 过滤内层候选与真实出错模型归因', () => {
  const dir = mkdtempSync(join(tmpdir(), 'superbot-cb-test-'));
  const file = join(dir, 'model-circuit.json');
  try {
    const cb1 = new ModelCircuitBreaker({ filePath: file });
    cb1.recordFailure('fallback-x', 'HTTP 403 Request not allowed');
    const cb2 = new ModelCircuitBreaker({ filePath: file });
    assert.deepEqual([...cb2.coolingModelSet()], ['fallback-x']);

    const prevFallbacks = process.env.SUPERDESK_FALLBACK_MODELS;
    process.env.SUPERDESK_FALLBACK_MODELS = 'fallback-x,fallback-y';
    try {
      const links = nativeFallbackLinks('primary', cb2.coolingModelSet());
      assert.deepEqual(links, [{ model: 'fallback-y' }]);
    } finally {
      if (prevFallbacks === undefined) delete process.env.SUPERDESK_FALLBACK_MODELS; else process.env.SUPERDESK_FALLBACK_MODELS = prevFallbacks;
    }

    const fakeOut = {
      result: {
        trace: {
          spans: [
            { kind: 'llm.turn', status: 'ok', attributes: { model: 'primary' } },
            { kind: 'llm.turn', status: 'error', attributes: { model: 'fallback-x' } },
          ],
        },
      },
    };
    assert.equal(actualModelFromResult(fakeOut, 'primary', true), 'fallback-x');
    assert.equal(actualModelFromResult({}, 'primary', true), 'primary');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await check('CheckpointLog 检查点落盘：新实例同步骤命中回放不重复执行副作用', () => {
  const dir = mkdtempSync(join(tmpdir(), 'superbot-cp-test-'));
  const file = join(dir, 'checkpoints.json');
  try {
    let runs = 0;
    const cp1 = new CheckpointLog(new AuditLog(), { file });
    const first = cp1.step('charge', '{"order":"o1"}', 'v1', () => { runs++; return 'tx-1'; });
    assert.equal(first.replayed, false);
    const cp2 = new CheckpointLog(new AuditLog(), { file });
    const second = cp2.step('charge', '{"order":"o1"}', 'v1', () => { runs++; return 'tx-2'; });
    assert.equal(second.replayed, true);
    assert.equal(second.value, 'tx-1');
    assert.equal(runs, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- ④ HTTP 端到端（MOCK + 本地真实推送接收端） ----
const tmp = mkdtempSync(join(tmpdir(), 'superbot-gate-test-'));
let child: ChildProcess | null = null;
let pushSrv: HttpServer | null = null;
const pushes: Array<{ title: string; body: string }> = [];

try {
  pushSrv = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      try {
        const j = JSON.parse(raw) as { title?: string; body?: string };
        pushes.push({ title: String(j.title ?? ''), body: String(j.body ?? '') });
      } catch { /* ignore */ }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"code":200}');
    });
  });
  const pushPort = await new Promise<number>((resolve) => {
    pushSrv!.listen(0, '127.0.0.1', () => {
      const a = pushSrv!.address();
      resolve(typeof a === 'object' && a ? a.port : 0);
    });
  });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      SUPERDESK_HOST: '127.0.0.1',
      API_KEY: 'gate-test-key',
      AGENTIA_MOCK: '1',
      SUPERDESK_TASKS: join(tmp, 'tasks.jsonl'),
      SUPERDESK_TASK_META: join(tmp, 'task-meta.json'),
      SUPERDESK_MOCK_TASKS: join(tmp, 'mock-tasks.json'),
      SUPERDESK_WEBHOOKS_FILE: join(tmp, 'webhooks.json'),
      SUPERDESK_SETTINGS: join(tmp, 'settings.json'),
      SUPERDESK_BOTS: join(tmp, 'bots.json'),
      SUPERDESK_RULES: join(tmp, 'rules.json'),
      SUPERDESK_AUTOMATIONS: join(tmp, 'automations.json'),
      SUPERDESK_COLLAB_FILE: join(tmp, 'collab.json'),
      SUPERDESK_AUDIT: join(tmp, 'audit.jsonl'),
      SUPERDESK_MEMORY: join(tmp, 'memory.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout?.on('data', (d) => { serverLog += String(d); });
  child.stderr?.on('data', (d) => { serverLog += String(d); });

  let healthy = false;
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) { healthy = true; break; }
    } catch { /* retry */ }
    await sleep(200);
  }

  const call = async (path: string, method = 'GET', body?: unknown) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-api-key': 'gate-test-key' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };
  const waitDone = async (id: string) => {
    for (let i = 0; i < 50; i++) {
      const r = await call(`/tasks/${id}`);
      if (r.json.status === 'succeeded' || r.json.status === 'failed') return r.json;
      await sleep(150);
    }
    return (await call(`/tasks/${id}`)).json;
  };

  await check('MOCK 服务启动且 /healthz 暴露调度与熔断状态', async () => {
    assert.ok(healthy, `服务未启动：${serverLog.slice(-800)}`);
    const h = (await call('/healthz')).json;
    const s = h.scheduler as { resourceLocks?: unknown; modelCircuit?: unknown; maxConcurrentTasks?: number };
    assert.ok(s && Array.isArray(s.modelCircuit) && s.maxConcurrentTasks! >= 1);
  });

  await check('非静默任务在 events=all 下按 L2 推送 ≤450 字短汇报并带自检结论；quiet 任务 L0 不推送', async () => {
    const cfg = await call('/settings', 'PATCH', {
      remoteNotify: { enabled: true, barkUrl: `http://127.0.0.1:${pushPort}/bark`, events: 'all' },
    });
    assert.equal(cfg.status, 200);

    const r1 = await call('/dispatch', 'POST', { task: '帮我写一份季度复盘摘要', botId: 'writer' });
    assert.equal(r1.status, 202);
    const done1 = await waitDone(String(r1.json.taskId));
    assert.equal(done1.status, 'succeeded');
    assert.ok(Array.isArray(done1.acceptanceCriteria) && (done1.acceptanceCriteria as unknown[]).length > 0);
    assert.equal(done1.deliveryLevel, 'L2');
    const ver = (done1.result as { verification?: { status?: string } } | undefined)?.verification;
    assert.ok(ver && (ver.status === 'passed' || ver.status === 'issues_found' || ver.status === 'unverified'));

    let waited = 0;
    while (pushes.length === 0 && waited < 6000) {
      await sleep(200);
      waited += 200;
    }
    assert.ok(pushes.length >= 1, '应收到 L2 完成推送');
    const push1 = pushes[pushes.length - 1]!;
    assert.ok(push1.title.includes('已完成'));
    assert.ok(push1.body.length <= 450 && push1.body.length >= 10);

    const countBeforeQuiet = pushes.length;
    const r2 = await call('/dispatch', 'POST', { task: '后台静默整理一份内部资料清单', botId: 'writer', quiet: true });
    assert.equal(r2.status, 202);
    assert.equal(r2.json.deliveryLevel, 'L0');
    const done2 = await waitDone(String(r2.json.taskId));
    assert.equal(done2.status, 'succeeded');
    assert.equal(done2.deliveryLevel, 'L0');
    await sleep(4200); // 跨过一次 3 秒挂起巡检周期，确认 L0 不会被巡检补推
    assert.equal(pushes.length, countBeforeQuiet, 'L0 静默任务不应产生任何远程推送');
  });

  await check('首轮自动生成承接链 contextId、透出干净 taskText，automation 来源不串历史上下文', async () => {
    const first = await call('/dispatch', 'POST', { task: '整理一下仓库的目录结构，先给个概要', botId: 'writer', quiet: true });
    assert.equal(first.status, 202);
    const doneFirst = await waitDone(String(first.json.taskId));
    assert.equal(doneFirst.status, 'succeeded');
    const cid = String(doneFirst.contextId ?? '');
    assert.ok(cid.startsWith('chain_'), `首轮应生成 chain_ 前缀 contextId，实际 ${cid}`);
    const bbFirst = (doneFirst.spec as { options?: { blackboard?: Record<string, unknown> } })?.options?.blackboard ?? {};
    assert.equal(bbFirst.contextId, cid);
    assert.equal(doneFirst.taskText, '整理一下仓库的目录结构，先给个概要');

    const second = await call('/dispatch', 'POST', { task: '再精简成三句话', contextId: cid, botId: 'writer', quiet: true });
    assert.equal(second.status, 202);
    const doneSecond = await waitDone(String(second.json.taskId));
    const contentSecond = String((doneSecond.spec as { messages?: Array<{ content?: unknown }> })?.messages?.[0]?.content ?? '');
    assert.ok(contentSecond.includes('【承接上下文') && contentSecond.includes('整理一下仓库的目录结构'));

    const autoRec = await call('/dispatch', 'POST', { task: '定时汇总工作区改动', contextId: cid, source: 'automation', botId: 'writer', quiet: true });
    assert.equal(autoRec.status, 202);
    const doneAuto = await waitDone(String(autoRec.json.taskId));
    const contentAuto = String((doneAuto.spec as { messages?: Array<{ content?: unknown }> })?.messages?.[0]?.content ?? '');
    assert.ok(!contentAuto.includes('【承接上下文'), '定时自动化不应拼接上一轮交互历史');
  });
} finally {
  if (child && !child.killed) child.kill('SIGTERM');
  if (pushSrv) pushSrv.close();
  await sleep(200);
  rmSync(tmp, { recursive: true, force: true });
}

console.log('\n=== 调度门禁 / 输出门控 / 交付验收专项验证 ===');
let failed = 0;
for (const [name, okFlag, err] of checks) {
  console.log(`${okFlag ? '✓' : '✗'} ${name}${!okFlag && err ? ` → ${err}` : ''}`);
  if (!okFlag) failed++;
}
console.log(`\n${checks.length - failed}/${checks.length} 通过`);
if (failed > 0) process.exit(1);
