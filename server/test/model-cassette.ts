/**
 * 模型录制回放夹具 + 成本账本离线测试：
 * - 录制 fake ModelClient 的 text/thinking 增量与 finalMessage，回放时零 inner client 完整复现；
 * - 回放超出录制次数时明确报错；回放内容可直接驱动结构化结果消费方；
 * - createUsageCostTracker：定价模型按真实 token 计费、未定价模型走非零兜底、显式 0 价本机模型记 0。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PRICING, type ModelClient } from '@migor/agentia';
import { createCassetteModelClient } from './helpers/model-cassette.js';
import { createUsageCostTracker, estimateTextCallCostUsd } from '../src/runtime/cost-ledger.js';

const dir = mkdtempSync(join(tmpdir(), 'sb-cassette-test-'));
try {
  const fakeInner: ModelClient = {
    messages: {
      stream(params) {
        return {
          on() { /* fake 不依赖订阅 */ },
          async finalMessage() {
            return {
              id: `msg_${params.model}`,
              type: 'message' as const,
              role: 'assistant' as const,
              model: params.model,
              stop_reason: 'end_turn' as const,
              stop_sequence: null,
              content: [{ type: 'text' as const, text: `结论：${params.messages.length} 条消息已处理` }],
              usage: { input_tokens: 120, output_tokens: 30 },
            };
          },
        };
      },
    },
  };

  const emittingInner: ModelClient = {
    messages: {
      stream() {
        let cb: ((d: string) => void) | null = null;
        return {
          on(event, fn) { if (event === 'text') cb = fn; },
          async finalMessage() {
            cb?.('第一段。');
            cb?.('第二段！');
            return fakeInner.messages.stream({ model: 'm', max_tokens: 10, messages: [] }).finalMessage();
          },
        };
      },
    },
  };
  const rec2 = createCassetteModelClient({ mode: 'record', file: join(dir, 'emit.json'), inner: emittingInner });
  const sEmit = rec2.messages.stream({ model: 'deepseek-chat', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] });
  const gotRec: string[] = [];
  sEmit.on('text', (d) => gotRec.push(d));
  const mRec = await sEmit.finalMessage();
  assert.deepEqual(gotRec, ['第一段。', '第二段！']);

  const play = createCassetteModelClient({ mode: 'replay', file: join(dir, 'emit.json') });
  const sPlay = play.messages.stream({ model: 'deepseek-chat', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] });
  const gotPlay: string[] = [];
  sPlay.on('text', (d) => gotPlay.push(d));
  const mPlay = await sPlay.finalMessage();
  assert.deepEqual(gotPlay, ['第一段。', '第二段！'], '回放必须复现录制时的全部流式增量');
  assert.equal(mPlay.content.length, mRec.content.length);

  const sExtra = play.messages.stream({ model: 'deepseek-chat', max_tokens: 100, messages: [] });
  await assert.rejects(() => sExtra.finalMessage(), /缺少第 1 次调用/, '超出录制调用次数必须显式报错');

  // 成本账本
  const priced = createUsageCostTracker({ model: 'deepseek-flash', priceOverrides: { 'deepseek-flash': { in: 0.28, out: 0.42 } } });
  const wrapped = priced.wrapClient(fakeInner);
  await wrapped.messages.stream({ model: 'deepseek-flash', max_tokens: 50, messages: [] }).finalMessage();
  const expected = (120 * 0.28 + 30 * 0.42) / 1_000_000;
  assert.ok(Math.abs(priced.costUsd() - expected) < 1e-12, `定价模型应按真实 token 折算成本，实得 ${priced.costUsd()}`);

  const unpriced = createUsageCostTracker({ model: 'my-custom-unpriced-model', fallbackUsd: 0.01 });
  await unpriced.wrapClient(fakeInner).messages.stream({ model: 'my-custom-unpriced-model', max_tokens: 50, messages: [] }).finalMessage();
  assert.equal(unpriced.costUsd(), 0.01, '未定价模型必须记保守兜底成本而非 0（防止日预算静默失效）');

  const localZero = createUsageCostTracker({
    model: 'qwen-local', priceOverrides: { 'qwen-local': { in: 0, out: 0 } }, fallbackUsd: 0.01,
  });
  await localZero.wrapClient(fakeInner).messages.stream({ model: 'qwen-local', max_tokens: 50, messages: [] }).finalMessage();
  assert.equal(localZero.costUsd(), 0, '显式定价为 0 的本机模型应如实记 0');

  assert.ok(estimateTextCallCostUsd({ model: 'unknown-xyz', promptChars: 2000, outputChars: 500 }) >= 0.006);

  // 确保无 inner 的录制模式被拒绝
  assert.throws(() => createCassetteModelClient({ mode: 'record', file: join(dir, 'bad.json') }), /必须提供 inner/);

  console.log('✓ 模型录制/回放与成本账本全部离线断言通过');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
