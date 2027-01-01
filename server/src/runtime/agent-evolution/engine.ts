/**
 * 全自动专员（Agent）进化闭环引擎（非全局单例，组合根依赖注入装配）。
 *
 * 生命周期：返工失败簇发现 → LLM 蒸馏 agentia SubAgent 规格（纯内存候选，不落 bots.json）
 * → harness 沙盒对照回放（全量门 + 留出门 + 正增益 + 真实委派率）→ 过门后才落 BotDef 并小流量灰度
 * → 观察窗健康自动转正（写进 Router 系统提示花名册）→ 点踩超标自动暂停 / 回滚上一版规格。
 *
 * 候选在过验证硬门之前绝不写入 bots.json —— 被否决或验证期关总开关的候选对线上零残留。
 */
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { BotDef, UpsertAutoBotInput } from '../../bots/bots.js';
import type { AutoAgentMeta, AutoAgentSpec, AutoAgentStatus } from '../../bots/auto-agent-spec.js';
import { recordUsedAutoAgent, validateAutoAgentSpec } from '../../bots/auto-agent-spec.js';
import type { FeedbackEvent } from '../feedback-ledger.js';
import type { SkillStore } from '../skill-store.js';
import { clusterFingerprint } from '../skill-evolution/candidates.js';
import { buildFailurePool, type FailureTask } from '../skill-evolution/failure-candidates.js';
import { userPromptTextOf } from '../skill-eval/eval-suite.js';
import {
  DEFAULT_AUTO_AGENT_CONFIG,
  loadAutoAgentFile,
  patchAutoAgentConfig,
  saveAutoAgentFile,
  summarizeAgentSpend24h,
  type AutoAgentEvent,
  type AutoAgentEventKind,
  type AutoAgentEvolutionConfig,
  type AutoAgentEvolutionState,
} from './config.js';
import { selectAgentCluster } from './candidates.js';
import { distillAgentDraft, type AgentDistillInput, type AgentDraftParts } from './distill-agent.js';
import { verifyAutoAgentWithHarness, type AgentVerifyResult } from './verify-agent.js';
import { runAgentBaselinePreflight, type BaselinePreflightOutcome } from '../skill-eval/baseline-preflight.js';

const FINGERPRINT_COOLDOWN_MS = 7 * 24 * 3_600_000;
const DISTILL_EST_COST_USD = 0.006;
const MAX_EVENTS = 50;

type DistillResult = { ok: true; draft: AgentDraftParts } | { ok: false; error: string };

export interface AutoAgentEvolutionDeps {
  store: SkillStore;
  stateFile: string;
  listBots: () => BotDef[];
  saveAutoBot: (input: UpsertAutoBotInput) => BotDef;
  patchAutoAgent: (id: string, patch: Partial<Omit<AutoAgentMeta, 'createdBy' | 'version'>> & { version?: number }) => BotDef | null;
  removeBot: (id: string) => void;
  listRecords: () => Promise<Array<Record<string, unknown>>>;
  listFeedback: () => FeedbackEvent[];
  refreshOnline: () => Promise<void>;
  audit: (entry: { action: string; decision: 'allow' | 'deny' | 'record'; detail?: Record<string, unknown> }) => void;
  now?: () => number;
  distill?: (input: AgentDistillInput, cfg: AutoAgentEvolutionConfig) => Promise<DistillResult>;
  verify?: (input: Parameters<typeof verifyAutoAgentWithHarness>[0], cfg: AutoAgentEvolutionConfig) => Promise<AgentVerifyResult>;
  baselinePreflight?: (input: { trainIds: readonly string[]; holdoutIds: readonly string[]; records: Array<Record<string, unknown>> }) => Promise<BaselinePreflightOutcome>;
}

export interface AutoAgentView {
  id: string;
  name: string;
  role: string;
  brief: string;
  status: AutoAgentStatus;
  version: number;
  subagentName: string;
  inputKey: string;
  toolMenu: AutoAgentSpec['toolMenu'];
  canaryRatio: number | null;
  createdAt: number;
  stats: { calls: number; praises: number; criticisms: number };
}

export interface AutoAgentEvolutionSnapshot {
  config: AutoAgentEvolutionConfig;
  running: boolean;
  runningSince: number | null;
  lastTickAt: number;
  lastAutoRunAt: number;
  lastManualRunAt: number;
  nextAutoRunAt: number;
  lastRunSummary: string;
  budget24h: { proposals24h: number; maxProposalsPerDay: number; costUsd24h: number; maxCostUsdPerDay: number };
  counts: { active: number; canary: number; paused: number };
  agents: AutoAgentView[];
  events: AutoAgentEvent[];
}

export interface AutoAgentRoundResult {
  outcome: 'completed' | 'skipped' | 'already-running' | 'disabled';
  summary: string;
  botId?: string;
}

export class AutoAgentEvolutionEngine {
  private config: AutoAgentEvolutionConfig;
  private state: AutoAgentEvolutionState;
  private running = false;
  private readonly now: () => number;
  private recordsCache: { at: number; items: Array<Record<string, unknown>> } | null = null;

  constructor(private readonly deps: AutoAgentEvolutionDeps) {
    this.now = deps.now ?? Date.now;
    const loaded = loadAutoAgentFile(deps.stateFile);
    this.config = loaded.config;
    this.state = loaded.state;
    this.state.runningSince = null;
    this.persist();
  }

  private persist(): void {
    if (!this.deps.stateFile) return;
    try { saveAutoAgentFile(this.deps.stateFile, this.config, this.state); } catch { /* 内存状态机继续 */ }
  }

  private recordEvent(kind: AutoAgentEventKind, summary: string, extra: { botId?: string; botName?: string; detail?: string }, decision: 'allow' | 'deny' | 'record'): void {
    this.state.events = [{ at: this.now(), kind, summary, ...extra }, ...this.state.events].slice(0, MAX_EVENTS);
    try { this.deps.audit({ action: `自动专员进化：${summary}`, decision, detail: { kind, ...extra } }); } catch { /* 审计异常不影响状态机 */ }
  }

  private budgetBlockReason(): string | null {
    const b = summarizeAgentSpend24h(this.state, this.now());
    if (b.proposals24h >= this.config.maxProposalsPerDay) return `滚动 24h 专员提案已达上限（${b.proposals24h}/${this.config.maxProposalsPerDay} 次），窗口滚动后再试`;
    if (b.costUsd24h >= this.config.maxCostUsdPerDay) return `滚动 24h 专员进化成本已达硬顶（$${b.costUsd24h.toFixed(4)} / $${this.config.maxCostUsdPerDay}），自动停止新增提案`;
    return null;
  }

  private async getRecords(force = false): Promise<Array<Record<string, unknown>>> {
    if (!force && this.recordsCache && this.now() - this.recordsCache.at < 15_000) return this.recordsCache.items;
    const items = await this.deps.listRecords();
    this.recordsCache = { at: this.now(), items };
    return items;
  }

  private async guardOnlineAgents(): Promise<number> {
    const now = this.now();
    const feedback = this.deps.listFeedback();
    const records = await this.getRecords();
    let changed = 0;
    for (const b of this.deps.listBots()) {
      const m = b.autoAgent;
      if (!m || (m.status !== 'canary' && m.status !== 'active')) continue;
      const windowStart = m.status === 'canary' ? (m.canaryStartedAt ?? b.createdAt ?? 0) : now - 30 * 24 * 3_600_000;
      const usedTaskIds = new Set<string>();
      let calls = 0;
      for (const r of records) {
        if (!recordUsedAutoAgent(r, m.spec.subagentName)) continue;
        const rAt = Number(r.createdAt ?? 0);
        if (m.status === 'canary' && rAt > 0 && rAt < windowStart) continue;
        calls += 1;
        const id = String(r.taskId ?? '');
        if (id) usedTaskIds.add(id);
      }
      const pos = new Set<string>();
      const neg = new Set<string>();
      for (const e of feedback) {
        if (e.at < windowStart || !usedTaskIds.has(e.taskId)) continue;
        if (e.signal === 'task_praised') pos.add(e.taskId);
        if (e.signal === 'task_criticized') neg.add(e.taskId);
      }
      const total = pos.size + neg.size;
      const negRate = total > 0 ? neg.size / total : 0;

      if (m.status === 'canary') {
        if (neg.size >= 3 && negRate >= 0.5) {
          this.deps.patchAutoAgent(b.id, { status: 'paused' });
          this.recordEvent('agent_paused', `专员「${b.name}」灰度期内 ${neg.size} 个不同任务被点踩（负向率 ${Math.round(negRate * 100)}%），已自动暂停下线`, { botId: b.id, botName: b.name }, 'deny');
          changed += 1;
          continue;
        }
        const startAt = m.canaryStartedAt ?? b.createdAt ?? now;
        if (now - startAt >= this.config.canaryWindowMs) {
          if (calls === 0 && this.config.extendSilentCanary && !m.canaryExtended) {
            this.deps.patchAutoAgent(b.id, { canaryStartedAt: now, canaryExtended: true });
            this.recordEvent('agent_canary_extended', `专员「${b.name}」首个灰度观察窗零任务调用，自动延长一个观察窗（${Math.round(this.config.canaryWindowMs / 3_600_000)}h）再决定是否暂停`, { botId: b.id, botName: b.name }, 'record');
          } else if (calls === 0) {
            this.deps.patchAutoAgent(b.id, { status: 'paused' });
            this.recordEvent('agent_paused', `专员「${b.name}」灰度观察窗已满（含延长观察）但零任务调用，自动暂停避免空置占用菜单`, { botId: b.id, botName: b.name }, 'record');
          } else {
            this.deps.patchAutoAgent(b.id, { status: 'active' });
            this.recordEvent('agent_canary_promoted', `专员「${b.name}」灰度观察窗健康（真实调用 ${calls} 次，点踩 ${neg.size} 个），已自动转正写入系统花名册`, { botId: b.id, botName: b.name }, 'allow');
          }
          changed += 1;
        }
      } else if (neg.size >= 4 && negRate >= 0.4) {
        if (m.prevSpec) {
          this.deps.patchAutoAgent(b.id, { spec: m.prevSpec, prevSpec: undefined, version: m.version + 1 });
          this.recordEvent('agent_rolled_back', `专员「${b.name}」转正后点踩超标（${neg.size}/${total}），已自动回滚到上一版工作规程`, { botId: b.id, botName: b.name }, 'deny');
        } else {
          this.deps.patchAutoAgent(b.id, { status: 'paused' });
          this.recordEvent('agent_paused', `专员「${b.name}」转正后 30 天内 ${neg.size} 个任务被点踩（负向率 ${Math.round(negRate * 100)}%），已自动暂停下线`, { botId: b.id, botName: b.name }, 'deny');
        }
        changed += 1;
      }
    }
    if (changed > 0) {
      try { await this.deps.refreshOnline(); } catch { /* 下一轮补重建 */ }
    }
    return changed;
  }

  async tick(): Promise<void> {
    const now = this.now();
    this.state.lastTickAt = now;
    if (this.running || !this.config.enabled) { this.persist(); return; }
    try {
      await this.guardOnlineAgents();
      const anchor = Math.max(this.state.lastAutoRunAt, this.state.lastManualRunAt);
      if (anchor > 0 && now - anchor < this.config.intervalMs) { this.persist(); return; }
      if (this.budgetBlockReason()) { this.persist(); return; }
      await this.runProposalRound('schedule');
    } catch { this.persist(); }
  }

  async runOnceManual(): Promise<AutoAgentRoundResult> {
    return this.runProposalRound('manual');
  }

  async snapshot(): Promise<AutoAgentEvolutionSnapshot> {
    let records: Array<Record<string, unknown>> = [];
    try { records = await this.getRecords(); } catch { /* 统计降级为空 */ }
    const feedback = this.deps.listFeedback();
    const views: AutoAgentView[] = [];
    for (const b of this.deps.listBots()) {
      const m = b.autoAgent;
      if (!m) continue;
      const usedIds = new Set<string>();
      let calls = 0;
      for (const r of records) {
        if (recordUsedAutoAgent(r, m.spec.subagentName)) {
          calls += 1;
          usedIds.add(String(r.taskId ?? ''));
        }
      }
      let praises = 0;
      let criticisms = 0;
      for (const e of feedback) {
        if (!usedIds.has(e.taskId)) continue;
        if (e.signal === 'task_praised') praises += 1;
        if (e.signal === 'task_criticized') criticisms += 1;
      }
      views.push({
        id: b.id, name: b.name, role: b.role, brief: b.brief, status: m.status, version: m.version,
        subagentName: m.spec.subagentName, inputKey: m.spec.inputKey, toolMenu: m.spec.toolMenu,
        canaryRatio: m.status === 'canary' ? (m.canaryRatio ?? 0.2) : null, createdAt: b.createdAt ?? 0,
        stats: { calls, praises, criticisms },
      });
    }
    views.sort((a, b) => b.createdAt - a.createdAt);
    const now = this.now();
    const anchor = Math.max(this.state.lastAutoRunAt, this.state.lastManualRunAt);
    const b = summarizeAgentSpend24h(this.state, now);
    return {
      config: { ...this.config }, running: this.running, runningSince: this.state.runningSince,
      lastTickAt: this.state.lastTickAt, lastAutoRunAt: this.state.lastAutoRunAt, lastManualRunAt: this.state.lastManualRunAt,
      nextAutoRunAt: anchor > 0 ? anchor + this.config.intervalMs : now,
      lastRunSummary: this.state.lastRunSummary,
      budget24h: { proposals24h: b.proposals24h, maxProposalsPerDay: this.config.maxProposalsPerDay, costUsd24h: b.costUsd24h, maxCostUsdPerDay: this.config.maxCostUsdPerDay },
      counts: {
        active: views.filter((v) => v.status === 'active').length,
        canary: views.filter((v) => v.status === 'canary').length,
        paused: views.filter((v) => v.status === 'paused').length,
      },
      agents: views,
      events: this.state.events.slice(0, 20),
    };
  }

  updateConfig(raw: Record<string, unknown>): { ok: true; snapshot: Promise<AutoAgentEvolutionSnapshot> } | { ok: false; error: string } {
    const p = patchAutoAgentConfig(this.config, raw);
    if (!p.ok) return p;
    const changedKeys = Object.keys(raw);
    this.config = p.value;
    if (changedKeys.length > 0) {
      this.recordEvent('config_changed', `专员自动进化配置已更新：${changedKeys.join('、')}`, {}, 'allow');
      this.persist();
    }
    return { ok: true, snapshot: this.snapshot() };
  }

  async humanAction(id: string, action: 'promote' | 'pause' | 'resume' | 'delete'): Promise<{ ok: boolean; summary: string }> {
    const bot = this.deps.listBots().find((b) => b.id === id && b.autoAgent);
    if (!bot) return { ok: false, summary: '未找到对应的自动进化专员' };
    const m = bot.autoAgent!;
    if (action === 'delete') {
      try { this.deps.removeBot(id); } catch (e) { return { ok: false, summary: e instanceof Error ? e.message : String(e) }; }
      this.recordEvent('human_action', `人工删除了自动专员「${bot.name}」`, { botId: id, botName: bot.name }, 'allow');
      try { await this.deps.refreshOnline(); } catch { /* 后台补重建 */ }
      return { ok: true, summary: `已删除「${bot.name}」` };
    }
    let patch: Parameters<AutoAgentEvolutionDeps['patchAutoAgent']>[1] | null = null;
    let label = '';
    if (action === 'promote') { patch = { status: 'active' }; label = '手动转正为正式启用'; }
    else if (action === 'pause') { patch = { status: 'paused' }; label = '手动暂停下线'; }
    else if (action === 'resume') { patch = { status: 'canary', canaryRatio: m.canaryRatio ?? 0.2, canaryStartedAt: this.now(), canaryExtended: false }; label = '恢复进入灰度试用'; }
    if (!patch) return { ok: false, summary: `不支持的动作：${action}` };
    this.deps.patchAutoAgent(id, patch);
    this.recordEvent('human_action', `专员「${bot.name}」${label}`, { botId: id, botName: bot.name }, 'allow');
    try { await this.deps.refreshOnline(); } catch { /* 后台补重建 */ }
    return { ok: true, summary: `已${label}：「${bot.name}」` };
  }

  private async runDistill(input: AgentDistillInput): Promise<DistillResult> {
    if (this.deps.distill) return this.deps.distill(input, this.config);
    return distillAgentDraft(input, { allowMainFallback: this.config.allowMainModelForDistill });
  }

  private async runVerify(input: Parameters<typeof verifyAutoAgentWithHarness>[0]): Promise<AgentVerifyResult> {
    if (this.deps.verify) return this.deps.verify(input, this.config);
    const evidenceFile = this.deps.stateFile ? join(dirname(this.deps.stateFile), 'agent-eval-evidence', `${input.candidateBot.autoAgent?.spec.subagentName ?? 'agent'}-last.json`) : '';
    return verifyAutoAgentWithHarness(input, { repeat: this.config.repeat, ...(evidenceFile ? { evidenceFile } : {}) });
  }

  private async runProposalRound(trigger: 'schedule' | 'manual'): Promise<AutoAgentRoundResult> {
    if (this.running) return { outcome: 'already-running', summary: '已有一轮专员自动进化正在运行，本轮复用在跑任务不重复执行' };
    if (trigger === 'schedule' && !this.config.enabled) return { outcome: 'disabled', summary: '专员自动进化总开关已关闭' };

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

      const allBots = this.deps.listBots();
      const liveCount = allBots.filter((b) => b.autoAgent && (b.autoAgent.status === 'active' || b.autoAgent.status === 'canary')).length;
      if (liveCount >= this.config.maxLiveAgents) {
        const msg = `线上自动专员（正式+灰度）已达上限（${liveCount}/${this.config.maxLiveAgents}），本轮不新增专员`;
        this.state.lastRunSummary = msg;
        this.recordEvent('proposal_skipped', msg, {}, 'record');
        return { outcome: 'skipped', summary: msg };
      }

      const records = await this.getRecords(true);
      const feedback = this.deps.listFeedback();
      const failPool: FailureTask[] = buildFailurePool(records, feedback);
      const existingAutoBots = allBots.filter((b) => b.autoAgent);
      const pick = selectAgentCluster({
        failPool, records, state: this.state, minSourceTasks: this.config.minSourceTasks, now: startedAt,
        fingerprintCooldownMs: FINGERPRINT_COOLDOWN_MS, existingAutoBots,
      });
      if (!pick) {
        const msg = `暂无满足一致性（≥${this.config.minSourceTasks} 个同主题返工任务）与规则可判断言要求的新专员候选簇（或已被现有专员覆盖）`;
        this.state.lastRunSummary = msg;
        this.recordEvent('proposal_skipped', msg, {}, 'record');
        return { outcome: 'skipped', summary: msg };
      }

      this.state.attemptedFingerprints[pick.fingerprint] = startedAt;
      this.persist();

      if (this.config.baselineSkipThreshold > 0) {
        const pre = this.deps.baselinePreflight
          ? await this.deps.baselinePreflight({ trainIds: pick.taskIds, holdoutIds: pick.holdoutIds, records })
          : await runAgentBaselinePreflight({ trainIds: pick.taskIds, holdoutIds: pick.holdoutIds, records, store: this.deps.store, existingActiveAutoBots: existingAutoBots.filter((b) => b.autoAgent?.status === 'active') });
        if (!('error' in pre)) {
          this.state.spendLog.push({ at: this.now(), costUsd: pre.costUsd, kind: 'eval' });
          if (pre.passRate >= this.config.baselineSkipThreshold) {
            const pct = (pre.passRate * 100).toFixed(1);
            const th = Math.round(this.config.baselineSkipThreshold * 100);
            const summary = `候选专员簇基线低采样预检通过率 ${pct}% ≥ ${th}%（${pre.sampleCount} 样本 × 1 轮，仅花 $${pre.costUsd.toFixed(4)}），裸模型已达标，跳过蒸馏与对照回放`;
            this.state.lastRunSummary = summary;
            this.recordEvent('proposal_skipped', summary, { detail: `baseline_preflight passRate=${pre.passRate} threshold=${this.config.baselineSkipThreshold}` }, 'record');
            this.persist();
            return { outcome: 'skipped', summary };
          }
        }
      }

      this.state.consumedTaskIds = [...new Set([...this.state.consumedTaskIds, ...pick.taskIds])].slice(-500);
      this.persist();

      let subagentName = `agent_${createHash('sha1').update(pick.taskIds.join(',')).digest('hex').slice(0, 8)}`;
      const existingNames = new Set(existingAutoBots.map((b) => b.autoAgent?.spec.subagentName));
      if (existingNames.has(subagentName)) subagentName = `agent_${createHash('sha1').update(`${pick.taskIds.join(',')}:2`).digest('hex').slice(0, 10)}`;

      const failById = new Map(failPool.map((f) => [f.id, f]));
      const recById = new Map(records.map((r) => [String(r.taskId ?? ''), r]));
      const digests = pick.taskIds.flatMap((id) => {
        const r = recById.get(id);
        const f = failById.get(id);
        if (!r || !f) return [];
        return [{
          taskText: f.user.slice(0, 500), failureReasons: f.reasons,
          finalExcerpt: String((r.result as { finalText?: unknown } | undefined)?.finalText ?? '').slice(0, 500), status: String(r.status ?? ''),
        }];
      });

      const distilled = await this.runDistill({
        subagentName, sharedTerms: pick.sharedTerms, digests,
        existingBotSummaries: allBots.map((b) => `${b.name}（${b.role}）：${b.brief}｜擅长 ${b.skills.join('、')}`),
      });
      this.state.spendLog.push({ at: this.now(), costUsd: DISTILL_EST_COST_USD, kind: 'distill' });
      this.persist();

      if (!distilled.ok) {
        const summary = `新专员自动设计未产出合格规格：${distilled.error.slice(0, 140)}`;
        this.state.lastRunSummary = summary;
        this.recordEvent('proposal_failed', summary, { detail: distilled.error.slice(0, 300) }, 'record');
        return { outcome: 'completed', summary };
      }

      const draft = distilled.draft;
      const specCheck = validateAutoAgentSpec(draft.spec);
      if (!specCheck.ok) {
        const summary = `「${draft.name}」规格未过安全/边界校验（${specCheck.error}），0 次回放调用直接拦截`;
        this.state.lastRunSummary = summary;
        this.recordEvent('proposal_rejected', summary, { botName: draft.name }, 'deny');
        return { outcome: 'completed', summary };
      }

      const previewBot: BotDef = {
        id: '__auto_agent_preview__', name: draft.name, role: draft.role, brief: draft.brief, hue: 1, kind: 'text', builtin: false,
        skills: draft.skills, agent: 'agentia',
        autoAgent: { version: 1, status: 'canary', createdBy: 'auto', sourceTaskIds: pick.taskIds, spec: draft.spec },
      };
      const activeOnlineAuto = existingAutoBots.filter((b) => b.autoAgent?.status === 'active');
      const verifyRes = await this.runVerify({
        candidateBot: previewBot, trainIds: pick.taskIds, holdoutIds: pick.holdoutIds, records, store: this.deps.store, existingActiveAutoBots: activeOnlineAuto,
      });
      this.state.spendLog.push({ at: this.now(), costUsd: verifyRes.costUsd, kind: 'eval' });

      if (trigger === 'schedule' && !this.config.enabled) {
        const summary = `「${draft.name}」验证完成，但验证期间专员自动进化总开关已关闭，候选不落线上（零残留）`;
        this.state.lastRunSummary = summary;
        this.recordEvent('proposal_skipped', summary, { botName: draft.name }, 'record');
        return { outcome: 'completed', summary };
      }

      if (verifyRes.verdict !== 'pass') {
        const firstGate = verifyRes.report.split('\n').find((l) => l.startsWith('门禁判定：')) ?? '';
        const summary = `「${draft.name}」沙盒回放未过自动上线门（通过率 ${verifyRes.scoreBaseline}%→${verifyRes.scoreCandidate}%，委派率 ${verifyRes.delegationPct}%）：${firstGate.replace('门禁判定：', '')}；候选未落线上`;
        this.state.lastRunSummary = summary;
        this.recordEvent('proposal_rejected', summary, { botName: draft.name, detail: verifyRes.report.slice(0, 400) }, 'deny');
        return { outcome: 'completed', summary };
      }

      const status: AutoAgentStatus = this.config.rolloutMode === 'canary-first' ? 'canary' : 'active';
      const saved = this.deps.saveAutoBot({
        name: draft.name, role: draft.role, brief: draft.brief, skills: draft.skills, spec: draft.spec,
        status, canaryRatio: this.config.canaryRatio, sourceTaskIds: pick.taskIds,
      });
      try { await this.deps.refreshOnline(); } catch { /* 后台补重建 */ }
      const summary = `新 agentia 专员「${saved.name}」（工具 ${saved.autoAgent?.spec.subagentName}）沙盒胜出（通过率 ${verifyRes.scoreBaseline}%→${verifyRes.scoreCandidate}%，委派率 ${verifyRes.delegationPct}%），已自动${status === 'canary' ? `进入 ${Math.round(this.config.canaryRatio * 100)}% 灰度试用` : '正式启用'}`;
      this.state.lastRunSummary = summary;
      this.recordEvent('proposal_passed', summary, { botId: saved.id, botName: saved.name, detail: verifyRes.report.slice(0, 400) }, 'allow');
      return { outcome: 'completed', summary, botId: saved.id };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const summary = `专员自动进化本轮异常中止：${msg.slice(0, 160)}`;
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

export { DEFAULT_AUTO_AGENT_CONFIG };
