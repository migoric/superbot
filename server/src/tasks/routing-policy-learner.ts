/**
 * R3 多专员路由经验自学习（轻量、可解释、不碰硬路由规则）：
 * - 只读取反馈账本近 14 天的真实信号（终局成败、好评/差评、插话纠正、改派、工具拒绝），
 *   按贝叶斯收缩（小样本向中性收缩，避免一两单就误判专员水平）计算每位专员的「净信任分」；
 * - 产出两类结果：
 *   1) 注入 Router volatile 系统段的「历史协作表现参考」——软参考而非硬规矩（用户 @ 点名与硬编码路由永远优先），
 *      并在 prompt 中明确对「被改派/插话偏高的专员，委派时必须把边界与验收标准写清」；
 *   2) 给 /route 预判接口一个可选的 adaptiveHint（不影响原 steps 结构，零回归风险）；
 * - 数据不足（样本 <4 或有效反馈专员不足 1 个）时返回空串，冷启动零打扰。
 */
import type { FeedbackEvent } from '../runtime/feedback-ledger.js';
import { findBot } from '../bots/bots.js';

export interface AdaptiveBotScore {
  botId: string;
  name: string;
  tasks: number;
  outcomes: number;
  succeeded: number;
  failed: number;
  praised: number;
  criticized: number;
  steered: number;
  rerouted: number;
  negativeFeedback: number;
  successRate: number;
  negativeRate: number;
  score: number;
}

export function computeAdaptiveBotScores(events: FeedbackEvent[], now = Date.now(), windowMs = 14 * 24 * 3600 * 1000): AdaptiveBotScore[] {
  const cutoff = now - windowMs;
  const byBot = new Map<string, { tasks: Set<string>; succ: number; fail: number; praised: number; crit: number; steer: number; reroute: number; neg: number }>();
  for (const e of events) {
    if (e.at < cutoff) continue;
    const b = e.botId?.trim();
    if (!b || b === 'unassigned' || b === 'assistant') continue;
    let rec = byBot.get(b);
    if (!rec) {
      rec = { tasks: new Set(), succ: 0, fail: 0, praised: 0, crit: 0, steer: 0, reroute: 0, neg: 0 };
      byBot.set(b, rec);
    }
    rec.tasks.add(e.taskId);
    switch (e.signal) {
      case 'outcome_succeeded': rec.succ += 1; break;
      case 'outcome_failed': rec.fail += 1; break;
      case 'task_praised': rec.praised += 1; break;
      case 'task_criticized': rec.crit += 1; rec.neg += 1; break;
      case 'task_steered': rec.steer += 1; rec.neg += 1; break;
      case 'task_rerouted': rec.reroute += 1; rec.neg += 1; break;
      case 'tool_rejected': rec.neg += 0.5; break;
      default: break;
    }
  }

  const out: AdaptiveBotScore[] = [];
  for (const [botId, r] of byBot.entries()) {
    const outcomes = r.succ + r.fail;
    const tasks = Math.max(1, r.tasks.size);
    // Beta 先验收缩（先验均值 0.5、强度 4）：小样本向中性收缩，防止一两单定生死；score 范围 [-1, 1]
    const pos = r.succ + r.praised * 1.5;
    const neg = r.fail + r.neg;
    const shrunkPositiveRate = (pos + 2) / (pos + neg + 4);
    const score = Math.round((shrunkPositiveRate - 0.5) * 2 * 1000) / 1000;
    const successRate = outcomes > 0 ? r.succ / outcomes : 0;
    const negDen = outcomes + r.praised + r.crit + r.steer + r.reroute;
    const negativeRate = negDen > 0 ? Math.min(1, (r.fail + r.crit + r.steer + r.reroute) / negDen) : 0;
    out.push({
      botId,
      name: findBot(botId)?.name ?? botId,
      tasks,
      outcomes,
      succeeded: r.succ,
      failed: r.fail,
      praised: r.praised,
      criticized: r.crit,
      steered: r.steer,
      rerouted: r.reroute,
      negativeFeedback: r.neg,
      successRate: Math.round(successRate * 1000) / 1000,
      negativeRate: Math.round(negativeRate * 1000) / 1000,
      score,
    });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

export function adaptiveRoutingPromptSection(events: FeedbackEvent[], now = Date.now()): string {
  const scores = computeAdaptiveBotScores(events, now);
  const eligible = scores.filter((s) => s.tasks >= 3 || s.outcomes >= 3);
  if (eligible.length === 0) return '';
  const lines: string[] = [
    '【近 14 天专员历史表现参考（来自真实终局与用户拍板/插话/改派反馈，软参考非硬规矩：用户 @点名或指定 botId 时永远听用户的）】',
  ];
  const best = eligible.filter((s) => s.score > 0).slice(0, 3);
  for (const b of best) {
    const bits = [`${b.tasks} 单样本`];
    if (b.outcomes >= 2) bits.push(`一次成功率 ${Math.round(b.successRate * 100)}%`);
    if (b.praised > 0) bits.push(`获赞 ${b.praised} 次`);
    lines.push(`- 表现较稳：${b.name}（${bits.join('，')}）`);
  }
  const bestIds = new Set(best.map((b) => b.botId));
  const struggling = eligible
    .filter((s) => !bestIds.has(s.botId) && ((s.steered + s.rerouted + s.criticized >= 2) || (s.negativeRate >= 0.45 && s.outcomes >= 3)))
    .slice(0, 3);
  for (const s of struggling) {
    lines.push(`- 需加强交付说明：${s.name}（近期被插话纠正 ${s.steered} 次、被改派 ${s.rerouted} 次、点踩 ${s.criticized} 次）。若派给${s.name}，task/brief/question 参数里务必把目标边界、背景材料与交付格式写具体，减少返工。`);
  }
  return lines.join('\n');
}
