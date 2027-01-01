/**
 * 新 agentia 专员的沙盒真实回放验证器（基于 @migor/agentia-harness runSuite + gate，无 LLM 主观裁判）。
 *
 * 控制变量（两侧唯一差异是「候选专员是否存在于 Router 工具菜单与花名册」）：
 * - 基线与候选都把内置 researcher/writer/translator 挂为**真实 agentia @SubAgent**（EvalBuiltinSubagents），
 *   内层只读检索工具走内存沙盒 EvalResearchTools，技能目录用同一份线上 active 快照副本；
 * - 两侧子代理、路由中间件与 toolSources 结构完全一致，候选专员统一按 active（非随机灰度桶）挂载；
 * - 每次用例运行绑定独立 WorldState 与 ALS 技能目录，跑完删除临时目录。
 *
 * 放行条件（全部满足才 pass）：
 * 1. 规格与安全红线通过（前置零模型调用拦截）；
 * 2. harness 全量 gate.ok 且 留出盲测 gate(HOLDOUT_GATE_OPTIONS).ok（无留出样本直接 fail）；
 * 3. 有正增益（通过率严格提升，或通过率不降且 token 开销省 ≥5%）；
 * 4. 候选确实在用它：候选样本委派给新子代理的比例 ≥34%，且留出盲测中至少 1 次真实委派。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ModelClient } from '@migor/agentia';
import { HOLDOUT_GATE_OPTIONS, gate, loadConfig, splitReport, type EvalCase, type EvalReport } from '@migor/agentia-harness';
import { getRouterConfigStatus, currentRouterApiKey } from '../../settings/router-config.js';
import { createConfiguredModelClient } from '../../router/model-client-factory.js';
import type { BotDef } from '../../bots/bots.js';
import { autoAgentRosterPrompt, validateAutoAgentSpec } from '../../bots/auto-agent-spec.js';
import type { SkillStore } from '../skill-store.js';
import { buildAgentEvalCases } from '../skill-eval/eval-suite.js';
import { runOneVariant, writeIsolatedStore, type SeedSkillEntry } from '../skill-eval/runner-adapter.js';

export interface AgentVerifyResult {
  verdict: 'pass' | 'fail';
  scoreBaseline: number;
  scoreCandidate: number;
  delta: number;
  tokenOverheadPct: number;
  delegationPct: number;
  holdoutDelegatedSamples: number;
  costUsd: number;
  report: string;
}

export interface AgentVerifyDeps {
  client?: ModelClient;
  model?: string;
  repeat?: number;
  concurrency?: number;
  caseTimeoutMs?: number;
  totalTimeoutMs?: number;
  evidenceFile?: string;
  now?: () => number;
}

function passPct(r: EvalReport | undefined): number {
  return r ? Math.round((r.passRate ?? 0) * 1000) / 10 : 0;
}

function costOf(r: EvalReport): number {
  return r.cases.reduce((a, c) => a + (typeof c.costUsd === 'number' ? c.costUsd : 0), 0);
}

function tokensOf(r: EvalReport): number {
  return r.cases.reduce((a, c) => a + (c.tokens ?? 0), 0);
}

function countAgentCalls(toolsLists: string[][], subagentName: string): number {
  return toolsLists.filter((ts) => ts.includes(subagentName)).length;
}

export { buildAgentEvalCases } from '../skill-eval/eval-suite.js';

export async function verifyAutoAgentWithHarness(input: {
  candidateBot: BotDef;
  trainIds: readonly string[];
  holdoutIds: readonly string[];
  records: Array<Record<string, unknown>>;
  store: SkillStore;
  existingActiveAutoBots: readonly BotDef[];
}, deps: AgentVerifyDeps = {}): Promise<AgentVerifyResult> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const m = input.candidateBot.autoAgent;
  const failEarly = (verdictReason: string, securityPass = false): AgentVerifyResult => ({
    verdict: 'fail', scoreBaseline: 0, scoreCandidate: 0, delta: 0, tokenOverheadPct: 0, delegationPct: 0, holdoutDelegatedSamples: 0, costUsd: 0,
    report: [`专员「${input.candidateBot.name}」agentia 沙盒回放验证（规则断言，无模型裁判）`, verdictReason].join('\n'),
  });

  if (!m) return failEarly('缺少 autoAgent 规格，未执行', false);
  const specCheck = validateAutoAgentSpec(m.spec);
  if (!specCheck.ok) return failEarly(`未通过：规格/安全红线拦截（${specCheck.error}），0 次模型调用`, false);

  const { trainCases, holdoutCases } = buildAgentEvalCases(input.records, input.trainIds, input.holdoutIds);
  if (trainCases.length < 2 || holdoutCases.length < 2) {
    return failEarly(`未通过：训练/留出样本不足（${trainCases.length}/${holdoutCases.length}，需各 ≥2），0 次模型回放调用`, true);
  }

  const cfg = getRouterConfigStatus();
  let client = deps.client;
  const model = deps.model ?? cfg.model;
  const baseUrl = cfg.baseUrl;
  if (!client) {
    if (!model || (!currentRouterApiKey() && !/127\.0\.0\.1|localhost/.test(baseUrl))) {
      return failEarly('未执行：当前未配置可用的主模型密钥，无法跑沙盒回放验证。', true);
    }
    client = createConfiguredModelClient({ protocol: cfg.protocol, baseURL: baseUrl, apiKey: currentRouterApiKey(), timeoutMs: 60_000 });
  }

  const subagentName = m.spec.subagentName;
  const candActive: BotDef = { ...input.candidateBot, autoAgent: { ...m, status: 'active' } };
  const baseAutoBots = input.existingActiveAutoBots.filter((b) => b.autoAgent && b.autoAgent.status === 'active' && b.id !== input.candidateBot.id);
  const candAutoBots = [...baseAutoBots, candActive];
  const baseRoster = autoAgentRosterPrompt(baseAutoBots);
  const candRoster = autoAgentRosterPrompt(candAutoBots);

  const skillEntries: SeedSkillEntry[] = input.store.activeSkills().map(({ meta, content }) => ({
    id: meta.id, name: meta.name, description: meta.description, content, triggers: meta.triggers, ownerBots: meta.ownerBots,
  }));
  const tmpRoot = mkdtempSync(join(tmpdir(), 'sb-agent-eval-'));
  const totalAc = new AbortController();
  const totalTimer = setTimeout(() => totalAc.abort(), deps.totalTimeoutMs ?? 420_000);
  totalTimer.unref?.();

  try {
    const config = loadConfig(tmpRoot);
    const repeat = Math.max(1, Math.min(5, Math.floor(deps.repeat ?? 2)));
    const concurrency = Math.max(1, Math.min(8, Math.floor(deps.concurrency ?? 3)));
    const caseTimeoutMs = Math.max(20_000, Math.min(180_000, Math.floor(deps.caseTimeoutMs ?? 120_000)));
    const baseStore = writeIsolatedStore(join(tmpRoot, 'baseline'), skillEntries);
    const candStore = writeIsolatedStore(join(tmpRoot, 'candidate'), skillEntries);

    const [base, cand] = await Promise.all([
      runOneVariant({
        label: 'baseline', store: baseStore, cases: [...trainCases, ...holdoutCases], client: client!, model: model || 'unknown', baseUrl,
        repeat, concurrency, caseTimeoutMs, signal: totalAc.signal, config, autoAgents: baseAutoBots, autoRosterText: baseRoster, realSubagentWorkers: true,
      }),
      runOneVariant({
        label: 'candidate', store: candStore, cases: [...trainCases, ...holdoutCases], client: client!, model: model || 'unknown', baseUrl,
        repeat, concurrency, caseTimeoutMs, signal: totalAc.signal, config, autoAgents: candAutoBots, autoRosterText: candRoster, realSubagentWorkers: true,
      }),
    ]);

    const fullGate = gate(base.report, cand.report);
    const trB = splitReport(base.report);
    const trC = splitReport(cand.report);
    const trainGate = gate(trB.train, trC.train);
    const holdoutGate = trB.holdout && trC.holdout ? gate(trB.holdout, trC.holdout, HOLDOUT_GATE_OPTIONS) : null;

    const scoreBaseline = passPct(base.report);
    const scoreCandidate = passPct(cand.report);
    const delta = Math.round((scoreCandidate - scoreBaseline) * 10) / 10;
    const bTok = tokensOf(base.report);
    const cTok = tokensOf(cand.report);
    const tokenOverheadPct = bTok > 0 ? Math.round(((cTok - bTok) / bTok) * 1000) / 10 : 0;

    const candTools = cand.samples.map((s) => s.tools);
    const delegated = countAgentCalls(candTools, subagentName);
    const delegationPct = cand.samples.length > 0 ? Math.round((delegated / cand.samples.length) * 1000) / 10 : 0;
    const hoNames = new Set(holdoutCases.map((c) => c.name));
    const holdoutSamples = cand.samples.filter((s) => hoNames.has(s.caseName));
    const holdoutDelegated = countAgentCalls(holdoutSamples.map((s) => s.tools), subagentName);

    const gainOk = delta > 0 || (delta >= 0 && tokenOverheadPct <= -5);
    const routeOk = delegationPct >= 34 && holdoutDelegated >= 1;
    const gatesOk = fullGate.ok && holdoutGate !== null && holdoutGate.ok;
    const verdict: 'pass' | 'fail' = gatesOk && gainOk && routeOk ? 'pass' : 'fail';
    const costUsd = Math.round((costOf(base.report) + costOf(cand.report)) * 10000) / 10000;
    const elapsedSec = Math.round((now() - startedAt) / 1000);

    const lines = [
      `专员「${input.candidateBot.name}」（agentia 工具 ${subagentName}）沙盒真实回放（两侧均含真实内置 @SubAgent，内存沙盒零外部副作用）`,
      `样本：训练 ${trainCases.length} × ${repeat} 轮 / 留出 ${holdoutCases.length} × ${repeat} 轮，耗时 ${elapsedSec}s，实测模型成本 $${costUsd.toFixed(4)}`,
      `全量通过率：${scoreBaseline}% → ${scoreCandidate}%（Δ ${delta > 0 ? '+' : ''}${delta}pt，token 开销变化 ${tokenOverheadPct}%）`,
      `留出盲测通过率：${passPct(trB.holdout)}% → ${passPct(trC.holdout)}%`,
      `新专员委派命中：候选全部样本 ${delegated}/${cand.samples.length}（${delegationPct}%，要求 ≥34%），其中留出盲测命中 ${holdoutDelegated} 次（要求 ≥1）`,
      `门禁判定：${verdict === 'pass' ? '通过（全量门 ✓、留出盲测门 ✓、正增益 ✓、真实委派率 ✓）' : `未通过（全量门 ${fullGate.ok ? '✓' : '✗ ' + (fullGate.reason ?? fullGate.code)}、留出门 ${holdoutGate?.ok ? '✓' : '✗ ' + (holdoutGate?.reason ?? holdoutGate?.code ?? '无样本')}、正增益 ${gainOk ? '✓' : '✗'}、委派 ${routeOk ? '✓' : '✗'}）`}`,
    ];
    const failedCases = cand.report.cases.filter((c) => !c.passed).slice(0, 4);
    if (verdict === 'fail' && failedCases.length > 0) {
      lines.push('候选未过用例摘要：');
      for (const c of failedCases) lines.push(`- ${c.name}：${(c.failures ?? []).slice(0, 2).join('；').slice(0, 200)}`);
    }

    if (deps.evidenceFile) {
      try {
        mkdirSync(dirname(deps.evidenceFile), { recursive: true, mode: 0o700 });
        writeFileSync(deps.evidenceFile, `${JSON.stringify({ at: now(), botId: input.candidateBot.id, subagentName, verdict, scoreBaseline, scoreCandidate, delta, tokenOverheadPct, delegationPct, holdoutDelegated, fullGate, trainGate, holdoutGate, baselineSamples: base.samples, candidateSamples: cand.samples }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch { /* 证据落盘失败不影响门禁结论 */ }
    }

    return { verdict, scoreBaseline, scoreCandidate, delta, tokenOverheadPct, delegationPct, holdoutDelegatedSamples: holdoutDelegated, costUsd, report: lines.join('\n') };
  } finally {
    clearTimeout(totalTimer);
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}
