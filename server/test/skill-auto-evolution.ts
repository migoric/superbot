/**
 * 全自动手艺进化闭环离线测试（零外网、零真实模型 token）：
 * 用真实 SkillStore（独立临时目录）+ 真实 distillSkillProposal（注入假 LLM structured deps）+
 * 可控时钟与假回放结果，验证候选共现挑选、自动灰度、无增益拒绝、改版不动线上、灰度自动转正、
 * 负反馈自动回滚/暂停/归档、预算硬顶与总开关停摆、验证期间人工改动保护。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRouter } from '../src/http/router.js';
import { createSkillRoutes } from '../src/http/routes/skills.js';
import type { HttpServices } from '../src/http/services.js';
import { composeSkillMd, SkillStore } from '../src/runtime/skill-store.js';
import { distillSkillProposal, type SkillDistillDeps } from '../src/runtime/skill-distill.js';
import { SkillValidationRunner } from '../src/runtime/skill-eval/validate-service.js';
import { AutoSkillEvolutionEngine, type AutoEvolutionDeps } from '../src/runtime/skill-evolution/engine.js';
import { buildEligiblePool, clusterFingerprint, selectNewSkillCluster } from '../src/runtime/skill-evolution/candidates.js';

let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const tmp = mkdtempSync(join(tmpdir(), 'sb-test-skill-auto-'));
process.on('exit', () => {
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

let clock = 1_750_000_000_000;

function fakeRecord(id: string, userText: string, botId: string, createdAt: number): Record<string, unknown> {
  return {
    taskId: id,
    status: 'succeeded',
    createdAt,
    spec: {
      messages: [{ role: 'user', content: userText }],
      options: { blackboard: { taskText: userText, botId } },
    },
    result: { finalText: `针对「${userText.slice(0, 10)}」已完成合同风险条目梳理并逐条给出修订建议，风险等级清晰。` },
  };
}

function goodBody(): string {
  return [
    '## 适用场景',
    '合同条款审查与风险清单整理任务，严格按指定条目数与格式收口。',
    '## 标准执行步骤',
    '1. 圈出审查范围与风险等级口径，不擅自扩大条款范围。',
    '2. 逐条核对责任、违约、付款与解除条款，按风险高低排序。',
    '3. 输出规定行数的清单与修订建议，不加前言、总结与代码围栏。',
    '## 交付自检',
    '- 条目数与格式是否符合用户最新指令，无多余解释。',
  ].join('\n');
}

const fakeDistillDeps: SkillDistillDeps = {
  structured: async () => ({
    name: '合同风险清单审查手艺',
    description: '合同审查与风险清单限定格式输出时使用',
    triggers: ['合同审查', '风险清单'],
    bodyMarkdown: goodBody(),
  }),
  text: async () => null,
};

function makeClusterRecords(prefix: string, count: number, botId: string, tag: string, startAt: number): Array<Record<string, unknown>> {
  const list: Array<Record<string, unknown>> = [];
  for (let i = 0; i < count; i++) {
    list.push(fakeRecord(`${prefix}_${i}`, `合同审查风险清单：请按不超过5行输出风险条目与修订意见（${tag}第${i + 1}批供应商采购补充协议，金额${100 + i}万，只要清单）`, botId, startAt - i * 60_000));
  }
  return list;
}

interface Harness {
  store: SkillStore;
  engine: AutoSkillEvolutionEngine;
  stateFile: string;
  feedback: Array<{ id: string; at: number; signal: 'task_praised' | 'task_criticized'; taskId: string }>;
  audits: Array<{ action: string; decision: string }>;
  validateResults: Array<{ verdict: 'pass' | 'fail'; scoreBaseline: number; scoreCandidate: number; tokenOverheadPct: number; costUsd: number }>;
  validateCalls: number;
  distillCalls: number;
  refreshCalls: number;
  setRecords: (r: Array<Record<string, unknown>>) => void;
  validateHook?: (draftSkillId: string) => void;
}

function createHarness(label: string, records: Array<Record<string, unknown>>): Harness {
  const dir = join(tmp, label);
  const store = new SkillStore({ dir: join(dir, 'skills'), now: () => clock });
  const stateFile = join(dir, 'auto-evolution.json');
  const h: Harness = {
    store,
    engine: null as unknown as AutoSkillEvolutionEngine,
    stateFile,
    feedback: [],
    audits: [],
    validateResults: [{ verdict: 'pass', scoreBaseline: 60, scoreCandidate: 85, tokenOverheadPct: 12, costUsd: 0.04 }],
    validateCalls: 0,
    distillCalls: 0,
    refreshCalls: 0,
    setRecords: (r) => { currentRecords = r; },
    validateHook: undefined,
  };
  let currentRecords = records;
  const validationRunner = new SkillValidationRunner();
  const deps: AutoEvolutionDeps = {
    store,
    validationRunner,
    stateFile,
    now: () => clock,
    listRecords: async () => currentRecords,
    listFeedback: () => h.feedback,
    refreshOnline: async () => { h.refreshCalls += 1; },
    audit: (e) => { h.audits.push({ action: e.action, decision: e.decision }); },
    distill: async (input, cfg) => {
      h.distillCalls += 1;
      const r = await distillSkillProposal(input, store, fakeDistillDeps);
      if ('error' in r) return { error: r.error };
      return { skill: r.skill, content: r.content, sourceTaskIds: r.sourceTaskIds };
    },
    validate: async ({ skill }) => {
      h.validateCalls += 1;
      h.validateHook?.(skill.id);
      const v = h.validateResults[Math.min(h.validateCalls - 1, h.validateResults.length - 1)]!;
      const report = [
        `门禁判定：${v.verdict === 'pass' ? '通过' : '未通过（case_regression）'} —— 模拟回放门结果`,
        '模拟报告正文',
      ].join('\n');
      return {
        version: skill.latestVersion,
        at: clock,
        mode: 'harness',
        scoreBaseline: v.scoreBaseline,
        scoreCandidate: v.scoreCandidate,
        delta: v.scoreCandidate - v.scoreBaseline,
        tokenOverheadPct: v.tokenOverheadPct,
        verdict: v.verdict,
        securityPass: true,
        securityIssues: [],
        sampleTaskIds: [],
        simulated: false,
        costUsd: v.costUsd,
        report,
      };
    },
  };
  h.engine = new AutoSkillEvolutionEngine(deps);
  return h;
}

// ---------- 1. 纯函数候选挑选 ----------
{
  const records = makeClusterRecords('t', 8, 'research', '法务', clock);
  const feedback = [{ id: 'f1', at: clock, signal: 'task_criticized' as const, taskId: 't_0' }];
  const pool = buildEligiblePool(records, feedback);
  ok('候选池排除最后被人类点踩的任务', pool.length === 7 && pool.every((p) => p.id !== 't_0'));

  const stateProbe = {
    lastTickAt: 0, lastAutoRunAt: 0, lastManualRunAt: 0, runningSince: null, lastRunSummary: '',
    consumedTaskIds: [], consumedFailureTaskIds: [], attemptedFingerprints: {}, skillLastAttemptAt: {}, canaryStartedAt: {}, canaryExtended: {},
    rollbackTargets: {}, spendLog: [], events: [],
  };
  const succeededCount = records.filter((r) => r.status === 'succeeded').length;
  const pick = selectNewSkillCluster({ pool, skills: [], state: stateProbe, minSourceTasks: 4, now: clock, fingerprintCooldownMs: 1000, allSucceededCount: succeededCount });
  ok('高共现任务簇被挑出且规模在 4–5 之间', pick !== null && pick.taskIds.length >= 4 && pick.taskIds.length <= 5);

  const fp = clusterFingerprint('new', pick!.taskIds);
  stateProbe.attemptedFingerprints[fp] = clock - 100;
  const blocked = selectNewSkillCluster({ pool, skills: [], state: stateProbe, minSourceTasks: 4, now: clock, fingerprintCooldownMs: 7 * 24 * 3_600_000, allSucceededCount: succeededCount });
  ok('同一任务簇指纹在 7 天冷却期内不会重复挑选', blocked === null || clusterFingerprint('new', blocked.taskIds) !== fp);
}

// ---------- 2. 新手艺好草稿：手动一轮自动进入 20% 灰度 ----------
const h2 = createHarness('s2', makeClusterRecords('a', 8, 'research', '甲', clock));
{
  const r = await h2.engine.runOnceManual();
  ok('好新手艺手动一轮完成并返回 summary', r.outcome === 'completed' && r.skillId !== undefined);
  const id = r.skillId!;
  const sk = h2.store.get(id)!;
  ok('新手艺自动进入 canary 灰度且比例 0.2、liveVersion=1', sk.status === 'canary' && sk.canaryRatio === 0.2 && sk.liveVersion === 1);
  ok('沙盒验证结果 mode=harness 写回 lastValidation 且记录实测成本', sk.lastValidation?.mode === 'harness' && sk.lastValidation.costUsd === 0.04);
  const snap = h2.engine.getSnapshot();
  ok('24h 预算账本累计 1 次提案与回放+蒸馏估算成本', snap.budget24h.proposals24h === 1 && snap.budget24h.costUsd24h >= 0.04);
  ok('事件流水与审计账本均记录了自动灰度上线（allow）', snap.events[0]?.kind === 'proposal_passed' && h2.audits.some((a) => a.decision === 'allow'));
  ok('状态文件落盘 0600 权限', (statSync(h2.stateFile).mode & 0o777) === 0o600);
  ok('手动轮触发后刷新线上 Router 目录', h2.refreshCalls >= 1);
}

// ---------- 3. 无正增益的 pass 也不自动上线 ----------
{
  const h3 = createHarness('s3', makeClusterRecords('b', 8, 'research', '乙', clock));
  h3.validateResults = [{ verdict: 'pass', scoreBaseline: 80, scoreCandidate: 80, tokenOverheadPct: 14, costUsd: 0.03 }];
  const r = await h3.engine.runOnceManual();
  const sk = h3.store.get(r.skillId!)!;
  ok('通过率持平且 token 开销上涨时，即使 harness gate pass 也保持草稿不上线', sk.status === 'draft' && sk.liveVersion === null);
  ok('无增益拒绝写入 proposal_rejected 事件', h3.engine.getSnapshot().events[0]?.kind === 'proposal_rejected');
}

// ---------- 4. 已上线手艺改版失败：线上 liveVersion 不动且冷却防重试 ----------
{
  const h4 = createHarness('s4', makeClusterRecords('c', 8, 'research', '丙', clock));
  const content1 = composeSkillMd('合同审查旧版手艺', '合同审查与风险清单', goodBody());
  const baseSkill = h4.store.saveProposal({
    name: '合同审查旧版手艺', description: '合同审查与风险清单', content: content1,
    ownerBots: ['research'], triggers: ['合同审查'], sourceTaskIds: ['old_1', 'old_2', 'old_3'], distilledBy: 'llm',
  });
  h4.store.approve(baseSkill.id, 1);
  h4.validateResults = [{ verdict: 'fail', scoreBaseline: 85, scoreCandidate: 50, tokenOverheadPct: 5, costUsd: 0.05 }];

  const r = await h4.engine.runOnceManual();
  ok('自动进化优先给已有 active 手艺提改版候选', r.skillId === baseSkill.id);
  const after = h4.store.get(baseSkill.id)!;
  ok('改版草稿保存为最新 v2 但线上仍跑旧版 v1（双指针未动）', after.latestVersion === 2 && after.liveVersion === 1 && after.status === 'active');
  ok('harness fail 后草稿未上线', after.lastValidation?.verdict === 'fail' && after.latestVersion === 2);

  // 冷却期与指纹内再次手动触发：不得对同一手艺再次发起改版蒸馏
  h4.engine.updateConfig({ maxProposalsPerDay: 10 });
  const r2 = await h4.engine.runOnceManual();
  ok('同批改版任务 7 天指纹冷却与 24h 手艺冷却生效（未再次蒸馏同一改版）', h4.distillCalls === 1 && !(r2.skillId === baseSkill.id));
}

// ---------- 5. 验证期间人工改动草稿 → 放弃自动上线 ----------
{
  const h5 = createHarness('s5', makeClusterRecords('d', 8, 'research', '丁', clock));
  h5.validateHook = (draftSkillId) => {
    h5.validateHook = undefined;
    // 模拟用户在验证进行中保存了新草稿（latestVersion 从 1 变 2）
    h5.store.saveProposal({ skillId: draftSkillId, name: '用户手改草稿', description: '用户中途修改', content: composeSkillMd('用户手改草稿', '用户中途修改', goodBody()) });
  };
  const r = await h5.engine.runOnceManual();
  const sk = h5.store.get(r.skillId!)!;
  ok('验证期间草稿被人工修改后自动放弃自动上线', sk.status === 'draft' && sk.liveVersion === null && sk.latestVersion === 2);
  ok('事件标记 proposal_skipped 并说明人工现场保护', h5.engine.getSnapshot().events.some((e) => e.kind === 'proposal_skipped' && e.summary.includes('人工')));
}

// ---------- 6. 灰度观察窗满自动转正；转正后持续负反馈自动归档 ----------
{
  const h6 = createHarness('s6', makeClusterRecords('e', 8, 'research', '戊', clock));
  h6.engine.updateConfig({ canaryWindowMs: 60_000 });
  const r = await h6.engine.runOnceManual();
  const id = r.skillId!;
  for (let i = 0; i < 5; i++) h6.store.recordUse(id, `use_canary_in_window_${i}`);
  clock += 61_000;
  const changed = await h6.engine.guardOnlineSkills();
  const promoted = h6.store.get(id)!;
  ok('灰度观察窗内达到最小真实加载数（5 次）且无批评超标 → 满窗转正 active', changed === 1 && promoted.status === 'active' && promoted.liveVersion === 1);

  // 模拟真实使用与 4 个不同任务点踩（负向率 80%）
  for (let i = 0; i < 5; i++) {
    const tid = `use_neg_${i}`;
    h6.store.recordUse(id, tid);
    if (i < 4) h6.feedback.push({ id: `fb_${i}`, at: clock, signal: 'task_criticized', taskId: tid });
    else h6.feedback.push({ id: 'fb_pos', at: clock, signal: 'task_praised', taskId: tid });
  }
  const g2 = await h6.engine.guardOnlineSkills();
  const after = h6.store.get(id)!;
  ok('首次上线手艺转正后持续负反馈超标且无旧版 → 自动归档下线止损', g2 === 1 && after.status === 'archived' && after.liveVersion === null);
}

// ---------- 7. 灰度负反馈自动回滚到旧版 / 无旧版自动暂停 ----------
{
  const h7 = createHarness('s7', []);
  const cA = composeSkillMd('灰度A', 'A简介', `${goodBody()}\n灰度A原版`);
  const sA = h7.store.saveProposal({ name: '灰度A', description: 'A简介', content: cA, triggers: ['zzA'] });
  h7.store.approve(sA.id, 1);
  const cB = composeSkillMd('灰度A', 'A简介', `${goodBody()}\n灰度A退化版`);
  h7.store.saveProposal({ skillId: sA.id, name: '灰度A', description: 'A简介', content: cB });
  h7.store.approve(sA.id, { version: 2, canary: true, ratio: 0.2 });
  for (let i = 0; i < 3; i++) h7.store.recordUse(sA.id, `sA_bad_${i}`);

  // 全新首次灰度手艺 B
  const sB = h7.store.saveProposal({ name: '灰度B', description: 'B简介', content: cB });
  h7.store.approve(sB.id, { version: 1, canary: true, ratio: 0.2 });
  for (let i = 0; i < 3; i++) h7.store.recordUse(sB.id, `sB_bad_${i}`);

  for (let i = 0; i < 3; i++) {
    h7.feedback.push({ id: `fa_${i}`, at: clock, signal: 'task_criticized', taskId: `sA_bad_${i}` });
    h7.feedback.push({ id: `fb_${i}`, at: clock, signal: 'task_criticized', taskId: `sB_bad_${i}` });
  }

  const changed = await h7.engine.guardOnlineSkills();
  const afterA = h7.store.get(sA.id)!;
  const afterB = h7.store.get(sB.id)!;
  const contentA = h7.store.readContent(sA.id) ?? '';
  ok('有旧版的灰度手艺负反馈超标 → 自动回滚到旧版正文并恢复 active', changed === 2 && afterA.status === 'active' && afterA.liveVersion !== 2 && contentA.includes('灰度A原版'));
  ok('首次上线无旧版的灰度手艺负反馈超标 → 自动暂停下线（paused）', afterB.status === 'paused');
}

// ---------- 8. 预算硬顶与总开关停摆 ----------
{
  const h8 = createHarness('s8', makeClusterRecords('f', 8, 'research', '己', clock));
  h8.validateResults = [{ verdict: 'fail', scoreBaseline: 80, scoreCandidate: 40, tokenOverheadPct: 10, costUsd: 0.05 }];
  h8.engine.updateConfig({ maxProposalsPerDay: 1 });
  const first = await h8.engine.runOnceManual();
  ok('第一次尝试即便被否也计入 24h 提案次数', first.skillId !== undefined && h8.engine.getSnapshot().budget24h.proposals24h === 1);
  const second = await h8.engine.runOnceManual();
  ok('达到 24h 提案次数硬顶后，后续手动/自动均直接跳过且不再调蒸馏', second.outcome === 'skipped' && h8.distillCalls === 1);

  // 关闭总开关后，tick 连自动守护也停摆
  const sCan = h8.store.get(first.skillId!)!;
  h8.store.saveProposal({ skillId: sCan.id, name: sCan.name, description: sCan.description, content: composeSkillMd('新手艺', '描述文案', goodBody()) });
  h8.store.approve(sCan.id, { version: 2, canary: true, ratio: 0.2 });
  for (let i = 0; i < 5; i++) {
    h8.store.recordUse(sCan.id, `off_bad_${i}`);
    h8.feedback.push({ id: `off_fb_${i}`, at: clock, signal: 'task_criticized', taskId: `off_bad_${i}` });
  }
  h8.engine.updateConfig({ enabled: false });
  await h8.engine.tick();
  ok('enabled=false 时 tick 不执行自动回滚守护（完全恢复人工控制）', h8.store.get(sCan.id)?.status === 'canary');

  // 参数非法校验
  const badCfg = h8.engine.updateConfig({ repeat: 99 });
  ok('非法配置项被 updateConfig 拒绝', badCfg.ok === false);
}

// ---------- 9. 真实路由表匹配与 HTTP 往返（验证静态路径不被 '/skills/:id' 抢占） ----------
{
  const hHttp = createHarness('sHttp', makeClusterRecords('g', 8, 'research', '庚', clock));
  const services = { autoEvolution: hHttp.engine, rebuildRouter: async () => {} } as unknown as HttpServices;
  const router = createRouter(createSkillRoutes(services));
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    void router.dispatch(req, res, { url, pathname: url.pathname, params: {} }).then((handled) => {
      if (!handled) { res.writeHead(404); res.end('{}'); }
    }).catch((e) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const get = await fetch(`${base}/skills/auto-evolution`).then((r) => r.json());
    ok('GET /skills/auto-evolution 命中专用路由（返回 config 而非 /skills/:id 的手艺不存在 404）', get.config?.enabled === true);

    const bad = await fetch(`${base}/skills/auto-evolution/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repeat: 99 }) });
    ok('POST /skills/auto-evolution/config 非法参数返回 HTTP 400', bad.status === 400);

    const run = await fetch(`${base}/skills/auto-evolution/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json());
    ok('POST /skills/auto-evolution/run 真实路由往返返回执行结果与最新快照', run.ok === true && run.result?.skillId && run.snapshot?.counts?.canary === 1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

console.log(`\n[skill-auto-evolution] 全部通过：${passed} 项断言`);
