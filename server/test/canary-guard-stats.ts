/**
 * 灰度统计判据（canary-guard）与基线预检规则覆盖守卫离线测试：
 * 1) 回滚分母按真实使用次数而非仅有点赞踩的任务：300 次使用 3 踩 0 赞不回滚；3/3 全踩立即回滚；
 * 2) 对照组校正：背景差评率与本资产相当（平台性抖动）时不误杀本资产；
 * 3) 自动转正要求最小真实使用次数（默认 5）：1 次加载满窗先延长，延长后样本仍不足维持灰度并只发一次人工建议，不盲转正；
 * 4) 零加载延长后仍零加载 → 暂停（Skill 与 Agent 一致）；
 * 5) 基线预检跳过要求规则断言覆盖率 ≥0.5：空断言 {ok:true} 导致的 100% 通过率不跳过候选验证；
 * 6) minCanaryUses / contentJudgeEnabled 配置校验。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeSkillMd, SkillStore } from '../src/runtime/skill-store.js';
import { SkillValidationRunner } from '../src/runtime/skill-eval/validate-service.js';
import { decideCanaryAction } from '../src/runtime/canary-guard.js';
import { AutoSkillEvolutionEngine } from '../src/runtime/skill-evolution/engine.js';
import { patchAutoEvolutionConfig } from '../src/runtime/skill-evolution/config.js';
import { patchAutoAgentConfig, DEFAULT_AUTO_AGENT_CONFIG } from '../src/runtime/agent-evolution/config.js';
import type { FeedbackEvent } from '../src/runtime/feedback-ledger.js';

let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const tmp = mkdtempSync(join(tmpdir(), 'sb-canary-stats-'));
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ } });
let clock = 1_756_000_000_000;
const params = { minUsesForPromote: 5 };

// ---- 1. 纯函数判据 ----
{
  const a = decideCanaryAction({ status: 'canary', windowElapsed: false, usedInWindow: 300, pos: 0, neg: 3, controlNegShare: null, extendSilent: true, alreadyExtended: false, params });
  ok('300 次使用 3 踩 0 赞（使用点踩率 1%）绝不触发回滚', a.action !== 'rollback' && Math.abs(a.negPerUse - 0.01) < 1e-9);

  const b = decideCanaryAction({ status: 'canary', windowElapsed: true, usedInWindow: 300, pos: 0, neg: 3, controlNegShare: null, extendSilent: true, alreadyExtended: true, params });
  ok('300 次使用 3 踩且延长窗已满 → 也不盲转正（样本反馈仍偏弱）', b.action !== 'rollback' && b.action !== 'promote' && b.action === 'hold');

  const c = decideCanaryAction({ status: 'canary', windowElapsed: false, usedInWindow: 3, pos: 0, neg: 3, controlNegShare: null, extendSilent: true, alreadyExtended: false, params });
  ok('3 次使用全被点踩（使用点踩率 100%）→ 立即触发止损回滚', c.action === 'rollback');

  const d = decideCanaryAction({ status: 'active', windowElapsed: true, usedInWindow: 33, pos: 10, neg: 10, controlNegShare: 0.48, extendSilent: true, alreadyExtended: false, params });
  ok('对照组同期负向率同为 ~48% 时（平台级差评潮），本资产不单独被自动回滚', d.action !== 'rollback');

  const e1 = decideCanaryAction({ status: 'canary', windowElapsed: true, usedInWindow: 1, pos: 0, neg: 0, controlNegShare: null, extendSilent: true, alreadyExtended: false, params });
  const e2 = decideCanaryAction({ status: 'canary', windowElapsed: true, usedInWindow: 1, pos: 0, neg: 0, controlNegShare: null, extendSilent: true, alreadyExtended: true, params });
  const e0 = decideCanaryAction({ status: 'canary', windowElapsed: true, usedInWindow: 0, pos: 0, neg: 0, controlNegShare: null, extendSilent: true, alreadyExtended: true, params });
  ok('1 次使用 0 反馈满窗 → 先延长而非转正；延长后仍不足 → hold 交人工；延长后零使用 → 暂停', e1.action === 'extend' && e2.action === 'hold' && e0.action === 'pause_silent');

  const f = decideCanaryAction({ status: 'canary', windowElapsed: true, usedInWindow: 5, pos: 0, neg: 0, controlNegShare: null, extendSilent: true, alreadyExtended: false, params });
  ok('5 次真实使用且 0 点踩（不强制要求点赞）→ 允许满窗转正', f.action === 'promote');
}

// ---- 2. Skill 引擎灰度守护集成：样本不足 hold 只提醒一次 + 大分母不误杀 ----
{
  const store = new SkillStore({ dir: join(tmp, 'sk-guard'), now: () => clock });
  const sk = store.saveProposal({ name: '低频手艺', description: '低频测试', content: composeSkillMd('低频手艺', '简介', '执行步骤正文'), triggers: ['低频'] });
  store.approve(sk.id, { version: 1, canary: true, ratio: 0.2 });
  const fbList: FeedbackEvent[] = [];
  const eng = new AutoSkillEvolutionEngine({
    store, validationRunner: new SkillValidationRunner({ maxConcurrent: 1 }), stateFile: join(tmp, 'sk-guard-state.json'),
    listRecords: async () => [], listFeedback: () => fbList, refreshOnline: async () => {}, audit: () => {}, now: () => clock,
  });
  const win = eng.getSnapshot().config.canaryWindowMs;
  store.recordUse(sk.id, 't_use_1');
  clock += win + 1_000;
  await eng.guardOnlineSkills();
  ok('Skill 满窗仅 1 次加载 → 延长观察窗保持 canary 不转正', store.get(sk.id)?.status === 'canary' && eng.getSnapshot().events.some((e) => e.kind === 'canary_extended'));

  // 延长窗内新增 2 次使用（窗口内总使用 2 < 5），仍未达标但非零 → hold 并发一次 canary_advisory，重复守护不刷屏
  clock += 1_000;
  store.recordUse(sk.id, 't_use_2');
  clock += 1_000;
  store.recordUse(sk.id, 't_use_3');
  clock += win + 1_000;
  await eng.guardOnlineSkills();
  await eng.guardOnlineSkills();
  const advisoryCount = eng.getSnapshot().events.filter((e) => e.kind === 'canary_advisory').length;
  ok('Skill 延长后窗口使用 3 次（仍 <5）→ 维持 canary 且只发一次人工审阅建议', store.get(sk.id)?.status === 'canary' && advisoryCount === 1);

  // 大分母：另起一门灰度手艺 50 次使用 3 点踩 → 不回滚
  const sk2 = store.saveProposal({ name: '高频手艺', description: '高频测试', content: composeSkillMd('高频手艺', '简介', '执行步骤正文'), triggers: ['高频'] });
  store.approve(sk2.id, { version: 1, canary: true, ratio: 0.2 });
  for (let i = 0; i < 50; i++) {
    const tid = `hi_${i}`;
    store.recordUse(sk2.id, tid);
    if (i < 3) fbList.push({ id: `f_hi_${i}`, taskId: tid, signal: 'task_criticized', at: clock });
  }
  await eng.guardOnlineSkills();
  ok('Skill 窗口内 50 次使用仅 3 点踩（使用点踩率 6%）→ 不触发自动回滚/暂停', store.get(sk2.id)?.status === 'canary');
}

// ---- 3. 基线预检 ruleCoverage 守卫 ----
{
  const PROMPTS = [0, 1, 2, 3, 4, 5].map((i) => `审查供应商续约合同第${i + 1}号补充协议的违约责任条款，只输出不超过4行的风险清单，不要任何解释说明（批次${i}）`);
  const records = PROMPTS.map((p, i) => ({
    taskId: `sc_${i}`, status: 'failed', createdAt: clock - i * 10_000,
    spec: { messages: [{ role: 'user', content: p }], options: { blackboard: { taskText: p, botId: 'research' } } },
    result: { stopReason: 'end_turn', finalText: '风险一\n风险二\n风险三\n风险四', verification: { status: 'issues_found', issues: ['超出4行且含解释段落'] } },
  }));

  const runCase = async (dirName: string, ruleCoverage: number) => {
    const st = new SkillStore({ dir: join(tmp, dirName), now: () => clock });
    let validateCalls = 0;
    const eng = new AutoSkillEvolutionEngine({
      store: st, validationRunner: new SkillValidationRunner({ maxConcurrent: 1 }), stateFile: join(tmp, `${dirName}-state.json`),
      listRecords: async () => records, listFeedback: () => [], refreshOnline: async () => {}, audit: () => {}, now: () => clock,
      distill: async (input) => {
        const s = st.saveProposal({ name: '避坑', description: '避坑', content: composeSkillMd('避坑', '简介', '正文'), triggers: ['合同'], sourceTaskIds: input.skillIds, sourceKind: 'failure' });
        return { skill: s, content: 'content', sourceTaskIds: input.skillIds ?? [] };
      },
      baselinePreflight: async () => ({ passRate: 1, sampleCount: 8, costUsd: 0.01, ruleCoverage }),
      validate: async () => {
        validateCalls += 1;
        return { version: 1, at: clock, mode: 'harness', scoreBaseline: 60, scoreCandidate: 80, delta: 20, tokenOverheadPct: 5, verdict: 'pass', securityPass: true, securityIssues: [], sampleTaskIds: [], simulated: false, costUsd: 0.02, report: '门禁判定：通过' };
      },
      contentJudge: async () => ({ verdict: 'pass', candidateWins: 2, baselineWins: 0, ties: 1, evaluatedPairs: 3, costUsd: 0, summary: 'mock 盲评通过' }),
    });
    const r = await eng.runOnceManual();
    return { r, validateCalls, st, eng };
  };

  const weak = await runCase('sk-vacuous-pre', 0);
  ok('基线预检虽 100% 但规则断言覆盖率=0（空 ok 断言）→ 不跳过，进入正式回放与候选验证', weak.validateCalls === 1 && weak.r.skillId !== undefined);
  const strong = await runCase('sk-strong-pre', 0.8);
  ok('基线预检 100% 且规则覆盖率 0.8 ≥0.5 → 正常跳过候选回放且 0 次正式验证', strong.validateCalls === 0 && strong.r.outcome === 'skipped' && strong.r.summary.includes('基线低采样预检'));
}

// ---- 4. 配置补丁校验 ----
{
  const sDef = (await import('../src/runtime/skill-evolution/config.js')).DEFAULT_AUTO_EVOLUTION_CONFIG;
  const sCfg = patchAutoEvolutionConfig(sDef, { minCanaryUses: 8, contentJudgeEnabled: false });
  const baseVal = sCfg.ok ? sCfg.value : sDef;
  const sBad = patchAutoEvolutionConfig(baseVal, { minCanaryUses: 0 });
  const sBadBool = patchAutoEvolutionConfig(baseVal, { contentJudgeEnabled: 'yes' });
  const aCfg = patchAutoAgentConfig(DEFAULT_AUTO_AGENT_CONFIG, { minCanaryUses: 3 });
  const aBad = patchAutoAgentConfig(DEFAULT_AUTO_AGENT_CONFIG, { minCanaryUses: 99 });
  ok('minCanaryUses（整数 1–50）与 contentJudgeEnabled（布尔）配置校验生效', sCfg.ok === true && sCfg.value.minCanaryUses === 8 && !sCfg.value.contentJudgeEnabled && !sBad.ok && !sBadBool.ok && aCfg.ok === true && aCfg.value.minCanaryUses === 3 && !aBad.ok);
}

console.log(`\n[canary-guard-stats] 全部通过：${passed} 项断言`);
