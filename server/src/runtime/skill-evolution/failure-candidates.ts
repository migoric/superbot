/**
 * 失败/点踩/验收未通过任务聚类：为「自动避坑红线手艺」挑来源簇。
 *
 * 与成功簇的区别：这里专门找「反复做错、被返工、验收不过」且主题高度一致的任务，
 * 交给 LLM 提炼红线约束与交付前自检；若该领域已有正式启用的手艺，优先作为该手艺的新版本迭代（把坑补进去），
 * 而不是另铸一门触发词冲突的手艺。
 */
import type { FeedbackEvent } from '../feedback-ledger.js';
import type { EvolvingSkill } from '../skill-store.js';
import { tokenizeForCluster, clusterFingerprint } from './candidates.js';
import { deriveExpectFromPrompt, specificityOf } from '../skill-eval/eval-suite.js';
import { isInfrastructureFailureRecord } from '../skill-eval/failure-filter.js';
import type { AutoEvolutionState } from './config.js';

export interface FailureTask {
  id: string;
  botId: string;
  user: string;
  tokens: Set<string>;
  reasons: string[];
  createdAt: number;
  /** 任务规则可判断言丰富度（优先挑「基线容易失分」的硬约束任务） */
  specScore?: number;
}

export interface FailureClusterPick {
  kind: 'new' | 'revise';
  skill?: EvolvingSkill;
  botId: string;
  taskIds: string[];
  sharedTerms: string[];
  /** 按主题公共词生成的冷却指纹（防止同主题换一两个成员子集绕过 7 天冷却） */
  fingerprint: string;
}

function botIdOf(r: Record<string, unknown>): string {
  const bb = ((r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {});
  const rd = bb.routeDecision as { botId?: unknown } | undefined;
  const raw = bb.botId ?? rd?.botId;
  return typeof raw === 'string' && raw ? raw : 'general';
}

function userTextOf(r: Record<string, unknown>): string {
  const bb = ((r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {});
  if (typeof bb.taskText === 'string' && bb.taskText.trim()) return bb.taskText.trim();
  const spec = r.spec as { messages?: Array<{ content?: unknown }> } | undefined;
  const c = spec?.messages?.[0]?.content;
  return (typeof c === 'string' ? c : c !== undefined ? JSON.stringify(c) : '').trim().slice(0, 2_000);
}

function verificationIssuesOf(r: Record<string, unknown>): string[] {
  const res = r.result as { verification?: { status?: unknown; issues?: unknown }; error?: { message?: unknown } } | undefined;
  const out: string[] = [];
  if (res?.verification?.status === 'issues_found') {
    const iss = Array.isArray(res.verification.issues) ? res.verification.issues.map((x) => String(x)).filter(Boolean) : [];
    out.push(`验收未通过：${iss.slice(0, 3).join('；') || '存在未满足项'}`.slice(0, 240));
  }
  if (typeof res?.error?.message === 'string' && res.error.message.trim()) out.push(`执行报错：${res.error.message.trim().slice(0, 180)}`);
  return out;
}

/** 失败/返工任务池（新→旧）：最后一次人工评价为点踩、验收未通过、存在 acceptance_failed 或运行失败，且未被后续修复为纯成功口碑 */
export function buildFailurePool(records: Array<Record<string, unknown>>, feedback: FeedbackEvent[]): FailureTask[] {
  const lastHuman = new Map<string, string>();
  const notes = new Map<string, string[]>();
  for (const e of [...feedback].sort((a, b) => a.at - b.at)) {
    if (e.signal === 'task_praised' || e.signal === 'task_criticized') lastHuman.set(e.taskId, e.signal);
    if (e.signal === 'task_criticized' || e.signal === 'acceptance_failed') {
      const arr = notes.get(e.taskId) ?? [];
      arr.push((e.text?.trim() || (e.signal === 'task_criticized' ? '用户点踩返工' : '验收失败')).slice(0, 200));
      notes.set(e.taskId, arr.slice(0, 5));
    }
  }
  const pool: FailureTask[] = [];
  const seen = new Set<string>();
  for (const r of records) {
    if (r.status === 'cancelled' || isInfrastructureFailureRecord(r)) continue;
    const id = String(r.taskId ?? '');
    if (!id || seen.has(id)) continue;
    const down = lastHuman.get(id) === 'task_criticized';
    const isFailed = r.status === 'failed';
    const reasons = [...(notes.get(id) ?? []), ...verificationIssuesOf(r)];
    const hasAcceptanceFail = (notes.get(id) ?? []).length > 0 && (notes.get(id) ?? []).some((t) => t.includes('验收'));
    if (!down && !isFailed && !hasAcceptanceFail && reasons.length === 0) continue;
    const user = userTextOf(r);
    if (user.length < 12 || user.length > 4_000) continue;
    seen.add(id);
    pool.push({ id, botId: botIdOf(r), user, tokens: tokenizeForCluster(user), reasons: [...new Set(reasons)].slice(0, 5), createdAt: Number(r.createdAt ?? 0), specScore: specificityOf(deriveExpectFromPrompt(user)) });
  }
  return pool.sort((a, b) => b.createdAt - a.createdAt);
}

function interSize(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const x of a) if (b.has(x)) n += 1;
  return n;
}

/** 挑出失败任务簇：若与某门已正式上线手艺高度对口则产出 revise（升级该手艺补坑），否则产出 new */
export function selectFailureCluster(opts: {
  pool: FailureTask[];
  skills: EvolvingSkill[];
  state: AutoEvolutionState;
  minFailureTasks: number;
  now: number;
  fingerprintCooldownMs: number;
  skillCooldownMs: number;
  allEligibleCount: number;
  isSkillBusy?: (id: string) => boolean;
}): FailureClusterPick | null {
  const consumed = new Set(opts.state.consumedFailureTaskIds ?? []);
  const candidates = opts.pool.filter((c) => !consumed.has(c.id));
  const byBot = new Map<string, FailureTask[]>();
  for (const c of candidates) {
    const arr = byBot.get(c.botId) ?? [];
    if (arr.length < 40) arr.push(c);
    byBot.set(c.botId, arr);
  }
  const liveSkills = opts.skills.filter((s) => s.status === 'active' && s.liveVersion !== null);
  // 组间与种子内均优先挑「规则可判断言多」的簇（基线裸跑更容易在这些硬约束上失分，提案才有正增益空间）
  const groupSpecScore = (arr: FailureTask[]) => arr.reduce((s, c) => s + (c.specScore ?? 0), 0);
  const groups = [...byBot.entries()].sort((a, b) => groupSpecScore(b[1]) - groupSpecScore(a[1]) || (b[1][0]?.createdAt ?? 0) - (a[1][0]?.createdAt ?? 0));
  const maxTrainSize = Math.min(4, opts.allEligibleCount - 2);
  if (maxTrainSize < opts.minFailureTasks) return null;

  for (const [botId, list] of groups) {
    const seeds = [...list].sort((a, b) => (b.specScore ?? 0) - (a.specScore ?? 0) || b.createdAt - a.createdAt).slice(0, 12);
    for (const seed of seeds) {
      const chosen = [
        seed,
        ...list
          .filter((c) => c.id !== seed.id && interSize(seed.tokens, c.tokens) >= 3)
          .sort((a, b) => interSize(seed.tokens, b.tokens) - interSize(seed.tokens, a.tokens) || b.createdAt - a.createdAt)
          .slice(0, maxTrainSize - 1),
      ];
      if (chosen.length < opts.minFailureTasks) continue;
      let common = new Set(seed.tokens);
      for (const c of chosen.slice(1)) common = new Set([...common].filter((t) => c.tokens.has(t)));
      if (common.size < 2) continue;
      if (opts.allEligibleCount - chosen.length < 2) continue;

      const target = liveSkills.find((s) => {
        if (botId !== 'general' && s.ownerBots.length > 0 && !s.ownerBots.includes(botId)) return false;
        if (opts.now - (opts.state.skillLastAttemptAt[s.id] ?? 0) < opts.skillCooldownMs) return false;
        if (opts.isSkillBusy?.(s.id)) return false;
        let hit = 0;
        for (const trig of s.triggers) {
          if (trig.length < 2) continue;
          if (chosen.some((c) => c.user.includes(trig))) hit += 1;
        }
        return hit >= 2 || interSize(common, tokenizeForCluster(`${s.name} ${s.description} ${s.triggers.join(' ')}`)) >= 8;
      });

      const fp = clusterFingerprint(target ? `failrev:${target.id}` : `failnew:${botId}`, [...common].sort().slice(0, 6));
      if (opts.now - (opts.state.attemptedFingerprints[fp] ?? 0) < opts.fingerprintCooldownMs) continue;
      return { kind: target ? 'revise' : 'new', ...(target ? { skill: target } : {}), botId, taskIds: chosen.map((c) => c.id), sharedTerms: [...common].slice(0, 6), fingerprint: fp };
    }
  }
  return null;
}
