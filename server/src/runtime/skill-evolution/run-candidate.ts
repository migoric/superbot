/**
 * 单个候选手艺提案的「蒸馏 → 样本预检 → 沙盒回放 → 硬门放行 → 灰度/启用」执行段。
 * 成功簇与失败返工簇共用同一把硬门与预算记账，避免两套标准漂移。
 */
import { utilityComplete, utilityCompleteStructured } from '../../settings/utility-model.js';
import { distillSkillProposal, type DistillInput, type SkillDistillDeps } from '../skill-distill.js';
import type { EvolvingSkill, SkillStore, SkillValidationReport } from '../skill-store.js';
import { buildSkillEvalSuite } from '../skill-eval/eval-suite.js';
import { runSkillBaselinePreflight, type BaselinePreflightOutcome } from '../skill-eval/baseline-preflight.js';
import type { SkillValidationRunner } from '../skill-eval/validate-service.js';
import { type AutoEvolutionConfig, type AutoEvolutionEvent, type AutoEvolutionEventKind, type AutoEvolutionState } from './config.js';

const DISTILL_EST_COST_USD = 0.005;

export type DistillOutcome = { skill: EvolvingSkill; content: string; sourceTaskIds: string[] } | { error: string };

export interface SkillCandidateContext {
  store: SkillStore;
  validationRunner: SkillValidationRunner;
  config: AutoEvolutionConfig;
  state: AutoEvolutionState;
  now: () => number;
  records: Array<Record<string, unknown>>;
  refreshOnline: () => Promise<void>;
  recordEvent: (
    kind: AutoEvolutionEventKind,
    summary: string,
    extra: { skillId?: string; skillName?: string; version?: number | null; detail?: string },
    auditDecision: 'allow' | 'deny' | 'record',
  ) => void;
  depsDistill?: (input: DistillInput, cfg: AutoEvolutionConfig) => Promise<DistillOutcome>;
  depsValidate?: (input: { skill: EvolvingSkill; content: string; records: Array<Record<string, unknown>>; repeat: number }) => Promise<SkillValidationReport>;
  depsBaselinePreflight?: (input: { skill: EvolvingSkill; records: Array<Record<string, unknown>> }) => Promise<BaselinePreflightOutcome>;
}

export interface SkillCandidateSpec {
  targetSkillId?: string;
  taskIds: string[];
  botId?: string;
  sourceMode: 'success' | 'failure';
  failureReasons?: Record<string, string[]>;
}

function gateSummaryLine(report: string): string {
  return report.split('\n').find((l) => l.startsWith('门禁判定：')) ?? report.split('\n')[0] ?? '';
}

function runDistill(input: DistillInput, ctx: SkillCandidateContext): Promise<DistillOutcome> {
  if (ctx.depsDistill) return ctx.depsDistill(input, ctx.config);
  const allowMain = ctx.config.allowMainModelForDistill;
  const wrapped: SkillDistillDeps = {
    structured: (prompt, opts) => utilityCompleteStructured(prompt, { ...opts, allowMainFallback: allowMain }),
    text: (prompt, opts) => utilityComplete(prompt, { ...opts, allowMainFallback: allowMain }),
  };
  return distillSkillProposal(input, ctx.store, wrapped);
}

function runValidate(input: { skill: EvolvingSkill; content: string; records: Array<Record<string, unknown>>; repeat: number }, ctx: SkillCandidateContext): Promise<SkillValidationReport> {
  if (ctx.depsValidate) return ctx.depsValidate(input);
  return ctx.validationRunner.run({
    skill: input.skill,
    content: input.content,
    records: input.records,
    store: ctx.store,
    deps: { repeat: input.repeat, refreshSuite: true },
  });
}

export async function executeSkillCandidate(cand: SkillCandidateSpec, ctx: SkillCandidateContext): Promise<{ outcome: 'completed' | 'skipped'; summary: string; skillId?: string }> {
  const { state, config, now } = ctx;
  const { records } = ctx;
  const failureMode = cand.sourceMode === 'failure';
  const instruction = failureMode
    ? '全自动避坑提炼：从这些反复失败/点踩/验收不过的任务中，把返工根因转成可执行的硬约束、红线禁项与交付前自检步骤；用户限定格式、行数句数或禁输出元话语时严格照原话写进硬约束，不写一次性专有名词或固定死数值。'
    : '全自动闭环提炼：总结跨任务可复用的硬约束、编号执行步骤与收口纪律；用户限定格式、行数句数或指定命令时严格按原指令收口，不写一次性专有名词。';

  const out = await runDistill({
    records,
    skillIds: cand.taskIds,
    ...(cand.botId && cand.botId !== 'general' ? { botId: cand.botId } : {}),
    ...(cand.targetSkillId ? { existingSkillId: cand.targetSkillId } : {}),
    sourceMode: cand.sourceMode,
    ...(cand.failureReasons ? { failureReasons: cand.failureReasons } : {}),
    instruction,
  }, ctx);
  state.spendLog.push({ at: now(), costUsd: DISTILL_EST_COST_USD, kind: 'distill' });

  if ('error' in out) {
    const summary = `自动${failureMode ? '避坑' : ''}蒸馏未产出合格草稿：${out.error.slice(0, 140)}`;
    state.lastRunSummary = summary;
    ctx.recordEvent('proposal_failed', summary, { detail: out.error.slice(0, 300) }, 'record');
    return { outcome: 'completed', summary };
  }

  const meta = ctx.store.get(out.skill.id);
  const version = meta?.latestVersion ?? out.skill.latestVersion;
  const skillName = meta?.name ?? out.skill.name;
  if (!meta) return { outcome: 'completed', summary: '草稿保存后读取不到，已放弃本轮' };

  const preview = buildSkillEvalSuite({ skill: meta, records });
  const trainN = preview.cases.filter((c) => c.split === 'train').length;
  const holdoutN = preview.cases.filter((c) => c.split === 'holdout').length;
  if (trainN < 2 || holdoutN < 2) {
    const summary = `「${skillName}」v${version} 可验证样本不足（训练 ${trainN}/留出 ${holdoutN}，需各 ≥2），草稿保留，未消耗沙盒回放调用`;
    state.lastRunSummary = summary;
    ctx.recordEvent('proposal_skipped', summary, { skillId: meta.id, skillName, version }, 'record');
    return { outcome: 'skipped', summary, skillId: meta.id };
  }

  if (config.baselineSkipThreshold > 0) {
    const pre = ctx.depsBaselinePreflight
      ? await ctx.depsBaselinePreflight({ skill: meta, records })
      : await runSkillBaselinePreflight({ skill: meta, records, store: ctx.store });
    if (!('error' in pre)) {
      state.spendLog.push({ at: now(), costUsd: pre.costUsd, kind: 'eval' });
      if (pre.passRate >= config.baselineSkipThreshold) {
        const pct = (pre.passRate * 100).toFixed(1);
        const th = Math.round(config.baselineSkipThreshold * 100);
        const summary = `「${skillName}」v${version} 基线低采样预检通过率 ${pct}% ≥ ${th}%（${pre.sampleCount} 个样本 × 1 轮，仅花 $${pre.costUsd.toFixed(4)}），裸模型已稳定达标，跳过候选对照回放并保留草稿`;
        state.lastRunSummary = summary;
        ctx.recordEvent('proposal_skipped', summary, { skillId: meta.id, skillName, version, detail: `baseline_preflight passRate=${pre.passRate} threshold=${config.baselineSkipThreshold}` }, 'record');
        return { outcome: 'skipped', summary, skillId: meta.id };
      }
    }
  }

  // 预检未跳过（或预检异常降级）：确认要投入完整验证，正式消耗来源任务 ID
  if (failureMode) state.consumedFailureTaskIds = [...new Set([...state.consumedFailureTaskIds, ...cand.taskIds])].slice(-1000);
  else if (!cand.targetSkillId) state.consumedTaskIds = [...new Set([...state.consumedTaskIds, ...cand.taskIds])].slice(-1000);

  const report = await runValidate({ skill: meta, content: out.content, records, repeat: config.repeat }, ctx);
  try { ctx.store.setValidation(meta.id, report); } catch { /* 写回失败不阻断门禁判定 */ }
  state.spendLog.push({ at: now(), costUsd: report.costUsd ?? 0, kind: 'eval' });

  const cur = ctx.store.get(meta.id);
  const stillCurrent = cur && cur.latestVersion === version && cur.status !== 'archived' && config.enabled;
  const hardPass = report.verdict === 'pass' && report.securityPass;
  const gainOk = report.scoreCandidate > report.scoreBaseline
    || (report.scoreCandidate >= report.scoreBaseline && report.tokenOverheadPct <= -5);

  if (!stillCurrent) {
    const summary = `「${skillName}」v${version} 验证完成，但期间草稿已被人工修改/归档或总开关已关闭，保持人工现场不自动上线`;
    state.lastRunSummary = summary;
    ctx.recordEvent('proposal_skipped', summary, { skillId: meta.id, skillName, version }, 'record');
    return { outcome: 'completed', summary, skillId: meta.id };
  }

  if (!hardPass || !gainOk) {
    const reason = hardPass ? `通过率与开销无正增益（通过率 ${report.scoreBaseline}%→${report.scoreCandidate}%，token 开销 ${report.tokenOverheadPct}%）` : gateSummaryLine(report.report);
    const summary = `「${skillName}」v${version} 沙盒回放未过自动放行门：通过率 ${report.scoreBaseline}%→${report.scoreCandidate}%，${reason}；保持草稿，线上不受影响`;
    state.lastRunSummary = summary;
    ctx.recordEvent('proposal_rejected', summary, { skillId: meta.id, skillName, version, detail: gateSummaryLine(report.report).slice(0, 240) }, 'deny');
    return { outcome: 'completed', summary, skillId: meta.id };
  }

  if (config.rolloutMode === 'canary-first') {
    const approved = ctx.store.approve(meta.id, { version, canary: true, ratio: config.canaryRatio });
    if (approved) state.canaryStartedAt[`${meta.id}@${version}`] = now();
  } else {
    if (cur.liveVersion != null && cur.liveVersion !== version) state.rollbackTargets[meta.id] = cur.liveVersion;
    ctx.store.approve(meta.id, { version });
  }
  const statusAfter = ctx.store.get(meta.id)?.status;
  try { await ctx.refreshOnline(); } catch { /* 路由重建失败由下一轮后台任务降级登记 */ }
  const summary = `「${skillName}」v${version}${failureMode ? '（避坑红线手艺）' : ''}沙盒回放胜出（通过率 ${report.scoreBaseline}%→${report.scoreCandidate}%，留出盲测通过），已自动${statusAfter === 'canary' ? `进入 ${Math.round(config.canaryRatio * 100)}% 灰度试用` : '正式启用'}`;
  state.lastRunSummary = summary;
  ctx.recordEvent('proposal_passed', summary, { skillId: meta.id, skillName, version, detail: gateSummaryLine(report.report).slice(0, 240) }, 'allow');
  return { outcome: 'completed', summary, skillId: meta.id };
}
