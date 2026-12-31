/**
 * 任务实时流（思考过程 + 流式成稿）的唯一出口：SSE 推送为主，JSON 轮询兼容。
 *
 * 协议协商：客户端带 `Accept: text/event-stream`（或 `?stream=1`）→ SSE；否则返回一次全量快照 JSON
 * （旧客户端 / 第三方脚本 / 单测的轮询语义完全不变）。
 *
 * SSE 设计要点：
 * - 全量快照帧：每帧都是完整 LiveStreamSnapshot（active / phase / streamText / thinking / updatedAt），
 *   客户端直接整帧替换，无需增量拼接；丢帧安全（下一帧或状态巡检即对齐）。
 * - 写路径零阻塞：live.ts 的 push* 回调只打脏标记；推送在订阅端按合并窗口节流
 *   （agentia 逐 token 的 onThinking/onText 可达每 token 一次），避免「每个增量一帧」；
 *   窗口随快照体积自适应（60ms→240ms），长回答不重复高频传整篇快照。
 * - 背压：客户端读得慢（socket 缓冲堆积）时丢弃本次帧，不无限涨内存。
 * - 收口：任务进入终态/待审批（非运行中）时补发最后一帧（active=false）后关闭连接；
 *   状态巡检同时兜底「终态事件已到但 live.ts 无写事件」的情况。
 * - 长连接必须在 server.close() 之前结束：导出的 closeLiveStreams() 由热切换与优雅停机调用。
 */
import type { ServerResponse } from 'node:http';
import type { HttpServices } from '../services.js';
import { json, type RouteDef } from '../router.js';
import { liveStreamFor, peekLiveStream, subscribeLive, type LiveStreamSnapshot } from '../../tasks/live.js';
import { taskSpaceOfRecord } from '../../tasks/task-space.js';
import { taskViewOf } from '../../tasks/task-view.js';

/** 推送合并窗口：60ms 约等于 4 帧（120Hz）或 1 帧（60Hz），与客户端平滑排版匹配 */
const PUSH_COALESCE_MS = 60;
/** 单帧全量快照超过该字符数后按比例拉长合并窗口：短回答保持 60ms 手感，长回答避免每秒把整篇快照重复传 16 次 */
const COALESCE_GROW_CHARS = 12_000;
const COALESCE_MAX_MS = 240;
const STATUS_CHECK_MS = 1000;
const HEARTBEAT_MS = 15_000;
const MAX_STREAM_MS = 30 * 60_000;
const MAX_BUFFERED_BYTES = 512 * 1024;

/** 按当前快照大小决定推帧窗口：≤12K 字符 60ms；之后每多 12K 字符 +60ms，240ms 封顶 */
function coalesceMsForSnapshot(snap: LiveStreamSnapshot): number {
  let chars = snap.streamText.length;
  for (const c of snap.thinking) chars += c.text.length;
  if (chars <= COALESCE_GROW_CHARS) return PUSH_COALESCE_MS;
  const grown = PUSH_COALESCE_MS + ((chars - COALESCE_GROW_CHARS) / COALESCE_GROW_CHARS) * PUSH_COALESCE_MS;
  return Math.min(COALESCE_MAX_MS, Math.round(grown));
}

const openStreams = new Set<ServerResponse>();

/** 结束所有在途 SSE 连接（远程地址热切换 / 优雅停机前调用，否则 server.close 会等长连接） */
export function closeLiveStreams(): void {
  for (const res of [...openStreams]) {
    openStreams.delete(res);
    try {
      res.end();
    } catch {
      /* 连接已断 */
    }
  }
}

function isRunningStatus(status: unknown): boolean {
  return status === 'running' || status === 'queued';
}

export function createLiveStreamHandler(s: Pick<HttpServices, 'runner'>): RouteDef['handler'] {
  const { runner } = s;
  return async (req, res, ctx) => {
    const id = ctx.params.id ?? '';
    const cur = await runner.poll(id);
    if (!cur || taskSpaceOfRecord(taskViewOf(cur)) !== ctx.spaceId) return json(res, 404, { error: '任务不存在' });

    const runningNow = isRunningStatus(cur.status);
    const accept = String(req?.headers?.accept ?? '');
    const wantsSse = accept.includes('text/event-stream') || ctx.url?.searchParams?.get('stream') === '1';
    if (!wantsSse) {
      const snap = liveStreamFor(id);
      return json(res, 200, { ...snap, active: runningNow, phase: runningNow ? snap.phase : 'writing' });
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();
    (res.socket as { setNoDelay?: (on: boolean) => void } | null)?.setNoDelay?.(true);
    openStreams.add(res);

    let closed = false;
    let running = runningNow;
    let lastSent = '';
    let lastPushAt = 0;
    let pushTimer: ReturnType<typeof setTimeout> | null = null;
    let statusTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let maxAge: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;
    let checking = false;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
      if (pushTimer) clearTimeout(pushTimer);
      if (statusTimer) clearTimeout(statusTimer);
      if (heartbeat) clearInterval(heartbeat);
      if (maxAge) clearTimeout(maxAge);
      pushTimer = null;
      statusTimer = null;
      heartbeat = null;
      maxAge = null;
      openStreams.delete(res);
    };

    const send = (force = false): void => {
      if (closed || res.writableEnded) return;
      const snap = peekLiveStream(id);
      const payload: LiveStreamSnapshot = {
        ...snap,
        active: running,
        phase: running ? snap.phase : 'writing',
      };
      const frame = `data: ${JSON.stringify(payload)}\n\n`;
      if (frame === lastSent) return;
      // 客户端读得慢时跳过本帧：全量快照丢帧安全，下一次变更 / 状态巡检会补最新状态
      if (!force && res.writableLength > MAX_BUFFERED_BYTES) return;
      lastSent = frame;
      lastPushAt = Date.now();
      try {
        res.write(frame);
      } catch {
        cleanup();
      }
    };

    const close = (withFinalSnapshot: boolean): void => {
      if (closed) return;
      if (withFinalSnapshot) send(true);
      cleanup();
      try {
        res.end();
      } catch {
        /* 连接已断 */
      }
    };

    const schedule = (): void => {
      if (closed || pushTimer !== null) return;
      // 快照越大推得越稀：按当前内容量估算窗口，避免长文每秒重复序列化/传输整篇快照
      const windowMs = coalesceMsForSnapshot(peekLiveStream(id));
      const wait = Math.max(0, windowMs - (Date.now() - lastPushAt));
      pushTimer = setTimeout(() => {
        pushTimer = null;
        send();
      }, wait);
    };

    const checkStatus = async (): Promise<void> => {
      if (closed || checking) return;
      checking = true;
      try {
        const latest = await runner.poll(id);
        if (closed) return;
        if (!latest) {
          close(false);
          return;
        }
        if (!isRunningStatus(latest.status)) {
          running = false;
          close(true);
          return;
        }
        // 保底对齐：即使期间没有新事件（或某帧因背压被跳），也保证每秒至少送达一次最新全量状态
        send(true);
      } catch {
        /* 状态探测失败不杀流，下一轮再试 */
      } finally {
        checking = false;
        if (!closed) statusTimer = setTimeout(() => void checkStatus(), STATUS_CHECK_MS);
      }
    };

    res.on('close', cleanup);
    unsubscribe = subscribeLive(id, schedule);
    send();
    if (!running) {
      close(false);
      return;
    }
    heartbeat = setInterval(() => {
      if (closed || res.writableEnded) return;
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
    maxAge = setTimeout(() => close(false), MAX_STREAM_MS);
    maxAge.unref?.();
    statusTimer = setTimeout(() => void checkStatus(), STATUS_CHECK_MS);
  };
}
