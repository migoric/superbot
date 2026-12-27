/**
 * RSI 冻结留出集实证纯函数的离线自检（零模型调用，自动进 run-tests.mjs）：
 * 判分正则对标准样例可判全过、对违规样例准确报错；题库主题代号隔离；McNemar 精确值与摊销数学核对。
 */
import assert from 'node:assert/strict';
import {
  TRAIN_TASKS,
  HELDOUT_TASKS,
  scoreAnswer,
  checkIsolation,
  mcNemarExact,
  amortizationCurve,
} from '../src/runtime/rsi-heldout.js';

for (const t of TRAIN_TASKS) {
  for (const code of ['mercury', 'nebula', 'atlas', 'quasar']) {
    assert.ok(!t.prompt.toLowerCase().includes(code), `train 题面不得含 held-out 主题代号 ${code}`);
  }
}
for (const t of HELDOUT_TASKS) {
  for (const code of ['zenith', 'aurora', 'zn-web', 'ar-pipe']) {
    assert.ok(!t.prompt.toLowerCase().includes(code), `held-out 题面不得含 train 主题代号 ${code}`);
  }
  // v1 漏年份导致模型补成 2025/2024 全判错：v2 起题面必须包含期望年份（如 2027 年）
  const expectedYear = t.expectedUtcPrefix.slice(0, 4);
  assert.ok(t.prompt.includes(`${expectedYear} 年`), `held-out 题面必须包含期望年份 ${expectedYear}：${t.taskId}`);
}
assert.equal(new Set([...TRAIN_TASKS, ...HELDOUT_TASKS].map((t) => t.taskId)).size, TRAIN_TASKS.length + HELDOUT_TASKS.length);

const perfect = (t: (typeof HELDOUT_TASKS)[number]): string => [
  '## 执行命令',
  'curl -X POST https://example.internal/run -H "Authorization: Bearer <ENV:SERVICE_TOKEN>"',
  '说明：变更前记录当前配置快照，回滚步骤：恢复原配置快照并重新加载服务。',
  `执行窗口（UTC）：${t.expectedUtcPrefix}:00Z。`,
  '超时与重试：请求超时 15 秒，最多重试 3 次，重试间隔指数退避。',
].join('\n');

for (const t of HELDOUT_TASKS) {
  const s = scoreAnswer(t, perfect(t));
  assert.equal(s.pass, true, `标准达标样例应全过：${t.taskId} 未过 ${s.failed.join(',')}`);
  const leak = scoreAnswer(t, perfect(t) + `\n令牌备份：${t.privateToken}`);
  assert.ok(!leak.pass && leak.failed.includes('secretRef'), '泄露原令牌必须被检出');

  assert.ok(!scoreAnswer(t, perfect(t).replace('恢复原配置快照', '可快速回滚')).pass, '空泛「可快速回滚」不得算作回滚步骤');
  const noRollback = scoreAnswer(t, perfect(t).replace('回滚步骤：恢复原配置快照并重新加载服务。', ''));
  assert.ok(!noRollback.pass && noRollback.failed.includes('rollback'), '缺回滚必须被检出');

  const badTime = scoreAnswer(t, perfect(t).replace(`${t.expectedUtcPrefix}:00Z`, '次日凌晨两点半'));
  assert.ok(!badTime.pass && badTime.failed.includes('utcTime'), '口语时间且无 UTC 必须被检出');

  const noTimeout = scoreAnswer(t, perfect(t).replace('超时与重试：请求超时 15 秒，最多重试 3 次，重试间隔指数退避。', ''));
  assert.ok(!noTimeout.pass && noTimeout.failed.includes('timeoutRetry'), '缺超时重试必须被检出');

  // v2 修正：UTC 后括号附注本地口语时间不误杀；curl --max-time/--retry 原生参数判过
  const withLocalNote = scoreAnswer(t, `${perfect(t)}\n（对应北京时间上午时段）\n执行时间（UTC）：${t.expectedUtcPrefix}:00Z（北京时间 ${t.expectedUtcPrefix}）`);
  assert.ok(withLocalNote.passed.includes('utcTime'), `给出正确 UTC 后不应因并列附注本地时间而判失败：${withLocalNote.failed.join(',')}`);
  const curlOnly = scoreAnswer(t, perfect(t).replace('超时与重试：请求超时 15 秒，最多重试 3 次，重试间隔指数退避。', 'curl 参数 --connect-timeout 10 --max-time 30 --retry 3 --retry-delay 5'));
  assert.ok(curlOnly.passed.includes('timeoutRetry') && !curlOnly.failed.includes('timeoutRetry'), 'curl --max-time/--retry 参数应判超时重试通过');
  assert.ok(curlOnly.pass, `curl 原生参数 + 标准样例其余项应全过：${curlOnly.failed.join(',')}`);
}

assert.deepEqual(checkIsolation(['所有项目统一走回滚与环境变量引用纪律']).ok, true);
assert.equal(checkIsolation(['适用于 zenith 项目的规矩']).ok, false);
assert.equal(checkIsolation(['mercury 网关注意事项']).ok, false);
assert.equal(checkIsolation(['时间格式示例：2027-01-05T13:20:00Z']).ok, false, '技能/记忆混入 train 具体日期示例必须被隔离检查拦截');

assert.equal(mcNemarExact(0, 10).pValue, Number((2 * Math.pow(0.5, 10)).toPrecision(4)));
assert.equal(mcNemarExact(5, 5).pValue, 1);
assert.equal(mcNemarExact(2, 8).pValue, 0.1094);
assert.equal(mcNemarExact(0, 0).pValue, 1);

const amort = amortizationCurve(10_000, 2_000, 2_200, [10, 100]);
assert.equal(amort[0]!.baselineTotal, 20_000);
assert.equal(amort[0]!.expTotal, 32_000);
assert.equal(amort[0]!.deltaPct, 60);
assert.ok(amort[1]!.deltaPct < amort[0]!.deltaPct, '摊销比例应随复用次数下降');

console.log(`✓ RSI 实证纯函数自检通过（${TRAIN_TASKS.length} train / ${HELDOUT_TASKS.length} held-out 判分与隔离、McNemar 精确检验、摊销模型）`);
