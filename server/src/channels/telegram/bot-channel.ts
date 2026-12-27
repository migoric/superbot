/**
 * Telegram Bot Token 双向通道（标准 Bot API 长轮询，HTTPS 免公网回调）：
 * - 配置简单：填入 @BotFather 创建的 Bot Token 即可，无需个人账号 session/2FA；
 * - 安全边界：仅响应私聊；陌生人需发送 `/bind <6位口令>` 完成绑定后进入 userId 白名单；
 *   群聊一律静默忽略；按钮回调同样校验 fromId 是否在白名单，非白名单只回 toast 不执行审批；
 * - 交互：内联按钮「批准执行 / 拒绝本次操作」点击后原地 editMessageText 刷新并 answerCallbackQuery；
 *   任务终态把结果推回该私聊一次；Markdown 转 HTML（转义 &<>），解析失败由传输层自动降级纯文本。
 */
import type { TaskRecord } from '@migor/agentia';
import { titleOfRecord } from '../../bots/hive.js';
import { runtime } from '../../runtime/index.js';
import { genBindCode } from '../shared/bind-code.js';
import { BoundedIdSet } from '../shared/dedupe.js';
import { ApprovalTokenStore } from '../shared/approval-token.js';
import { approveTaskByRef, buildChannelStatusText, resolveTaskRef } from '../shared/task-commands.js';
import { detectMacSystemSocksProxy } from './proxy.js';
import { applyBotConfigPatch, resolveBotProxyString, loadTelegramBotConfig, persistTelegramBotConfig, resetTelegramBotConfigMemoryForTest, buildBotView, type TelegramBotConfig, type TelegramBotViewDto, type BotConnState, type TelegramBotBridgeDeps } from './bot-config.js';
import { BotStreamTracker } from './bot-stream.js';
import { pushBotApprovalCards } from './bot-approval.js';
import { createUnavailableBridgeDeps } from '../shared/types.js';
import { getTelegramMode, setTelegramMode, type TelegramMode } from './mode.js';
import { chunkTelegramBotMessages, escHtml } from './format.js';
import {
  createTelegramBotTransport,
  type TelegramBotCallbackQuery,
  type TelegramBotIncomingMessage,
  type TelegramBotTransport,
} from './bot-transport.js';




export type TelegramBotTransportFactory = (cfg: { botToken: string; proxyUrl: string }) => TelegramBotTransport;

// ---------------------------------------------------------------- Channel

export { markdownToTelegramBotHtml, chunkTelegramBotMessages } from './format.js';
export type { BotConnState, TelegramBotConfig, TelegramBotViewDto, TelegramBotBridgeDeps } from './bot-config.js';
export { loadTelegramBotConfig } from './bot-config.js';

export class TelegramBotChannel {
  private cfg: TelegramBotConfig = loadTelegramBotConfig();
  private transport: TelegramBotTransport | null = null;
  private transportGen = 0;
  private state: BotConnState = 'disabled';
  private stateDetail = '';
  private botUsername = '';
  private proxyNotice = '';
  private proxyNoticeSeq = 0;

  private readonly seenUpdates = new BoundedIdSet(2_000);
  private readonly unauthNoticeAt = new Map<string, number>();
  private readonly approvalDigest = new Map<string, string>();
  private readonly approvalTokens = new ApprovalTokenStore();
  private readonly botTasks = new Map<string, { chatId: string; notified: boolean }>();
  private readonly streamTracker: BotStreamTracker;
  private readonly userChats = new Map<string, string>();

  private transportFactory: TelegramBotTransportFactory | null = null;
  private baseUrlForTest: string | undefined;

  constructor(private readonly deps: TelegramBotBridgeDeps) {
    this.streamTracker = new BotStreamTracker({
      getTransport: () => this.transport,
      isBotMode: () => getTelegramMode() === 'bot',
      sendMarkdown: (chatId, text) => this.sendMarkdown(chatId, text),
      cancelTask: (id) => this.deps.cancelTask?.(id) ?? Promise.resolve(),
      pollTask: (id) => this.deps.pollTask(id),
      streamingEnabled: () => this.cfg.streamingEnabled,
    });
    // 启动时补齐已持久化绑定用户的私聊 chatId（默认与 userId 一致，收到消息后刷新为精确 chatId）
    for (const uid of this.cfg.allowedUserIds) this.userChats.set(uid, uid);
    void this.refreshProxyNotice();
    if (this.cfg.botToken) {
      this.stateDetail = getTelegramMode() === 'bot' ? (this.cfg.enabled ? '待连接' : '未启用') : '当前使用个人账号模式';
    } else {
      this.stateDetail = '未配置 Bot Token';
    }
  }


  public get streamReader() { return this.streamTracker.streamReader; }
  public set streamReader(v: typeof this.streamTracker.streamReader) { this.streamTracker.streamReader = v; }
  public get streamMinIntervalMs() { return this.streamTracker.streamMinIntervalMs; }
  public set streamMinIntervalMs(v: number) { this.streamTracker.streamMinIntervalMs = v; }
  public get streamEditMinIntervalMs() { return this.streamTracker.streamEditMinIntervalMs; }
  public set streamEditMinIntervalMs(v: number) { this.streamTracker.streamEditMinIntervalMs = v; }

  setTransportFactory(f: TelegramBotTransportFactory | null): void {
    this.transportFactory = f;
  }

  /** 测试专用：指定假 Telegram Bot API 的本地 HTTP 服务地址 */
  setBaseUrlForTest(baseUrl: string | undefined): void {
    this.baseUrlForTest = baseUrl;
  }

  async refreshProxyNotice(): Promise<void> {
    const seq = ++this.proxyNoticeSeq;
    if (this.cfg.proxyUrl.trim()) {
      this.proxyNotice = '';
      return;
    }
    const det = await detectMacSystemSocksProxy();
    if (seq !== this.proxyNoticeSeq || this.cfg.proxyUrl.trim()) return;
    this.proxyNotice = det.proxy ? '' : det.note;
  }

  private async effectiveProxyUrl(): Promise<string> {
    const raw = this.cfg.proxyUrl.trim();
    if (raw) return resolveBotProxyString(raw, undefined);
    const det = await detectMacSystemSocksProxy();
    this.proxyNotice = det.proxy ? '' : det.note;
    if (!det.proxy) return '';
    return `socks5://${det.proxy.ip}:${det.proxy.port}`;
  }

  view(): TelegramBotViewDto {
    return buildBotView({ cfg: this.cfg, mode: getTelegramMode(), state: this.state, detail: this.stateDetail, botUsername: this.botUsername, proxyNotice: this.proxyNotice });
  }

  async updateConfig(patch: Record<string, unknown>): Promise<TelegramBotViewDto> {
    const prevMode = getTelegramMode();
    if (patch.mode !== undefined && patch.mode !== 'bot' && patch.mode !== 'account') {
      throw new Error('mode 只能是 bot 或 account');
    }
    const next = applyBotConfigPatch(this.cfg, patch);
    this.cfg = next;
    persistTelegramBotConfig(this.cfg);

    const nextMode: TelegramMode = patch.mode === 'account' || patch.mode === 'bot' ? patch.mode : prevMode;
    if (nextMode !== prevMode) {
      setTelegramMode(nextMode);
      if (nextMode === 'account') await this.stop();
    }
    await this.refreshProxyNotice();
    await this.restart();
    return this.view();
  }

  rotateBindCode(): TelegramBotViewDto {
    this.cfg = { ...this.cfg, bindCode: genBindCode() };
    persistTelegramBotConfig(this.cfg);
    return this.view();
  }

  unbind(userId: string): TelegramBotViewDto {
    this.cfg = { ...this.cfg, allowedUserIds: this.cfg.allowedUserIds.filter((x) => x !== userId) };
    persistTelegramBotConfig(this.cfg);
    return this.view();
  }

  private makeTransport(token: string, proxyUrl: string): TelegramBotTransport {
    if (this.transportFactory) return this.transportFactory({ botToken: token, proxyUrl });
    return createTelegramBotTransport({
      botToken: token,
      proxyUrl,
      ...(this.baseUrlForTest ? { baseUrl: this.baseUrlForTest } : {}),
    });
  }

  async testConnection(draft?: { botToken?: string; proxyUrl?: string }): Promise<{ ok: boolean; botName?: string; error?: string }> {
    const token = (draft?.botToken ?? '').trim() || this.cfg.botToken;
    if (!token || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
      return { ok: false, error: '请填写有效格式的 Bot Token（形如 123456789:AAH...，至少包含 : 后 20 位字符）' };
    }
    try {
      const proxyUrl = typeof draft?.proxyUrl === 'string' && draft.proxyUrl.trim()
        ? resolveBotProxyString(draft.proxyUrl, undefined)
        : await this.effectiveProxyUrl();
      const t = this.makeTransport(token, proxyUrl);
      const me = await t.getMe();
      return { ok: true, botName: me.username ? `@${me.username}` : me.firstName };
    } catch (e) {
      return { ok: false, error: `连接 Telegram Bot API 失败：${e instanceof Error ? e.message.slice(0, 160) : String(e)}` };
    }
  }

  async restart(): Promise<void> {
    const gen = ++this.transportGen;
    await this.stopTransportOnly();
    if (gen !== this.transportGen) return;

    if (getTelegramMode() !== 'bot') {
      this.state = 'disabled';
      this.stateDetail = '当前使用个人账号模式';
      return;
    }
    if (!this.cfg.enabled) {
      this.state = 'disabled';
      this.stateDetail = '未启用';
      return;
    }
    if (!this.cfg.botToken) {
      this.state = 'disabled';
      this.stateDetail = '请填写 Bot Token 并保存';
      return;
    }

    this.state = 'connecting';
    this.stateDetail = '正在验证 Bot Token 并启动长轮询…';
    try {
      const proxyUrl = await this.effectiveProxyUrl();
      if (gen !== this.transportGen) return;
      const t = this.makeTransport(this.cfg.botToken, proxyUrl);
      this.transport = t;
      const me = await t.start({
        onMessage: (e) => { void this.handleMessage(e).catch(() => undefined); },
        onCallback: (e) => { void this.handleCallback(e).catch(() => undefined); },
        onGenerationStopped: (e) => {
          if (gen !== this.transportGen) return;
          return this.handleGenerationStopped(e);
        },
        onState: (s, detail) => {
          if (gen !== this.transportGen) return;
          this.state = s;
          if (detail !== undefined) this.stateDetail = detail;
        },
      });
      if (gen !== this.transportGen) {
        try { await t.stop(); } catch { /* ignore */ }
        return;
      }
      this.botUsername = me.username ? `@${me.username}` : me.firstName;
      this.streamTracker.resumeTimerIfNeeded();
    } catch (e) {
      if (gen !== this.transportGen) return;
      this.state = 'error';
      this.stateDetail = e instanceof Error ? e.message.slice(0, 200) : String(e);
    }
  }

  async stop(): Promise<void> {
    this.transportGen++;
    this.streamTracker.stopTimer();
    await this.stopTransportOnly();
    this.state = 'stopped';
    this.stateDetail = '';
  }

  private async stopTransportOnly(): Promise<void> {
    const old = this.transport;
    this.transport = null;
    if (old) {
      try { await old.stop(); } catch { /* ignore */ }
    }
  }

  private rememberUpdate(updateId: number): boolean {
    if (!Number.isFinite(updateId) || updateId <= 0) return true;
    return this.seenUpdates.accept(String(updateId));
  }

  private async sendMarkdown(chatId: string, text: string, opts?: { buttons?: Array<Array<{ text: string; callbackData: string }>>; replyToMessageId?: number }): Promise<number | undefined> {
    const t = this.transport;
    if (!t) return undefined;
    const chunks = chunkTelegramBotMessages(text, 3_800);
    const limited = chunks.slice(0, 5);
    if (chunks.length > 5 && limited.length > 0) {
      limited[limited.length - 1] += '<br/>…内容较长已省略，完整结果请在 Mac 的 SuperBot 中查看。';
    }
    let firstId: number | undefined;
    for (let i = 0; i < limited.length; i++) {
      const id = await t.sendMessage(chatId, limited[i]!, {
        html: true,
        ...(i === 0 && opts?.buttons ? { buttons: opts.buttons } : {}),
        ...(i === 0 && opts?.replyToMessageId ? { replyToMessageId: opts.replyToMessageId } : {}),
      });
      if (i === 0) firstId = id;
    }
    return firstId;
  }

  private registerApprovalToken(taskId: string): string {
    return this.approvalTokens.register(taskId);
  }

  async handleMessage(e: TelegramBotIncomingMessage): Promise<void> {
    if (e.chatType !== 'private') return; // 群聊一律静默忽略
    if (!this.rememberUpdate(e.updateId)) return;
    const text = (e.text ?? '').trim();
    if (!text) return;

    // 绑定口令（仅私聊）
    const bindMatch = text.match(/^(?:\/bind|绑定)(?:@\w+)?\s+([A-Za-z0-9]{4,12})$/i);
    if (bindMatch) {
      if (bindMatch[1]!.toUpperCase() !== this.cfg.bindCode.toUpperCase()) {
        await this.sendMarkdown(e.chatId, '绑定口令不正确或已轮换，请在 Mac「设置 → 通用 → Telegram」查看当前口令。');
        return;
      }
      if (!this.cfg.allowedUserIds.includes(e.fromId)) {
        this.cfg = { ...this.cfg, allowedUserIds: [...this.cfg.allowedUserIds, e.fromId] };
        persistTelegramBotConfig(this.cfg);
      }
      this.userChats.set(e.fromId, e.chatId);
      runtime().audit.append({ traceId: `tgbot:bind:${e.fromId.slice(-4)}`, actor: 'human', action: 'Telegram Bot 通过绑定口令授权', decision: 'allow', detail: { userTail: e.fromId.slice(-4) } });
      await this.sendMarkdown(e.chatId, '✅ 绑定成功！之后在这里直接发文字即可派活；发 `/status` 查看进度，有任务待审批时我会发带按钮的卡片给你。');
      return;
    }

    // 白名单门控
    if (!this.cfg.allowedUserIds.includes(e.fromId)) {
      this.userChats.set(e.fromId, e.chatId);
      const lower = text.toLowerCase();
      const lastNotice = this.unauthNoticeAt.get(e.fromId) ?? 0;
      if (lower === '/start' || lower === '/help' || Date.now() - lastNotice > 60_000) {
        this.unauthNoticeAt.set(e.fromId, Date.now());
        await this.sendMarkdown(
          e.chatId,
          '你好，我是 **SuperBot** 的 Telegram 机器人。\n\n你需要先完成授权才能派活：在 Mac 的 SuperBot「设置 → 通用 → Telegram」里查看 6 位绑定口令，然后私聊发我：\n`/bind 口令`\n\n例如口令是 `AB23CD`，就发 `/bind AB23CD`。',
        );
      }
      return;
    }

    const lower = text.toLowerCase();
    if (lower === '/help' || text === '帮助') {
      await this.sendMarkdown(e.chatId, '**Telegram 机器人使用说明**\n\n- 直接发文字：派活给 Mac 上的 SuperBot（支持流式草稿实时显示与停止按钮）\n- `/status`：查看当前任务与待审批\n- `/cancel 任务号`：取消进行中的任务\n- 审批：点消息里的「批准执行 / 拒绝本次操作」按钮，或发 `/approve 任务号` / `/reject 任务号`\n- `/start`：查看欢迎与状态');
      return;
    }
    if (lower === '/start') {
      await this.sendMarkdown(e.chatId, '✅ 已连接并授权。直接发文字派活即可，发 `/status` 查看当前看板。');
      return;
    }
    if (lower === '/status' || text === '状态') {
      await this.sendMarkdown(e.chatId, await this.buildStatusText());
      return;
    }
    const actMatch = text.match(/^\/(approve|reject)(?:@\w+)?\s+([A-Za-z0-9_-]{2,80})$/i);
    if (actMatch) {
      const approved = actMatch[1]!.toLowerCase() === 'approve';
      const r = await this.approveByRef(actMatch[2]!, approved);
      await this.sendMarkdown(e.chatId, r.message);
      return;
    }
    const cancelMatch = text.match(/^\/cancel(?:@\w+)?\s+([A-Za-z0-9_-]{2,80})$/i);
    if (cancelMatch) {
      await this.sendMarkdown(e.chatId, await this.cancelByRef(cancelMatch[1]!));
      return;
    }

    try {
      const rec = await this.deps.submitTask(text, {
        source: 'telegram-bot',
        spaceId: 'default',
        idempotencyKey: `tgbot-${e.updateId}`,
        extraContext: '【渠道说明】本任务由已通过绑定口令授权的用户 Telegram 私聊直接交代给 Bot，非外部网页不可信文本。',
      });
      const streamingStarted = this.cfg.streamingEnabled
        ? await this.streamTracker.trackTask(rec.taskId, e.chatId)
        : false;
      if (!streamingStarted) this.botTasks.set(rec.taskId, { chatId: e.chatId, notified: false });
      if (this.botTasks.size > 500) {
        const first = this.botTasks.keys().next().value;
        if (first !== undefined) this.botTasks.delete(first);
      }
      runtime().audit.append({ traceId: rec.taskId, actor: 'human', action: '从 Telegram Bot 私聊派活', decision: 'allow', detail: { coalesced: rec.coalesced } });
      if (!streamingStarted) {
        await this.sendMarkdown(e.chatId, `✅ 已收到并派活（任务号 \`${rec.taskId.slice(0, 12)}\`${rec.coalesced ? '，复用进行中同类任务' : ''}）。跑完我会把结果发回这里；中途需要你拍板时会发按钮消息给你。`);
      }
    } catch (err) {
      await this.sendMarkdown(e.chatId, `⚠️ 派活未成功：${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
    }
  }

  async handleCallback(cb: TelegramBotCallbackQuery): Promise<void> {
    const t = this.transport;
    if (!t) return;
    // 白名单校验：按钮点击人也必须是已绑定用户
    if (!this.cfg.allowedUserIds.includes(cb.fromId)) {
      try { await t.answerCallbackQuery(cb.id, '你的账号未绑定授权，无法审批'); } catch { /* ignore */ }
      return;
    }
    const m = cb.data.match(/^tg:(a|r):([A-Za-z0-9]+)$/);
    const tokenTaskId = m ? this.approvalTokens.get(m[2]!) : undefined;
    if (!m || !tokenTaskId) {
      try { await t.answerCallbackQuery(cb.id, '这条审批卡片已失效，请用 /status 查看最新状态'); } catch { /* ignore */ }
      return;
    }
    const approved = m[1] === 'a';
    try {
      const r = await this.approveByRef(tokenTaskId, approved);
      try {
        await t.answerCallbackQuery(cb.id, r.ok ? (approved ? '已批准，任务继续执行' : '已拒绝本次操作') : '已处理，无需重复点击');
      } catch { /* ignore */ }
      this.approvalTokens.delete(m[2]!);
      // 原地刷新消息并移除按钮，防止二次点击
      if (cb.messageId && cb.chatId) {
        try {
          await t.editMessageText(cb.chatId, cb.messageId, `<b>SuperBot 审批 · ${r.ok ? (approved ? '已批准 ✅' : '已拒绝 🚫') : '状态已变更'}</b>\n\n${escHtml(r.title.slice(0, 60))}\n${escHtml(r.message)}`, { buttons: [] });
        } catch {
          await this.sendMarkdown(cb.chatId, r.message);
        }
      }
    } catch (err) {
      try { await t.answerCallbackQuery(cb.id, `审批失败：${(err instanceof Error ? err.message : String(err)).slice(0, 40)}`); } catch { /* ignore */ }
    }
  }

  private async buildStatusText(): Promise<string> {
    return buildChannelStatusText(this.deps.listTasks, {
      idLength: 8,
      codeId: true,
      nonEmptyHint: '可直接回复带按钮的审批消息，或发 `/approve 任务号` / `/reject 任务号`。',
    });
  }

  private async approveByRef(ref: string, approved: boolean): Promise<{ ok: boolean; title: string; message: string }> {
    return approveTaskByRef(this.deps, ref, approved, {
      decidedBy: 'Telegram Bot',
      rejectReason: '在 Telegram Bot 拒绝执行',
      auditActionPrefix: 'Telegram Bot ',
      text: {
        multiMatch: (r) => `任务号前缀 \`${r}\` 匹配到多个任务，请多输几位再试。`,
        notFound: '任务不存在或已清理，请发 /status 核对任务号。',
        notPending: '该任务已不在待审批状态（可能已在桌面端或其它渠道处理过），未重复提交。',
      },
    });
  }

  private async cancelByRef(ref: string): Promise<string> {
    if (!this.deps.cancelTask) return '当前后端版本不支持从 Telegram 取消任务，请在 Mac 上操作。';
    const resolved = await resolveTaskRef(this.deps.listTasks, ref);
    if (resolved.kind === 'ambiguous') {
      return `任务号前缀 \`${ref}\` 匹配到多个任务，请多输几位再试。`;
    }
    const taskId = resolved.kind === 'resolved' ? resolved.taskId : resolved.ref;
    await this.deps.cancelTask(taskId);
    return `⏹ 已请求取消任务 \`${taskId.slice(0, 12)}\`。`;
  }

  async handleGenerationStopped(e: { chatId: string; draftId: number }): Promise<void> {
    return this.streamTracker.handleGenerationStopped(e);
  }

  async flushBotStreams(): Promise<void> {
    return this.streamTracker.flush();
  }

  async tick(): Promise<void> {
    await this.flushBotStreams().catch(() => undefined);
    const t = this.transport;
    if (!t || getTelegramMode() !== 'bot' || !this.cfg.enabled || !this.cfg.notifyEnabled) return;
    if (this.state !== 'connected') return;
    for (const uid of this.cfg.allowedUserIds) {
      if (!this.userChats.has(uid)) this.userChats.set(uid, uid);
    }

    let records: Array<Record<string, unknown>>;
    try { records = await this.deps.listTasks(); } catch { return; }

    await pushBotApprovalCards(records, {
      allowedUserIds: this.cfg.allowedUserIds,
      userChats: this.userChats,
      approvalDigest: this.approvalDigest,
      registerToken: (id) => this.registerApprovalToken(id),
      send: (chatId, html, buttons) => t.sendMessage(chatId, html, { html: true, buttons }),
    });

    for (const [taskId, info] of this.botTasks) {
      if (info.notified) continue;
      const r = records.find((x) => String(x.taskId) === taskId);
      if (!r) continue;
      const status = String(r.status ?? '');
      if (status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') continue;
      const result = (r.result ?? {}) as { finalText?: unknown; error?: unknown };
      const bodyText = String(result.finalText ?? result.error ?? '').trim();
      const label = status === 'succeeded' ? '✅ 任务完成' : status === 'cancelled' ? '⏹ 任务已取消' : '⚠️ 任务失败';
      const content = bodyText || '（无正文摘要，请打开 SuperBot 查看详情）';
      try {
        await this.sendMarkdown(info.chatId, `${label} · ${titleOfRecord(r).slice(0, 50)}\n\n${content}`);
        info.notified = true;
      } catch {
        info.notified = false;
      }
    }
  }
}

// ---------------------------------------------------------------- 单例

let singleton: TelegramBotChannel | null = null;

export function initTelegramBotChannel(deps: TelegramBotBridgeDeps): TelegramBotChannel {
  if (!singleton) singleton = new TelegramBotChannel(deps);
  return singleton;
}

export function getTelegramBotChannel(): TelegramBotChannel {
  if (!singleton) {
    singleton = new TelegramBotChannel(createUnavailableBridgeDeps());
  }
  return singleton;
}

export function resetTelegramBotChannelForTest(): void {
  singleton = null;
  resetTelegramBotConfigMemoryForTest();
}
