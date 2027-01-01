/**
 * 评审修复专项离线回归（覆盖 refreshOnline 分叉补偿、noteDegraded、首尾截断、蒸馏尾部证据、
 * 沙盒 canary 可见性对齐、成对盲评位置偏差抗性与门禁接入、真实蒸馏成本与样本消耗时机）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotDef } from '../src/bots/bots.js';
import type { AutoAgentMeta } from '../src/bots/auto-agent-spec.js';
import { resetDegradedForTest, degradedSnapshot } from '../src/runtime/degrade.js';
import { sliceHeadTail } from '../src/runtime/text-slice.js';
import { deriveExpectFromPrompt, fullTaskTextOf, userPromptTextOf } from '../src/runtime/skill-eval/eval-suite.js';
import { distillSkillProposal } from '../src/runtime/skill-distill.js';
import { distillAgentDraft } from '../src/runtime/agent-evolution/distill-agent.js';
import { SkillStore, composeSkillMd } from '../src/runtime/skill-store.js';
import { SkillCatalog } from '../src/tools/skill-catalog.js';
import { writeIsolatedStore } from '../src/runtime/skill-eval/runner-adapter.js';
import { runContentPairwiseJudge } from '../src/runtime/skill-eval/pairwise-judge.js';
import type { SampleRecord } from '../src/runtime/skill-eval/runner-adapter.js';
import { SkillValidationRunner } from '../src/runtime/skill-eval/validate-service.js';
import { AutoSkillEvolutionEngine } from '../src/runtime/skill-evolution/engine.js';
import { AutoAgentEvolutionEngine, type AutoAgentEvolutionDeps } from '../src/runtime/agent-evolution/engine.js';

let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const tmp = mkdtempSync(join(tmpdir(), 'sb-review-fixes-'));
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ } });
let clock = 1_757_000_000_000;

function sample(caseName: string, split: 'train' | 'holdout', text: string, tag: string): SampleRecord {
  return { caseName, split, task: `题目_${caseName}`, tools: [], loadedSkillIds: [], bashCalls: 0, tokens: 10, durationMs: 5, textPreview: tag, finalText: text };
}

const makeAgentSpec = (name: string) => ({
  subagentName: name, inputKey: 'task', description: '合同风险清单与严格格式审查任务交给该专员处理',
  systemPrompt: '你负责合同审查与修订。必须按编号步骤先核对违约条款、付款条件与解除条件，再输出风险清单；严格遵循用户给定的行数、格式与禁解释约束；不输出多余说明、不编造法条；交付前逐条核对字数与禁输出项。工作规程须包含触发条件、执行步骤、边界禁项与自检清单，信息不足时明确说明缺口而不臆造事实。',
  toolMenu: 'skills' as const, maxIterations: 5,
});

const GOOD_AGENT_DRAFT = { name: '合同审校', role: '合同审校', brief: '审查合同风险并严格按格式输出', skills: ['合同审查'], spec: makeAgentSpec('agent_mock') };

function agentDeps(dirName: string, bots: Map<string, BotDef>, records: Array<Record<string, unknown>>, overrides: Partial<AutoAgentEvolutionDeps> = {}): AutoAgentEvolutionDeps {
  const store = new SkillStore({ dir: join(tmp, `${dirName}-sk`), now: () => clock });
  return {
    store, stateFile: join(tmp, `${dirName}-state.json`),
    listBots: () => [...bots.values()],
    saveAutoBot: (input) => {
      const b: BotDef = { id: `b_${bots.size + 1}`, name: input.name, role: input.role, brief: input.brief, hue: 1, kind: 'text', builtin: false, skills: input.skills, agent: 'agentia', createdAt: clock, autoAgent: { version: 1, status: input.status, createdBy: 'auto', sourceTaskIds: input.sourceTaskIds, spec: input.spec, canaryStartedAt: clock } };
      bots.set(b.id, b);
      return b;
    },
    patchAutoAgent: (id, patch) => {
      const b = bots.get(id);
      if (!b?.autoAgent) return null;
      const nb: BotDef = { ...b, autoAgent: { ...b.autoAgent, ...patch } };
      bots.set(id, nb);
      return nb;
    },
    removeBot: (id) => { bots.delete(id); },
    listRecords: async () => records,
    listFeedback: () => [],
    refreshOnline: async () => {},
    audit: () => {},
    now: () => clock,
    distill: async (input) => ({ ok: true, draft: { ...GOOD_AGENT_DRAFT, spec: makeAgentSpec(input.subagentName) } }),
    verify: async () => ({ verdict: 'pass', scoreBaseline: 50, scoreCandidate: 85, delta: 35, tokenOverheadPct: 4, delegationPct: 60, holdoutDelegatedSamples: 2, costUsd: 0.05, report: '门禁判定：通过' }),
    baselinePreflight: async () => ({ passRate: 0.5, sampleCount: 8, costUsd: 0.01, ruleCoverage: 1 }),
    ...overrides,
  };
}

const FAIL_PROMPTS = [1, 2, 3, 4, 5, 6].map((i) => `审查第${i}批供应商采购合同的违约责任与自动续约条款，只输出不超过5行的风险清单，不要任何解释说明`);
const failRecords = FAIL_PROMPTS.map((p, i) => ({
  taskId: `f_${i}`, status: 'failed', createdAt: clock - (i + 1) * 10_000,
  spec: { messages: [{ role: 'user', content: p }], options: { blackboard: { taskText: p, botId: 'research' } } },
  result: { stopReason: 'end_turn', finalText: `风险一\n风险二\n超出五行的额外补充说明段落${i}`, verification: { status: 'issues_found', issues: ['行数超限'] } },
}));

// ---- 1. refreshOnline 失败补偿重试（磁盘改了但 Router 未重建时，下一 tick 必须补刷成功） ----
resetDegradedForTest();
{
  const store = new SkillStore({ dir: join(tmp, 'sk-refresh-guard'), now: () => clock });
  const sk = store.saveProposal({ name: '补偿手艺', description: '补偿', content: composeSkillMd('补偿手艺', '简介', '正文规程'), triggers: ['补偿'] });
  store.approve(sk.id, { version: 1, canary: true, ratio: 0.2 });
  for (let i = 0; i < 5; i++) store.recordUse(sk.id, `u_${i}`);
  let refreshCalls = 0;
  const eng = new AutoSkillEvolutionEngine({
    store, validationRunner: new SkillValidationRunner({ maxConcurrent: 1 }), stateFile: join(tmp, 'sk-refresh-state.json'),
    listRecords: async () => [], listFeedback: () => [],
    refreshOnline: async () => { refreshCalls += 1; if (refreshCalls <= 2) throw new Error('模拟 Router 构建超时'); },
    audit: () => {}, now: () => clock,
  });
  eng.updateConfig({ canaryWindowMs: 60_000 });
  clock += 61_000;
  await eng.guardOnlineSkills();
  ok('转正落盘后首次 refreshOnline 失败：状态已 active 但线上刷新欠账已记 degraded', store.get(sk.id)?.status === 'active' && refreshCalls === 1 && degradedSnapshot().entries.some((d) => d.area === 'evolution:skill-router-refresh'));
  // 下一轮状态已无变化（changed=0），靠 pending 欠账自动重试；第一次重试再失败，第二次成功
  await eng.tick();
  await eng.tick();
  ok('后续两轮 tick 在 guard 零变更情况下持续补刷直到成功（pending 清除）', refreshCalls === 3 && store.get(sk.id)?.status === 'active');

  // 验证不再 pending：再 tick 不应增加 refresh 次数
  await eng.tick();
  ok('补偿成功后不再重复无谓重建 Router', refreshCalls === 3);
}

// ---- 2. 进化 tick 内部异常必须登记 noteDegraded 而非空 catch 静默 ----
{
  resetDegradedForTest();
  const bots = new Map<string, BotDef>();
  const deps = agentDeps('ag-tick-err', bots, [], {
    listRecords: async () => { throw new Error('模拟 listRecords IO 故障'); },
  });
  const eng = new AutoAgentEvolutionEngine(deps);
  await eng.tick();
  ok('Agent tick 内 listRecords 抛错被捕获并登记 evolution:agent-tick 到 /healthz.degraded', degradedSnapshot().entries.some((d) => d.area === 'evolution:agent-tick'));
}

// ---- 3. 首尾截断保住长文末尾约束，且代理对不被劈开 ----
{
  const tailRule = '要求：不超过3行，只输出结果，不要解释';
  const longPrompt = `请阅读以下材料：${'甲🚀乙丙丁'.repeat(500)}\n\n${tailRule}`;
  const r = { spec: { messages: [{ role: 'user', content: longPrompt }], options: { blackboard: { taskText: longPrompt } } } };
  const full = fullTaskTextOf(r);
  const user = userPromptTextOf(r);
  const exp = deriveExpectFromPrompt(user);
  ok('近 4000 字长文末尾格式约束经首尾截断后仍完整保留并提取出 3 行正则', full.length <= 1_600 && full.includes(tailRule) && Boolean(exp.matches) && new RegExp(exp.matches).test('一\n二\n三') && !new RegExp(exp.matches).test('一\n二\n三\n四'));
  const emojiSliced = sliceHeadTail('🚀'.repeat(300), 121, 0.5);
  ok('sliceHeadTail 截断后长度不超上限且无落单 UTF-16 代理项', emojiSliced.length <= 121 && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiSliced));
}

// ---- 4. 蒸馏输入包含失败产物尾部证据（不再只看前 500/800 字） ----
{
  const tailMarker = 'TAIL_REDLINE_VIOLATION_XYZ';
  const longOutput = `开头看起来正常：\n${'正文段落内容。\n'.repeat(220)}\n${tailMarker}\n多余总结附录`;
  const records = [{
    taskId: 'dist_fail_1', status: 'succeeded', createdAt: clock,
    spec: { messages: [{ role: 'user', content: '总结要求不超过4行不要解释' }], options: { blackboard: { taskText: '总结要求不超过4行不要解释', botId: 'research' } } },
    result: { finalText: longOutput },
  }];
  let capturedPrompt = '';
  const store = new SkillStore({ dir: join(tmp, 'sk-distill-tail'), now: () => clock });
  await distillSkillProposal(
    { records, skillIds: ['dist_fail_1'], sourceMode: 'failure', failureReasons: { dist_fail_1: ['用户点踩：末尾加了多余总结附录'] } },
    store,
    {
      structured: async (prompt) => {
        capturedPrompt = prompt;
        return { name: '限项避坑', description: '简介', triggers: ['总结'], bodyMarkdown: '一、严格核对行数；二、禁止任何尾部总结附录；三、交付前逐项自检字数与禁输出要求是否满足。'.repeat(3) };
      },
      text: async () => null,
    },
  );
  ok('Skill 失败蒸馏 prompt 含 1600 字之后的尾部问题标记与点踩原因', capturedPrompt.includes(tailMarker) && capturedPrompt.includes('末尾加了多余总结附录'));

  let agentPrompt = '';
  await distillAgentDraft(
    { subagentName: 'agent_tail', sharedTerms: ['合同', '风险'], digests: [{ taskText: '审查合同只给5行'.repeat(80), failureReasons: ['点踩原因：结尾越界补充免责声明'], finalExcerpt: longOutput, status: 'failed' }], existingBotSummaries: [] },
    { allowMainFallback: false },
    {
      structured: async (prompt) => {
        agentPrompt = prompt;
        return { name: GOOD_AGENT_DRAFT.name, role: GOOD_AGENT_DRAFT.role, brief: GOOD_AGENT_DRAFT.brief, skills: ['合同'], description: GOOD_AGENT_DRAFT.spec.description, systemPrompt: GOOD_AGENT_DRAFT.spec.systemPrompt, toolMenu: 'skills', maxIterations: 5 };
      },
      text: async () => null,
    },
  );
  ok('Agent 专员蒸馏 prompt 含尾部问题标记、首尾省略标记与完整点踩原因', agentPrompt.includes(tailMarker) && agentPrompt.includes('中段省略') && agentPrompt.includes('点踩原因：结尾越界补充免责声明'));
}

// ---- 5. 沙盒候选手艺按 canary 可见性（不进静态 promptSummary，但 list_skills/load_skill 可发现且桶内 100% 可读） ----
{
  const dir = join(tmp, 'sandbox-store');
  const sStore = writeIsolatedStore(dir, [
    { id: 'sk_active', name: '正式手艺甲', description: '正式简介', content: '正式正文内容', triggers: ['正式'], ownerBots: [], status: 'active' },
    { id: 'sk_cand', name: '候选灰度手艺乙', description: '候选简介', content: '候选正文内容', triggers: ['候选'], ownerBots: [], status: 'canary' },
  ]);
  const emptyClaude = join(tmp, 'empty-claude');
  const catalog = new SkillCatalog({ store: sStore, claudeDir: emptyClaude, projectRoots: () => [] });
  const summary = catalog.promptSummary();
  const listed = catalog.listFiltered(undefined, 'ctx_a').map((x) => x.id);
  const read = catalog.readSkill('superbot:sk_cand', { taskId: 'task_a', bucketKey: 'ctx_a' });
  ok('沙盒候选 canary 不进静态 promptSummary（对齐线上），但在 list_skills 可见且 load_skill 桶内可读', !summary.includes('候选灰度手艺乙') && summary.includes('正式手艺甲') && listed.includes('superbot:sk_cand') && Boolean(read?.content.includes('候选正文内容')) && !read?.canaryMiss);
}

// ---- 6. 成对盲评：位置偏差被抵消、真实内容劣化被拦截 ----
{
  const base = [sample('ho_1', 'holdout', '基准完整正文内容良好', 'b'), sample('ho_2', 'holdout', '基准完整正文内容良好2', 'b2')];
  const cand = [sample('ho_1', 'holdout', '候选正文内容', 'c'), sample('ho_2', 'holdout', '候选正文内容2', 'c2')];
  const biased = await runContentPairwiseJudge({ baselineSamples: base, candidateSamples: cand }, {
    complete: async <T,>() => ({ winner: 'A', reason: 'bias to first' } as T),
  });
  ok('模型永远选位置 A 时，经 A/B 交换双轮核对全部判平局而不误判候选胜/负', biased.ties === 2 && biased.verdict === 'pass' && biased.candidateWins === 0 && biased.baselineWins === 0);

  const honest = await runContentPairwiseJudge({ baselineSamples: base, candidateSamples: cand }, {
    complete: async <T,>(prompt: string) => {
      const aPos = prompt.indexOf('【答案 A】');
      const aPart = prompt.slice(aPos, prompt.indexOf('【答案 B】'));
      return { winner: aPart.includes('基准完整') ? 'A' : 'B', reason: 'mock' } as T;
    },
  });
  ok('候选内容明显劣于基线时（交换位置后两轮仍一致选基线）→ 盲评判 fail', honest.baselineWins === 2 && honest.candidateWins === 0 && honest.verdict === 'fail');
}

// ---- 7. Skill 门禁接入内容盲评 + 真实蒸馏成本记账 ----
{
  const PROMPTS = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `合同审查风险清单：请按不超过5行输出风险条目与修订意见（法务第${i + 1}批供应商采购补充协议，金额${100 + i}万，只要清单）`);
  const records = PROMPTS.map((p, i) => ({
    taskId: `g_${i}`, status: 'succeeded', createdAt: clock - i * 10_000,
    spec: { messages: [{ role: 'user', content: p }], options: { blackboard: { taskText: p, botId: 'research' } } },
    result: { stopReason: 'end_turn', finalText: '风险一：违约责任上限偏低需上调；风险二：付款节点与验收标准脱节；风险三：单方解除权未设提前通知期；风险四：争议管辖地约定不利。' },
  }));
  const mk = (dirName: string, judgeVerdict: 'pass' | 'fail', scoreC: number, contentJudgeEnabled = true) => {
    const st = new SkillStore({ dir: join(tmp, `${dirName}-store`), now: () => clock });
    let judgeCalls = 0;
    const eng = new AutoSkillEvolutionEngine({
      store: st, validationRunner: new SkillValidationRunner({ maxConcurrent: 1 }), stateFile: join(tmp, `${dirName}-st.json`),
      listRecords: async () => records, listFeedback: () => [], refreshOnline: async () => {}, audit: () => {}, now: () => clock,
      distill: async (input) => {
        const s = st.saveProposal({ name: '盲评手艺', description: '测试', content: composeSkillMd('盲评手艺', '简介', '正文规程'), triggers: ['审查合同'], sourceTaskIds: input.skillIds });
        return { skill: s, content: 'content', sourceTaskIds: input.skillIds ?? [], costUsd: 0.031 };
      },
      validate: async () => ({ version: 1, at: clock, mode: 'harness', scoreBaseline: 60, scoreCandidate: scoreC, delta: scoreC - 60, tokenOverheadPct: 3, verdict: 'pass', securityPass: true, securityIssues: [], sampleTaskIds: [], simulated: false, costUsd: 0.02, report: '门禁判定：通过' }),
      contentJudge: async () => { judgeCalls += 1; return { verdict: judgeVerdict, candidateWins: judgeVerdict === 'pass' ? 3 : 0, baselineWins: judgeVerdict === 'pass' ? 0 : 3, ties: 1, evaluatedPairs: 4, costUsd: 0, summary: judgeVerdict === 'pass' ? '盲评非劣通过' : '盲评否决：内容劣于基线' }; },
    });
    eng.updateConfig({ contentJudgeEnabled });
    return { eng, judgeCalls: () => judgeCalls, st };
  };

  const flatPass = mk('flat-judge-pass', 'pass', 60);
  const rFlat = await flatPass.eng.runOnceManual();
  ok('规则通过率持平（gainOk=false）但盲评候选胜 3:0 且 token 开销 ≤15% → 允许放行进入 canary', rFlat.outcome === 'completed' && flatPass.st.get(rFlat.skillId!)?.status === 'canary' && flatPass.judgeCalls() === 1);
  ok('预算账本使用蒸馏真实成本（0.031+0.02）而非硬编码 $0.005 常数', Math.abs(flatPass.eng.getSnapshot().budget24h.costUsd24h - 0.051) < 1e-9);

  const veto = mk('judge-veto', 'fail', 90);
  const rVeto = await veto.eng.runOnceManual();
  ok('规则增益虽达标（60→90）但盲评判候选内容劣于基线 → 否决并保持 draft 不上线', veto.st.get(rVeto.skillId!)?.status === 'draft' && veto.eng.getSnapshot().events.some((e) => e.kind === 'proposal_rejected' && e.summary.includes('盲评')));

  const off = mk('judge-off', 'fail', 90, false);
  await off.eng.runOnceManual();
  ok('contentJudgeEnabled=false 时完全跳过盲评调用', off.judgeCalls() === 0);
}

// ---- 8. Agent 蒸馏失败/验证被否不永久消耗样本任务，过门才消耗；真实成本入账 ----
{
  const wBots = new Map<string, BotDef>();
  const stateFile = join(tmp, 'ag-consume-state.json');
  const deps = agentDeps('ag-consume', wBots, failRecords, {
    stateFile,
    distill: async () => ({ ok: false, error: '模拟蒸馏模型返回不合规 JSON', costUsd: 0.023 }),
  });
  const e1 = new AutoAgentEvolutionEngine(deps);
  await e1.runOnceManual();
  const s1 = JSON.parse(readFileSync(stateFile, 'utf8')) as { state: { consumedTaskIds: string[]; spendLog: Array<{ costUsd: number; kind: string }> } };
  const distillSpend = s1.state.spendLog.find((e) => e.kind === 'distill')?.costUsd ?? 0;
  ok('Agent 蒸馏失败时不永久写入 consumedTaskIds，且按真实成本 0.023 记账', s1.state.consumedTaskIds.length === 0 && Math.abs(distillSpend - 0.023) < 1e-9);

  const wBots2 = new Map<string, BotDef>();
  const deps2 = agentDeps('ag-consume2', wBots2, failRecords, {
    verify: async () => ({ verdict: 'fail', scoreBaseline: 70, scoreCandidate: 65, delta: -5, tokenOverheadPct: 10, delegationPct: 40, holdoutDelegatedSamples: 1, costUsd: 0.06, report: '门禁判定：否决' }),
  });
  await new AutoAgentEvolutionEngine(deps2).runOnceManual();
  const s2 = JSON.parse(readFileSync(deps2.stateFile, 'utf8')) as { state: { consumedTaskIds: string[] } };
  ok('Agent 沙盒验证被否决时同样不永久烧掉来源任务 ID', s2.state.consumedTaskIds.length === 0 && wBots2.size === 0);

  const wBots3 = new Map<string, BotDef>();
  const deps3 = agentDeps('ag-consume3', wBots3, failRecords);
  await new AutoAgentEvolutionEngine(deps3).runOnceManual();
  const s3 = JSON.parse(readFileSync(deps3.stateFile, 'utf8')) as { state: { consumedTaskIds: string[] } };
  ok('Agent 过门落盘后正式消耗来源任务 ID（防重复提案）', wBots3.size === 1 && s3.state.consumedTaskIds.length >= 3);

  // 人工 action 在 refreshOnline 失败时下次 tick 也会补刷
  let refreshOk = false;
  let refreshTried = 0;
  const b3 = [...wBots3.values()][0]!;
  const deps4 = { ...deps3, refreshOnline: async () => { refreshTried += 1; if (!refreshOk) throw new Error('router busy'); } };
  const e4 = new AutoAgentEvolutionEngine(deps4);
  await e4.humanAction(b3.id, 'promote');
  ok('人工 promote 时 Router 重建失败被捕获不抛错，但已标欠账', refreshTried === 1 && wBots3.get(b3.id)?.autoAgent?.status === 'active');
  refreshOk = true;
  await e4.tick();
  ok('下一次 tick 自动补刷人工操作欠账的 Router 重建', refreshTried === 2);
}

console.log(`\n[rsi-review-fixes] 全部通过：${passed} 项断言`);
