/**
 * Telegram MTProto 生产传输层（teleproto，GramJS 活跃维护分支）：
 * - 仅动态加载：未启用 Telegram 时后端启动不加载 teleproto、零外部网络行为；
 * - 扫码登录走 client.signInUserWithQrCode（tg://login?token=... 二维码 + 30s 自动换 token + 自动切 DC）；
 * - 2FA 密码通过内存 Promise 桥接 submitTwoFactorPassword；密码错误自动重新提示，绝不写盘；
 * - 消息入口严格过滤 Saved Messages（peerId 为本人 PeerUser 且消息由本人发出），其余会话一律丢弃；
 * - Markdown 发送失败自动降级为净化纯文本（parseMode: false 绕过客户端默认 MarkdownParser）。
 */
import { TelegramClient, Api } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { NewMessage } from 'teleproto/events';
import type { NewMessageEvent } from 'teleproto/events/NewMessage';
import { LogLevel } from 'teleproto/extensions/Logger';
import type { TelegramProxyOption } from './proxy.js';
import { plainTextForTelegram } from './format.js';
import type {
  TelegramConnState,
  TelegramSelfInfo,
  TelegramTransport,
  TelegramTransportHandlers,
} from './account-config.js';

function toSelfInfo(u: Api.User): TelegramSelfInfo {
  return {
    id: String(u.id ?? ''),
    firstName: typeof u.firstName === 'string' ? u.firstName : '',
    ...(typeof u.lastName === 'string' && u.lastName ? { lastName: u.lastName } : {}),
    ...(typeof u.username === 'string' && u.username ? { username: u.username } : {}),
    ...(typeof u.phone === 'string' && u.phone ? { phone: u.phone } : {}),
  };
}

function makeAbortError(): Error {
  const e = new Error('QR login aborted');
  e.name = 'AbortError';
  return e;
}

export function createTelegramTransport(opts: { apiId: number; apiHash: string; sessionString: string; proxy?: TelegramProxyOption }): TelegramTransport {
  const client = new TelegramClient(new StringSession(opts.sessionString || ''), opts.apiId, opts.apiHash, {
    connectionRetries: 3,
    retryDelay: 1_000,
    timeout: 8,
    ...(opts.proxy ? { proxy: { ...opts.proxy, timeout: opts.proxy.timeout ?? 6 } } : {}),
    deviceModel: 'SuperBot Desktop',
    systemVersion: 'macOS',
    appVersion: '0.0.13',
    langPack: 'tdesktop',
  });
  client.setLogLevel(LogLevel.ERROR);

  let handlers: TelegramTransportHandlers | null = null;
  let self: TelegramSelfInfo | null = null;
  let stopped = false;
  let connectedOnce = false;
  let currentSession = opts.sessionString || '';
  let activeLoginAbort: AbortController | null = null;
  let pendingPassword: { resolve: (pw: string) => void; reject: (e: Error) => void; cleanup: () => void } | null = null;

  const newMessageEvent = new NewMessage({});

  const emitState = (s: TelegramConnState, detail?: string) => {
    if (stopped) return;
    try { handlers?.onState(s, detail); } catch { /* 上层回调异常不影响事件循环 */ }
  };

  const onNewMessage = (event: NewMessageEvent) => {
    void (async () => {
      try {
        if (stopped || !self || !handlers) return;
        const m = event?.message as unknown as {
          id?: unknown;
          peerId?: { className?: string; userId?: unknown } | undefined;
          fromId?: { className?: string; userId?: unknown } | undefined;
          senderId?: unknown;
          out?: boolean;
          message?: unknown;
          replyToMsgId?: unknown;
        } | undefined;
        if (!m || m.id === undefined) return;
        // 只放行本人收藏夹：peer 必须是 PeerUser(userId === self.id) 且消息由本人发出
        const peer = m.peerId;
        const peerIsSelf = !!peer && peer.className === 'PeerUser' && String(peer.userId ?? '') === self.id;
        if (!peerIsSelf) return;
        const fromSelf = m.out === true || (m.fromId && m.fromId.className === 'PeerUser' && String(m.fromId.userId ?? '') === self.id) || String(m.senderId ?? '') === self.id;
        const text = typeof m.message === 'string' ? m.message : '';
        const replyTo = typeof m.replyToMsgId === 'number' && m.replyToMsgId > 0 ? m.replyToMsgId : undefined;
        await handlers.onMessage({
          messageId: String(m.id),
          chatId: self.id,
          senderId: String(m.fromId && m.fromId.className === 'PeerUser' ? m.fromId.userId : self.id),
          isSavedMessages: fromSelf,
          text,
          ...(replyTo !== undefined ? { replyToMessageId: replyTo } : {}),
        });
      } catch { /* 单条消息处理异常隔离，避免未捕获 Promise 拒绝 */ }
    })();
  };

  const clearPendingPassword = (err?: Error) => {
    const p = pendingPassword;
    pendingPassword = null;
    if (p) {
      p.cleanup();
      if (err) p.reject(err);
    }
  };

  return {
    async start(h: TelegramTransportHandlers): Promise<TelegramSelfInfo | null> {
      handlers = h;
      await client.connect();
      connectedOnce = true;
      client.addEventHandler(onNewMessage as never, newMessageEvent);

      if (opts.sessionString) {
        const authorized = await client.isUserAuthorized();
        if (stopped) return null;
        if (!authorized) return null;
        const me = await client.getMe();
        self = toSelfInfo(me);
        currentSession = client.session.save();
        emitState('connected', '已连接，仅响应「收藏夹（Saved Messages）」里的本人消息');
        return self;
      }
      emitState('disabled', '等待扫码登录');
      return null;
    },

    async loginWithQr(loginOpts): Promise<TelegramSelfInfo> {
      if (stopped) throw new Error('Telegram 传输已停止');
      if (!connectedOnce) await client.connect();
      if (loginOpts.signal.aborted) throw makeAbortError();

      const internalAbort = new AbortController();
      activeLoginAbort = internalAbort;
      const signal = internalAbort.signal;
      const onOuterAbort = () => {
        internalAbort.abort();
        clearPendingPassword(makeAbortError());
      };
      loginOpts.signal.addEventListener('abort', onOuterAbort, { once: true });

      let passwordAttempts = 0;
      let wrongPassword = false;
      let fatalAuthError: Error | null = null;

      try {
        const user = await client.signInUserWithQrCode(
          { apiId: opts.apiId, apiHash: opts.apiHash },
          {
            abortSignal: signal,
            qrCode: async ({ token, expires }) => {
              if (signal.aborted || stopped) return;
              const url = `tg://login?token=${token.toString('base64url')}`;
              loginOpts.onQrCode({ url, expiresAt: Number(expires) * 1000 });
            },
            password: async (hint?: string) => {
              if (signal.aborted) throw makeAbortError();
              passwordAttempts += 1;
              const attemptNo = passwordAttempts;
              const isWrong = wrongPassword;
              wrongPassword = false;
              handlers?.onPasswordPrompt({ hint: hint ?? '', attempts: attemptNo, wrongPassword: isWrong });
              return await new Promise<string>((resolve, reject) => {
                const onAbort = () => {
                  pendingPassword = null;
                  reject(makeAbortError());
                };
                signal.addEventListener('abort', onAbort, { once: true });
                pendingPassword = {
                  resolve: (pw: string) => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(pw);
                  },
                  reject,
                  cleanup: () => signal.removeEventListener('abort', onAbort),
                };
              });
            },
            onError: async (err: Error) => {
              if (signal.aborted || err.message === 'AUTH_USER_CANCEL') return true;
              const code = String((err as { errorMessage?: string }).errorMessage ?? '');
              if (code === 'PASSWORD_HASH_INVALID') {
                wrongPassword = true;
                return false;
              }
              fatalAuthError = err;
              return true;
            },
          },
        );
        self = toSelfInfo(user as Api.User);
        currentSession = client.session.save();
        emitState('connected', '已连接，仅响应「收藏夹（Saved Messages）」里的本人消息');
        return self;
      } catch (err) {
        if (fatalAuthError) throw fatalAuthError;
        throw err;
      } finally {
        loginOpts.signal.removeEventListener('abort', onOuterAbort);
        clearPendingPassword(makeAbortError());
        if (activeLoginAbort === internalAbort) activeLoginAbort = null;
      }
    },

    submitTwoFactorPassword(password: string): boolean {
      const p = pendingPassword;
      if (!p) return false;
      pendingPassword = null;
      p.cleanup();
      p.resolve(password);
      return true;
    },

    getSessionString(): string {
      return currentSession;
    },

    async sendSavedMessage(text: string, sendOpts?: { markdown?: boolean; replyTo?: number }): Promise<number | void> {
      const baseParams: Record<string, unknown> = {
        message: text,
        ...(sendOpts?.replyTo ? { replyTo: sendOpts.replyTo } : {}),
      };
      if (sendOpts?.markdown !== false) {
        try {
          const sent = await client.sendMessage('me', { ...baseParams, parseMode: 'md' } as never);
          const id = (sent as { id?: unknown })?.id;
          return typeof id === 'number' ? id : undefined;
        } catch {
          // 落入下方纯文本兜底，确保结果必达
        }
      }
      const plain = sendOpts?.markdown === false ? text : plainTextForTelegram(text);
      const sent = await client.sendMessage('me', { ...baseParams, message: plain, parseMode: false } as never);
      const id = (sent as { id?: unknown })?.id;
      return typeof id === 'number' ? id : undefined;
    },

    async logout(): Promise<void> {
      try {
        internalAbortAll();
        await client.logOut();
      } catch {
        try { await client.disconnect(); } catch { /* ignore */ }
      }
      currentSession = '';
      self = null;
    },

    async stop(): Promise<void> {
      stopped = true;
      internalAbortAll();
      clearPendingPassword(makeAbortError());
      try { client.removeEventHandler(onNewMessage as never, newMessageEvent); } catch { /* ignore */ }
      handlers = null;
      try { await client.disconnect(); } catch { /* 断连异常忽略 */ }
    },
  };

  function internalAbortAll(): void {
    if (activeLoginAbort) {
      activeLoginAbort.abort();
      activeLoginAbort = null;
    }
  }
}
