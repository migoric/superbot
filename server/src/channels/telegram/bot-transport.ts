/**
 * Telegram Bot API 传输层（纯 Node http/https，无第三方依赖）：
 * - getUpdates 长轮询（offset + update_id 推进），stop() 通过 AbortController 立即打断在飞请求；
 * - 代理支持 SOCKS5（socks5://）与 HTTP CONNECT（http://）：先建立隧道 socket，再交给 https/http.request；
 * - baseUrl 可注入（默认 https://api.telegram.org），离线测试直接连本地 http.createServer 跑真实 HTTP 协议。
 */
import http from 'node:http';
import https from 'node:https';
import { parseTunnelProxy, socketHttpCall, type TunnelInfo } from './bot-tunnel.js';

export interface TelegramBotUser {
  id: string;
  username?: string;
  firstName: string;
  isBot?: boolean;
}

export interface TelegramBotIncomingMessage {
  updateId: number;
  messageId: number;
  chatId: string;
  chatType: string;
  fromId: string;
  text: string;
}

export interface TelegramBotCallbackQuery {
  updateId: number;
  id: string;
  fromId: string;
  chatId: string;
  messageId?: number;
  data: string;
}

export interface TelegramBotTransportHandlers {
  onMessage(e: TelegramBotIncomingMessage): void | Promise<void>;
  onCallback(e: TelegramBotCallbackQuery): void | Promise<void>;
  /** 用户点击原生流式草稿气泡上的「停止」按钮 */
  onGenerationStopped?(e: { chatId: string; draftId: number }): void | Promise<void>;
  onState(state: 'connecting' | 'connected' | 'reconnecting' | 'error' | 'stopped', detail?: string): void;
}

export interface TelegramBotTransport {
  /** 启动长轮询循环（非阻塞，立即返回；内部先 getMe 验证 token，失败抛错） */
  start(handlers: TelegramBotTransportHandlers): Promise<TelegramBotUser>;
  getMe(): Promise<TelegramBotUser>;
  sendMessage(chatId: string, text: string, opts?: { html?: boolean; buttons?: Array<Array<{ text: string; callbackData: string }>>; replyToMessageId?: number }): Promise<number | undefined>;
  /** Bot API 原生流式草稿（临时预览，终态需 sendMessage 发正式消息让其消失；text='' 显示官方 Thinking 占位） */
  sendMessageDraft(chatId: string, draftId: number, text: string, opts?: { canStop?: boolean }): Promise<void>;
  editMessageText(chatId: string, messageId: number, text: string, opts?: { html?: boolean; buttons?: Array<Array<{ text: string; callbackData: string }>> }): Promise<void>;
  sendChatAction(chatId: string, action?: 'typing'): Promise<void>;
  answerCallbackQuery(callbackId: string, text?: string): Promise<void>;
  stop(): Promise<void>;
}

export function createTelegramBotTransport(opts: {
  botToken: string;
  proxyUrl?: string;
  baseUrl?: string;
}): TelegramBotTransport {
  const base = (opts.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
  const botBase = `${base}/bot${opts.botToken}`;
  let abort: AbortController | null = null;
  let stopped = false;
  let handlers: TelegramBotTransportHandlers | null = null;
  let lastUpdateId = 0;

  const resolveProxyOption = (): TunnelInfo | null => {
    const p = (opts.proxyUrl ?? '').trim();
    if (!p || p.toLowerCase() === 'off') return null;
    return parseTunnelProxy(p);
  };

  async function rawCall<T = Record<string, unknown>>(method: string, body: Record<string, unknown>, timeoutMs: number, externalSignal?: AbortSignal): Promise<T> {
    const url = new URL(`${botBase}/${method}`);
    const isHttps = url.protocol === 'https:';
    const proxyInfo = resolveProxyOption();
    if (proxyInfo) {
      return socketHttpCall<T>(method, url, body, timeoutMs, externalSignal, proxyInfo, isHttps);
    }
    const transportMod = isHttps ? https : http;
    const payload = Buffer.from(JSON.stringify(body), 'utf8');

    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error, result?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(result as T);
      };
      const onAbort = () => {
        req.destroy();
        done(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      };
      const timer = setTimeout(() => {
        req.destroy();
        done(new Error(`${method} 请求超时（${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);

      const req = transportMod.request(url, {
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', 'content-length': payload.length, connection: 'close' },
      }, (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (c: Buffer) => {
          bytes += c.length;
          if (bytes > 16 * 1024 * 1024) { res.destroy(); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: { ok?: boolean; description?: string; error_code?: number; result?: unknown } | null = null;
          try { json = JSON.parse(text); } catch { /* 非 JSON */ }
          if (!json || json.ok !== true) {
            done(new Error(`${json?.description ?? `HTTP ${res.statusCode}`}`));
            return;
          }
          done(undefined, json.result as T);
        });
        res.on('error', (e) => done(e));
      });
      req.on('error', (e) => done(e));
      externalSignal?.addEventListener('abort', onAbort, { once: true });
      if (externalSignal?.aborted) { onAbort(); return; }
      req.write(payload);
      req.end();
    });
  }

  const api = {
    getMe: async () => {
      const r = await rawCall<{ id?: number; username?: string; first_name?: string; is_bot?: boolean }>('getMe', {}, 10_000);
      return { id: String(r.id ?? ''), username: r.username, firstName: r.first_name ?? 'Bot', isBot: r.is_bot ?? true };
    },
    sendMessage: async (chatId: string, text: string, opts?: { html?: boolean; buttons?: Array<Array<{ text: string; callbackData: string }>>; replyToMessageId?: number }) => {
      const buildBody = (html: boolean): Record<string, unknown> => ({
        chat_id: chatId,
        text,
        ...(html ? { parse_mode: 'HTML' } : {}),
        ...(opts?.buttons ? { reply_markup: { inline_keyboard: opts.buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.callbackData }))) } } : {}),
        ...(opts?.replyToMessageId ? { reply_to_message_id: opts.replyToMessageId } : {}),
      });
      if (opts?.html !== false) {
        try {
          const m = await rawCall<{ message_id?: number }>('sendMessage', buildBody(true), 15_000);
          return m.message_id;
        } catch (err) {
          // 仅在 Telegram 报实体解析失败时降级纯文本；网络错误直接抛出以便上层重试
          if (!/can't parse entities|parse entities/i.test((err as Error).message)) throw err;
        }
        const plain = text
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<[^>]+>/g, '')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&amp;/g, '&');
        const m = await rawCall<{ message_id?: number }>('sendMessage', {
          chat_id: chatId,
          text: plain,
          ...(opts?.buttons ? { reply_markup: { inline_keyboard: opts.buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.callbackData }))) } } : {}),
          ...(opts?.replyToMessageId ? { reply_to_message_id: opts.replyToMessageId } : {}),
        }, 15_000);
        return m.message_id;
      }
      const m = await rawCall<{ message_id?: number }>('sendMessage', buildBody(false), 15_000);
      return m.message_id;
    },
    sendMessageDraft: async (chatId: string, draftId: number, text: string, opts?: { canStop?: boolean }) => {
      await rawCall('sendMessageDraft', {
        chat_id: Number(chatId),
        draft_id: draftId,
        text,
        ...(opts?.canStop ? { can_stop: true } : {}),
      }, 10_000);
    },
    editMessageText: async (chatId: string, messageId: number, text: string, opts?: { html?: boolean; buttons?: Array<Array<{ text: string; callbackData: string }>> }) => {
      await rawCall('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        ...(opts?.html !== false ? { parse_mode: 'HTML' } : {}),
        ...(opts?.buttons ? { reply_markup: { inline_keyboard: opts.buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.callbackData }))) } } : {}),
      }, 15_000);
    },
    sendChatAction: async (chatId: string, action = 'typing') => {
      await rawCall('sendChatAction', { chat_id: chatId, action }, 8_000);
    },
    answerCallbackQuery: async (callbackId: string, text?: string) => {
      await rawCall('answerCallbackQuery', { callback_query_id: callbackId, ...(text ? { text } : {}) }, 10_000);
    },
  };

  const sleepAbortable = (ms: number, sig: AbortSignal): Promise<void> => new Promise((resolve) => {
    if (sig.aborted) { resolve(); return; }
    const t = setTimeout(() => { sig.removeEventListener('abort', onDone); resolve(); }, ms);
    const onDone = () => { clearTimeout(t); sig.removeEventListener('abort', onDone); resolve(); };
    sig.addEventListener('abort', onDone, { once: true });
  });

  const startPolling = async () => {
    const sig = abort!.signal;
    let backoffMs = 1_500;
    while (!stopped && !sig.aborted) {
      let lastCount = 0;
      try {
        const updates = await rawCall<Array<Record<string, unknown>>>('getUpdates', {
          offset: lastUpdateId + 1,
          timeout: 25,
          allowed_updates: ['message', 'callback_query', 'stopped_message_generation'],
        }, 35_000, sig);
        if (stopped || sig.aborted) break;
        backoffMs = 1_500;
        lastCount = updates.length;
        for (const u of updates) {
          const updateId = Number(u.update_id ?? 0);
          if (updateId > lastUpdateId) lastUpdateId = updateId;
          const msg = u.message as { message_id?: number; chat?: { id?: number | string; type?: string }; from?: { id?: number | string }; text?: string } | undefined;
          if (msg && typeof msg.text === 'string' && msg.chat?.id !== undefined && msg.from?.id !== undefined) {
            void Promise.resolve(handlers?.onMessage({
              updateId,
              messageId: Number(msg.message_id ?? 0),
              chatId: String(msg.chat.id),
              chatType: String(msg.chat.type ?? 'private'),
              fromId: String(msg.from.id),
              text: msg.text,
            })).catch(() => undefined);
          }
          const cb = u.callback_query as { id?: string; from?: { id?: number | string }; data?: string; message?: { message_id?: number; chat?: { id?: number | string } } } | undefined;
          if (cb && cb.id && typeof cb.data === 'string' && cb.from?.id !== undefined) {
            void Promise.resolve(handlers?.onCallback({
              updateId,
              id: cb.id,
              fromId: String(cb.from.id),
              chatId: String(cb.message?.chat?.id ?? ''),
              ...(cb.message?.message_id !== undefined ? { messageId: cb.message.message_id } : {}),
              data: cb.data,
            })).catch(() => undefined);
          }
          const stoppedGen = u.stopped_message_generation as { chat?: { id?: number | string }; draft_id?: number } | undefined;
          if (stoppedGen && stoppedGen.chat?.id !== undefined && typeof stoppedGen.draft_id === 'number') {
            void Promise.resolve(handlers?.onGenerationStopped?.({
              chatId: String(stoppedGen.chat.id),
              draftId: stoppedGen.draft_id,
            })).catch(() => undefined);
          }
        }
      } catch (e) {
        if (stopped || sig.aborted) break;
        const msg = e instanceof Error ? e.message : String(e);
        // 401/404 token 失效：报告错误并停止轮询，不疯狂重试
        if (/401|Unauthorized|404|Not Found|403/i.test(msg)) {
          handlers?.onState('error', `Bot Token 无效或已被撤销（${msg.slice(0, 120)}）`);
          break;
        }
        handlers?.onState('reconnecting', `轮询暂时中断，正在重试：${msg.slice(0, 100)}`);
        await sleepAbortable(backoffMs, sig);
        backoffMs = Math.min(backoffMs * 2, 15_000);
        if (!stopped && !sig.aborted) handlers?.onState('connected');
      }
      await sleepAbortable((lastCount ?? 0) > 0 ? 120 : 500, sig);
    }
  };

  return {
    ...api,
    async start(h: TelegramBotTransportHandlers): Promise<TelegramBotUser> {
      handlers = h;
      stopped = false;
      abort = new AbortController();
      const me = await api.getMe();
      handlers.onState('connected', `已连接 Telegram 机器人 @${me.username ?? me.firstName}`);
      void startPolling().catch(() => undefined);
      return me;
    },
    async stop(): Promise<void> {
      stopped = true;
      handlers?.onState('stopped');
      try { abort?.abort(); } catch { /* ignore */ }
      abort = null;
      handlers = null;
    },
  };
}
