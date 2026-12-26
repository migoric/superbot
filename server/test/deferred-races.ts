/**
 * Deferred Promise 注入的确定性竞态测试（不靠 setTimeout 碰运气，精确控制 resolve 时机）：
 *  1. 上下文压缩模型摘要进行中（最长 30s）有新任务完成 → 新任务必须出现在压缩点之后的增量里，绝不永久丢失；
 *  2. 链上还有 running 任务时压缩被空闲门控拒绝，不调用摘要模型；
 *  3. buildContextText 超预算时丢老保新，最新一轮绝不被 break 掉；
 *  4. Steer 队列 drain 并发去重 + submit 失败不落 dispatched（磁盘上仍为 pending，重启可续）+ 429 不烧重试次数 + 幂等键稳定；
 *  5. 路由器 RouteDef.validate 真正接线：非法 body 400 且不执行 handler，合法 body 在 handler 里 readBody 仍能读到完整缓存。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { compactTaskChain, buildChainContextForDispatch } from '../src/tasks/chain-compact.js';
import { buildContextText } from '../src/tasks/context.js';
import { SteerQueueStore } from '../src/tasks/steer-queue.js';
import { createRouter, json, readBody, type RouteDef } from '../src/http/router.js';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tmp = mkdtempSync(join(tmpdir(), 'sb-deferred-races-'));
let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`✓ ${name}`);
}

try {
  await check('压缩摘要窗口内完成的任务不丢失（按 coveredTaskIds 快照水位判定增量）', async () => {
    const chainId = 'chain_compact_race';
    const tasksFile = join(tmp, 'compact-tasks.jsonl');
    const records: Array<Record<string, unknown>> = [
      {
        taskId: 't_before_1',
        status: 'succeeded',
        createdAt: 1000,
        updatedAt: 1000,
        spec: { options: { blackboard: { contextId: chainId, taskText: '第一轮调研目标' } } },
        result: { finalText: '第一轮交付结论：ABC' },
      },
    ];
    const gate = deferred<string | null>();
    let started = false;
    const p = compactTaskChain({
      allRecords: records,
      chainId,
      tasksFile,
      summarize: () => {
        started = true;
        return gate.promise;
      },
    });
    while (!started) await new Promise((r) => setImmediate(r));

    // 在 summarize 尚未返回的窗口内，t_late 完成并落盘
    records.push({
      taskId: 't_late_during_summary',
      status: 'succeeded',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      spec: { options: { blackboard: { contextId: chainId, taskText: '摘要进行期间用户又派的一单' } } },
      result: { finalText: '摘要窗口内完成的新交付结论_LATE_RACE_9911' },
    });
    gate.resolve('精炼压缩备忘正文：用户目标是产品调研，已确认核心结论 ABC，偏好简洁要点输出。');
    const res = await p;
    assert.ok('ok' in res, '压缩应当成功');
    const block = buildChainContextForDispatch(chainId, records, tasksFile);
    assert.ok(block && block.includes('精炼压缩备忘正文'), '注入块包含压缩备忘');
    assert.ok(block && block.includes('LATE_RACE_9911'), '摘要窗口内完成的新任务必须出现在增量轮次里');
  });

  await check('链上有在跑任务时压缩被空闲门控拒绝（不调用模型）', async () => {
    const chainId = 'chain_busy';
    let called = 0;
    const res = await compactTaskChain({
      allRecords: [{ taskId: 'r1', status: 'running', createdAt: 1, spec: { options: { blackboard: { contextId: chainId } } } }],
      chainId,
      tasksFile: join(tmp, 'busy.jsonl'),
      summarize: async () => { called++; return '不应被调用'; },
    });
    assert.ok('error' in res && res.error.includes('正在执行'));
    assert.equal(called, 0);
  });

  await check('承接上下文超预算时保留最新轮次（丢老保新，不 break 砍掉末尾）', () => {
    const recs = Array.from({ length: 8 }, (_, i) => ({
      taskId: `ctx_${i + 1}`,
      status: 'succeeded',
      createdAt: (i + 1) * 1000,
      spec: { options: { blackboard: { contextId: 'chain_ctx', taskText: `第${i + 1}轮要求标记_${'需'.repeat(400)}` } } },
      result: { finalText: `第${i + 1}轮交付_${'答'.repeat(4800)}` },
    }));
    const ctx = buildContextText(recs, 'chain_ctx') ?? '';
    assert.ok(ctx.includes('第8轮要求标记'), '最新第 8 轮必须在预算内');
    assert.ok(ctx.includes('第7轮要求标记'), '第 7 轮也应在预算内');
    assert.ok(!ctx.includes('第1轮要求标记'), '最早第 1 轮因预算不足应被舍弃');
  });

  await check('Steer 队列并发 drain 只提交一次，submit 失败不落 dispatched，429 不烧重试次数且幂等键恒定', async () => {
    const file = join(tmp, 'steer-race.json');
    const store = new SteerQueueStore({ file });
    const item = store.enqueue({ chainId: 'chain_sq', originTaskId: 'task_origin', spaceId: 'default', text: '跑完再补一页对比表' });

    // A) 并发 drain + 慢 submit：只放行一次
    const gate = deferred<{ taskId: string; coalesced: boolean }>();
    let calls = 0;
    const submitKeys: string[] = [];
    const slowSubmit = (async (_text: string, o: { idempotencyKey?: string }) => {
      calls += 1;
      submitKeys.push(String(o.idempotencyKey ?? ''));
      return gate.promise;
    }) as unknown as Parameters<typeof store.drain>[0]['submit'];
    const records: Array<Record<string, unknown>> = [];
    const d1 = store.drain({ records, submit: slowSubmit });
    const d2 = store.drain({ records, submit: slowSubmit });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1, '并发 drain 同一 chain 只能提交一次');
    gate.resolve({ taskId: 'task_new_1', coalesced: false });
    await Promise.all([d1, d2]);
    assert.equal(store.listForChain('chain_sq').find((x) => x.id === item.id)?.status, 'dispatched');

    // B) 提交失败：磁盘上不残留 dispatched，重开实例仍是 pending；429 不增加 attempts
    const item2 = store.enqueue({ chainId: 'chain_sq2', originTaskId: 'task_origin2', spaceId: 'default', text: '第二条排队交代' });
    await store.drain({
      records: [],
      submit: (async () => { throw Object.assign(new Error('额度超限'), { status: 429 }); }) as never,
    });
    const reloaded = new SteerQueueStore({ file });
    const afterFail = reloaded.listForChain('chain_sq2').find((x) => x.id === item2.id)!;
    assert.equal(afterFail.status, 'pending', 'submit 抛错后状态不得卡在 dispatched');
    assert.equal(afterFail.attempts, 0, '429 额度超限不得消耗失败重试次数');

    // C) 后续 drain 成功：幂等键与首次一致
    let usedKey = '';
    await reloaded.drain({
      records: [],
      submit: (async (_t: string, o: { idempotencyKey?: string }) => { usedKey = String(o.idempotencyKey ?? ''); return { taskId: 'task_ok_2', coalesced: false }; }) as never,
    });
    assert.equal(usedKey, `steer-q:${item2.id}`, '每次重试携带同一幂等键保证崩溃重试不双跑');
    assert.equal(reloaded.listForChain('chain_sq2').find((x) => x.id === item2.id)?.status, 'dispatched');
  });

  await check('RouteDef.validate 在 handler 前拦截非法 JSON 类型且合法请求 body 缓存可读', async () => {
    let handlerRan = 0;
    const defs: RouteDef[] = [{
      method: 'POST',
      pattern: '/demo',
      validate: (b) => (b.count !== undefined && typeof b.count !== 'number' ? 'count 必须是数字' : undefined),
      handler: async (req, res) => {
        handlerRan += 1;
        const body = await readBody(req);
        json(res, 200, { echoed: body.count });
      },
    }];
    const router = createRouter(defs);
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      void router.dispatch(req, res, { url: u, pathname: u.pathname, params: {} }).then((hit) => { if (!hit) json(res, 404, { error: 'nf' }); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      const bad = await fetch(`http://127.0.0.1:${port}/demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ count: 'not-a-number' }) });
      const badBody = (await bad.json()) as { error?: string };
      assert.equal(bad.status, 400);
      assert.ok(String(badBody.error).includes('count'));
      assert.equal(handlerRan, 0, 'validate 失败时 handler 不得执行');

      const good = await fetch(`http://127.0.0.1:${port}/demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ count: 42 }) });
      const goodBody = (await good.json()) as { echoed?: number };
      assert.equal(good.status, 200);
      assert.equal(goodBody.echoed, 42, 'handler 内 readBody 仍能读到完整请求体');
      assert.equal(handlerRan, 1);
    } finally {
      server.close();
    }
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\ndeferred 竞态测试全部通过（${passed} 组场景）`);
