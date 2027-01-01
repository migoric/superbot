/**
 * 自动专员（Agent）进化闭环：配置、持久化状态与 24h 预算账本。
 * 与手艺闭环共用安全与预算纪律，但独立配置、独立账本、独立预算池（新专员沙盒评测成本高于单门手艺）。
 */
import { dirname, join } from 'node:path';
import { readJsonFileSafe, writeJsonAtomic } from '../safe-json.js';
import { siblingDataPath } from '../../paths.js';

export interface AutoAgentEvolutionConfig {
  /** 总开关：false 时连自动转正/自动止损也一起停，全部交还人工 */
  enabled: boolean;
  /** 两轮自动提案的最小间隔（默认 2 小时） */
  intervalMs: number;
  /** 一个新专员候选簇所需的最少同主题返工/失败任务数（默认 4） */
  minSourceTasks: number;
  /** 滚动 24h 最多自动提案次数（默认 1，宁缺毋滥） */
  maxProposalsPerDay: number;
  /** 滚动 24h 模型成本硬顶（默认 $1.5，实测回放成本 + $0.006/次蒸馏估算） */
  maxCostUsdPerDay: number;
  /** 沙盒回放每用例采样轮数（默认 2） */
  repeat: number;
  rolloutMode: 'canary-first' | 'direct';
  canaryRatio: number;
  canaryWindowMs: number;
  /** 自动进化专员（active + canary）总数上限（默认 6，防止工具菜单膨胀） */
  maxLiveAgents: number;
  allowMainModelForDistill: boolean;
  /** 基线低采样预检跳过阈值（默认 0.95：裸基线通过率 ≥95% 时连蒸馏与对照回放都跳过；0 关闭预检） */
  baselineSkipThreshold: number;
  /** 灰度观察窗满但真实调用样本不足时是否延长一次观察窗再暂停（默认 true） */
  extendSilentCanary: boolean;
  /** 灰度自动转正所需的最小真实调用任务数（默认 5，防止 1 次调用 0 反馈盲转正） */
  minCanaryUses: number;
}

export type AutoAgentEventKind =
  | 'agent_canary_promoted' | 'agent_canary_extended' | 'agent_paused' | 'agent_rolled_back'
  | 'proposal_passed' | 'proposal_rejected' | 'proposal_skipped' | 'proposal_failed'
  | 'human_action' | 'config_changed' | 'agent_canary_advisory';

export interface AutoAgentEvent {
  readonly at: number;
  readonly kind: AutoAgentEventKind;
  readonly botId?: string;
  readonly botName?: string;
  readonly summary: string;
  readonly detail?: string;
}

export interface AgentSpendEntry {
  readonly at: number;
  readonly costUsd: number;
  readonly kind: 'distill' | 'eval';
}

export interface AutoAgentEvolutionState {
  lastTickAt: number;
  lastAutoRunAt: number;
  lastManualRunAt: number;
  runningSince: number | null;
  lastRunSummary: string;
  consumedTaskIds: string[];
  attemptedFingerprints: Record<string, number>;
  spendLog: AgentSpendEntry[];
  events: AutoAgentEvent[];
}

interface PersistedFile { version: 1; config: AutoAgentEvolutionConfig; state: AutoAgentEvolutionState }

export const DEFAULT_AUTO_AGENT_CONFIG: AutoAgentEvolutionConfig = {
  enabled: true,
  intervalMs: 2 * 3_600_000,
  minSourceTasks: 4,
  maxProposalsPerDay: 1,
  maxCostUsdPerDay: 1.5,
  repeat: 2,
  rolloutMode: 'canary-first',
  canaryRatio: 0.2,
  canaryWindowMs: 12 * 3_600_000,
  maxLiveAgents: 6,
  allowMainModelForDistill: true,
  baselineSkipThreshold: 0.95,
  extendSilentCanary: true,
  minCanaryUses: 5,
};

export function emptyAutoAgentState(): AutoAgentEvolutionState {
  return { lastTickAt: 0, lastAutoRunAt: 0, lastManualRunAt: 0, runningSince: null, lastRunSummary: '', consumedTaskIds: [], attemptedFingerprints: {}, spendLog: [], events: [] };
}

const NUM_RULES: Record<string, { min: number; max: number; integer?: boolean }> = {
  intervalMs: { min: 15 * 60_000, max: 24 * 3_600_000 },
  minSourceTasks: { min: 3, max: 8, integer: true },
  maxProposalsPerDay: { min: 1, max: 10, integer: true },
  maxCostUsdPerDay: { min: 0.05, max: 50 },
  repeat: { min: 1, max: 5, integer: true },
  canaryRatio: { min: 0.05, max: 0.9 },
  canaryWindowMs: { min: 60_000, max: 7 * 24 * 3_600_000 },
  maxLiveAgents: { min: 1, max: 20, integer: true },
  baselineSkipThreshold: { min: 0, max: 1 },
  minCanaryUses: { min: 1, max: 50, integer: true },
};

export function patchAutoAgentConfig(base: AutoAgentEvolutionConfig, raw: Record<string, unknown>): { ok: true; value: AutoAgentEvolutionConfig } | { ok: false; error: string } {
  const next: AutoAgentEvolutionConfig = { ...base };
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'rolloutMode') {
      if (v !== 'canary-first' && v !== 'direct') return { ok: false, error: 'rolloutMode 必须是 canary-first 或 direct' };
      next.rolloutMode = v;
      continue;
    }
    if (k === 'enabled' || k === 'allowMainModelForDistill' || k === 'extendSilentCanary') {
      if (typeof v !== 'boolean') return { ok: false, error: `${k} 必须是布尔值` };
      next[k] = v;
      continue;
    }
    const r = NUM_RULES[k];
    if (!r) return { ok: false, error: `不支持的配置项：${k}` };
    if (typeof v !== 'number' || !Number.isFinite(v) || v < r.min || v > r.max || (r.integer && !Number.isInteger(v))) {
      return { ok: false, error: `${k} 取值须在 ${r.min}–${r.max} 之间${r.integer ? '且为整数' : ''}` };
    }
    switch (k) {
      case 'intervalMs': next.intervalMs = v; break;
      case 'minSourceTasks': next.minSourceTasks = v; break;
      case 'maxProposalsPerDay': next.maxProposalsPerDay = v; break;
      case 'maxCostUsdPerDay': next.maxCostUsdPerDay = v; break;
      case 'repeat': next.repeat = v; break;
      case 'canaryRatio': next.canaryRatio = v; break;
      case 'canaryWindowMs': next.canaryWindowMs = v; break;
      case 'maxLiveAgents': next.maxLiveAgents = v; break;
      case 'baselineSkipThreshold': next.baselineSkipThreshold = v; break;
      case 'minCanaryUses': next.minCanaryUses = v; break;
    }
  }
  return { ok: true, value: next };
}

function sanitizeLoadedConfig(raw: unknown): AutoAgentEvolutionConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_AUTO_AGENT_CONFIG };
  let cfg = { ...DEFAULT_AUTO_AGENT_CONFIG };
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const p = patchAutoAgentConfig(cfg, { [k]: v });
    if (p.ok) cfg = p.value;
  }
  return cfg;
}

function sanitizeLoadedState(raw: unknown): AutoAgentEvolutionState {
  const d = emptyAutoAgentState();
  if (!raw || typeof raw !== 'object') return d;
  const r = raw as Partial<AutoAgentEvolutionState>;
  const recNums = (o: unknown): Record<string, number> => o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) : {};
  return {
    lastTickAt: typeof r.lastTickAt === 'number' ? r.lastTickAt : 0,
    lastAutoRunAt: typeof r.lastAutoRunAt === 'number' ? r.lastAutoRunAt : 0,
    lastManualRunAt: typeof r.lastManualRunAt === 'number' ? r.lastManualRunAt : 0,
    runningSince: null,
    lastRunSummary: typeof r.lastRunSummary === 'string' ? r.lastRunSummary.slice(0, 300) : '',
    consumedTaskIds: Array.isArray(r.consumedTaskIds) ? r.consumedTaskIds.filter((x): x is string => typeof x === 'string').slice(-500) : [],
    attemptedFingerprints: recNums(r.attemptedFingerprints),
    spendLog: Array.isArray(r.spendLog) ? r.spendLog.filter((e): e is AgentSpendEntry => Boolean(e) && typeof e.at === 'number' && typeof e.costUsd === 'number') : [],
    events: Array.isArray(r.events) ? r.events.filter((e): e is AutoAgentEvent => Boolean(e) && typeof e.at === 'number' && typeof e.summary === 'string').slice(0, 50) : [],
  };
}

export function defaultAutoAgentStateFile(): string {
  const botsFile = siblingDataPath('SUPERDESK_BOTS', 'bots.json');
  return join(dirname(botsFile), 'auto-agent-evolution.json');
}

export function loadAutoAgentFile(file: string): { config: AutoAgentEvolutionConfig; state: AutoAgentEvolutionState } {
  if (!file) return { config: { ...DEFAULT_AUTO_AGENT_CONFIG }, state: emptyAutoAgentState() };
  const res = readJsonFileSafe(file);
  if (!res.ok) return { config: { ...DEFAULT_AUTO_AGENT_CONFIG }, state: emptyAutoAgentState() };
  const parsed = res.raw as Partial<PersistedFile> | undefined;
  return { config: sanitizeLoadedConfig(parsed?.config), state: sanitizeLoadedState(parsed?.state) };
}

export function saveAutoAgentFile(file: string, config: AutoAgentEvolutionConfig, state: AutoAgentEvolutionState): void {
  if (!file) return;
  writeJsonAtomic(file, { version: 1, config, state } satisfies PersistedFile);
}

export function summarizeAgentSpend24h(state: AutoAgentEvolutionState, now: number): { proposals24h: number; costUsd24h: number } {
  const cutoff = now - 24 * 3_600_000;
  state.spendLog = state.spendLog.filter((e) => e.at >= cutoff);
  let cost = 0;
  let proposals = 0;
  for (const e of state.spendLog) {
    cost += e.costUsd;
    if (e.kind === 'distill') proposals += 1;
  }
  return { proposals24h: proposals, costUsd24h: Math.round(cost * 10000) / 10000 };
}
