/**
 * Telegram Bot 原生流式草稿跟踪器：
 * - 优先用 sendMessageDraft（空 text 触发官方 Thinking 占位 + can_stop 停止按钮）原地刷新预览；
 * - 服务端不支持 sendMessageDraft 时自动降级为普通占位消息 + editMessageText 节流刷新；
 * - 任务终态统一走 sendMarkdown 发正式 HTML 结果，自动关闭草稿且只推一次；
 * - 任务执行期间每 3.5s 续期 sendChatAction('typing')，保持聊天顶部「正在输入…」。
 */
import { randomBytes } from 'node:crypto';
import type { TaskRecord } from '@migor/agentia';
import { liveStreamFor, type LiveStreamSnapshot } from '../../tasks/live.js';
import { runtime } from '../../runtime/index.js';
import { titleOfRecord } from '../../bots/hive.js';
import type { TelegramBotTransport } from './bot-transport.js';
import { streamPreviewFor } from './format.js';
import { taskViewOf } from '../../tasks/task-view.js';

interface BotTaskStreamTrack {
  chatId: string;
  notified: boolean;
  draftId?: number;
  streamMode?: 'native' | 'edit';
  editMessageId?: number;
  lastSentStream?: string;
  lastEditAt?: number;
  finalizing?: boolean;
}

export interface BotStreamContext {
  getTransport(): TelegramBotTransport | null;
  isBotMode(): boolean;
  sendMarkdown(chatId: string, text: string): Promise<unknown>;
  cancelTask?(taskId: string): Promise<void>;
  pollTask(taskId: string): Promise<TaskRecord | undefined>;
  streamingEnabled(): boolean;
}

export class BotStreamTracker {
  private readonly tracks = new Map<string, BotTaskStreamTrack>();
  private readonly draftToTask = new Map<string, string>();
  private readonly lastTypingSent = new Map<string, number>();
  private streamTimer: ReturnType<typeof setInterval> | null = null;
  private streamFlushRunning = false;

  public streamReader: (taskId: string) => LiveStreamSnapshot = liveStreamFor;
  public streamMinIntervalMs = 450;
  public streamEditMinIntervalMs = 900;

  constructor(private readonly ctx: BotStreamContext) {}

  /** 为刚派出的任务启动流式跟踪；返回 true 表示流式占位已生效（调用方无需再发「已收到」回执） */
  async trackTask(taskId: string, chatId: string): Promise<boolean> {
    const t = this.ctx.getTransport();
    const track: BotTaskStreamTrack = { chatId, notified: false };
    this.lastTypingSent.set(chatId, Date.now());
    void t?.sendChatAction(chatId, 'typing').catch(() => undefined);

    if (!t) return false;
    let streamingStarted = false;
    track.draftId = (randomBytes(4).readUInt32BE(0) & 0x7fffffff) || 1;
    track.streamMode = 'native';
    track.lastSentStream = '__init__';
    track.lastEditAt = 0;
    try {
      await t.sendMessageDraft(chatId, track.draftId, '', { canStop: true });
      track.lastSentStream = '';
      track.lastEditAt = Date.now();
      streamingStarted = true;
    } catch {
      track.streamMode = 'edit';
      try {
        track.editMessageId = await t.sendMessage(chatId, '⏳ 正在思考…', { html: false });
        track.lastSentStream = '⏳ 正在思考…';
        track.lastEditAt = Date.now();
        streamingStarted = Boolean(track.editMessageId);
      } catch {
        track.streamMode = undefined;
        track.draftId = undefined;
      }
    }

    this.tracks.set(taskId, track);
    if (this.tracks.size > 500) {
      const first = this.tracks.keys().next().value;
      if (first !== undefined) this.tracks.delete(first);
    }
    if (!streamingStarted) return false;
    if (track.draftId !== undefined && track.streamMode === 'native') {
      this.draftToTask.set(`${chatId}:${track.draftId}`, taskId);
    }
    this.ensureTimer();
    void this.flush().catch(() => undefined);
    return true;
  }

  ensureTimer(): void {
    if (this.streamTimer) return;
    this.streamTimer = setInterval(() => {
      void this.flush().catch(() => undefined);
    }, 500);
    this.streamTimer.unref?.();
  }

  stopTimer(): void {
    if (this.streamTimer) {
      clearInterval(this.streamTimer);
      this.streamTimer = null;
    }
  }

  resumeTimerIfNeeded(): void {
    if ([...this.tracks.values()].some((t) => !t.notified)) this.ensureTimer();
  }

  async handleGenerationStopped(e: { chatId: string; draftId: number }): Promise<void> {
    const taskId = this.draftToTask.get(`${e.chatId}:${e.draftId}`);
    if (!taskId || !this.ctx.cancelTask) return;
    await this.ctx.cancelTask(taskId);
    runtime().audit.append({
      traceId: taskId,
      actor: 'human',
      action: '在 Telegram 点击流式草稿的停止按钮取消任务',
      decision: 'deny',
      detail: { channel: 'telegram-bot' },
    });
  }

  async flush(): Promise<void> {
    const t = this.ctx.getTransport();
    if (!t || !this.ctx.isBotMode() || this.streamFlushRunning) return;
    this.streamFlushRunning = true;
    try {
      const now = Date.now();
      let hasPending = false;
      const activeTypingChats = new Set<string>();
      for (const [taskId, info] of this.tracks) {
        if (info.notified) continue;
        hasPending = true;
        if (info.finalizing) continue;

        let r: TaskRecord | undefined;
        try { r = await this.ctx.pollTask(taskId); } catch { continue; }
        if (!r) continue;
        const status = String(r.status ?? '');
        if (status === 'succeeded' || status === 'failed' || status === 'cancelled') {
          await this.deliverFinal(taskId, info, status, r);
          continue;
        }

        if (status !== 'suspended') {
          activeTypingChats.add(info.chatId);
          if (now - (this.lastTypingSent.get(info.chatId) ?? 0) >= 3_500) {
            this.lastTypingSent.set(info.chatId, now);
            void t.sendChatAction(info.chatId, 'typing').catch(() => undefined);
          }
        }

        if (!this.ctx.streamingEnabled()) continue;
        const snap = this.streamReader(taskId);
        if (info.streamMode === 'native' && info.draftId !== undefined) {
          await this.pushNativeDraft(t, info, snap, now);
        } else if (info.streamMode === 'edit' && info.editMessageId !== undefined) {
          await this.pushEditFallback(t, info, snap, now);
        }
      }
      for (const chatId of [...this.lastTypingSent.keys()]) {
        if (!activeTypingChats.has(chatId)) this.lastTypingSent.delete(chatId);
      }
      if (!hasPending) this.stopTimer();
    } finally {
      this.streamFlushRunning = false;
    }
  }

  private async deliverFinal(taskId: string, info: BotTaskStreamTrack, status: string, r: TaskRecord): Promise<void> {
    info.finalizing = true;
    try {
      const result = (r.result ?? {}) as { finalText?: unknown; error?: unknown };
      const bodyText = String(result.finalText ?? result.error ?? '').trim();
      const label = status === 'succeeded' ? '✅ 任务完成' : status === 'cancelled' ? '⏹ 任务已取消' : '⚠️ 任务失败';
      const content = bodyText || '（无正文摘要，请打开 SuperBot 查看详情）';
      const title = titleOfRecord(taskViewOf(r)).slice(0, 50);
      await this.ctx.sendMarkdown(info.chatId, `${label} · ${title}\n\n${content}`);
      info.notified = true;
      if (info.draftId !== undefined) this.draftToTask.delete(`${info.chatId}:${info.draftId}`);
    } catch {
      // 网络抖动时下一轮重试终态投递
    } finally {
      info.finalizing = false;
    }
  }

  private async pushNativeDraft(t: TelegramBotTransport, info: BotTaskStreamTrack, snap: LiveStreamSnapshot, now: number): Promise<void> {
    if (now - (info.lastEditAt ?? 0) < this.streamMinIntervalMs) return;
    const preview = streamPreviewFor(snap.phase, snap.streamText, { forNativeDraft: true, maxChars: 3_600 });
    if (preview === info.lastSentStream) return;
    info.lastSentStream = preview;
    info.lastEditAt = now;
    try {
      await t.sendMessageDraft(info.chatId, info.draftId!, preview, { canStop: true });
    } catch {
      info.streamMode = 'edit';
      this.draftToTask.delete(`${info.chatId}:${info.draftId}`);
      try {
        info.editMessageId = await t.sendMessage(info.chatId, preview || '⏳ 正在思考…', { html: false });
        info.lastSentStream = preview || '⏳ 正在思考…';
      } catch {
        info.streamMode = undefined;
        info.draftId = undefined;
        await this.ctx.sendMarkdown(info.chatId, '⏳ 流式预览通道异常，任务仍在后台继续跑，跑完会把结果发给你。');
      }
    }
  }

  private async pushEditFallback(t: TelegramBotTransport, info: BotTaskStreamTrack, snap: LiveStreamSnapshot, now: number): Promise<void> {
    if (now - (info.lastEditAt ?? 0) < Math.max(this.streamMinIntervalMs, this.streamEditMinIntervalMs)) return;
    const preview = streamPreviewFor(snap.phase, snap.streamText, { maxChars: 3_500 });
    if (preview === info.lastSentStream) return;
    info.lastSentStream = preview;
    info.lastEditAt = now;
    try {
      await t.editMessageText(info.chatId, info.editMessageId!, preview, { html: false });
    } catch { /* 限流时下一轮再试 */ }
  }
}
