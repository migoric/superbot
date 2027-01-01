/**
 * 灰度/线上自动进化资产（Skill 与自动 Agent 共用）的健康判据单一事实源（纯函数、零副作用）。
 *
 * 与 `SkillStore.evaluateCanary` 的关系：`evaluateCanary` 只生成「建议人工处理」的提示文案（不驱动状态变更）；
 * 本文件是自动进化引擎实际执行的状态迁移判据，两者分工明确、不再互相矛盾。
 *
 * 核心口径改进（2027-01-02 评审修复）：
 * 1. 回滚分母用**真实加载/调用次数**（`negPerUse = neg / usedCount`），不再用 `neg/(pos+neg)`（只算主动点赞踩的极少数人）：
 *    300 次使用、3 个点踩 0 个赞时 negPerUse = 1%，绝不回滚；
 * 2. 回滚同时设置最小绝对点踩数与最低使用率，并在有对照组反馈时排除「全站模型都在挨骂」的背景噪声；
 * 3. 自动转正要求达到最小真实使用次数（默认 5 次，可配）且负反馈率低——1 次加载满窗不再自动转正。
 */

export interface CanaryGuardParams {
  minUsesForPromote: number;
}

export interface CanaryDecisionInput {
  status: 'canary' | 'active';
  /** 当前观察窗是否已满（active 恒视为满窗进入持续守护分支） */
  windowElapsed: boolean;
  /** 窗口内真实加载/调用次数（active 传近 30 天窗口内次数） */
  usedInWindow: number;
  pos: number;
  neg: number;
  /** 同期对照组人类负反馈占比（对照组有效反馈 <10 时传 null，不做差值校正） */
  controlNegShare: number | null;
  extendSilent: boolean;
  alreadyExtended: boolean;
  params: CanaryGuardParams;
}

export type CanaryAction = 'promote' | 'extend' | 'pause_silent' | 'rollback' | 'hold';

export interface CanaryDecision {
  action: CanaryAction;
  /** 供审计与面板事件直接展示的中文依据（含具体分母分子） */
  reason: string;
  negPerUse: number;
  negShare: number;
}

function nonNegInt(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function decideCanaryAction(raw: CanaryDecisionInput): CanaryDecision {
  const used = nonNegInt(raw.usedInWindow);
  const pos = nonNegInt(raw.pos);
  const neg = nonNegInt(raw.neg);
  const negPerUse = used > 0 ? neg / used : 0;
  const totalDec = pos + neg;
  const negShare = totalDec > 0 ? neg / totalDec : 0;
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const base = { negPerUse, negShare };

  // 1) 负反馈止损（canary 与 active 共用公式，阈值略分档）
  const minNeg = raw.status === 'canary' ? 3 : 4;
  const minPerUse = raw.status === 'canary' ? 0.15 : 0.1;
  // 背景差评校正：对照组也有高差评且本资产并不显著更差时，不把平台级故障误算到本资产头上
  const controlExplains =
    raw.controlNegShare !== null &&
    negShare - raw.controlNegShare < 0.05 &&
    negPerUse < 0.5;
  if (neg >= minNeg && negPerUse >= minPerUse && !controlExplains) {
    return {
      ...base,
      action: 'rollback',
      reason: `窗口内 ${used} 次真实使用中有 ${neg} 个点踩（使用点踩率 ${pct(negPerUse)}，占人类反馈 ${pct(negShare)}${raw.controlNegShare !== null ? `，对照组负向率 ${pct(raw.controlNegShare)}` : ''}）超标`,
    };
  }

  if (raw.status === 'active') {
    return { ...base, action: 'hold', reason: '正式启用观察期内未触发止损线' };
  }
  if (!raw.windowElapsed) {
    return { ...base, action: 'hold', reason: '灰度观察窗未满' };
  }

  // 2) 满窗转正：必须达到最小真实使用次数，且每次使用带来的点踩率足够低
  const minUses = nonNegInt(raw.params.minUsesForPromote) || 5;
  if (used >= minUses && negPerUse <= 0.04 && neg <= 2) {
    return {
      ...base,
      action: 'promote',
      reason: `观察窗内真实使用 ${used} 次（≥${minUses} 次门槛），使用点踩率 ${pct(negPerUse)}（人类赞 ${pos}/踩 ${neg}），灰度健康转正`,
    };
  }

  // 3) 证据不足或轻微信号偏弱：先延长一次窗（如允许），仍不够则区分「零使用暂停」与「样本不足维持灰度交人工」
  if (raw.extendSilent && !raw.alreadyExtended) {
    return {
      ...base,
      action: 'extend',
      reason: used < minUses
        ? `观察窗满但真实使用仅 ${used} 次（转正门槛 ≥${minUses} 次），样本不足，延长一个观察窗`
        : `观察窗满且点踩反馈偏弱（使用 ${used} 次、点踩 ${neg} 个，使用点踩率 ${pct(negPerUse)}），延长一个观察窗继续核实`,
    };
  }
  if (used === 0) {
    return { ...base, action: 'pause_silent', reason: '灰度观察窗（含延长窗）满仍零真实使用，自动暂停避免空置占用菜单与技能目录' };
  }
  return {
    ...base,
    action: 'hold',
    reason: `样本或反馈仍不足以自动下结论（使用 ${used} 次、人类赞 ${pos}/踩 ${neg}），维持灰度并建议人工审阅`,
  };
}
