/**
 * 客户端服务端同步循环的唯一归属（原散落在 App.tsx 内联 effect 与 collab.ts）：
 * 1. 看板自适应轮询：有任务在跑 / 圆桌在交锋时 1.5s 一次，空闲 5s 一次；同时用 1s 秒表推进进行中任务的耗时显示；
 * 2. 协作事件长轮询：其他成员改动任务/审批/备注后秒级唤醒刷新，长连接空返回时退避防空转。
 *
 * 代次语义由 ./sync-core 管理：循环本身不持有 epoch，切换空间后旧代次响应在 refresh() 内被丢弃。
 */
import { lifecycle, wakeCount } from "nsh";
import { ensureApiBaseHydrated, getActiveSpaceId, pollCollabEvents } from "../core/api/client";
import { counts, refresh, tasks, tick } from "./board/board-store";
import { refreshCollabState } from "./collab";

export const BUSY_POLL_MS = 1500;
export const IDLE_POLL_MS = 5000;
const COLLAB_IDLE_FLOOR_MS = 1200;
const COLLAB_ERROR_BACKOFF_MS = 3000;

function hasActiveWork(): boolean {
  return (
    counts().running > 0 ||
    tasks().some((t) => t.state === "running" || t.state === "queued" || t.deliberation?.status === "running")
  );
}

/**
 * 看板自适应轮询 + 秒表：返回停止函数供 effect cleanup 调用。
 * 进入后台暂停（不空转 1.5s/5s 定时器与 1s 秒表，后台仍由协作长轮询事件驱动刷新）；
 * 回前台或系统唤醒时在 effect 里重跑本函数（读取 lifecycle/wakeCount 建立依赖）立刻 refresh 再续节奏。
 */
export function startBoardSyncLoop(): () => void {
  const background = lifecycle() === "background";
  void wakeCount();
  if (background) return () => undefined;
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const loop = async (): Promise<void> => {
    await ensureApiBaseHydrated();
    await refresh();
    if (!alive) return;
    timer = setTimeout(() => {
      void loop();
    }, hasActiveWork() ? BUSY_POLL_MS : IDLE_POLL_MS);
  };
  void loop();
  // 仅在有进行中的任务时推进秒表，空闲时不唤醒任何订阅者
  const clock = setInterval(() => {
    if (tasks().some((t) => t.finishedAt == null && (t.state === "running" || t.state === "queued" || t.state === "needs_approval"))) {
      tick.update((n) => n + 1);
    }
  }, 1000);
  return () => {
    alive = false;
    if (timer) clearTimeout(timer);
    clearInterval(clock);
  };
}

/** 协作事件长轮询循环：变更秒级唤醒刷新看板，空闲超时与异常时退避防空转；返回停止函数供 cleanup 调用。 */
export function startCollabEventLoop(): () => void {
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const abort = new AbortController();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        timer = null;
        resolve();
      }, ms);
      timer = t;
    });
  const loop = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    let since: number | undefined = undefined;
    while (alive) {
      const spaceAtStart = getActiveSpaceId();
      const t0 = Date.now();
      try {
        const batch = await pollCollabEvents(since, 15000, abort.signal);
        if (!alive) break;
        since = batch.seq;
        if (batch.full || batch.events.length > 0) {
          if (getActiveSpaceId() === spaceAtStart) {
            await refresh();
            if (alive) await refreshCollabState();
          } else {
            since = undefined;
          }
        }
        const elapsed = Date.now() - t0;
        // 服务端若立即返回空结果（例如代理不支持长连接），至少间隔 1.2s 再拉，避免忙轮询
        if (batch.events.length === 0 && elapsed < COLLAB_IDLE_FLOOR_MS) await sleep(COLLAB_IDLE_FLOOR_MS - elapsed);
      } catch {
        if (!alive) break;
        await sleep(COLLAB_ERROR_BACKOFF_MS);
      }
    }
  };
  void loop();
  return () => {
    alive = false;
    abort.abort();
    if (timer) clearTimeout(timer);
  };
}
