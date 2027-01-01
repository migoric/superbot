/**
 * 自动专员候选簇挑选：从跨专员、未被现有专属子代理覆盖的高一致性「失败/点踩/验收不过」任务簇里找新专家机会。
 * 挑选阶段同步预排留出盲测集与规则断言丰富度，样本不够/可判断言太少的簇在零模型开销下直接跳过。
 */
import { tokenizeForCluster, clusterFingerprint } from '../skill-evolution/candidates.js';
import type { FailureTask } from '../skill-evolution/failure-candidates.js';
import { deriveExpectFromPrompt, fullTaskTextOf, specificityOf, userPromptTextOf } from '../skill-eval/eval-suite.js';
import { buildFailurePool } from '../skill-evolution/failure-candidates.js';
import { isInfrastructureFailureRecord } from '../skill-eval/failure-filter.js';
import type { FeedbackEvent } from '../feedback-ledger.js';
import type { BotDef } from '../../bots/bots.js';
import type { AutoAgentEvolutionState } from './config.js';

export interface AgentClusterPick {
  taskIds: string[];
  holdoutIds: string[];
  sharedTerms: string[];
  /** 按主题公共词生成的冷却指纹（防止同主题换成员子集绕过 7 天冷却） */
  fingerprint: string;
  botIdHint?: string;
}

function interSize(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const x of a) if (b.has(x)) n += 1;
  return n;
}

export function selectAgentCluster(opts: {
  failPool: FailureTask[];
  records: Array<Record<string, unknown>>;
  state: AutoAgentEvolutionState;
  minSourceTasks: number;
  now: number;
  fingerprintCooldownMs: number;
  existingAutoBots: BotDef[];
}): AgentClusterPick | null {
  const consumed = new Set(opts.state.consumedTaskIds);
  const candidates = opts.failPool.filter((c) => !consumed.has(c.id));
  const existingTokens = opts.existingAutoBots.flatMap((b) =>
    b.autoAgent && b.autoAgent.status !== 'paused'
      ? [tokenizeForCluster(`${b.name} ${b.brief} ${b.skills.join(' ')} ${b.autoAgent.spec.description}`)]
      : [],
  );

  // 非取消且有明确任务文本的全量留出候选池（不限成功/失败，只要是同领域没进 train 的真实题目）
  const blindPool: Array<{ id: string; user: string; task: string; tokens: Set<string>; specScore: number; at: number }> = [];
  for (const r of opts.records) {
    if (r.status === 'cancelled' || isInfrastructureFailureRecord(r)) continue;
    const id = String(r.taskId ?? '');
    if (!id) continue;
    const user = userPromptTextOf(r);
    const task = fullTaskTextOf(r);
    if (user.length < 12 || user.length > 4_000 || task.length < 12) continue;
    const exp = deriveExpectFromPrompt(user);
    blindPool.push({ id, user, task, tokens: tokenizeForCluster(user), specScore: specificityOf(exp), at: Number(r.createdAt ?? 0) });
  }

  const seedOrder = [...candidates]
    .map((c) => ({ c, spec: specificityOf(deriveExpectFromPrompt(c.user)) }))
    .sort((a, b) => b.spec - a.spec || b.c.createdAt - a.c.createdAt)
    .map((x) => x.c);
  for (const seed of seedOrder.slice(0, 14)) {
    const chosen = [
      seed,
      ...candidates
        .filter((c) => c.id !== seed.id && interSize(seed.tokens, c.tokens) >= 3)
        .sort((a, b) => interSize(seed.tokens, b.tokens) - interSize(seed.tokens, a.tokens) || b.createdAt - a.createdAt)
        .slice(0, 4),
    ];
    if (chosen.length < opts.minSourceTasks) continue;
    let common = new Set(seed.tokens);
    for (const c of chosen.slice(1)) common = new Set([...common].filter((t) => c.tokens.has(t)));
    if (common.size < 2) continue;
    if (existingTokens.some((et) => interSize(common, et) >= 6)) continue;

    const taskIds = chosen.slice(0, 4).map((c) => c.id);
    const fp = clusterFingerprint('agent-theme', [...common].sort().slice(0, 6));
    if (opts.now - (opts.state.attemptedFingerprints[fp] ?? 0) < opts.fingerprintCooldownMs) continue;
    const trainSet = new Set(taskIds);

    const holdout = blindPool
      .filter((p) => !trainSet.has(p.id) && interSize(p.tokens, common) >= 2)
      .map((p) => ({ ...p, score: p.specScore * 3 + interSize(p.tokens, common) }))
      .sort((a, b) => b.score - a.score || b.at - a.at)
      .slice(0, 4);
    if (holdout.length < 2) continue;

    const trainSpec = chosen.slice(0, 4).map((c) => specificityOf(deriveExpectFromPrompt(c.user))).filter((s) => s > 0).length;
    const holdoutSpec = holdout.filter((h) => h.specScore > 0).length;
    // 至少 3 条可判断言（格式/禁输出/工具纪律等），否则纯 ok 断言两侧恒 100%，无法区分优劣
    if (trainSpec + holdoutSpec < 3 || holdoutSpec < 1) continue;

    const botCounts = new Map<string, number>();
    for (const c of chosen) botCounts.set(c.botId, (botCounts.get(c.botId) ?? 0) + 1);
    const topBot = [...botCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];

    return { taskIds, holdoutIds: holdout.map((h) => h.id), sharedTerms: [...common].slice(0, 6), fingerprint: fp, ...(topBot && topBot !== 'general' ? { botIdHint: topBot } : {}) };
  }
  return null;
}

export function buildAgentFailurePool(records: Array<Record<string, unknown>>, feedback: FeedbackEvent[]): FailureTask[] {
  return buildFailurePool(records, feedback);
}
