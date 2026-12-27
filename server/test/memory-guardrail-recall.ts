/**
 * 已确认避坑规矩（guardrail）同专员保底召回 + 裸点踩结合客观失败证据提炼（零网络、零真实模型）。
 */
import assert from 'node:assert/strict';
import { MemorySystem } from '../src/runtime/memory.js';
import {
  autoLearnFromBareCriticism,
  autoLearnFromVerificationFailure,
} from '../src/runtime/memory-auto-learn.js';

let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, `断言失败：${name}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

function guard(key: string, value: string, botId?: string) {
  return {
    key,
    value,
    tier: 'semantic' as const,
    origin: 'user' as const,
    source: 'test',
    at: 1_700_000_000_000,
    confidence: 0.9,
    kind: 'guardrail' as const,
    ...(botId ? { scope: { kind: 'bot' as const, id: botId } } : {}),
  };
}

// 1. 同 bot 已确认避坑规矩：字面零重合也能召回；跨 bot、未确认、无 bot 上下文不泄漏
{
  const m2 = new MemorySystem({ file: ':memory:' });
  m2.writeFact('guard.w.check', '交付中文正文前先数一遍汉字字数是否落在用户给定区间', 'inferred', 'test', {
    kind: 'guardrail',
    scope: { kind: 'bot', id: 'writer' },
    forceConfirm: true,
    persistPending: true,
  });
  ok('待确认 guardrail 即便同 bot 也绝不召回', m2.recallPath('写一封请假条', { scope: { botId: 'writer' } }).injected.length === 0);
  const id = m2.list({ onlyPending: true })[0]!.id;
  m2.confirm(id);
  const nonMatch = m2.recallPath('帮我起草一份团建活动请假说明', { scope: { botId: 'writer' } });
  ok('确认后同 bot 换个完全不含关键词的任务措辞也能保底召回', nonMatch.injected.some((e) => e.key === 'guard.w.check'));
  ok('跨专员（research）不召回 writer 的保底规矩', m2.recallPath('帮我起草一份团建活动请假说明', { scope: { botId: 'research' } }).injected.length === 0);
  ok('allowBotIds 透传不触发保底槽（避免父上下文一次吃入多个子专员规矩）', m2.recallPath('团建活动安排', { scope: { botId: 'router', allowBotIds: ['writer'] } }).injected.length === 0);
  ok('查询极短无有效分词时同 bot 已确认避坑规矩仍能保底召回', m2.recallPath('好', { scope: { botId: 'writer' } }).injected.some((e) => e.key === 'guard.w.check'));
  ok('maxGuardrailPins=0 可关闭保底行为', m2.recallPath('团建活动安排', { scope: { botId: 'writer' }, maxGuardrailPins: 0 }).injected.length === 0);
  ok('总字符预算 maxChars 仍严格生效（超长规矩不强塞）', m2.recallPath('团建活动安排', { scope: { botId: 'writer' }, maxChars: 5 }).injected.length === 0);
}

// 2. 保底槽不挤掉 BM25 第一名，不超 maxEntries，无 bot 绑定的偏好仍遵循「无关查询零注入」
{
  const mem = new MemorySystem({ file: ':memory:' });
  mem.writeFact('fact.branch', '默认代码分支是 develop', 'user', 'chat', { scope: { kind: 'bot', id: 'coder' } });
  mem.writeFact('guard.c1', '提交前核对远端分支名与当前分支一致再执行推送命令', 'inferred', 'test', { kind: 'guardrail', scope: { kind: 'bot', id: 'coder' } });
  mem.writeFact('guard.c2', '改动共享脚本后先跑一遍只读语法检查再交付结果', 'inferred', 'test', { kind: 'guardrail', scope: { kind: 'bot', id: 'coder' } });
  const r = mem.recallPath('默认代码分支是什么', { maxEntries: 2, maxChars: 500, scope: { botId: 'coder' } });
  ok('BM25 第一名保持在首位且总条数不超 maxEntries=2', r.injected.length === 2 && r.injected[0]?.key === 'fact.branch');
  ok('保底槽把字面未命中的同 bot 避坑规矩补进第 2 位', r.injected[1]?.key.startsWith('guard.c'));
  const unscoped = new MemorySystem({ file: ':memory:' });
  unscoped.writeFact('guard.global1', '执行任何操作前先检查环境变量配置', 'inferred', 'test', { kind: 'guardrail', scope: { kind: 'bot', id: 'coder' } });
  ok('无 bot scope 调用方不会召回 bot 专属避坑规矩', unscoped.recallPath('完全不相关的量子芯片话题', { maxEntries: 5 }).injected.length === 0);
}

// 3. 裸点踩：有客观证据才调模型提炼 guardrail，与验收失败自动提炼按 taskId 去重
{
  let llmCalls = 0;
  let lastText = '';
  const mem = new MemorySystem({
    file: ':memory:',
    extractor: {
      extract: () => [],
      async extractAsync(text, origin, _source, at) {
        llmCalls += 1;
        lastText = text;
        return [{ ...guard(`guard.feedback.${llmCalls}`, `避坑规矩第${llmCalls}条：交付前按验收判据逐项核对格式与数据`), origin, at }];
      },
    },
  });
  const rt = { memory: mem, audit: { append: () => undefined } };
  const failRec = {
    taskId: 'bare-down-1',
    status: 'succeeded',
    spec: { options: { blackboard: { taskText: '写一份不超过300字的周报', botId: 'writer', spaceId: 'sp_a' } } },
    result: {
      verification: { status: 'issues_found', mode: 'rules', criteria: ['不超过300字'], issues: ['实际字数 412 超出上限 300'] },
      struggle: { notable: false },
    },
  };

  const cleanRec = {
    taskId: 'bare-down-clean',
    status: 'succeeded',
    spec: { options: { blackboard: { taskText: '润色这段话', botId: 'writer', spaceId: 'sp_a' } } },
    result: { verification: { status: 'passed', issues: [] } },
  };
  const cleanRes = await autoLearnFromBareCriticism(rt as never, { taskId: 'bare-down-clean', botId: 'writer', spaceId: 'sp_a', record: cleanRec });
  ok('无客观验收疑点/打转的裸点踩不硬烧模型、不生成空泛规矩', cleanRes.reason === 'no_failure_evidence' && llmCalls === 0);

  const badRes = await autoLearnFromBareCriticism(rt as never, { taskId: 'bare-down-1', botId: 'writer', record: failRec });
  ok('裸点踩 + 具体字数超标证据成功生成 1 条待确认 guardrail', badRes.learned && badRes.pendingCount === 1 && llmCalls === 1);
  ok('材料同时带用户点踩信号与精确未通过子项、origin=inferred', lastText.includes('点了「不满意/需要返工」') && lastText.includes('412 超出上限 300'));
  ok('确认前零注入', mem.recallPath('写周报', { scope: { botId: 'writer' } }).injected.length === 0);

  const again = await autoLearnFromBareCriticism(rt as never, { taskId: 'bare-down-1', botId: 'writer', record: failRec });
  ok('同一任务重复点👎被去重，不再重复调用模型', again.reason === 'already_processed' && llmCalls === 1);

  await autoLearnFromVerificationFailure(rt as never, failRec, 'writer');
  ok('裸点踩已提炼后验收失败入口也不重复提炼（跨入口 taskId 去重）', llmCalls === 1);

  const failRec2 = {
    ...failRec,
    taskId: 'verify-first-1',
  };
  await autoLearnFromVerificationFailure(rt as never, failRec2, 'writer');
  ok('先触发验收失败自动提炼的任务后续点👎同样去重', llmCalls === 2);
  const afterVerifyDown = await autoLearnFromBareCriticism(rt as never, { taskId: 'verify-first-1', botId: 'writer', record: failRec2 });
  ok('反向顺序（先自动失败提炼、后裸点👎）返回 already_processed', afterVerifyDown.reason === 'already_processed' && llmCalls === 2);

  const cancelledRes = await autoLearnFromBareCriticism(rt as never, { taskId: 'cancel-x', botId: 'writer', record: { ...failRec, taskId: 'cancel-x', status: 'cancelled' } });
  ok('已取消任务即使有点踩也不触发避坑提炼', cancelledRes.reason === 'cancelled' && llmCalls === 2);
}

// 4. 零分词分支严格受 maxPins 约束（默认最多 2 条，显式 maxGuardrailPins=1 最多 1 条）
{
  const m4 = new MemorySystem({ file: ':memory:' });
  for (let i = 1; i <= 4; i++) {
    m4.writeFact(`guard.z${i}`, `交付前核对第${i}类检查项是否完整无误且附带来源`, 'inferred', 'test', {
      kind: 'guardrail',
      scope: { kind: 'bot', id: 'writer' },
    });
  }
  const p1 = m4.recallPath('好', { maxEntries: 4, maxChars: 500, maxGuardrailPins: 1, scope: { botId: 'writer' } });
  ok('零分词查询 maxGuardrailPins=1 时最多注入 1 条保底规矩', p1.injected.length === 1);
  const pDef = m4.recallPath('好', { maxEntries: 4, maxChars: 500, scope: { botId: 'writer' } });
  ok('零分词查询默认 maxGuardrailPins 时最多注入 2 条（与 README 承诺一致）', pDef.injected.length === 2);
}

// 5. 跨重启 source 持久去重、短备注（<4 字）原话保留、在途自动提炼并发裸点踩串行去重
{
  let llmCalls = 0;
  let lastText = '';
  const mem = new MemorySystem({
    file: ':memory:',
    extractor: {
      extract: () => [],
      async extractAsync(text, origin, _source, at) {
        llmCalls += 1;
        lastText = text;
        await new Promise((r) => setTimeout(r, 20));
        return [{ ...guard(`guard.extra.${llmCalls}`, '避坑规矩：按验收判据核对字数与格式后再输出'), origin, at, scope: { kind: 'bot', id: 'writer' } }];
      },
    },
  });
  const rt = { memory: mem, audit: { append: () => undefined } };
  const baseRec = {
    taskId: 'race-1',
    status: 'succeeded',
    spec: { options: { blackboard: { taskText: '写周报', botId: 'writer' } } },
    result: { verification: { status: 'issues_found', mode: 'rules', issues: ['字数超出上限'] } },
  };
  // 并发：自动复盘在途时裸点踩排队，自动复盘已产出候选后不再重复烧模型
  const [_, bareConcurrent] = await Promise.all([
    autoLearnFromVerificationFailure(rt as never, baseRec, 'writer'),
    autoLearnFromBareCriticism(rt as never, { taskId: 'race-1', botId: 'writer', record: baseRec }),
  ]);
  ok('自动复盘在途时并发裸点踩排队串行且不重复调模型', llmCalls === 1 && bareConcurrent.reason === 'already_processed');

  // 带短备注的新信息不被 already_processed 吞掉，且原话进入材料
  const shortRes = await autoLearnFromBareCriticism(rt as never, { taskId: 'race-1', botId: 'writer', note: '太长', record: baseRec });
  ok('已自动提炼后带 1–3 字短备注点踩仍提炼且短备注原话进入材料', shortRes.learned && llmCalls === 2 && lastText.includes('「太长」'));

  // 模拟重启：新 MemorySystem 实例已有同源持久化候选时直接拦截，不重复调模型
  const memRestart = new MemorySystem({ file: ':memory:' });
  memRestart.writeFact('guard.persisted', '交付前核对字数上限', 'inferred', 'verify-fail:persist-1', { kind: 'guardrail', scope: { kind: 'bot', id: 'writer' } });
  let restartCalls = 0;
  const memSpy = Object.assign(memRestart, { list: memRestart.list.bind(memRestart) });
  const origWrite = memRestart.writePathAsync.bind(memRestart);
  memRestart.writePathAsync = (async (...args: Parameters<typeof origWrite>) => { restartCalls += 1; return origWrite(...args); }) as typeof memRestart.writePathAsync;
  await autoLearnFromVerificationFailure({ memory: memSpy, audit: { append: () => undefined } } as never, { ...baseRec, taskId: 'persist-1' }, 'writer');
  ok('重启后按 source 持久去重拦截重复自动提炼', restartCalls === 0);
}

console.log(`\n${passed}/${passed} 项避坑记忆保底召回与裸点踩提炼用例通过`);
