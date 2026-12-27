/**
 * 任务视图适配层（tasks/task-view.ts）与降级登记表（runtime/degrade.ts）的离线单测：
 * - taskOutcomeOf 从嵌套的 spec.options.blackboard / usageTotal / result.verification 里提取终态摘要，
 *   缺省字段安全回退（不抛异常），tokens 支持 totalTokens 优先与分段求和兜底；
 * - 降级登记：首次重复累计次数、快照按最近更新排序、超上限淘汰最旧、reset 清空。
 */
import assert from 'node:assert/strict';
import { maybeTaskViewOf, taskOutcomeOf, taskViewOf, taskViewsOf } from '../src/tasks/task-view.js';
import { degradedSnapshot, noteDegraded, resetDegradedForTest } from '../src/runtime/degrade.js';

let passed = 0;
function ok(cond: unknown, msg: string): asserts cond {
  assert.ok(cond, msg);
  passed++;
}

function main(): void {
  // 1. 动态字段视图投影
  const raw = { taskId: 'task_a', status: 'succeeded', spec: { messages: [] } };
  const view = taskViewOf(raw);
  ok(view.taskId === 'task_a' && view.status === 'succeeded', 'taskViewOf 保留原字段');
  ok(maybeTaskViewOf(undefined) === undefined && maybeTaskViewOf(null) === undefined, 'maybeTaskViewOf 空值返回 undefined');
  ok(taskViewsOf([raw]).length === 1 && taskViewsOf([raw])[0]!.taskId === 'task_a', 'taskViewsOf 批量投影');

  // 2. 终态摘要：blackboard 路由信息 + 用量求和 + 验收问题
  const rec = {
    taskId: 'task_b',
    status: 'succeeded',
    createdAt: 1_000,
    finishedAt: 4_500,
    spec: {
      messages: [],
      options: {
        blackboard: {
          contextId: 'chain_1',
          routeDecision: { botId: 'writer' },
        },
      },
    },
    usageTotal: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 },
    result: { finalText: '正文', verification: { status: 'issues_found', issues: ['缺日期', 42, '未署名'] } },
  };
  const outcome = taskOutcomeOf(rec);
  ok(outcome.taskId === 'task_b' && outcome.status === 'succeeded', 'taskId/status 提取');
  ok(outcome.chainId === 'chain_1' && outcome.botId === 'writer', 'blackboard contextId 与 routeDecision.botId 提取');
  ok(outcome.tokens === 125, `分段用量求和为 125（实际 ${outcome.tokens}）`);
  ok(outcome.durationMs === 3_500, 'durationMs = finishedAt - createdAt');
  ok(outcome.verificationStatus === 'issues_found', '验收状态提取');
  ok(outcome.verificationIssues === '缺日期；未署名', '验收 issues 过滤非字符串并用分号拼接');

  // 3. totalTokens 优先；缺字段时安全回退
  const withTotal = taskOutcomeOf({ taskId: 't', status: 'failed', usageTotal: { totalTokens: 9, inputTokens: 100 } });
  ok(withTotal.tokens === 9, 'totalTokens 优先于分段求和');
  ok(withTotal.chainId === undefined && withTotal.botId === undefined && withTotal.durationMs === undefined, '缺省字段不凭空产生');
  ok(withTotal.verificationIssues === undefined, '非数组 issues 不产出拼接文本');
  const empty = taskOutcomeOf({});
  ok(empty.taskId === '' && empty.status === 'unknown' && empty.tokens === 0, '空记录安全回退');

  // 4. 降级登记表
  resetDegradedForTest();
  ok(degradedSnapshot().areas === 0 && degradedSnapshot().total === 0, '初始快照为空');
  noteDegraded('notify', new Error('boom'));
  noteDegraded('notify', new Error('boom-2'));
  noteDegraded('handoff', 'disk full');
  let snap = degradedSnapshot();
  ok(snap.areas === 2 && snap.total === 3, `两个降级域、总计 3 次（实际 ${snap.areas}/${snap.total}）`);
  ok(snap.entries[0]!.area === 'handoff' && snap.entries[0]!.lastMessage === 'disk full', '最近更新的降级域排在最前');
  const notify = snap.entries.find((e) => e.area === 'notify')!;
  ok(notify.count === 2 && notify.lastMessage === 'boom-2', '同域累计次数并刷新最后消息');
  for (let i = 0; i < 60; i++) noteDegraded(`area-${i}`, 'x');
  ok(degradedSnapshot().areas <= 40, '降级域数量有界（≤40）');
  resetDegradedForTest();
  ok(degradedSnapshot().total === 0, 'reset 清空登记');

  console.log(`task-view-degrade.ts 通过（${passed} 项断言）`);
}

try {
  main();
} catch (e) {
  console.error('task-view-degrade.ts 失败：', e);
  process.exit(1);
}
