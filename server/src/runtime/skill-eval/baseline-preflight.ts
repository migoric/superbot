/**
 * 基线低采样预检（Baseline Preflight）：在烧完整 32 次对照回放（甚至 Agent 蒸馏）之前，
 * 只跑「线上现状基线」1 轮看规则断言通过率：
 * - 基线已 ≥ 阈值（默认 95%）时，候选几乎不可能赢过「通过率提升或成本下降」硬门，直接跳过省钱；
 * - 基线确实在失分（如 < 95%）才投入候选蒸馏与全量对照验证。
 * 环境构建与正式验证器完全同源（同一评测集构造函数、同一 active 技能快照、同一沙盒 worker）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelClient } from '@migor/agentia';
import { loadConfig, type EvalCase } from '@migor/agentia-harness';
import { getRouterConfigStatus, currentRouterApiKey } from '../../settings/router-config.js';
import { createConfiguredModelClient } from '../../router/model-client-factory.js';
import type { BotDef } from '../../bots/bots.js';
import { autoAgentRosterPrompt } from '../../bots/auto-agent-spec.js';
import type { SkillStore } from '../skill-store.js';
import { buildAgentEvalCases, buildSkillEvalSuite, ruleCoverageRatio } from './eval-suite.js';
import { runOneVariant, writeIsolatedStore, type SeedSkillEntry } from './runner-adapter.js';

export interface BaselinePreflightResult {
  /** 0–1 之间的规则断言通过率 */
  passRate: number;
  sampleCount: number;
  costUsd: number;
  /** 0–1 之间：评测集中具有非平凡规则断言（非纯 ok 恒过）的样本占比 */
  ruleCoverage: number;
}

export type BaselinePreflightOutcome = BaselinePreflightResult | { error: string };

export interface BaselinePreflightDeps {
  client?: ModelClient;
  model?: string;
}

async function runBaselineOnly(
  input: {
    cases: EvalCase[];
    store: SkillStore;
    autoAgents?: BotDef[];
    autoRosterText?: string;
    realSubagentWorkers?: boolean;
  },
  deps: BaselinePreflightDeps,
): Promise<BaselinePreflightOutcome> {
  if (input.cases.length === 0) return { error: '基线预检无可用评测用例' };
  const cfg = getRouterConfigStatus();
  const model = deps.model ?? cfg.model ?? 'unknown';
  let client = deps.client;
  if (!client) {
    if (!cfg.model || (!currentRouterApiKey() && !/127\.0\.0\.1|localhost/.test(cfg.baseUrl))) {
      return { error: '当前未配置可用的主模型密钥，无法执行基线预检' };
    }
    client = createConfiguredModelClient({ protocol: cfg.protocol, baseURL: cfg.baseUrl, apiKey: currentRouterApiKey(), timeoutMs: 60_000 });
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), 'sb-preflight-'));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 180_000);
  timer.unref?.();
  try {
    const entries: SeedSkillEntry[] = input.store.activeSkills().map(({ meta, content }) => ({
      id: meta.id, name: meta.name, description: meta.description, content, triggers: meta.triggers, ownerBots: meta.ownerBots, status: meta.status === 'canary' ? 'canary' : 'active',
    }));
    const baseStore = writeIsolatedStore(join(tmpRoot, 'baseline'), entries);
    const base = await runOneVariant({
      label: 'baseline', store: baseStore, cases: input.cases, client, model, baseUrl: cfg.baseUrl,
      repeat: 1, concurrency: 4, caseTimeoutMs: 90_000, signal: ac.signal, config: loadConfig(tmpRoot),
      ...(input.autoAgents ? { autoAgents: input.autoAgents } : {}),
      ...(input.autoRosterText !== undefined ? { autoRosterText: input.autoRosterText } : {}),
      ...(input.realSubagentWorkers ? { realSubagentWorkers: true } : {}),
    });
    const costUsd = Math.round(base.report.cases.reduce((a, c) => a + (typeof c.costUsd === 'number' ? c.costUsd : 0), 0) * 10000) / 10000;
    return { passRate: base.report.passRate ?? 0, sampleCount: base.samples.length, costUsd, ruleCoverage: ruleCoverageRatio(input.cases) };
  } finally {
    clearTimeout(timer);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 临时目录由系统回收 */ }
  }
}

/** 手艺候选基线预检（与 validateSkillWithHarness 相同源：buildSkillEvalSuite + store.activeSkills() 基线目录） */
export async function runSkillBaselinePreflight(
  input: { skill: Parameters<typeof buildSkillEvalSuite>[0]['skill']; records: Array<Record<string, unknown>>; store: SkillStore },
  deps: BaselinePreflightDeps = {},
): Promise<BaselinePreflightOutcome> {
  const suite = buildSkillEvalSuite({ skill: input.skill, records: input.records });
  const cases: EvalCase[] = suite.cases.map((c) => ({ name: c.name, task: c.task, expect: c.expect, split: c.split, path: `${c.name}.md` }));
  return runBaselineOnly({ cases, store: input.store }, deps);
}

/** Agent 候选基线预检（与 verifyAutoAgentWithHarness 基线侧完全一致：不含候选专员的 active 子代理菜单与真实内置 worker） */
export async function runAgentBaselinePreflight(
  input: {
    trainIds: readonly string[];
    holdoutIds: readonly string[];
    records: Array<Record<string, unknown>>;
    store: SkillStore;
    existingActiveAutoBots: readonly BotDef[];
  },
  deps: BaselinePreflightDeps = {},
): Promise<BaselinePreflightOutcome> {
  const { trainCases, holdoutCases } = buildAgentEvalCases(input.records, input.trainIds, input.holdoutIds);
  if (trainCases.length < 2 || holdoutCases.length < 2) return { error: `预检样本不足（训练 ${trainCases.length}/留出 ${holdoutCases.length}）` };
  const baseAutoBots = input.existingActiveAutoBots.filter((b) => b.autoAgent && b.autoAgent.status === 'active');
  return runBaselineOnly(
    {
      cases: [...trainCases, ...holdoutCases],
      store: input.store,
      autoAgents: baseAutoBots,
      autoRosterText: autoAgentRosterPrompt(baseAutoBots),
      realSubagentWorkers: true,
    },
    deps,
  );
}
