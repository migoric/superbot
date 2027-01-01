/**
 * 全自动手艺进化闭环：配置、持久化状态与 24h 预算账本（0600 原子写，不依赖全局单例）。
 */
import { join } from 'node:path';
import { readJsonFileSafe, writeJsonAtomic } from '../safe-json.js';

export interface AutoEvolutionConfig {
  /** 总开关：false 时连自动守护（转正/回滚）也一并暂停，完全交还人工控制 */
  enabled: boolean;
  /** 两次自动蒸馏轮次的最小间隔（默认 30 分钟） */
  intervalMs: number;
  /** 蒸馏一个新簇所需的最少成功任务数（默认 4） */
  minSourceTasks: number;
  /** 滚动 24h 最多自动蒸馏提案次数（默认 2，含被否决的尝试） */
  maxProposalsPerDay: number;
  /** 滚动 24h 自动闭环模型成本硬顶（美元，默认 $1.0，按实测回放成本+蒸馏保守估算记账） */
  maxCostUsdPerDay: number;
  /** 沙盒回放每用例采样轮数（默认 2） */
  repeat: number;
  /** canary-first：过门先小流量灰度，观察窗内健康再转正；direct：过门直接正式启用 */
  rolloutMode: 'canary-first' | 'direct';
  /** 自动灰度流量比例（默认 0.2） */
  canaryRatio: number;
  /** 灰度观察窗时长（默认 12 小时） */
  canaryWindowMs: number;
  /** 线上正式+灰度手艺总数上限（默认 12，防止技能菜单膨胀） */
  maxLiveSkills: number;
  /** 同一手艺两次自动改版尝试的最小间隔（默认 24 小时） */
  skillCooldownMs: number;
  /** 蒸馏时未配置专用轻量模型是否允许借用主模型（默认 true，受 24h 次数与预算硬顶约束） */
  allowMainModelForDistill: boolean;
  /** 是否允许从失败/点踩/验收未过任务自动提炼避坑红线手艺（默认 true） */
  failureSkillEnabled: boolean;
  /** 一个失败簇最少需要的同类失败/返工任务数（默认 3） */
  minFailureTasks: number;
  /** 基线低采样预检跳过阈值（默认 0.95：裸基线通过率 ≥95% 时跳过候选对照回放；0 关闭预检） */
  baselineSkipThreshold: number;
  /** 灰度观察窗满但真实使用样本不足时是否延长一次观察窗再下结论（默认 true） */
  extendSilentCanary: boolean;
  /** 灰度自动转正所需的最小真实加载任务数（默认 5，防止 1 次加载 0 反馈盲转正） */
  minCanaryUses: number;
  /** 非纯格式/失败类手艺在规则回放通过后是否加做成对位置交换 LLM 盲评（默认 true） */
  contentJudgeEnabled: boolean;
}

export type AutoEvolutionEventKind =
  | 'canary_promoted' | 'canary_extended' | 'canary_rolled_back' | 'canary_paused'
  | 'active_rolled_back' | 'active_archived'
  | 'canary_advisory'
  | 'proposal_passed' | 'proposal_rejected' | 'proposal_skipped' | 'proposal_failed'
  | 'config_changed';

export interface AutoEvolutionEvent {
  readonly at: number;
  readonly kind: AutoEvolutionEventKind;
  readonly skillId?: string;
  readonly skillName?: string;
  readonly version?: number | null;
  readonly summary: string;
  readonly detail?: string;
}

export interface SpendEntry {
  readonly at: number;
  readonly costUsd: number;
  readonly kind: 'distill' | 'eval';
}

export interface AutoEvolutionState {
  lastTickAt: number;
  lastAutoRunAt: number;
  lastManualRunAt: number;
  runningSince: number | null;
  lastRunSummary: string;
  /** 已作为新手艺来源消耗过的任务（上限 1000） */
  consumedTaskIds: string[];
  /** 已作为失败避坑簇来源消耗过的任务（独立记录，不与成功来源互相抢占，上限 1000） */
  consumedFailureTaskIds: string[];
  /** 任务簇指纹 → 上次尝试时间（同一指纹 7 天内绝不重试） */
  attemptedFingerprints: Record<string, number>;
  /** skillId → 上次自动改版尝试时间 */
  skillLastAttemptAt: Record<string, number>;
  /** `${skillId}@${liveVersion}` → 进入当前灰度的时间戳 */
  canaryStartedAt: Record<string, number>;
  /** `${skillId}@${liveVersion}` → 是否已经因零加载延长过一次观察窗 */
  canaryExtended: Record<string, boolean>;
  /** skillId → 转正前原线上版本（转正后再出严重负反馈时可回滚） */
  rollbackTargets: Record<string, number>;
  spendLog: SpendEntry[];
  events: AutoEvolutionEvent[];
}

interface PersistedFile { version: 1; config: AutoEvolutionConfig; state: AutoEvolutionState }

export const DEFAULT_AUTO_EVOLUTION_CONFIG: AutoEvolutionConfig = {
  enabled: true,
  intervalMs: 30 * 60_000,
  minSourceTasks: 4,
  maxProposalsPerDay: 2,
  maxCostUsdPerDay: 1.0,
  repeat: 2,
  rolloutMode: 'canary-first',
  canaryRatio: 0.2,
  canaryWindowMs: 12 * 3_600_000,
  maxLiveSkills: 12,
  skillCooldownMs: 24 * 3_600_000,
  allowMainModelForDistill: true,
  failureSkillEnabled: true,
  minFailureTasks: 3,
  baselineSkipThreshold: 0.95,
  extendSilentCanary: true,
  minCanaryUses: 5,
  contentJudgeEnabled: true,
};

export function emptyAutoEvolutionState(): AutoEvolutionState {
  return {
    lastTickAt: 0, lastAutoRunAt: 0, lastManualRunAt: 0, runningSince: null, lastRunSummary: '',
    consumedTaskIds: [], consumedFailureTaskIds: [], attemptedFingerprints: {}, skillLastAttemptAt: {}, canaryStartedAt: {}, canaryExtended: {},
    rollbackTargets: {}, spendLog: [], events: [],
  };
}

const NUM_RULES: Record<string, { min: number; max: number; integer?: boolean }> = {
  intervalMs: { min: 5 * 60_000, max: 24 * 3_600_000 },
  minSourceTasks: { min: 3, max: 8, integer: true },
  minFailureTasks: { min: 3, max: 8, integer: true },
  maxProposalsPerDay: { min: 1, max: 20, integer: true },
  maxCostUsdPerDay: { min: 0.05, max: 50 },
  repeat: { min: 1, max: 5, integer: true },
  canaryRatio: { min: 0.05, max: 0.9 },
  canaryWindowMs: { min: 60_000, max: 7 * 24 * 3_600_000 },
  baselineSkipThreshold: { min: 0, max: 1 },
  minCanaryUses: { min: 1, max: 50, integer: true },
  maxLiveSkills: { min: 1, max: 30, integer: true },
  skillCooldownMs: { min: 60_000, max: 7 * 24 * 3_600_000 },
};

/** 严格校验配置补丁（供 HTTP 与引擎调用）；非法值返回中文错误信息 */
export function patchAutoEvolutionConfig(
  base: AutoEvolutionConfig,
  raw: Record<string, unknown>,
): { ok: true; value: AutoEvolutionConfig } | { ok: false; error: string } {
  const next: AutoEvolutionConfig = { ...base };
  for (const [k, v] of Object.entries(raw)) {
    switch (k) {
      case 'rolloutMode':
        if (v !== 'canary-first' && v !== 'direct') return { ok: false, error: 'rolloutMode 必须是 canary-first 或 direct' };
        next.rolloutMode = v;
        break;
      case 'enabled':
      case 'allowMainModelForDistill':
      case 'failureSkillEnabled':
      case 'extendSilentCanary':
      case 'contentJudgeEnabled':
        if (typeof v !== 'boolean') return { ok: false, error: `${k} 必须是布尔值` };
        next[k] = v;
        break;
      case 'intervalMs':
      case 'minFailureTasks':
      case 'minSourceTasks':
      case 'maxProposalsPerDay':
      case 'maxCostUsdPerDay':
      case 'repeat':
      case 'canaryRatio':
      case 'canaryWindowMs':
      case 'maxLiveSkills':
      case 'skillCooldownMs':
      case 'baselineSkipThreshold':
      case 'minCanaryUses': {
        const r = NUM_RULES[k]!;
        if (typeof v !== 'number' || !Number.isFinite(v) || v < r.min || v > r.max || (r.integer && !Number.isInteger(v))) {
          return { ok: false, error: `${k} 取值须在 ${r.min}–${r.max} 之间${r.integer ? '且为整数' : ''}` };
        }
        next[k] = v;
        break;
      }
      default:
        return { ok: false, error: `不支持的配置项：${k}` };
    }
  }
  return { ok: true, value: next };
}

function sanitizeLoadedConfig(raw: unknown): AutoEvolutionConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_AUTO_EVOLUTION_CONFIG };
  let cfg = { ...DEFAULT_AUTO_EVOLUTION_CONFIG };
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const p = patchAutoEvolutionConfig(cfg, { [k]: v });
    if (p.ok) cfg = p.value;
  }
  return cfg;
}

function sanitizeLoadedState(raw: unknown): AutoEvolutionState {
  const d = emptyAutoEvolutionState();
  if (!raw || typeof raw !== 'object') return d;
  const r = raw as Partial<AutoEvolutionState>;
  const recNums = (o: unknown): Record<string, number> =>
    o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) : {};
  return {
    lastTickAt: typeof r.lastTickAt === 'number' ? r.lastTickAt : 0,
    lastAutoRunAt: typeof r.lastAutoRunAt === 'number' ? r.lastAutoRunAt : 0,
    lastManualRunAt: typeof r.lastManualRunAt === 'number' ? r.lastManualRunAt : 0,
    runningSince: null,
    lastRunSummary: typeof r.lastRunSummary === 'string' ? r.lastRunSummary.slice(0, 300) : '',
    consumedTaskIds: Array.isArray(r.consumedTaskIds) ? r.consumedTaskIds.filter((x): x is string => typeof x === 'string').slice(-1000) : [],
    consumedFailureTaskIds: Array.isArray(r.consumedFailureTaskIds) ? r.consumedFailureTaskIds.filter((x): x is string => typeof x === 'string').slice(-1000) : [],
    attemptedFingerprints: recNums(r.attemptedFingerprints),
    skillLastAttemptAt: recNums(r.skillLastAttemptAt),
    canaryStartedAt: recNums(r.canaryStartedAt),
    canaryExtended: r.canaryExtended && typeof r.canaryExtended === 'object'
      ? Object.fromEntries(Object.entries(r.canaryExtended).filter(([, v]) => typeof v === 'boolean').map(([k, v]) => [k, Boolean(v)]))
      : {},
    rollbackTargets: recNums(r.rollbackTargets),
    spendLog: Array.isArray(r.spendLog) ? r.spendLog.filter((e): e is SpendEntry => Boolean(e) && typeof e.at === 'number' && typeof e.costUsd === 'number') : [],
    events: Array.isArray(r.events) ? r.events.filter((e): e is AutoEvolutionEvent => Boolean(e) && typeof e.at === 'number' && typeof e.summary === 'string').slice(0, 50) : [],
  };
}

export function loadAutoEvolutionFile(file: string): { config: AutoEvolutionConfig; state: AutoEvolutionState } {
  const res = readJsonFileSafe(file);
  if (!res.ok) return { config: { ...DEFAULT_AUTO_EVOLUTION_CONFIG }, state: emptyAutoEvolutionState() };
  const parsed = res.raw as Partial<PersistedFile> | undefined;
  return { config: sanitizeLoadedConfig(parsed?.config), state: sanitizeLoadedState(parsed?.state) };
}

export function saveAutoEvolutionFile(file: string, config: AutoEvolutionConfig, state: AutoEvolutionState): void {
  if (!file) return;
  const payload: PersistedFile = { version: 1, config, state };
  writeJsonAtomic(file, payload);
}

export function defaultAutoEvolutionFile(skillsRootDir: string): string {
  return skillsRootDir ? join(skillsRootDir, 'auto-evolution.json') : '';
}

/** 滚动 24h 账本汇总（顺带剔除过期记账项，原地净化数组） */
export function summarizeSpend24h(state: AutoEvolutionState, now: number): { proposals24h: number; costUsd24h: number } {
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
