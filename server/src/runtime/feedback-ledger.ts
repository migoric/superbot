/**
 * 统一反馈账本（Feedback Ledger）—— Personal Agent RSI R1 的外部验证信号底座。
 *
 * 为什么单独建账（不复用工具审批流）：
 * - agentia 的 approve 是「工具级放行/拒绝」；RSI 需要的是跨任务的「行为—结果—人类反应」对齐账本。
 * - 区分两类信号（绝不混为一谈）：
 *   A 人类反馈信号：tool_approved / tool_rejected（含拒绝理由）、task_steered（在跑插话）、task_queued（排队接着说）、
 *     task_followup（交付后追问）、task_rerouted（改派专员）、task_cancelled_human（手动取消）；
 *   B 执行结果信号：outcome_succeeded / outcome_failed / outcome_cancelled、loop_guard_tripped、acceptance_failed。
 * - 只追加写 JSONL（崩溃安全），启动回放；为防无限膨胀，内存只保留最近 maxInMemory 条供聚合查询，磁盘保留全量（超 20MB 由 GC 截断旧前缀）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { siblingDataPath } from '../paths.js';

export type FeedbackSignal =
  | 'tool_approved'
  | 'tool_rejected'
  | 'task_steered'
  | 'task_queued'
  | 'task_followup'
  | 'task_rerouted'
  | 'task_cancelled_human'
  | 'task_praised'
  | 'task_criticized'
  | 'outcome_succeeded'
  | 'outcome_failed'
  | 'outcome_cancelled'
  | 'loop_guard_tripped'
  | 'acceptance_failed';

export interface FeedbackEvent {
  id: string;
  at: number;
  signal: FeedbackSignal;
  taskId: string;
  chainId?: string;
  botId?: string;
  taskKind?: string;
  /** 人类原话 / 拒绝原因 / 摘要（≤600 字） */
  text?: string;
  meta?: Record<string, unknown>;
  tokens?: number;
  durationMs?: number;
}

export type FeedbackEventInput = Omit<FeedbackEvent, 'id' | 'at'> & { id?: string; at?: number };

export interface BotFeedbackStats {
  botId: string;
  succeeded: number;
  failed: number;
  cancelled: number;
  toolApproved: number;
  toolRejected: number;
  praised: number;
  criticized: number;
  steered: number;
  reroutedFrom: number;
  followups: number;
  loopTrips: number;
  tokens: number;
  /** 成功率（在已有终局样本中） */
  successRate: number;
}

function defaultFile(): string {
  return process.env.SUPERDESK_FEEDBACK_LEDGER?.trim() || siblingDataPath('SUPERDESK_FEEDBACK_LEDGER_FILE', 'feedback-ledger.jsonl');
}

export class FeedbackLedger {
  private readonly events: FeedbackEvent[] = [];
  private readonly maxInMemory: number;

  constructor(opts: { file?: string; now?: () => number; maxInMemory?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.file = opts.file !== undefined ? (opts.file === ':memory:' ? undefined : opts.file) : defaultFile() === ':memory:' ? undefined : defaultFile();
    this.maxInMemory = opts.maxInMemory ?? 20_000;
    if (this.file && existsSync(this.file)) {
      try {
        const lines = readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
        for (const line of lines.slice(-this.maxInMemory)) {
          try {
            const e = JSON.parse(line) as FeedbackEvent;
            if (e && typeof e.signal === 'string' && typeof e.taskId === 'string' && typeof e.at === 'number') this.events.push(e);
          } catch {
            // 跳过崩溃写一半的单行
          }
        }
      } catch {
        // 读失败不阻塞启动
      }
    }
  }

  private readonly now: () => number;
  private readonly file?: string;

  private persist(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      if (existsSync(this.file) && statSync(this.file).size > 20 * 1024 * 1024) {
        // 超 20MB 时保留最新 12MB 内容原子重写，防单文件无限膨胀
        const text = readFileSync(this.file, 'utf8');
        const cut = text.slice(-12 * 1024 * 1024);
        const firstNl = cut.indexOf('\n');
        const trimmed = firstNl > 0 ? cut.slice(firstNl + 1) : cut;
        const tmp = `${this.file}.gc.tmp`;
        writeFileSync(tmp, trimmed, 'utf8');
        renameSync(tmp, this.file);
      }
    } catch {
      // 磁盘 GC 失败不影响本次 append
    }
  }

  record(input: FeedbackEventInput): FeedbackEvent {
    const e: FeedbackEvent = {
      ...input,
      id: input.id ?? `fb_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      at: input.at ?? this.now(),
      taskId: String(input.taskId ?? '').slice(0, 80),
    };
    if (!e.taskId) return e;
    this.events.push(e);
    if (this.events.length > this.maxInMemory) this.events.splice(0, this.events.length - this.maxInMemory);
    if (this.file) {
      try {
        mkdirSync(dirname(this.file), { recursive: true });
        appendFileSync(this.file, `${JSON.stringify(e)}\n`, 'utf8');
      } catch {
        // 单条写失败不阻断主业务
      }
      if (Math.random() < 0.01) this.persist();
    }
    return e;
  }

  list(opts: { signal?: FeedbackSignal | FeedbackSignal[]; taskId?: string; chainId?: string; botId?: string; limit?: number } = {}): FeedbackEvent[] {
    const signals = opts.signal ? (Array.isArray(opts.signal) ? new Set(opts.signal) : new Set([opts.signal])) : undefined;
    const limit = Math.max(1, Math.min(5_000, opts.limit ?? 200));
    const out: FeedbackEvent[] = [];
    for (let i = this.events.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.events[i]!;
      if (signals && !signals.has(e.signal)) continue;
      if (opts.taskId && e.taskId !== opts.taskId) continue;
      if (opts.chainId && e.chainId !== opts.chainId) continue;
      if (opts.botId && e.botId !== opts.botId) continue;
      out.push({ ...e });
    }
    return out;
  }

  summary(opts: { sinceMs?: number; limitBots?: number } = {}): { totals: Record<string, number>; byBot: BotFeedbackStats[]; windowMs: number | null } {
    const now = this.now();
    const cutoff = opts.sinceMs !== undefined ? now - opts.sinceMs : 0;
    const totals: Record<string, number> = {};
    const botMap = new Map<string, BotFeedbackStats>();
    for (const e of this.events) {
      if (e.at < cutoff) continue;
      totals[e.signal] = (totals[e.signal] ?? 0) + 1;
      const b = e.botId?.trim() || 'unassigned';
      let s = botMap.get(b);
      if (!s) {
        s = { botId: b, succeeded: 0, failed: 0, cancelled: 0, toolApproved: 0, toolRejected: 0, praised: 0, criticized: 0, steered: 0, reroutedFrom: 0, followups: 0, loopTrips: 0, tokens: 0, successRate: 0 };
        botMap.set(b, s);
      }
      if (e.tokens && Number.isFinite(e.tokens)) s.tokens += e.tokens;
      switch (e.signal) {
        case 'outcome_succeeded': s.succeeded += 1; break;
        case 'outcome_failed': s.failed += 1; break;
        case 'outcome_cancelled': s.cancelled += 1; break;
        case 'tool_approved': s.toolApproved += 1; break;
        case 'tool_rejected': s.toolRejected += 1; break;
        case 'task_praised': s.praised += 1; break;
        case 'task_criticized': s.criticized += 1; break;
        case 'task_steered': s.steered += 1; break;
        case 'task_rerouted': s.reroutedFrom += 1; break;
        case 'task_followup': s.followups += 1; break;
        case 'loop_guard_tripped': s.loopTrips += 1; break;
        default: break;
      }
    }
    const byBot = [...botMap.values()].map((s) => {
      const done = s.succeeded + s.failed;
      return { ...s, successRate: done > 0 ? Math.round((s.succeeded / done) * 1000) / 1000 : 0 };
    });
    byBot.sort((a, b) => b.succeeded + b.steered + b.followups - (a.succeeded + a.steered + a.followups));
    return { totals, byBot: byBot.slice(0, opts.limitBots ?? 20), windowMs: opts.sinceMs ?? null };
  }

  size(): number {
    return this.events.length;
  }

  clearForTest(): void {
    this.events.length = 0;
    if (this.file && existsSync(this.file)) writeFileSync(this.file, '', 'utf8');
  }
}
