/**
 * 资源级串行调度 + 零模型门禁（借鉴 MiniMax Bunny 的会话锁 / 零模型门禁思路，落到 SuperBot 的资源模型上）。
 *
 * 原则：同资源串行、跨资源并行，且**挂起等审批时不占锁**。
 * - `code_agent` 按归一化后的项目目录 `code:<cwd>` 串行，避免两个任务同时改同一仓库互相覆盖；
 * - `screen_*` 按物理桌面 `mac-desktop` 串行，避免两个任务同时抢前台窗口、鼠标焦点与屏幕状态；
 * - 纯文本专员 / 只读研究工具不加锁，照常并行。
 *
 * 锁挂在 `CapabilityMiddleware` 上：agentia 的审批闸在回合级先于工具中间件执行，
 * 所以未批准的工具根本不会进入本中间件；批准后才拿锁、执行完立刻放锁，绝不跨审批挂起持锁。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { CapabilityMiddleware } from '@migor/agentia';
import type { AuditLog } from './audit.js';

import { normalizeCwd } from '../lib/path-utils.js';
export { normalizeCwd };

/** 工具 → 需要互斥占用的资源键（空数组 = 不占资源锁） */
export function resourceKeysForTool(toolName: string, input: unknown): string[] {
  if (toolName === 'code_agent') {
    const raw =
      input && typeof input === 'object' && typeof (input as Record<string, unknown>).cwd === 'string'
        ? String((input as Record<string, unknown>).cwd)
        : '';
    return [`code:${raw.trim() ? normalizeCwd(raw) : 'default'}`];
  }
  if (toolName === 'bash') {
    const cwd =
      input && typeof input === 'object' && typeof (input as Record<string, unknown>).cwd === 'string'
        ? String((input as Record<string, unknown>).cwd).trim()
        : '';
    // 指定 cwd 的 bash 与同目录 code_agent 互斥；未指定 cwd 的 bash 在默认队列互斥，避免并发写冲突
    return cwd ? [`code:${normalizeCwd(cwd)}`] : ['bash:default'];
  }
  if (toolName === 'screen_snapshot' || toolName === 'screen_click' || toolName === 'screen_set_text') {
    return ['mac-desktop'];
  }
  return [];
}

interface Waiter {
  enqueuedAt: number;
  label: string;
  settled: boolean;
  grant: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface KeyState {
  holder: string | null;
  since: number;
  queue: Waiter[];
}

export interface ResourceLockSnapshot {
  active: Array<{ key: string; holder: string; heldMs: number }>;
  waiting: Array<{ key: string; label: string; waitedMs: number }>;
}

export class ResourceLockManager {
  private readonly keys = new Map<string, KeyState>();
  private readonly now: () => number;
  private readonly defaultTimeoutMs: number;

  constructor(opts: { now?: () => number; timeoutMs?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.defaultTimeoutMs = opts.timeoutMs ?? 8 * 60_000;
  }

  /** 获取一组资源锁（按字典序逐个获取防死锁）；成功返回一次性 release 函数 */
  async acquire(
    rawKeys: string[],
    opts: { timeoutMs?: number; signal?: AbortSignal; label?: string } = {},
  ): Promise<() => void> {
    const keys = [...new Set(rawKeys)].sort();
    if (keys.length === 0) return () => undefined;
    if (opts.signal?.aborted) throw new Error('任务已取消，未获取资源锁');

    const releases: Array<() => void> = [];
    const releaseAll = (): void => {
      for (const r of releases.splice(0).reverse()) {
        try {
          r();
        } catch {
          /* 忽略重复释放 */
        }
      }
    };
    try {
      for (const key of keys) {
        releases.push(await this.acquireOne(key, opts));
      }
      let released = false;
      return () => {
        if (!released) {
          released = true;
          releaseAll();
        }
      };
    } catch (e) {
      releaseAll();
      throw e;
    }
  }

  private acquireOne(key: string, opts: { timeoutMs?: number; signal?: AbortSignal; label?: string }): Promise<() => void> {
    let st = this.keys.get(key);
    if (!st) {
      st = { holder: null, since: 0, queue: [] };
      this.keys.set(key, st);
    }
    const state = st;
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<() => void>((resolvePromise, rejectPromise) => {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;

      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort);
      };

      const removeFromQueue = (): void => {
        const idx = state.queue.indexOf(w);
        if (idx >= 0) state.queue.splice(idx, 1);
      };

      const pump = (): void => {
        if (state.holder !== null) return;
        while (state.queue.length > 0) {
          const next = state.queue.shift()!;
          if (!next.settled) {
            next.grant();
            return;
          }
        }
        if (!state.holder && state.queue.length === 0) this.keys.delete(key);
      };

      const w: Waiter = {
        enqueuedAt: this.now(),
        label: opts.label ?? key,
        settled: false,
        cleanup,
        reject: rejectPromise,
        grant: () => {
          w.settled = true;
          cleanup();
          state.holder = w.label;
          state.since = this.now();
          let done = false;
          resolvePromise(() => {
            if (done) return;
            done = true;
            state.holder = null;
            pump();
          });
        },
      };

      timer = setTimeout(() => {
        if (w.settled) return;
        w.settled = true;
        cleanup();
        removeFromQueue();
        if (state.holder === null) pump();
        rejectPromise(new Error(`等待资源「${key}」超过 ${Math.round(timeoutMs / 1000)} 秒仍未空闲，已放弃排队（可在当前任务结束后重试）`));
      }, timeoutMs);

      if (opts.signal) {
        onAbort = (): void => {
          if (w.settled) return;
          w.settled = true;
          cleanup();
          removeFromQueue();
          if (state.holder === null) pump();
          rejectPromise(new Error(`等待资源「${key}」时任务被取消`));
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      state.queue.push(w);
      pump();
    });
  }

  snapshot(): ResourceLockSnapshot {
    const now = this.now();
    const active: ResourceLockSnapshot['active'] = [];
    const waiting: ResourceLockSnapshot['waiting'] = [];
    for (const [key, st] of this.keys) {
      if (st.holder !== null) active.push({ key, holder: st.holder, heldMs: now - st.since });
      for (const w of st.queue) if (!w.settled) waiting.push({ key, label: w.label, waitedMs: now - w.enqueuedAt });
    }
    return { active, waiting };
  }
}

/**
 * 把 ResourceLockManager 包成 agentia 能力中间件。
 * 等待超过 1 秒才写审计（正常秒级互斥不刷屏），锁内执行结果原样透传，抛错照常冒泡。
 */
export function resourceLockMiddleware(
  mgr: ResourceLockManager,
  opts: { audit?: AuditLog; timeoutMs?: number } = {},
): CapabilityMiddleware {
  return async (call, next) => {
    const keys = resourceKeysForTool(call.capability.name, call.input);
    if (keys.length === 0) return next();
    const ctxSignal = (call.ctx as unknown as { signal?: AbortSignal } | undefined)?.signal;
    const start = Date.now();
    const release = await mgr.acquire(keys, {
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(ctxSignal ? { signal: ctxSignal } : {}),
      label: call.capability.name,
    });
    const waitedMs = Date.now() - start;
    if (opts.audit && waitedMs >= 1000) {
      try {
        opts.audit.append({
          traceId: call.capability.name,
          actor: 'system',
          action: `资源锁调度：${keys.join('、')}`,
          decision: 'allow',
          detail: { reason: '同资源任务已排队串行执行，避免互相覆盖或抢占桌面', resourceKeys: keys, waitedMs },
        });
      } catch {
        /* 审计异常不影响工具执行 */
      }
    }
    try {
      return await next();
    } finally {
      release();
    }
  };
}

/** 进程级共享锁管理器：Router 重建（新建助手后）仍共用同一把锁 */
export const sharedResourceLocks = new ResourceLockManager();

/** 模型通道熔断器：401/403/429 这类短期重试也治不好的通道故障，冷却期内零模型跳过，直接走备用模型 */
export class ModelCircuitBreaker {
  private readonly state = new Map<string, { failures: number; cooldownUntil: number; lastError: string }>();
  private readonly now: () => number;
  private readonly quotaCooldownMs: number;
  private readonly rateCooldownMs: number;
  private readonly filePath?: string;

  constructor(opts: { now?: () => number; quotaCooldownMs?: number; rateCooldownMs?: number; filePath?: string } = {}) {
    this.now = opts.now ?? Date.now;
    this.quotaCooldownMs = opts.quotaCooldownMs ?? 5 * 60_000;
    this.rateCooldownMs = opts.rateCooldownMs ?? 60_000;
    if (opts.filePath && opts.filePath !== ':memory:') {
      this.filePath = opts.filePath;
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    try {
      if (!this.filePath || !existsSync(this.filePath)) return;
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Record<string, unknown>;
      for (const [model, val] of Object.entries(raw)) {
        const v = val as { failures?: unknown; cooldownUntil?: unknown; lastError?: unknown };
        if (typeof v?.cooldownUntil === 'number' && v.cooldownUntil > this.now()) {
          this.state.set(model, { failures: Number(v.failures ?? 1) || 1, cooldownUntil: v.cooldownUntil, lastError: String(v.lastError ?? '') });
        }
      }
    } catch {
      // 损坏文件忽略，熔断状态允许重建
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const obj: Record<string, { failures: number; cooldownUntil: number; lastError: string }> = {};
      for (const [k, v] of this.state) if (v.cooldownUntil > this.now()) obj[k] = v;
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch {
      // 持久化失败不影响内存熔断
    }
  }

  /** 当前正处于冷却期的模型集合（供内层 per-turn fallback 过滤使用） */
  coolingModelSet(): Set<string> {
    const now = this.now();
    const out = new Set<string>();
    for (const [m, st] of this.state) if (st.cooldownUntil > now) out.add(m);
    return out;
  }

  recordSuccess(model: string): void {
    if (this.state.delete(model)) this.persist();
  }

  /** 返回本次触发的冷却毫秒数（0 = 仅记一次失败计数、暂未熔断）；冷却解除超过 10 分钟前的旧失败不累计 */
  recordFailure(model: string, detail: string): number {
    const now = this.now();
    const prev = this.state.get(model);
    const stale = prev && prev.cooldownUntil <= now && now - prev.cooldownUntil > 10 * 60_000;
    const cur = !prev || stale ? { failures: 0, cooldownUntil: 0, lastError: '' } : { ...prev };
    cur.failures += 1;
    cur.lastError = detail.slice(0, 200);
    let cooldownMs = 0;
    if (/401|403|Request not allowed|authentication|permission/i.test(detail)) {
      cooldownMs = this.quotaCooldownMs;
    } else if (/429|rate_limit|overloaded/i.test(detail)) {
      cooldownMs = this.rateCooldownMs;
    } else if (cur.failures >= 2) {
      cooldownMs = this.rateCooldownMs;
    }
    if (cooldownMs > 0) cur.cooldownUntil = Math.max(cur.cooldownUntil, now + cooldownMs);
    this.state.set(model, cur);
    this.persist();
    return cooldownMs;
  }

  /** 过滤处于冷却期的模型；若全部冷却，保底返回最快到期的那个做探针（绝不返回空候选把任务饿死） */
  filterCandidates(models: string[]): { usable: string[]; skipped: Array<{ model: string; remainingMs: number }> } {
    const now = this.now();
    const usable: string[] = [];
    const skipped: Array<{ model: string; remainingMs: number }> = [];
    for (const m of models) {
      const st = this.state.get(m);
      if (st && st.cooldownUntil > now) skipped.push({ model: m, remainingMs: st.cooldownUntil - now });
      else usable.push(m);
    }
    if (usable.length === 0 && skipped.length > 0) {
      const sorted = [...skipped].sort((a, b) => a.remainingMs - b.remainingMs);
      const rescue = sorted[0]!.model;
      skipped.splice(0, skipped.length, ...sorted.slice(1));
      usable.push(rescue);
    }
    return { usable, skipped };
  }

  snapshot(): Array<{ model: string; coolingDown: boolean; remainingMs: number; failures: number; lastError: string }> {
    const now = this.now();
    return [...this.state.entries()].map(([model, st]) => ({
      model,
      coolingDown: st.cooldownUntil > now,
      remainingMs: Math.max(0, st.cooldownUntil - now),
      failures: st.failures,
      lastError: st.lastError,
    }));
  }
}

/** 零模型合批门禁：同一 coalesceKey 已有 queued/running/suspended（挂起待批也算在途，防审批风暴重派）任务时不重复起模型轮次 */
export function findCoalescibleRecord(
  records: Array<Record<string, unknown>>,
  opts: { coalesceKey: string; spaceId: string; defaultSpaceId: string },
): Record<string, unknown> | undefined {
  const candidates = records
    .filter((r) => r.status === 'queued' || r.status === 'running' || r.status === 'suspended')
    // 优先复用正在推进的 running/queued，其次才是等审批的 suspended
    .sort((a, b) => {
      const rank = (s: unknown): number => (s === 'running' ? 0 : s === 'queued' ? 1 : 2);
      const dr = rank(a.status) - rank(b.status);
      return dr !== 0 ? dr : Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0);
    });
  for (const r of candidates) {
    const bb = (r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard;
    if (!bb) continue;
    const recSpace = String(bb.spaceId ?? opts.defaultSpaceId);
    if (recSpace !== opts.spaceId) continue;
    if (bb.coalesceKey === opts.coalesceKey) return r;
  }
  return undefined;
}
