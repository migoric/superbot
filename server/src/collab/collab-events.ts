/**
 * 协作变更事件总线（进程内，内存态）：
 * - 单调递增 seq + 1000 条环形缓冲；
 * - 支持长轮询（timeout 默认 15s，上限 25s），新事件立即唤醒所有等待者；
 * - 客户端漏连太久导致 seq 落后环形缓冲时返回 full:true，让客户端走一次全量 refresh 对齐。
 */

export type CollabEventType = 'board' | 'task' | 'collab' | 'member' | 'meta';

export interface CollabEvent {
  seq: number;
  type: CollabEventType;
  taskId?: string;
  spaceId?: string;
  at: number;
}

export interface CollabEventBatch {
  seq: number;
  events: CollabEvent[];
  full: boolean;
}

const RING_CAP = 1000;

let seq = 0;
let ring: CollabEvent[] = [];

interface Waiter {
  since: number;
  spaceId?: string;
  resolve: (batch: CollabEventBatch) => void;
  timer: NodeJS.Timeout;
}

const waiters = new Set<Waiter>();

export function currentCollabSeq(): number {
  return seq;
}

/** 空间过滤：不带 spaceId 的全局事件（成员/空间名单变更等）所有空间都收；带 spaceId 的事件只唤醒同空间客户端 */
function eventMatchesSpace(e: CollabEvent, spaceId?: string): boolean {
  if (!spaceId || !e.spaceId) return true;
  return e.spaceId === spaceId || e.type === 'member';
}

function collect(since: number, spaceId?: string): CollabEventBatch {
  if (ring.length > 0 && since < ring[0].seq - 1) {
    return { seq, events: [], full: true };
  }
  if (ring.length === 0 && since < seq) {
    return { seq, events: [], full: true };
  }
  return { seq, events: ring.filter((e) => e.seq > since && eventMatchesSpace(e, spaceId)), full: false };
}

function settle(w: Waiter, batch: CollabEventBatch): void {
  if (!waiters.has(w)) return;
  waiters.delete(w);
  clearTimeout(w.timer);
  w.resolve(batch);
}

export function publishCollabEvent(type: CollabEventType, taskId?: string, spaceId?: string): void {
  seq += 1;
  ring.push({ seq, type, ...(taskId ? { taskId } : {}), ...(spaceId ? { spaceId } : {}), at: Date.now() });
  if (ring.length > RING_CAP) ring = ring.slice(ring.length - RING_CAP);
  if (waiters.size === 0) return;
  for (const w of Array.from(waiters)) {
    if (w.since >= seq) continue;
    const batch = collect(w.since, w.spaceId);
    // 其它空间的事件不再把本空间的长轮询全部叫醒做全量 /board 拉取
    if (batch.events.length > 0 || batch.full) settle(w, batch);
  }
}

/**
 * since 缺省/非法时立即返回当前游标（客户端首轮对齐基线，不回放历史事件）。
 */
export function waitCollabEvents(sinceRaw: unknown, timeoutMsRaw?: unknown, opts?: { spaceId?: string }): Promise<CollabEventBatch> {
  const spaceId = opts?.spaceId;
  if (sinceRaw === undefined || sinceRaw === null || sinceRaw === '') {
    return Promise.resolve({ seq, events: [], full: false });
  }
  const since = Number(sinceRaw);
  if (!Number.isInteger(since) || since < 0) {
    return Promise.resolve({ seq, events: [], full: true });
  }
  const now = collect(since, spaceId);
  if (now.events.length > 0 || now.full) return Promise.resolve(now);

  const parsedTimeout = Number(timeoutMsRaw);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.min(25_000, Math.max(500, Math.floor(parsedTimeout)))
    : 15_000;

  return new Promise<CollabEventBatch>((resolve) => {
    const w: Waiter = {
      since,
      ...(spaceId ? { spaceId } : {}),
      resolve,
      timer: setTimeout(() => settle(w, { seq, events: [], full: false }), timeoutMs),
    };
    w.timer.unref?.();
    waiters.add(w);
  });
}

/** 服务关闭或测试清理时唤醒所有等待者，避免悬挂 Promise */
export function flushCollabEventWaiters(): void {
  for (const w of Array.from(waiters)) settle(w, { seq, events: [], full: false });
}
