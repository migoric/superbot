/**
 * 全自动手艺进化的候选任务挑选（纯函数、确定性、零模型调用）：
 * - 只取真实成功交付且未被人类点踩的任务；
 * - 新簇要求「同专员分组 + 成员间至少 2 个公共主题词 + 与种子任务重合 ≥3 词」，拒绝把无关任务硬凑成一门手艺；
 * - 排除已被现有手艺蒸馏用过的 sourceTaskIds 与已被闭环消耗过的任务；
 * - 同一指纹在冷却期内绝不重试（防失败后无限烧 token）。
 */
import { createHash } from 'node:crypto';
import type { FeedbackEvent } from '../feedback-ledger.js';
import type { EvolvingSkill } from '../skill-store.js';
import { userPromptTextOf } from '../skill-eval/eval-suite.js';
import type { AutoEvolutionState } from './config.js';

export interface PooledTask {
  id: string;
  botId: string;
  user: string;
  tokens: Set<string>;
  createdAt: number;
}

export interface NewClusterPick {
  kind: 'new';
  botId: string;
  taskIds: string[];
  sharedTerms: string[];
}

export interface RevisionClusterPick {
  kind: 'revision';
  skill: EvolvingSkill;
  taskIds: string[];
}

const STOP_TOKENS = new Set([
  '用户', '帮我', '请帮', '一下', '这个', '那个', '需要', '进行', '相关', '内容', '输出', '要求', '任务', '什么',
  '可以', '我们', '时候', '一个', '不要', '直接', '今天', '现在', '如果', '以及', '或者', '然后', '比较', '简单',
  '整理', '总结', '给我', '请把', '把', '的', '了', '和', '与', '在', '是', '用', '按', '把',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'please', 'make', 'give',
]);

export function tokenizeForCluster(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z][a-z0-9_-]{3,}/g)) {
    if (!STOP_TOKENS.has(m[0])) out.add(m[0]);
  }
  for (const run of text.match(/[一-龥]{2,}/g) ?? []) {
    if (run.length <= 4 && !STOP_TOKENS.has(run)) out.add(run);
    for (let i = 0; i + 2 <= run.length; i++) {
      const bi = run.slice(i, i + 2);
      if (!STOP_TOKENS.has(bi)) out.add(bi);
    }
  }
  return out;
}

function finalTextOf(r: Record<string, unknown>): string {
  const result = r.result as { finalText?: unknown } | undefined;
  return typeof result?.finalText === 'string' ? result.finalText.trim() : '';
}

function botIdOf(r: Record<string, unknown>): string {
  const spec = r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined;
  const bb = spec?.options?.blackboard ?? {};
  const rd = bb.routeDecision as { botId?: unknown } | undefined;
  const raw = bb.botId ?? rd?.botId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'general';
}

function lastHumanSignals(feedback: FeedbackEvent[]): Map<string, string> {
  const evs = feedback
    .filter((e) => e.signal === 'task_praised' || e.signal === 'task_criticized')
    .sort((a, b) => a.at - b.at);
  const m = new Map<string, string>();
  for (const e of evs) m.set(e.taskId, e.signal);
  return m;
}

/** 满足蒸馏与可验证基本条件（succeeded、prompt/finalText 够长、未被最后点踩）的候选池，新→旧排序 */
export function buildEligiblePool(records: Array<Record<string, unknown>>, feedback: FeedbackEvent[]): PooledTask[] {
  const lastSig = lastHumanSignals(feedback);
  const seen = new Set<string>();
  const pool: PooledTask[] = [];
  for (const r of records) {
    if (r.status !== 'succeeded') continue;
    const id = String(r.taskId ?? '');
    if (!id || seen.has(id) || lastSig.get(id) === 'task_criticized') continue;
    const user = userPromptTextOf(r).trim();
    if (user.length < 12 || user.length > 4_000) continue;
    if (finalTextOf(r).length < 30) continue;
    seen.add(id);
    pool.push({ id, botId: botIdOf(r), user, tokens: tokenizeForCluster(user), createdAt: Number(r.createdAt ?? 0) });
  }
  return pool.sort((a, b) => b.createdAt - a.createdAt);
}

export function clusterFingerprint(prefix: string, taskIds: string[]): string {
  const canonical = [...new Set(taskIds)].sort().join(',');
  return createHash('sha1').update(`${prefix}:${canonical}`).digest('hex').slice(0, 16);
}

function interSize(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const x of a) if (b.has(x)) n += 1;
  return n;
}

function usedSourceIdsOf(skills: EvolvingSkill[], includeArchived: boolean): Set<string> {
  const s = new Set<string>();
  for (const sk of skills) {
    if (!includeArchived && sk.status === 'archived') continue;
    for (const v of sk.versions) for (const id of v.sourceTaskIds) s.add(id);
  }
  return s;
}

function skillTriggerTokens(skill: EvolvingSkill): Set<string> {
  return tokenizeForCluster(`${skill.name} ${skill.description} ${skill.triggers.join(' ')}`);
}

/** 挑选新手艺任务簇（最多 5 条来源，组内强共现主题词；避开已有手艺触发词高度重叠的簇） */
export function selectNewSkillCluster(opts: {
  pool: PooledTask[];
  skills: EvolvingSkill[];
  state: AutoEvolutionState;
  minSourceTasks: number;
  now: number;
  fingerprintCooldownMs: number;
  allSucceededCount: number;
}): NewClusterPick | null {
  const used = usedSourceIdsOf(opts.skills, true);
  for (const id of opts.state.consumedTaskIds) used.add(id);
  const candidates = opts.pool.filter((p) => !used.has(p.id));

  const byBot = new Map<string, PooledTask[]>();
  for (const c of candidates) {
    const arr = byBot.get(c.botId) ?? [];
    if (arr.length < 40) arr.push(c);
    byBot.set(c.botId, arr);
  }

  const liveSkills = opts.skills.filter((s) => s.status !== 'archived');
  const triggerTokens = liveSkills.map((s) => ({ skill: s, tokens: skillTriggerTokens(s) }));
  const targetMax = 5;

  // 组间按新鲜度优先（各组最新任务时间降序）
  const groups = [...byBot.entries()].sort((a, b) => (b[1][0]?.createdAt ?? 0) - (a[1][0]?.createdAt ?? 0));
  for (const [botId, list] of groups) {
    for (const seed of list.slice(0, 12)) {
      const scored = list
        .filter((c) => c.id !== seed.id)
        .map((c) => ({ c, overlap: interSize(seed.tokens, c.tokens) }))
        .filter((x) => x.overlap >= 3)
        .sort((a, b) => b.overlap - a.overlap || b.c.createdAt - a.c.createdAt);
      const chosen = [seed, ...scored.slice(0, targetMax - 1).map((x) => x.c)];
      if (chosen.length < opts.minSourceTasks) continue;

      // 全体成员公共主题词（≥2 个才说明真是一类事）
      let common = new Set(seed.tokens);
      for (const c of chosen.slice(1)) common = new Set([...common].filter((t) => c.tokens.has(t)));
      if (common.size < 2) continue;

      // 避开与已有未归档手艺高度同质的新铸技能（交给升级路径或跳过）
      const overlapsExisting = triggerTokens.some((t) => {
        if (botId !== 'general' && t.skill.ownerBots.length > 0 && !t.skill.ownerBots.includes(botId)) return false;
        let hit = 0;
        for (const trig of t.skill.triggers) {
          if (!trig || trig.length < 2) continue;
          if (chosen.some((c) => c.user.includes(trig))) hit += 1;
        }
        return hit >= 2 || interSize(common, t.tokens) >= 8;
      });
      if (overlapsExisting) continue;

      const taskIds = chosen.map((c) => c.id);
      const fp = clusterFingerprint('new', taskIds);
      if (opts.now - (opts.state.attemptedFingerprints[fp] ?? 0) < opts.fingerprintCooldownMs) continue;
      // 至少给留出盲测留出 2 条剩余任务（与引擎 holdoutN >= 2 预检对齐；引擎随后用 buildSkillEvalSuite 精确复核）
      if (opts.allSucceededCount - taskIds.length < 2) continue;
      return { kind: 'new', botId, taskIds, sharedTerms: [...common].slice(0, 6) };
    }
  }
  return null;
}

/** 为已正式启用的手艺挑选「当前版本未学过的新同类任务」做增量升级候选 */
export function selectSkillRevisionCluster(opts: {
  pool: PooledTask[];
  skills: EvolvingSkill[];
  state: AutoEvolutionState;
  minSourceTasks: number;
  now: number;
  fingerprintCooldownMs: number;
  skillCooldownMs: number;
  isSkillBusy?: (id: string) => boolean;
}): RevisionClusterPick | null {
  const consumed = new Set(opts.state.consumedTaskIds);
  const activeSkills = opts.skills
    .filter((s) => s.status === 'active' && s.liveVersion !== null)
    .filter((s) => opts.now - (opts.state.skillLastAttemptAt[s.id] ?? 0) >= opts.skillCooldownMs)
    .filter((s) => !opts.isSkillBusy || !opts.isSkillBusy(s.id));

  let best: { skill: EvolvingSkill; taskIds: string[] } | null = null;
  for (const skill of activeSkills) {
    const trainedIds = usedSourceIdsOf([skill], true);
    const topicTokens = skillTriggerTokens(skill);
    const matched = opts.pool
      .filter((p) => !trainedIds.has(p.id) && !consumed.has(p.id))
      .filter((p) => {
        if (skill.ownerBots.length > 0 && !skill.ownerBots.includes(p.botId) && p.botId !== 'general') return false;
        const trigHit = skill.triggers.some((t) => t.trim().length >= 2 && p.user.includes(t.trim()));
        return trigHit || interSize(p.tokens, topicTokens) >= 5;
      })
      .slice(0, 5);
    if (matched.length < opts.minSourceTasks) continue;
    const taskIds = matched.map((m) => m.id);
    const fp = clusterFingerprint(`rev:${skill.id}`, taskIds);
    if (opts.now - (opts.state.attemptedFingerprints[fp] ?? 0) < opts.fingerprintCooldownMs) continue;
    if (!best || matched.length > best.taskIds.length) best = { skill, taskIds };
  }
  return best ? { kind: 'revision', skill: best.skill, taskIds: best.taskIds } : null;
}
