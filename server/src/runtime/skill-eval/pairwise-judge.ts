/**
 * 成对盲评内容质量裁判（position-swap 抗位置偏差）：
 *
 * 解决的问题：规则断言（行数/JSON/OK）只能量「格式外壳」，对内容型避坑手艺与调研/写作类任务，
 * 基线与候选都可能因 `{ok:true}` 恒 100% 而无法区分，甚至被成本项误杀。
 *
 * 方法：
 * - 取同一评测用例下基线与候选的真实交付正文成对比较（候选样本自带原题 task）；
 * - 每对样本**跑两次且交换 A/B 位置**，只有两次结论一致才记为有效胜方（消除模型偏袒第一个答案的位置偏差）；
 * - 放行口径为「非劣」：仅当候选明显更差（baselineWins > candidateWins 且 baselineWins ≥ 2）才判 fail；
 *   全平局或互有胜负时不单独否决规则门已判正增益的候选；
 * - 严格通过 DI 注入 complete，离线测试零模型调用；线上裁判异常降级放行并 `noteDegraded` 登记。
 */
import type { JsonSchema } from '@migor/agentia';
import { completeStructured } from '../structured-complete.js';
import { noteDegraded } from '../degrade.js';
import { getRouterConfigStatus, currentRouterApiKey } from '../../settings/router-config.js';
import { sliceHeadTail } from '../text-slice.js';
import type { SampleRecord } from './runner-adapter.js';

export interface PairwiseJudgeInput {
  baselineSamples: readonly SampleRecord[];
  candidateSamples: readonly SampleRecord[];
  /** 最多评判多少对样本（默认 4 对，优先留出集） */
  maxPairs?: number;
}

export interface PairwiseJudgeResult {
  verdict: 'pass' | 'fail' | 'skipped';
  candidateWins: number;
  baselineWins: number;
  ties: number;
  evaluatedPairs: number;
  costUsd: number;
  summary: string;
}

export interface PairwiseJudgeDeps {
  complete?: <T>(prompt: string, opts: { schema: JsonSchema; system: string; maxTokens: number; timeoutMs: number }) => Promise<T | undefined>;
}

const VERDICT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    winner: { type: 'string', enum: ['A', 'B', 'tie'], description: 'A 更好 / B 更好 / 两者相当' },
    reason: { type: 'string', description: '一句话依据（不超过 60 字），聚焦事实准确性、完整性、约束遵循与冗余度' },
  },
  required: ['winner', 'reason'],
  additionalProperties: false,
};

export function buildPairwiseJudgePrompt(task: string, textA: string, textB: string): string {
  return [
    '你是严格中立的交付质量评审。下面给出同一任务的两个匿名答案 A 与 B。请比较哪一份更好。',
    '评判优先级：1) 是否准确完整满足用户明确提出的所有约束（行数/格式/禁输出/范围）；2) 事实准确、无编造、要点覆盖完整；3) 简洁不啰嗦、无多余套话解释。',
    '不要因长度更长就偏袒，不要因排版花哨就偏袒，两者差不多就投 tie。',
    '',
    '【原始任务】',
    sliceHeadTail(task, 1_800, 0.65),
    '',
    '【答案 A】',
    sliceHeadTail(textA, 3_200, 0.65),
    '',
    '【答案 B】',
    sliceHeadTail(textB, 3_200, 0.65),
  ].join('\n');
}

export function buildJudgePairs(input: PairwiseJudgeInput): Array<{ caseName: string; task: string; base: string; cand: string }> {
  const maxPairs = Math.max(1, Math.min(8, Math.floor(input.maxPairs ?? 4)));
  const baseByCase = new Map<string, SampleRecord[]>();
  for (const s of input.baselineSamples) {
    const arr = baseByCase.get(s.caseName) ?? [];
    arr.push(s);
    baseByCase.set(s.caseName, arr);
  }
  const cands = [...input.candidateSamples].sort((a, b) => (a.split === b.split ? 0 : a.split === 'holdout' ? -1 : 1));
  const pairs: Array<{ caseName: string; task: string; base: string; cand: string }> = [];
  for (const c of cands) {
    if (pairs.length >= maxPairs) break;
    const b = (baseByCase.get(c.caseName) ?? [])[0];
    if (!b || !c.finalText.trim() || !b.finalText.trim()) continue;
    pairs.push({ caseName: c.caseName, task: c.task, base: b.finalText, cand: c.finalText });
  }
  return pairs;
}

export async function runContentPairwiseJudge(input: PairwiseJudgeInput, deps: PairwiseJudgeDeps = {}): Promise<PairwiseJudgeResult> {
  const pairs = buildJudgePairs(input);
  if (pairs.length === 0) {
    return { verdict: 'skipped', candidateWins: 0, baselineWins: 0, ties: 0, evaluatedPairs: 0, costUsd: 0, summary: '没有可比对的完整交付正文，跳过内容盲评' };
  }

  const cfg = getRouterConfigStatus();
  let costUsd = 0;
  const complete = deps.complete
    ? deps.complete
    : async <T,>(prompt: string, opts: { schema: JsonSchema; system: string; maxTokens: number; timeoutMs: number }) =>
        completeStructured<T>({
          prompt, schema: opts.schema, system: opts.system, maxTokens: opts.maxTokens, timeoutMs: opts.timeoutMs,
          protocol: cfg.protocol, baseURL: cfg.baseUrl, model: cfg.model,
          ...(currentRouterApiKey() ? { apiKey: currentRouterApiKey() } : {}),
          onCost: (c) => { costUsd += c; },
        });

  let candidateWins = 0;
  let baselineWins = 0;
  let ties = 0;
  try {
    for (const p of pairs) {
      // 交换位置两次盲评：两轮都选候选才算候选胜，两轮都选基线才算基线胜，其余（含 tie 或位置摇摆）计平局
      const [r1, r2] = await Promise.all([
        complete<{ winner: string }>(buildPairwiseJudgePrompt(p.task, p.base, p.cand), { schema: VERDICT_SCHEMA, system: '只通过 submit_result 提交 winner 与简短理由。', maxTokens: 200, timeoutMs: 30_000 }),
        complete<{ winner: string }>(buildPairwiseJudgePrompt(p.task, p.cand, p.base), { schema: VERDICT_SCHEMA, system: '只通过 submit_result 提交 winner 与简短理由。', maxTokens: 200, timeoutMs: 30_000 }),
      ]);
      const w1 = r1?.winner;
      const w2 = r2?.winner;
      if (w1 === 'B' && w2 === 'A') candidateWins += 1;
      else if (w1 === 'A' && w2 === 'B') baselineWins += 1;
      else ties += 1;
    }
  } catch (e) {
    noteDegraded('evolution:content-judge', e);
    return { verdict: 'skipped', candidateWins, baselineWins, ties, evaluatedPairs: pairs.length, costUsd, summary: '内容盲评调用异常，降级放行（不推翻已通过沙盒规则门的候选）' };
  }

  const pass = !(baselineWins > candidateWins && baselineWins >= 2);
  return {
    verdict: pass ? 'pass' : 'fail',
    candidateWins, baselineWins, ties, evaluatedPairs: pairs.length,
    costUsd: Math.round(costUsd * 10000) / 10000,
    summary: `内容质量成对盲评（A/B 位置交换双轮确认）：候选胜 ${candidateWins} / 基线胜 ${baselineWins} / 平局 ${ties}（共 ${pairs.length} 对）→ ${pass ? '通过（非劣）' : '否决（候选内容质量劣于基线）'}`,
  };
}
