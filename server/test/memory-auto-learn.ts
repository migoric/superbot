/**
 * 自动记忆沉淀与自动优化（去重/近义合并/防否定误并/强化晋升）纯单元测试（零网络）。
 */
import assert from 'node:assert/strict';
import { MemorySystem, memoryValueSimilarity, normalizeMemoryValue } from '../src/runtime/memory.js';
import { buildTaskAutoLearnMaterial, buildVerificationFailureMaterial, autoLearnFromVerificationFailure } from '../src/runtime/memory-auto-learn.js';

let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, `断言失败：${name}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

// 1. 任务自动提炼材料构建：只收正常成功任务，跳过过短输入
{
  const m = buildTaskAutoLearnMaterial({
    taskId: 't1',
    status: 'succeeded',
    spec: { options: { blackboard: { taskText: '以后周报都按三段式写，控制在 300 字内' } } },
    result: { finalText: '一、进展\n二、风险\n三、下周计划' },
  });
  ok('成功任务生成包含用户交代的提炼材料', Boolean(m && m.material.includes('三段式') && m.taskText.includes('周报')));
  ok('非成功任务不自动写入普通偏好记忆', buildTaskAutoLearnMaterial({ taskId: 't2', status: 'failed', spec: { options: { blackboard: { taskText: '我偏好中文汇报' } } } }) === null);
  ok('过短任务输入不触发自动提炼', buildTaskAutoLearnMaterial({ taskId: 't3', status: 'succeeded', spec: { options: { blackboard: { taskText: '好' } } } }) === null);
}

// 2. 归一化与相似度纯函数
{
  ok('归一化忽略空格标点与大小写', normalizeMemoryValue(' 汇报用中文。 ') === normalizeMemoryValue('汇报用中文') && memoryValueSimilarity('汇报用中文。', '汇报用中文') === 1);
}

// 3. optimize()：精确去重合并、近义合并、否定极性保护、scope 隔离、rule 保护、待确认不动
{
  let clock = 1_700_000_000_000;
  const mem = new MemorySystem({ file: ':memory:', now: () => clock });
  mem.writeFact('pref.lang1', '汇报都用中文', 'user', 't1', { kind: 'preference' });
  clock += 1000;
  mem.writeFact('pref.lang2', '汇报都用中文。', 'user', 't2', { kind: 'preference' });
  const r1 = mem.optimize();
  const activeLang = mem.list().filter((e) => !e.revoked && !e.needConfirm && e.value.includes('汇报都用中文'));
  ok('同值异 key 的标点差异重复被合并为 1 条', r1.merged >= 1 && activeLang.length === 1);
  ok('被合并条目标记 supersededBy 指向保留项', mem.list({ includeRevoked: true }).some((e) => e.revoked && e.supersededBy === activeLang[0]?.id));

  // 近义合并（高 bigram 重叠且无否定差异）
  const sim = memoryValueSimilarity('汇报内容先用中文写结论', '汇报内容先用中文写结论和摘要');
  void sim;
  const memNear = new MemorySystem({ file: ':memory:', now: () => clock });
  memNear.writeFact('pref.a', '周报都用三段式来写报告内容', 'user', 't1', { kind: 'preference' });
  memNear.writeFact('pref.b', '周报都用三段式来写报告内容要点', 'user', 't2', { kind: 'preference' });
  memNear.optimize();
  ok('高度近义的两条偏好合并为一条', memNear.list().filter((e) => !e.revoked).length === 1);

  // 否定语义保护
  const memNeg = new MemorySystem({ file: ':memory:', now: () => clock });
  memNeg.writeFact('pref.pos', '部署前可以先跑冒烟测试', 'user', 't1');
  memNeg.writeFact('pref.neg', '部署前不要先跑冒烟测试', 'user', 't2');
  memNeg.optimize();
  ok('带否定词与不带的条目绝不合并', memNeg.list().filter((e) => !e.revoked).length === 2);

  // scope 隔离 + rule 保护 + needConfirm 不动
  const memScope = new MemorySystem({ file: ':memory:', now: () => clock });
  memScope.writeFact('fact.global', '默认分支是 main', 'user', 'ui', { scope: { kind: 'global' } });
  memScope.writeFact('fact.bot', '默认分支是 main', 'user', 'ui', { scope: { kind: 'bot', id: 'coder' } });
  memScope.writeFact('rule:writer:r1', '周报都用中文', 'user', 'rule:writer:r1');
  memScope.writeFact('rule:writer:r2', '周报都用中文', 'user', 'rule:writer:r2');
  memScope.writePath('我偏好简洁汇报', 'user', 'ui', { persistPending: true });
  memScope.optimize();
  ok('不同作用域的同值事实不跨域合并', memScope.list().filter((e) => e.value === '默认分支是 main' && !e.revoked).length === 2);
  ok('专员规矩 rule: 记忆不参与合并以免与 rules.json 脱钩', memScope.list().filter((e) => e.key.startsWith('rule:') && !e.revoked).length === 2);
}

// 4. 重复观察到同一事实强化置信度并推动 working → episodic → profile 晋升
{
  let clock = 1_700_000_000_000;
  const mem = new MemorySystem({
    file: ':memory:',
    now: () => clock,
    extractor: {
      extract: (_text, _origin, source, at) => [{
        key: 'pref.fmt',
        value: '结果先给结论再给细节',
        tier: 'working' as const,
        origin: 'user' as const,
        source,
        at,
        confidence: 0.82,
        kind: 'preference' as const,
      }],
    },
  });
  const first = mem.writePath('结果先给结论再给细节', 'user', 't1');
  ok('首次写入偏好立即生效', first.written.length === 1 && mem.list()[0]?.tier === 'working');
  for (let i = 0; i < 3; i++) {
    clock += 60_000;
    mem.writePath('结果先给结论再给细节', 'user', `t${i + 2}`);
  }
  ok('重复观察到相同偏好只强化不重复入库', mem.list().length === 1 && (mem.list()[0]?.confidence ?? 0) >= 0.85);
  const opt = mem.optimize();
  ok('强化后 optimize 自动晋升记忆层级', opt.promoted >= 1 && mem.list()[0]?.tier !== 'working');
}

// 5. 零模型 RuleExtractor 识别明确「以后…都…」规矩，并按主题自动取代旧值
{
  const mem = new MemorySystem({ file: ':memory:', now: () => Date.now() });
  mem.writePath('以后周报都用三段式写，不要超过300字', 'user', 'auto-task:1');
  const first = mem.list().filter((e) => e.key.startsWith('guard.topic.'));
  ok('零模型兜底识别「以后…都…」明确规矩', first.length >= 1 && first.some((e) => e.value.includes('三段式')));
  // 用单句测试主题取代（避免上面一句多子句干扰主题 hash）
  const mem2 = new MemorySystem({ file: ':memory:', now: () => Date.now() });
  mem2.writePath('以后周报都用三段式', 'user', 'auto-task:1');
  mem2.writePath('以后周报都用四段式', 'user', 'auto-task:2');
  const activeRules = mem2.list().filter((e) => !e.revoked && e.key.startsWith('guard.topic.'));
  ok('同一主题的新规矩自动取代旧规矩', activeRules.length === 1 && activeRules[0]!.value.includes('四段式'));
}

// 6. 外部验收失败材料：带具体 issues 与判据（而非空泛「存在未满足项」），并走待确认闭环
const failRec = {
  taskId: 't_verify_fail',
  status: 'failed',
  spec: { options: { blackboard: { taskText: '写一份不超过300字的周报摘要', botId: 'writer', spaceId: 'sp1' } } },
  result: {
    verification: {
      status: 'issues_found',
      mode: 'rules',
      criteria: ['总字数控制在300字以内', '包含三段式结构'],
      issues: ['字数要求「300 字以内」，实际非空白字符约 418 个', '缺少第二段风险部分'],
    },
    struggle: { notable: true, repeatedInputs: 4, toolErrors: 1 },
  },
};
{
  const built = buildVerificationFailureMaterial(failRec);
  ok('验收失败材料包含具体未通过子项、判据与字数实测值', Boolean(built && built.issues.length === 2 && built.material.includes('418 个') && built.material.includes('缺少第二段风险部分') && built.material.includes('原定验收判据')));
  ok('验收失败材料明确标注非用户亲口偏好并要求 kind=guardrail', Boolean(built && built.material.includes('非用户亲口偏好') && built.material.includes('kind="guardrail"')));
  ok('验收通过且非打转任务不产生失败复盘材料', buildVerificationFailureMaterial({ taskId: 't_ok', status: 'succeeded', spec: { options: { blackboard: { taskText: '写周报' } } }, result: { verification: { status: 'passed', issues: [] } } }) === null);
  ok('已取消任务不产生验收复盘材料', buildVerificationFailureMaterial({ ...failRec, status: 'cancelled' }) === null);
  ok('打转-only 任务也带重复计数进入材料', Boolean(buildVerificationFailureMaterial({ taskId: 't_strug', status: 'failed', spec: { options: { blackboard: { taskText: '调研某主题' } } }, result: { struggle: { notable: true, repeatedInputs: 5, toolErrors: 2 } } })?.material.includes('5 次')));
}
{
  let capturedText = '';
  let capturedOrigin = '';
  const mem = new MemorySystem({
    file: ':memory:',
    extractor: {
      extract: () => [],
      async extractAsync(text, origin, _source, at) {
        capturedText = text;
        capturedOrigin = origin;
        return [{ key: 'guard.verify.wordlimit', value: '写摘要交付前先核对非空白字数不超上限再输出正文', tier: 'semantic' as const, origin, source: 'test', at, confidence: 0.88, kind: 'guardrail' as const, isClaim: false }];
      },
    },
  });
  const audits: Array<{ detail?: Record<string, unknown> }> = [];
  const rt = { memory: mem, audit: { append: (e: unknown) => audits.push(e as { detail?: Record<string, unknown> }) } };
  await autoLearnFromVerificationFailure(rt as never, failRec);
  const pending = mem.list({ onlyPending: true });
  ok('提炼器收到带具体验收子项的材料且 origin=inferred', capturedText.includes('418 个') && capturedOrigin === 'inferred');
  ok('guardrail 候选一律进入待确认区（0 条直接生效）并落审计', pending.length === 1 && pending[0]!.kind === 'guardrail' && mem.list({ onlyPending: false }).length === 1 && mem.list({}).filter((e) => !e.needConfirm).length === 0 && audits.length === 1 && Number(audits[0]!.detail?.pending) === 1);
  ok('确认前 recallPath 不召回该规矩', mem.recallPath('核对字数 上限 正文', { scope: { botId: 'writer' } }).injected.length === 0);
  mem.confirm(pending[0]!.id);
  ok('人工 confirm 后记忆在绑定专员作用域内生效并可召回', mem.recallPath('核对字数 上限 正文', { scope: { botId: 'writer' } }).injected.some((e) => e.id === pending[0]!.id && e.origin === 'inferred'));
  ok('该 bot 专属规矩不会泄漏召回给其他无关专员', mem.recallPath('核对字数 上限 正文', { scope: { botId: 'research' } }).injected.length === 0);
}

console.log(`\n${passed}/${passed} 项自动记忆与优化单元用例通过`);
