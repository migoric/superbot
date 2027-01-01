/**
 * harness `CaseRunner` 适配层：在独立技能目录与隔离评测 Router 下执行一组用例。
 *
 * 每次 `run` 都新建独立的 `WorldState`，并通过 `runWithSkillEvalContext` 把「候选/基线各自的
 * SkillCatalog + 内存世界」绑定到该次 `app.run` 的异步调用链上，因此并发采样之间世界互不可见。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { AppCallable, ModelClient, Trace } from '@migor/agentia';
import { loadConfig, runSuite, type EvalCase, type EvalReport, type RunOutcome, type RunSuiteOptions } from '@migor/agentia-harness';
import { SkillStore, type EvolvingSkill } from '../skill-store.js';
import type { BotDef } from '../../bots/bots.js';
import { SkillCatalog } from '../../tools/skill-catalog.js';
import { runWithSkillEvalContext } from './eval-context.js';
import { WorldState } from './world.js';
import { createSkillEvalApp } from './router-factory.js';

export type SkillCaseRunner = NonNullable<RunSuiteOptions['runner']>;
type SuiteConfig = ReturnType<typeof loadConfig>;

export interface SeedSkillEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly triggers: string[];
  readonly ownerBots: string[];
  readonly sourceTaskIds?: string[];
  /**
   * 播种到隔离目录的状态：缺省 'active'；canary 会以 ratio=1 固定放行（消除分桶随机噪声），
   * 但保留 canary 元数据使其不进 promptSummary 静态系统提示，与线上灰度可见性一致。
   */
  readonly status?: 'active' | 'canary';
}

export interface SampleRecord {
  readonly caseName: string;
  readonly split: 'train' | 'holdout';
  /** 完整任务输入（供内容盲评取原题，不参与门禁） */
  readonly task: string;
  readonly tools: string[];
  readonly loadedSkillIds: string[];
  readonly bashCalls: number;
  readonly tokens: number;
  readonly durationMs: number;
  readonly textPreview: string;
  /** 完整交付正文（上限 8000 字，供成对内容盲评使用） */
  readonly finalText: string;
}

export interface VariantRunResult {
  readonly report: EvalReport;
  readonly samples: SampleRecord[];
}

/** 把线上 active 技能快照与候选手艺写入临时目录的独立 SkillStore（保留真实 skill.id 以便控制变量） */
export function writeIsolatedStore(dir: string, entries: readonly SeedSkillEntry[]): SkillStore {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const skills: Record<string, EvolvingSkill> = {};
  for (const e of entries) {
    const cleanId = e.id.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanId) continue;
    const vDir = join(dir, cleanId, 'versions');
    mkdirSync(vDir, { recursive: true });
    writeFileSync(join(vDir, 'v1.md'), e.content, { encoding: 'utf8', mode: 0o600 });
    writeFileSync(join(dir, cleanId, 'SKILL.md'), e.content, { encoding: 'utf8', mode: 0o600 });
    skills[cleanId] = {
      id: cleanId,
      name: e.name,
      description: e.description,
      status: e.status ?? 'active',
      ...((e.status ?? 'active') === 'canary' ? { canaryRatio: 1 } : {}),
      ownerBots: e.ownerBots,
      triggers: e.triggers,
      createdAt: now,
      updatedAt: now,
      latestVersion: 1,
      liveVersion: 1,
      versions: [{
        version: 1,
        at: now,
        note: '隔离评测快照',
        sourceTaskIds: (e.sourceTaskIds ?? []).slice(0, 10),
        distilledBy: 'llm',
        chars: e.content.length,
      }],
      stats: { uses: 0 },
    };
  }
  writeFileSync(join(dir, 'store.json'), JSON.stringify({ version: 1, skills }), { encoding: 'utf8', mode: 0o600 });
  return new SkillStore({ dir });
}

function extractToolNames(trace: Trace | undefined): string[] {
  const out: string[] = [];
  for (const sp of trace?.spans ?? []) {
    for (const ev of sp.events ?? []) {
      if (ev.name !== 'tool.input') continue;
      const body = ev.body as { tool?: unknown; name?: unknown } | undefined;
      const t = String(body?.tool ?? body?.name ?? '');
      if (t) out.push(t);
    }
  }
  return out;
}

function loadedSkillIdsOf(trace: Trace | undefined): string[] {
  const ids = new Set<string>();
  for (const sp of trace?.spans ?? []) {
    for (const ev of sp.events ?? []) {
      if (ev.name !== 'tool.input') continue;
      const body = ev.body as { tool?: unknown; input?: unknown } | undefined;
      if (String(body?.tool ?? '') !== 'load_skill') continue;
      const raw = typeof body?.input === 'string' ? body.input : JSON.stringify(body?.input ?? '');
      const m = raw.match(/superbot:[a-zA-Z0-9_-]+/);
      if (m) ids.add(m[0]);
    }
  }
  return [...ids];
}

export async function runOneVariant(input: {
  label: 'baseline' | 'candidate';
  store: SkillStore;
  cases: readonly EvalCase[];
  client: ModelClient;
  model: string;
  baseUrl: string;
  repeat: number;
  concurrency: number;
  caseTimeoutMs: number;
  signal: AbortSignal;
  config: SuiteConfig;
  autoAgents?: BotDef[];
  autoRosterText?: string;
  realSubagentWorkers?: boolean;
}): Promise<VariantRunResult> {
  const claudeEmpty = join(input.store.rootDir, '.empty-claude');
  mkdirSync(claudeEmpty, { recursive: true });
  const catalog = new SkillCatalog({ store: input.store, claudeDir: claudeEmpty, projectRoots: () => [] });
  const app: AppCallable = await createSkillEvalApp({
    catalog,
    model: input.model,
    baseUrl: input.baseUrl,
    nameSuffix: input.label,
    ...(input.autoAgents ? { autoAgents: input.autoAgents } : {}),
    ...(input.autoRosterText !== undefined ? { autoRosterText: input.autoRosterText } : {}),
    ...(input.realSubagentWorkers ? { realSubagentWorkers: true } : {}),
  });
  const caseByTask = new Map(input.cases.map((c) => [c.task, c]));
  const samples: SampleRecord[] = [];

  const runner: SkillCaseRunner = {
    agent: { name: `superdesk-router-eval-${input.label}`, version: 1 },
    model: input.model,
    async run(task, opts) {
      const started = Date.now();
      const runToken = `eval_${input.label}_${Math.random().toString(36).slice(2, 10)}`;
      const world = new WorldState();
      const out = await runWithSkillEvalContext({ catalog, world }, () =>
        app.run([{ role: 'user', content: task }], {
          client: input.client,
          model: input.model,
          maxIterations: 12,
          maxTotalTokens: 90_000,
          maxCostUsd: 0.4,
          ...(opts?.signal ? { signal: opts.signal } : {}),
          blackboard: { runToken, taskText: task, contextId: `ctx_${runToken}` },
        }),
      );
      const r = out.result;
      const trace = r.trace;
      const tu = trace?.totalUsage;
      const tokens = (tu?.inputTokens ?? 0) + (tu?.outputTokens ?? 0) + (tu?.cacheReadTokens ?? 0) + (tu?.cacheCreationTokens ?? 0);
      const tools = extractToolNames(trace);
      const outcome: RunOutcome = {
        text: r.finalText ?? '',
        ok: r.stopReason === 'end_turn',
        stopReason: r.stopReason,
        iterations: r.iterations ?? 0,
        trace,
        tokens,
        costUsd: typeof tu?.costEstimate === 'number' ? tu.costEstimate : undefined,
        costNote: typeof tu?.costEstimate === 'number' ? undefined : 'unpriced',
        durationMs: Date.now() - started,
        error: r.error ? { type: String(r.error.type ?? 'error'), message: String(r.error.message ?? '') } : undefined,
        skills: loadedSkillIdsOf(trace),
        subagents: [],
        agent: `superdesk-router-eval-${input.label}`,
        models: [input.model],
        fallbacks: 0,
      };
      const ec = caseByTask.get(task);
      samples.push({
        caseName: ec?.name ?? task.slice(0, 24),
        split: ec?.split ?? 'train',
        task: task.slice(0, 2_000),
        finalText: (r.finalText ?? '').slice(0, 8_000),
        tools,
        loadedSkillIds: outcome.skills as string[],
        bashCalls: tools.filter((t) => t === 'bash').length,
        tokens,
        durationMs: outcome.durationMs,
        textPreview: (r.finalText ?? '').slice(0, 240),
      });
      return outcome;
    },
  };

  const fingerprint = createHash('sha256').update(`${input.label}:${input.model}`).digest('hex').slice(0, 12);
  const report = await runSuite({
    config: input.config,
    assets: { skills: [], agents: [], fingerprint, stubs: [] },
    extraCases: input.cases,
    runner,
    repeat: input.repeat,
    concurrency: input.concurrency,
    timeoutMs: input.caseTimeoutMs,
    retries: 0,
    signal: input.signal,
  });
  return { report, samples };
}
