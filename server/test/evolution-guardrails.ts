/**
 * 自动进化防浪费与口径守护离线测试：
 * 1) 失败源过滤配额欠费/鉴权/限流/网络运行报错等非手艺失败（只炼模型正常产出但交付翻车的返工经验）；
 * 2) 基线低采样预检：裸基线通过率 ≥ 阈值时跳过候选回放（Agent 连蒸馏也跳过），且不占提案配额、不永久消耗任务来源；
 * 3) 手艺灰度首个窗口零加载自动延长一次观察窗，第二次仍零加载才按原规则转正。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotDef } from '../src/bots/bots.js';
import { composeSkillMd, SkillStore } from '../src/runtime/skill-store.js';
import { SkillValidationRunner } from '../src/runtime/skill-eval/validate-service.js';
import { buildSkillEvalSuite } from '../src/runtime/skill-eval/eval-suite.js';
import { isInfrastructureFailureRecord } from '../src/runtime/skill-eval/failure-filter.js';
import { AutoSkillEvolutionEngine } from '../src/runtime/skill-evolution/engine.js';
import { buildFailurePool } from '../src/runtime/skill-evolution/failure-candidates.js';
import { patchAutoEvolutionConfig } from '../src/runtime/skill-evolution/config.js';
import { patchAutoAgentConfig } from '../src/runtime/agent-evolution/config.js';
import { AutoAgentEvolutionEngine, type AutoAgentEvolutionDeps } from '../src/runtime/agent-evolution/engine.js';
import { selectAgentCluster } from '../src/runtime/agent-evolution/candidates.js';
import type { AutoAgentSpec } from '../src/bots/auto-agent-spec.js';
import type { FeedbackEvent } from '../src/runtime/feedback-ledger.js';

let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const tmp = mkdtempSync(join(tmpdir(), 'sb-test-guardrails-'));
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ } });
let clock = 1_756_000_000_000;

const CONTRACT_PROMPTS = [0, 1, 2, 3, 4, 5].map((i) =>
  `审查供应商续约合同第${i + 1}号补充协议的违约责任条款，只输出不超过4行的风险清单，不要任何解释说明（批次${i}）`);

function rec(id: string, i: number, opts: { infra403?: boolean; infraErrNoText?: boolean; down?: boolean; ok?: boolean; at?: number } = {}): Record<string, unknown> {
  const status = opts.ok ? 'succeeded' : 'failed';
  const result: Record<string, unknown> = opts.ok
    ? { stopReason: 'end_turn', finalText: '风险一：违约金偏高\n风险二：自动续约\n风险三：管辖不利\n风险四：退出困难' }
    : opts.infra403
      ? { stopReason: 'error', error: { type: 'api', message: 'Anthropic 请求失败（HTTP 403）：{"error":{"type":"permission_error","message":"You\'ve reached your usage limit for this billing cycle. resource_exhausted: insufficient balance"}}' } }
      : opts.infraErrNoText
        ? { stopReason: 'error', error: { type: 'provider_stream', message: 'stream disconnected unexpectedly' } }
        : { stopReason: 'end_turn', finalText: '风险一：违约金偏高\n补充说明：以上仅供参考，建议咨询专业律师进一步确认细节。', verification: { status: 'issues_found', issues: ['超出4行且含解释段落'] } };
  return {
    taskId: id, status, createdAt: opts.at ?? clock - i * 10_000,
    spec: { messages: [{ role: 'user', content: CONTRACT_PROMPTS[i % CONTRACT_PROMPTS.length] }], options: { blackboard: { taskText: CONTRACT_PROMPTS[i % CONTRACT_PROMPTS.length], botId: 'research' } } },
    result,
  };
}

const fb = (id: string, taskId: string, signal: FeedbackEvent['signal'], at: number, text?: string): FeedbackEvent =>
  ({ id, taskId, signal, at, ...(text ? { text } : {}) });

// ---- 1. 基建失败过滤 ----
console.log('[Guardrail 1] 非手艺失败源过滤');
const mixedRecords = [
  ...[0, 1, 2].map((i) => rec(`infra403_${i}`, i, { infra403: true })),
  ...[0, 1].map((i) => rec(`infraErr_${i}`, i, { infraErrNoText: true })),
  ...[0, 1, 2, 3].map((i) => rec(`craft_${i}`, i, { at: clock - 500_000 - i * 1000 })),
  rec('down_ok_1', 0, { ok: true }),
  rec('clean_ok_1', 2, { ok: true }),
];
const pool = buildFailurePool(mixedRecords, [fb('fb_d', 'down_ok_1', 'task_criticized', clock, '说了不要解释还是加了补充说明')]);
ok('403 欠费与无正文运行报错任务全部不入失败池', pool.every((t) => !t.id.startsWith('infra')) && isInfrastructureFailureRecord(mixedRecords[0]!) && isInfrastructureFailureRecord(mixedRecords[3]!));
ok('正常交付但被点踩 / 交付超格式任务保留入池，干净成功不入池', pool.length === 5 && pool.some((t) => t.id === 'down_ok_1') && !pool.some((t) => t.id === 'clean_ok_1'));

// 即使把欠费任务 ID 塞进版本 sourceTaskIds，failure 评测集 train 也不会拿它充数
const fakeSkill = new SkillStore({ dir: join(tmp, 'sk-filter'), now: () => clock }).saveProposal({
  name: '合同格式红线', description: '合同审查格式自检', content: composeSkillMd('合同格式红线', '格式', '只输出四行正文'), triggers: ['合同'], sourceTaskIds: ['infra403_0', 'infra403_1', 'craft_0'], sourceKind: 'failure',
});
const suite = buildSkillEvalSuite({ skill: fakeSkill, records: mixedRecords, sourceMode: 'failure' });
ok('failure 评测集 train 自动剔除欠费来源任务', suite.cases.filter((c) => c.split === 'train').every((c) => c.taskId !== 'infra403_0' && c.taskId !== 'infra403_1'));

const agentPool = buildFailurePool(mixedRecords, [fb('fb_d2', 'down_ok_1', 'task_criticized', clock, '又写超了')]);
const agentPick = selectAgentCluster({
  failPool: agentPool, records: mixedRecords, state: { lastTickAt: 0, lastAutoRunAt: 0, lastManualRunAt: 0, runningSince: null, lastRunSummary: '', consumedTaskIds: [], attemptedFingerprints: {}, spendLog: [], events: [] },
  minSourceTasks: 3, now: clock, fingerprintCooldownMs: 1000, existingAutoBots: [],
});
ok('Agent 专员选簇与留出盲测池均不含基建故障任务', agentPool.length === 5 && (!agentPick || !agentPick.holdoutIds.some((id) => id.startsWith('infra'))));

// ---- 2. 基线预检跳过 ----
console.log('[Guardrail 2] 基线低采样预检跳过');

// Skill：蒸馏后先跑预检，passRate=1.0 ≥ 0.95 → 不跑 runValidate、不永久消费失败来源任务
const skillStore = new SkillStore({ dir: join(tmp, 'sk-preflight'), now: () => clock });
let skillValidateCalls = 0;
let skillPreflightCalls = 0;
let skillDistillCalls = 0;
const craftRecs = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => rec(`sc_${i}`, i, { at: clock - i * 20_000 }));
const skillEng = new AutoSkillEvolutionEngine({
  store: skillStore,
  validationRunner: new SkillValidationRunner({ maxConcurrent: 2 }),
  stateFile: join(tmp, 'sk-pre-state.json'),
  listRecords: async () => craftRecs,
  listFeedback: () => [],
  refreshOnline: async () => {},
  audit: () => {},
  now: () => clock,
  distill: async (input) => {
    skillDistillCalls += 1;
    const s = skillStore.saveProposal({
      name: input.sourceMode === 'failure' ? '合同避坑红线' : '合同提炼', description: '合同清单交付自检', content: composeSkillMd('合同避坑红线', '合同', '四行正文'),
      triggers: ['合同审查'], sourceTaskIds: input.skillIds, sourceKind: input.sourceMode,
    });
    return { skill: s, content: composeSkillMd('合同避坑红线', '合同', '四行正文'), sourceTaskIds: input.skillIds ?? [] };
  },
  baselinePreflight: async () => { skillPreflightCalls += 1; return { passRate: 1, sampleCount: 8, costUsd: 0.011 }; },
  validate: async () => {
    skillValidateCalls += 1;
    return { version: 1, at: clock, mode: 'harness', scoreBaseline: 100, scoreCandidate: 100, delta: 0, tokenOverheadPct: 20, verdict: 'fail', securityPass: true, securityIssues: [], sampleTaskIds: [], simulated: false, costUsd: 0.2, report: '门禁判定：未通过' };
  },
});
const sr1 = await skillEng.runOnceManual();
const skSnap1 = skillEng.getSnapshot();
ok('Skill 基线预检通过率 100% ≥95% 时跳过完整对照回放且技能保持 draft 不上线', sr1.outcome === 'skipped' && skillPreflightCalls === 1 && skillValidateCalls === 0 && skSnap1.counts.draft === 1 && skSnap1.counts.canary === 0);
ok('Skill 预检跳过只记预检成本与 7 天指纹冷却，不永久消耗失败来源任务 ID', skSnap1.budget24h.costUsd24h > 0.01 && skSnap1.events[0]?.kind === 'proposal_skipped' && skSnap1.lastRunSummary.includes('基线低采样预检'));
// 越过 7 天指纹冷却后同一批失败任务仍能再次成簇进入预检，证明未被 consumedFailureTaskIds 永久烧掉
clock += 7 * 24 * 3_600_000 + 60_000;
await skillEng.runOnceManual();
ok('7 天指纹冷却过后同一批失败任务未被永久消耗（可再次进入预检，蒸馏计数 +1）', skillDistillCalls === 2 && skillPreflightCalls === 2 && skillValidateCalls === 0);

// Agent：预检在蒸馏之前，passRate=1.0 → 0 次蒸馏、0 次完整回放、0 落盘、0 提案配额消耗
const agentBots = new Map<string, BotDef>();
let agentDistillCalls = 0;
let agentVerifyCalls = 0;
let agentPreflightCalls = 0;
const agentDepsBase = (): AutoAgentEvolutionDeps => ({
  store: skillStore,
  stateFile: join(tmp, 'ag-pre-state.json'),
  listBots: () => [...agentBots.values()],
  saveAutoBot: (input) => {
    const id = `bot_${agentBots.size + 1}`;
    const b: BotDef = { id, name: input.name, role: input.role, brief: input.brief, hue: 1, kind: 'text', builtin: false, skills: input.skills, agent: 'agentia', createdAt: clock, autoAgent: { version: 1, status: input.status, createdBy: 'auto', sourceTaskIds: input.sourceTaskIds, spec: input.spec } };
    agentBots.set(id, b);
    return b;
  },
  patchAutoAgent: (id, patch) => {
    const b = agentBots.get(id);
    if (!b?.autoAgent) return null;
    const nb = { ...b, autoAgent: { ...b.autoAgent, ...patch } };
    agentBots.set(id, nb);
    return nb;
  },
  removeBot: (id) => { agentBots.delete(id); },
  listRecords: async () => craftRecs,
  listFeedback: () => [],
  refreshOnline: async () => {},
  audit: () => {},
  now: () => clock,
  distill: async (input) => {
    agentDistillCalls += 1;
    const spec: AutoAgentSpec = { subagentName: input.subagentName, inputKey: 'task', description: '合同条款格式审查与严格行数交付', systemPrompt: '你负责供应商合同违约与解除条款的风险审查与风险清单输出。必须严格遵守以下规程：\n1. 先核对违约金比例、续约条件与解除限制三类核心条款，识别责任不对等项；\n2. 严格按用户要求的行数输出风险条目，超过或不足行数一律视为不合格交付；\n3. 只输出风险清单正文，严禁添加补充说明、核对清单或前言后缀解释；\n4. 交付前逐行核对行数、标点与禁项，信息不足时在正文中直接列明缺失项。', toolMenu: 'skills', maxIterations: 4 };
    return { ok: true, draft: { name: '合同审校', role: '合同审校', brief: '合同格式审校', skills: ['合同'], spec } };
  },
  baselinePreflight: async () => { agentPreflightCalls += 1; return { passRate: 1, sampleCount: 8, costUsd: 0.009 }; },
  verify: async () => {
    agentVerifyCalls += 1;
    return { verdict: 'pass', scoreBaseline: 50, scoreCandidate: 90, delta: 40, tokenOverheadPct: 5, delegationPct: 80, holdoutDelegatedSamples: 2, costUsd: 0.08, report: '门禁判定：通过' };
  },
});
const agentEng = new AutoAgentEvolutionEngine(agentDepsBase());
const ar1 = await agentEng.runOnceManual();
const agSnap1 = await agentEng.snapshot();
ok('Agent 基线预检通过率 100% 时在蒸馏前跳过（0 次蒸馏、0 次完整回放、0 落盘、0 提案配额消耗）',
  ar1.outcome === 'skipped' && agentPreflightCalls === 1 && agentDistillCalls === 0 && agentVerifyCalls === 0 && agentBots.size === 0 && agSnap1.budget24h.proposals24h === 0 && agSnap1.budget24h.costUsd24h > 0);
ok('Agent 预检跳过已写 7 天同指纹冷却，紧接下一轮不再重复花预检费', (await agentEng.runOnceManual()).outcome === 'skipped' && agentPreflightCalls === 1);

// Agent 预检关闭（baselineSkipThreshold=0）后在无历史冷却的新实例里恢复蒸馏→验证→落盘闭环
const freshBots = new Map<string, BotDef>();
const freshDeps = agentDepsBase();
freshDeps.stateFile = join(tmp, 'ag-pre-state-fresh.json');
freshDeps.listBots = () => [...freshBots.values()];
freshDeps.saveAutoBot = (input) => {
  const id = `bot_fresh_${freshBots.size + 1}`;
  const b: BotDef = { id, name: input.name, role: input.role, brief: input.brief, hue: 1, kind: 'text', builtin: false, skills: input.skills, agent: 'agentia', createdAt: clock, autoAgent: { version: 1, status: input.status, createdBy: 'auto', sourceTaskIds: input.sourceTaskIds, spec: input.spec } };
  freshBots.set(id, b);
  return b;
};
const freshEng = new AutoAgentEvolutionEngine(freshDeps);
freshEng.updateConfig({ baselineSkipThreshold: 0 });
const ar2 = await freshEng.runOnceManual();
const prevCount = agentBots.size;
agentBots.clear();
for (const b of freshBots.values()) agentBots.set(b.id, b);
void prevCount;
ok('关闭基线预检（threshold=0）后正常走蒸馏与沙盒验证落盘', ar2.outcome === 'completed' && agentDistillCalls === 1 && agentVerifyCalls === 1 && agentBots.size === 1);

// ---- 3. Skill 灰度零加载延长一次观察窗 ----
console.log('[Guardrail 3] 灰度零加载延长观察窗');
const store3 = new SkillStore({ dir: join(tmp, 'sk-canary-ext'), now: () => clock });
const sk = store3.saveProposal({ name: '灰度手艺甲', description: '测试延长窗口', content: composeSkillMd('灰度手艺甲', '描述', '正文规程'), sourceTaskIds: ['craft_0'] });
store3.approve(sk.id, { version: 1, canary: true, ratio: 0.2 });
const eng3 = new AutoSkillEvolutionEngine({
  store: store3, validationRunner: new SkillValidationRunner({ maxConcurrent: 1 }), stateFile: join(tmp, 'sk-canary-ext-state.json'),
  listRecords: async () => [], listFeedback: () => [], refreshOnline: async () => {}, audit: () => {}, now: () => clock,
});
const baseWindow = eng3.getSnapshot().config.canaryWindowMs;
clock += baseWindow + 60_000;
await eng3.guardOnlineSkills();
const afterFirstWin = store3.get(sk.id);
ok('Skill 灰度首个窗口零加载 → 延长观察窗而非直接转正', afterFirstWin?.status === 'canary' && eng3.getSnapshot().events.some((e) => e.kind === 'canary_extended'));

clock += baseWindow + 60_000;
await eng3.guardOnlineSkills();
ok('Skill 灰度延长窗口期满仍零加载（无负反馈）→ 按原规则转正 active', store3.get(sk.id)?.status === 'active');

// ---- 4. 新配置项校验 ----
console.log('[Guardrail 4] 配置补丁校验');
const badP = patchAutoEvolutionConfig(skillEng.getSnapshot().config, { baselineSkipThreshold: 1.5 });
const badPA = patchAutoAgentConfig((await agentEng.snapshot()).config, { baselineSkipThreshold: -0.2 });
const okZero = patchAutoEvolutionConfig(skillEng.getSnapshot().config, { baselineSkipThreshold: 0, extendSilentCanary: false });
ok('baselineSkipThreshold 只收 0–1、extendSilentCanary 只收布尔值', !badP.ok && !badPA.ok && okZero.ok && okZero.value.baselineSkipThreshold === 0 && !okZero.value.extendSilentCanary);

console.log(`\n[evolution-guardrails] 全部通过：${passed} 项断言`);
