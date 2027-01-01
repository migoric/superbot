/**
 * 全自动手艺进化闭环引擎（非全局单例，由组合根装配并通过依赖注入协作）：
 *
 * 闭环链路：
 *   候选发现（同专员+强共现真实成功任务）→ LLM 蒸馏 draft（不动线上 liveVersion）
 *   → agentia-harness 沙盒真实回放硬门（安全红线 + 全量门 + 留出盲测门 + 严格增益条件）
 *   → 小流量灰度（canary）→ 观察窗健康自动转正（active）
 *   → 持续人类反馈守护：灰度负向超标自动回滚/暂停，转正后持续负向超标自动回滚/归档。
 *
 * 成本与防失控：滚动 24h 提案次数与美元成本双硬顶、同一任务簇指纹 7 天不重试、
 * 每手艺改版冷却、线上手艺数上限、非重入互斥、运行中途总开关关闭或版本被人改动时自动放弃上线。
 */
import type { FeedbackEvent } from '../feedback-ledger.js';
import { noteDegraded } from '../degrade.js';
import { OnlineRefreshGuard } from '../online-refresh-guard.js';
import { decideCanaryAction } from '../canary-guard.js';
import type { DistillInput } from '../skill-distill.js';
import type { EvolvingSkill, SkillStore, SkillValidationReport } from '../skill-store.js';
import type { SkillValidationRunner } from '../skill-eval/validate-service.js';
import {
  DEFAULT_AUTO_EVOLUTION_CONFIG,
  loadAutoEvolutionFile,
  patchAutoEvolutionConfig,
  saveAutoEvolutionFile,
  summarizeSpend24h,
  type AutoEvolutionConfig,
  type AutoEvolutionEvent,
  type AutoEvolutionEventKind,
  type AutoEvolutionState,
} from './config.js';
import { buildEligiblePool, clusterFingerprint, selectNewSkillCluster, selectSkillRevisionCluster } from './candidates.js';
import { buildFailurePool, selectFailureCluster } from './failure-candidates.js';
import { executeSkillCandidate, type DistillOutcome, type SkillCandidateSpec } from './run-candidate.js';

const FINGERPRINT_COOLDOWN_MS = 7 * 24 * 3_600_000;
const MAX_EVENTS = 50;

export interface AutoEvolutionDeps {
  store: SkillStore;
  validationRunner: SkillValidationRunner;
  stateFile: string;
  listRecords: () => Promise<Array<Record<string, unknown>>>;
  listFeedback: () => FeedbackEvent[];
  /** 线上技能目录刷新 + Router 重建（由组合根注入 skillCatalog().refresh + rebuildRouter） */
  refreshOnline: () => Promise<void>;
  audit: (entry: { action: string; decision: 'allow' | 'deny' | 'record'; detail?: Record<string, unknown> }) => void;
  now?: () => number;
  /** 测试可注入替代蒸馏/回放实现；线上默认走真实模型蒸馏与 harness 沙盒回放 */
  distill?: (input: DistillInput, cfg: AutoEvolutionConfig) => Promise<DistillOutcome>;
  validate?: (input: { skill: EvolvingSkill; content: string; records: Array<Record<string, unknown>>; repeat: number }) => Promise<SkillValidationReport>;
  baselinePreflight?: (input: { skill: EvolvingSkill; records: Array<Record<string, unknown>> }) => Promise<import('../skill-eval/baseline-preflight.js').BaselinePreflightOutcome>;
  contentJudge?: (input: import('../skill-eval/pairwise-judge.js').PairwiseJudgeInput, cfg: AutoEvolutionConfig) => Promise<import('../skill-eval/pairwise-judge.js').PairwiseJudgeResult>;
}

export interface AutoEvolutionSnapshot {
  config: AutoEvolutionConfig;
  running: boolean;
  runningSince: number | null;
  lastTickAt: number;
  lastAutoRunAt: number;
  lastManualRunAt: number;
  nextAutoRunAt: number;
  lastRunSummary: string;
  budget24h: { proposals24h: number; maxProposalsPerDay: number; costUsd24h: number; maxCostUsdPerDay: number };
  counts: { active: number; canary: number; draft: number; paused: number; archived: number };
  events: AutoEvolutionEvent[];
}

export interface AutoEvolutionRoundResult {
  outcome: 'completed' | 'skipped' | 'already-running' | 'disabled';
  summary: string;
  skillId?: string;
}

function lastHumanFeedbackMap(feedback: FeedbackEvent[]): Map<string, string> {
  const sorted = feedback
    .filter((e) => e.signal === 'task_praised' || e.signal === 'task_criticized')
    .sort((a, b) => a.at - b.at);
  const m = new Map<string, string>();
  for (const e of sorted) m.set(e.taskId, e.signal);
  return m;
}

export class AutoSkillEvolutionEngine {
  private config: AutoEvolutionConfig;
  private state: AutoEvolutionState;
  private running = false;
  private readonly now: () => number;
  private readonly refreshGuard = new OnlineRefreshGuard('evolution:skill-router-refresh');
  private readonly holdNotified = new Set<string>();

  constructor(private readonly deps: AutoEvolutionDeps) {
    this.now = deps.now ?? Date.now;
    const loaded = loadAutoEvolutionFile(deps.stateFile);
    this.config = loaded.config;
    this.state = loaded.state;
    // 进程重启后不存在仍在跑的闭环 Promise，复位 runningSince 防止重启残留锁死
    this.state.runningSince = null;
    this.persist();
  }

  private persist(): void {
    if (!this.deps.stateFile) return;
    try {
      saveAutoEvolutionFile(this.deps.stateFile, this.config, this.state);
    } catch (e) { noteDegraded('evolution:skill-persist', e); }
  }

  private pushEvent(ev: Omit<AutoEvolutionEvent, 'at'> & { at?: number }): void {
    this.state.events = [{ ...ev, at: ev.at ?? this.now() }, ...this.state.events].slice(0, MAX_EVENTS);
  }

  private writeAudit(action: string, decision: 'allow' | 'deny' | 'record', detail: Record<string, unknown>): void {
    try {
      this.deps.audit({ action, decision, detail });
    } catch { /* 审计写入异常不影响状态机 */ }
  }

  private recordEvent(kind: AutoEvolutionEventKind, summary: string, extra: { skillId?: string; skillName?: string; version?: number | null; detail?: string }, auditDecision: 'allow' | 'deny' | 'record'): void {
    this.pushEvent({ kind, summary, ...extra });
    this.writeAudit(`[自动手艺闭环] ${summary}`, auditDecision, { kind, ...extra });
    this.persist();
  }

  getSnapshot(): AutoEvolutionSnapshot {
    const now = this.now();
    const budget = summarizeSpend24h(this.state, now);
    const skills = this.deps.store.list({ includeArchived: true });
    const counts = { active: 0, canary: 0, draft: 0, paused: 0, archived: 0 };
    for (const s of skills) counts[s.status] += 1;
    const anchor = Math.max(this.state.lastAutoRunAt, this.state.lastManualRunAt);
    return {
      config: { ...this.config },
      running: this.running,
      runningSince: this.running ? this.state.runningSince : null,
      lastTickAt: this.state.lastTickAt,
      lastAutoRunAt: this.state.lastAutoRunAt,
      lastManualRunAt: this.state.lastManualRunAt,
      nextAutoRunAt: anchor > 0 ? anchor + this.config.intervalMs : now,
      lastRunSummary: this.state.lastRunSummary,
      budget24h: { ...budget, maxProposalsPerDay: this.config.maxProposalsPerDay, maxCostUsdPerDay: this.config.maxCostUsdPerDay },
      counts,
      events: this.state.events.slice(0, 30),
    };
  }

  updateConfig(raw: Record<string, unknown>): { ok: true; snapshot: AutoEvolutionSnapshot } | { ok: false; error: string } {
    const p = patchAutoEvolutionConfig(this.config, raw);
    if (!p.ok) return p;
    const prevEnabled = this.config.enabled;
    this.config = p.value;
    if (prevEnabled !== this.config.enabled) {
      this.recordEvent('config_changed', this.config.enabled ? '主人已开启全自动手艺进化总开关' : '主人已暂停全自动手艺进化（含自动守护），全部恢复手动控制', {}, 'record');
    } else {
      this.recordEvent('config_changed', '主人已更新全自动手艺进化配置参数', { detail: JSON.stringify(raw).slice(0, 180) }, 'record');
    }
    return { ok: true, snapshot: this.getSnapshot() };
  }

  /** 后台每分钟调度的轻量入口：先补刷欠账的线上 Router，再跑灰度守护，最后按间隔与预算决定是否提案 */
  async tick(): Promise<void> {
    try {
      if (this.refreshGuard.hasPending()) await this.refreshGuard.flush(() => this.deps.refreshOnline());
      const now = this.now();
      this.state.lastTickAt = now;
      if (!this.config.enabled) {
        this.persist();
        return;
      }
      await this.guardOnlineSkills();
      if (this.running) {
        this.persist();
        return;
      }
      const anchor = Math.max(this.state.lastAutoRunAt, this.state.lastManualRunAt);
      if (anchor > 0 && now - anchor < this.config.intervalMs) {
        this.persist();
        return;
      }
      const b = summarizeSpend24h(this.state, now);
      if (b.proposals24h >= this.config.maxProposalsPerDay || b.costUsd24h >= this.config.maxCostUsdPerDay) {
        this.persist();
        return;
      }
      await this.runProposalRound('schedule');
    } catch (e) {
      noteDegraded('evolution:skill-tick', e);
      this.persist();
    }
  }

  /** 手动立即跑一轮（跳过 interval 排程等待；预算与安全硬门仍然生效） */
  async runOnceManual(): Promise<AutoEvolutionRoundResult> {
    return this.runProposalRound('manual');
  }

  /** 人类反馈守护：按共享 canary-guard 判据自动止损/转正；有状态变更或欠账时统一经 refreshGuard 刷新线上 */
  async guardOnlineSkills(): Promise<number> {
    const now = this.now();
    const feedback = this.deps.listFeedback();
    const lastSig = lastHumanFeedbackMap(feedback);
    const all = this.deps.store.list({ includeArchived: false });
    let changed = 0;
    let stateDirty = false;

    for (const s of all) {
      if ((s.status !== 'canary' && s.status !== 'active') || s.liveVersion === null) continue;
      const key = `${s.id}@${s.liveVersion}`;
      if (s.status === 'canary' && this.state.canaryStartedAt[key] === undefined) this.state.canaryStartedAt[key] = s.updatedAt;
      const startedAt = s.status === 'canary' ? this.state.canaryStartedAt[key]! : now - 30 * 24 * 3_600_000;
      const windowUses = (s.usageLog ?? []).filter((u) => u.at >= startedAt);
      const usageIds = [...new Set(windowUses.map((u) => u.taskId))];
      const treatSet = new Set(usageIds);
      let pos = 0;
      let neg = 0;
      for (const tid of usageIds) {
        const sig = lastSig.get(tid);
        if (sig === 'task_praised') pos += 1;
        else if (sig === 'task_criticized') neg += 1;
      }

      // 同期对照组（非本手艺窗口内使用任务）的人类负反馈占比：≥10 条反馈才参与差值校正
      const ctrlLast = new Map<string, string>();
      for (const e of feedback) {
        if (e.at < startedAt || treatSet.has(e.taskId)) continue;
        if (e.signal === 'task_praised' || e.signal === 'task_criticized') ctrlLast.set(e.taskId, e.signal);
      }
      let cPos = 0;
      let cNeg = 0;
      for (const sig of ctrlLast.values()) {
        if (sig === 'task_praised') cPos += 1;
        else cNeg += 1;
      }
      const controlNegShare = cPos + cNeg >= 10 ? cNeg / (cPos + cNeg) : null;
      const windowElapsed = now - startedAt >= this.config.canaryWindowMs;
      const d = decideCanaryAction({
        status: s.status, windowElapsed, usedInWindow: usageIds.length, pos, neg, controlNegShare,
        extendSilent: this.config.extendSilentCanary, alreadyExtended: Boolean(this.state.canaryExtended[key]),
        params: { minUsesForPromote: this.config.minCanaryUses },
      });

      if (d.action === 'rollback') {
        if (s.status === 'canary') {
          let rolled = false;
          if (s.previousLiveVersion != null) {
            const rb = this.deps.store.rollback(s.id, s.previousLiveVersion);
            if (rb) {
              rolled = true;
              this.recordEvent('canary_rolled_back', `灰度手艺「${s.name}」已回滚到 v${rb.liveVersion}：${d.reason}`, { skillId: s.id, skillName: s.name, version: rb.liveVersion }, 'allow');
            }
          }
          if (!rolled) {
            this.deps.store.pause(s.id);
            this.recordEvent('canary_paused', `灰度手艺「${s.name}」负反馈超标且首次上线无旧版可退，已自动暂停：${d.reason}`, { skillId: s.id, skillName: s.name, version: s.liveVersion }, 'allow');
          }
          this.state.skillLastAttemptAt[s.id] = now;
        } else {
          const target = this.state.rollbackTargets[s.id] ?? s.previousLiveVersion ?? undefined;
          const rb = target !== undefined ? this.deps.store.rollback(s.id, target) : null;
          if (rb) {
            delete this.state.rollbackTargets[s.id];
            this.recordEvent('active_rolled_back', `正式手艺「${s.name}」负反馈超标已回滚到 v${rb.liveVersion}：${d.reason}`, { skillId: s.id, skillName: s.name, version: rb.liveVersion }, 'allow');
          } else {
            this.deps.store.archive(s.id);
            this.recordEvent('active_archived', `正式手艺「${s.name}」负反馈超标且无安全旧版，已自动归档止损：${d.reason}`, { skillId: s.id, skillName: s.name }, 'allow');
          }
          this.state.skillLastAttemptAt[s.id] = now;
        }
        this.clearCanaryTracking(s.id);
        changed += 1;
      } else if (d.action === 'promote') {
        if (s.previousLiveVersion != null) this.state.rollbackTargets[s.id] = s.previousLiveVersion;
        const promoted = this.deps.store.approve(s.id, { version: s.liveVersion });
        if (promoted) {
          this.clearCanaryTracking(s.id);
          this.recordEvent('canary_promoted', `灰度手艺「${s.name}」已自动转正：${d.reason}`, { skillId: s.id, skillName: s.name, version: promoted.liveVersion }, 'allow');
          changed += 1;
        }
      } else if (d.action === 'extend') {
        this.state.canaryExtended[key] = true;
        this.state.canaryStartedAt[key] = now;
        stateDirty = true;
        this.recordEvent('canary_extended', `灰度手艺「${s.name}」延长观察窗：${d.reason}`, { skillId: s.id, skillName: s.name, version: s.liveVersion }, 'record');
      } else if (d.action === 'pause_silent') {
        this.deps.store.pause(s.id);
        this.state.skillLastAttemptAt[s.id] = now;
        this.clearCanaryTracking(s.id);
        this.recordEvent('canary_paused', `灰度手艺「${s.name}」已自动暂停：${d.reason}`, { skillId: s.id, skillName: s.name, version: s.liveVersion }, 'record');
        changed += 1;
      } else if (windowElapsed && s.status === 'canary' && !this.holdNotified.has(`${key}:${startedAt}`)) {
        this.holdNotified.add(`${key}:${startedAt}`);
        this.recordEvent('canary_advisory', `灰度手艺「${s.name}」建议人工审阅：${d.reason}`, { skillId: s.id, skillName: s.name, version: s.liveVersion }, 'record');
      }
    }

    if (changed > 0 || this.refreshGuard.hasPending()) await this.refreshGuard.markAndFlush(() => this.deps.refreshOnline());
    if (changed > 0 || stateDirty) this.persist();
    return changed;
  }

  private clearCanaryTracking(skillId: string): void {
    for (const k of Object.keys(this.state.canaryStartedAt)) {
      if (k.startsWith(`${skillId}@`)) delete this.state.canaryStartedAt[k];
    }
    for (const k of Object.keys(this.state.canaryExtended)) {
      if (k.startsWith(`${skillId}@`)) delete this.state.canaryExtended[k];
    }
    for (const k of this.holdNotified) {
      if (k.startsWith(`${skillId}@`)) this.holdNotified.delete(k);
    }
  }

  private budgetBlockReason(): string | null {
    const b = summarizeSpend24h(this.state, this.now());
    if (b.proposals24h >= this.config.maxProposalsPerDay) return `滚动 24h 自动提案已达上限（${b.proposals24h}/${this.config.maxProposalsPerDay} 次），明日窗口滚动后再试`;
    if (b.costUsd24h >= this.config.maxCostUsdPerDay) return `滚动 24h 模型成本已达硬顶（$${b.costUsd24h.toFixed(4)} / $${this.config.maxCostUsdPerDay}），自动停止新增提案`;
    return null;
  }

  private async runProposalRound(trigger: 'schedule' | 'manual'): Promise<AutoEvolutionRoundResult> {
    if (this.running) return { outcome: 'already-running', summary: '已有一轮自动进化正在运行，本轮复用在跑任务不重复执行' };
    if (trigger === 'schedule' && !this.config.enabled) return { outcome: 'disabled', summary: '全自动手艺进化总开关已关闭' };

    const startedAt = this.now();
    this.running = true;
    this.state.runningSince = startedAt;
    if (trigger === 'schedule') this.state.lastAutoRunAt = startedAt;
    else this.state.lastManualRunAt = startedAt;
    this.persist();

    try {
      const budgetReason = this.budgetBlockReason();
      if (budgetReason) {
        this.state.lastRunSummary = budgetReason;
        this.recordEvent('proposal_skipped', budgetReason, {}, 'record');
        return { outcome: 'skipped', summary: budgetReason };
      }

      const records = await this.deps.listRecords();
      const feedback = this.deps.listFeedback();
      const skills = this.deps.store.list({ includeArchived: true });
      const pool = buildEligiblePool(records, feedback);

      const revPick = selectSkillRevisionCluster({
        pool, skills, state: this.state, minSourceTasks: this.config.minSourceTasks, now: startedAt,
        fingerprintCooldownMs: FINGERPRINT_COOLDOWN_MS, skillCooldownMs: this.config.skillCooldownMs,
        isSkillBusy: (id) => this.deps.validationRunner.isRunning(id),
      });

      let spec: SkillCandidateSpec | undefined;

      if (revPick) {
        spec = { targetSkillId: revPick.skill.id, taskIds: revPick.taskIds, botId: revPick.skill.ownerBots[0], sourceMode: 'success' };
        this.state.attemptedFingerprints[clusterFingerprint(`rev:${revPick.skill.id}`, revPick.taskIds)] = startedAt;
        this.state.skillLastAttemptAt[revPick.skill.id] = startedAt;
      }

      if (!spec && this.config.failureSkillEnabled) {
        const failPool = buildFailurePool(records, feedback);
        const failPick = selectFailureCluster({
          pool: failPool, skills, state: this.state, minFailureTasks: this.config.minFailureTasks, now: startedAt,
          fingerprintCooldownMs: FINGERPRINT_COOLDOWN_MS, skillCooldownMs: this.config.skillCooldownMs,
          allEligibleCount: records.filter((r) => r.status !== 'cancelled').length, isSkillBusy: (id) => this.deps.validationRunner.isRunning(id),
        });
        if (failPick) {
          this.state.attemptedFingerprints[failPick.fingerprint] = startedAt;
          if (failPick.skill) this.state.skillLastAttemptAt[failPick.skill.id] = startedAt;
          const failureReasons: Record<string, string[]> = {};
          for (const t of failPool) if (failPick.taskIds.includes(t.id)) failureReasons[t.id] = t.reasons;
          spec = {
            taskIds: failPick.taskIds, botId: failPick.botId === 'general' ? undefined : failPick.botId,
            ...(failPick.skill ? { targetSkillId: failPick.skill.id } : {}),
            sourceMode: 'failure', failureReasons,
          };
        }
      }

      if (!spec) {
        const liveCount = skills.filter((s) => s.status === 'active' || s.status === 'canary').length;
        if (liveCount < this.config.maxLiveSkills) {
          const newPick = selectNewSkillCluster({
            pool, skills, state: this.state, minSourceTasks: this.config.minSourceTasks, now: startedAt,
            fingerprintCooldownMs: FINGERPRINT_COOLDOWN_MS,
            allSucceededCount: records.filter((r) => r.status === 'succeeded').length,
          });
          if (newPick) {
            spec = { taskIds: newPick.taskIds, botId: newPick.botId === 'general' ? undefined : newPick.botId, sourceMode: 'success' };
            this.state.attemptedFingerprints[clusterFingerprint('new', newPick.taskIds)] = startedAt;
          }
        }
      }

      if (!spec) {
        const msg = `暂无满足一致性（≥${this.config.minSourceTasks} 个同主题成功任务或 ≥${this.config.minFailureTasks} 个同主题返工任务）与冷却条件的候选任务簇`;
        this.state.lastRunSummary = msg;
        this.recordEvent('proposal_skipped', msg, {}, 'record');
        this.persist();
        return { outcome: 'skipped', summary: msg };
      }
      this.persist();

      return await executeSkillCandidate(spec, {
        store: this.deps.store,
        validationRunner: this.deps.validationRunner,
        config: this.config,
        state: this.state,
        now: this.now,
        records,
        refreshOnline: async () => { await this.refreshGuard.markAndFlush(() => this.deps.refreshOnline()); },
        recordEvent: (kind, summary, extra, decision) => this.recordEvent(kind, summary, extra, decision),
        ...(this.deps.distill ? { depsDistill: this.deps.distill } : {}),
        ...(this.deps.validate ? { depsValidate: this.deps.validate } : {}),
        ...(this.deps.baselinePreflight ? { depsBaselinePreflight: this.deps.baselinePreflight } : {}),
        ...(this.deps.contentJudge ? { depsContentJudge: this.deps.contentJudge } : {}),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const summary = `自动手艺进化本轮异常中止：${msg.slice(0, 160)}`;
      this.state.lastRunSummary = summary;
      this.recordEvent('proposal_failed', summary, { detail: msg.slice(0, 300) }, 'deny');
      return { outcome: 'completed', summary };
    } finally {
      this.running = false;
      this.state.runningSince = null;
      this.persist();
    }
  }
}

export { DEFAULT_AUTO_EVOLUTION_CONFIG };
