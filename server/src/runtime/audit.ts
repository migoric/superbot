/**
 * 审计日志 —— append-only、带 trace_id / token / 成本，对应图 2/6 的「审计·追踪·成本」与
 * 图 6/6 的「每一步都有 trace_id、token 与成本记录；用户可以在行为记录里看到做过什么」。
 *
 * 为什么单独一层：框架给的是 TraceSink（整棵树收尾导出），而「行为记录」要的是**按人可读的
 * 决策流水**（哪一步被拒、谁批的、风险等级）。两者互补，不是替代 —— 审计是 append-only
 * 的业务账，trace 是引擎账。演示内存实现；生产换只追加的库（SQLite append 表 / 对象存储）。
 */
import type { AuditEvent, RiskLevel } from './types.js';

export interface AuditQuery {
  traceId?: string;
  actor?: AuditEvent['actor'];
  decision?: AuditEvent['decision'];
}

export const DEFAULT_AUDIT_MEMORY_CAP = 2_000;

export class AuditLog {
  private readonly events: AuditEvent[] = [];
  private readonly now: () => number;
  private readonly memoryCap: number;
  private seqCounter = 0;

  constructor(opts: { now?: () => number; memoryCap?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.memoryCap = Math.max(50, opts.memoryCap ?? DEFAULT_AUDIT_MEMORY_CAP);
  }

  /** 只追加：返回刚写入的那条（单调递增 seq，不随内存环淘汰重编），内存只保留最近 memoryCap 条 */
  append(e: Omit<AuditEvent, 'seq' | 'at'>): AuditEvent {
    this.seqCounter += 1;
    const event: AuditEvent = { seq: this.seqCounter, at: this.now(), ...e };
    this.events.push(event);
    if (this.events.length > this.memoryCap) this.events.splice(0, this.events.length - this.memoryCap);
    return event;
  }

  /** 游标分页（按时间正序返回一页）：默认返回最新一页，传 beforeSeq 往前翻更早的记录 */
  page(opts: { limit?: number; beforeSeq?: number } = {}): { events: AuditEvent[]; hasMore: boolean; nextBeforeSeq?: number; totalInMemory: number } {
    const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 200)));
    const filtered = this.events.filter((e) => opts.beforeSeq === undefined || e.seq < opts.beforeSeq);
    const start = Math.max(0, filtered.length - limit);
    const slice = filtered.slice(start).map((e) => ({ ...e }));
    const hasMore = start > 0;
    return {
      events: slice,
      hasMore,
      ...(hasMore && slice.length > 0 ? { nextBeforeSeq: slice[0]!.seq } : {}),
      totalInMemory: this.events.length,
    };
  }

  query(q: AuditQuery = {}): AuditEvent[] {
    return this.events.filter(
      (e) =>
        (q.traceId === undefined || e.traceId === q.traceId) &&
        (q.actor === undefined || e.actor === q.actor) &&
        (q.decision === undefined || e.decision === q.decision),
    );
  }

  /** 行为记录：人可读的一行一条，用户据此看到「Agent 做过什么、为什么」 */
  render(source?: AuditEvent[]): string {
    return (source ?? this.events)
      .map((e) => {
        const who = { agent: 'Agent', human: '人', system: '系统' }[e.actor];
        const why = e.detail?.reason ?? e.detail?.why ?? '';
        const level = e.level ? `[${e.level}] ` : '';
        return `${String(e.seq).padStart(3)} ${e.traceId.slice(0, 8)} ${who} ${e.decision} ${level}${e.action}${why ? ` — ${why}` : ''}`;
      })
      .join('\n');
  }

  /** 审计条目数（断言与展示用） */
  get size(): number {
    return this.events.length;
  }

  /** 只读快照，避免外部拿到可变数组 */
  snapshot(): AuditEvent[] {
    return this.events.map((e) => ({ ...e }));
  }
}

/** 一个带成本累计的审计包装：把 token/USD 也记进 detail（图 6/6 的「token 与成本记录」） */
export function withCost(
  log: AuditLog,
  e: Omit<AuditEvent, 'seq' | 'at' | 'detail'> & {
    tokens?: number;
    costUsd?: number;
    detail?: Record<string, unknown>;
  },
): AuditEvent {
  const { tokens, costUsd, detail, ...rest } = e;
  return log.append({
    ...rest,
    detail: {
      ...(detail ?? {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    },
  });
}

/** 风险等级的文字说明（审计里落 level 的同时也落 why，行为记录才读得懂） */
export const LEVEL_WHY: Record<RiskLevel, string> = {
  L0: '只读：自动放行，结果写入日志',
  L1: '草稿/可撤销：自动放行，留撤销点',
  L2: '有副作用或对外影响：默认需本人确认（已放权除外）',
  L3: '禁止：永不自动执行，拒绝并记入审计',
};
