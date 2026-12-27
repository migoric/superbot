/**
 * Telegram 双向通道（MTProto 个人账号扫码登录，非 Bot API）：
 * - 连接与登录生命周期在本类；消息指令与周期推送在 account-messaging.ts；配置与类型契约在 account-config.ts；
 * - 安全底线：只响应「收藏夹（Saved Messages）」里本人发出的消息；Session 仅本地 0600 落盘，view() 脱敏。
 */
import { runtime } from '../../runtime/index.js';
import { createUnavailableBridgeDeps } from '../shared/types.js';
import { qrMatrixForUrl } from '../shared/qr-matrix.js';
import { getTelegramMode } from './mode.js';
import {
  detectMacSystemSocksProxy,
  maskTelegramProxyUrl,
  parseTelegramProxyUrl,
  detectTelegramProxyNotice,
  type SystemProxyDetection,
  type TelegramProxyOption,
} from './proxy.js';
import {
  DEFAULT_TELEGRAM_API_HASH,
  DEFAULT_TELEGRAM_API_ID,
  accountLabelOf,
  applyAccountConfigPatch,
  effectiveAccountCredentials,
  buildAccountView,
  defaultQr,
  friendlyTelegramError,
  loadTelegramConfig,
  persistTelegramConfig,
  resetTelegramConfigMemoryForTest,
} from './account-config.js';
import { AccountMessaging } from './account-messaging.js';
import type {
  TelegramBridgeDeps,
  TelegramChannelConfig,
  TelegramConnState,
  TelegramQrDto,
  TelegramSelfInfo,
  TelegramTransport,
  TelegramTransportFactory,
  TelegramTransportHandlers,
  TelegramViewDto,
} from './account-config.js';
import type { TelegramIncomingMessage } from './account-config.js';

export {
  DEFAULT_TELEGRAM_API_ID,
  DEFAULT_TELEGRAM_API_HASH,
  defaultTelegramConfig,
  loadTelegramConfig,
  persistTelegramConfig,
  friendlyTelegramError,
} from './account-config.js';
export { chunkTelegramMarkdown, normalizeTelegramMarkdown, plainTextForTelegram } from './format.js';
export type {
  TelegramBridgeDeps,
  TelegramChannelConfig,
  TelegramConnState,
  TelegramSelfInfo,
  TelegramIncomingMessage,
  TelegramTransportHandlers,
  TelegramTransport,
  TelegramTransportFactory,
  TelegramQrStatus,
  TelegramQrDto,
  TelegramViewDto,
} from './account-config.js';

export class TelegramChannel {
  private cfg: TelegramChannelConfig = loadTelegramConfig();
  private transport: TelegramTransport | null = null;
  private transportGen = 0;
  private state: TelegramConnState = 'disabled';
  private stateDetail = '';
  private self: TelegramSelfInfo | null = null;
  private qr: TelegramQrDto = defaultQr();

  private loginAbort: AbortController | null = null;
  private loginGen = 0;
  private transportFactory: TelegramTransportFactory | null = null;
  private proxyNotice = '';
  private proxyNoticeSeq = 0;
  private proxyDetector: (() => Promise<SystemProxyDetection>) | null = null;
  public get systemProxyDetector(): (() => Promise<SystemProxyDetection>) | null { return this.proxyDetector; }
  public set systemProxyDetector(v: (() => Promise<SystemProxyDetection>) | null) { this.proxyDetector = v; }

  private readonly messaging: AccountMessaging;

  constructor(private readonly deps: TelegramBridgeDeps) {
    this.messaging = new AccountMessaging({
      deps: this.deps,
      getTransport: () => this.transport,
      canNotify: () => this.cfg.enabled && this.cfg.notifyEnabled,
      isConnected: () => this.state === 'connected' && this.self !== null,
    });
    void this.refreshProxyNotice();
    if (this.cfg.sessionString) {
      this.stateDetail = '已保存登录凭证，待启用连接';
    } else {
      this.stateDetail = this.cfg.enabled ? '未登录：请扫码登录你的 Telegram 账号' : '未启用';
    }
  }

  setTransportFactory(f: TelegramTransportFactory | null): void {
    this.transportFactory = f;
  }

  async refreshProxyNotice(): Promise<void> {
    const seq = ++this.proxyNoticeSeq;
    try {
      const note = await detectTelegramProxyNotice(this.cfg.proxyUrl, this.proxyDetector);
      if (seq === this.proxyNoticeSeq && !this.cfg.proxyUrl.trim()) this.proxyNotice = note;
    } catch {
      if (seq === this.proxyNoticeSeq) this.proxyNotice = '';
    }
  }

  private async resolveProxy(): Promise<{ proxy?: TelegramProxyOption; note: string }> {
    const raw = this.cfg.proxyUrl.trim();
    if (raw.toLowerCase() === 'off') {
      this.proxyNotice = '';
      return { note: '直连模式（已指定不使用代理）' };
    }
    if (raw) {
      this.proxyNotice = '';
      return { proxy: { ...parseTelegramProxyUrl(raw), timeout: 6 }, note: '使用指定代理' };
    }
    const det = await (this.proxyDetector ? this.proxyDetector() : detectMacSystemSocksProxy());
    this.proxyNotice = det.proxy ? '' : det.note;
    return det.proxy ? { proxy: det.proxy, note: det.note } : { note: det.note };
  }

  view(): TelegramViewDto {
    return buildAccountView({ cfg: this.cfg, self: this.self, state: this.state, detail: this.stateDetail, proxyNotice: this.proxyNotice, qr: this.qr });
  }

  async updateConfig(patch: Record<string, unknown>): Promise<TelegramViewDto> {
    const prevCreds = effectiveAccountCredentials(this.cfg);
    const next = applyAccountConfigPatch(this.cfg, patch);
    const nextCreds = effectiveAccountCredentials(next);
    const credsChanged = prevCreds.apiId !== nextCreds.apiId || prevCreds.apiHash !== nextCreds.apiHash;
    if (credsChanged && next.sessionString !== this.cfg.sessionString && this.self) {
      this.self = null;
    }
    this.cfg = next;
    persistTelegramConfig(this.cfg);
    await this.refreshProxyNotice();
    await this.restart();
    return this.view();
  }

  async restart(): Promise<void> {
    const gen = ++this.transportGen;
    this.cancelQrInternal(false);
    await this.stopTransportOnly();
    if (gen !== this.transportGen) return;

    if (getTelegramMode() !== 'account') {
      this.state = 'disabled';
      this.stateDetail = '当前使用 Bot Token 模式';
      return;
    }
    if (!this.cfg.enabled) {
      this.state = 'disabled';
      this.stateDetail = this.cfg.sessionString ? '未启用（已保存登录态）' : '未启用';
      return;
    }
    if (!this.cfg.sessionString) {
      this.state = 'disabled';
      this.stateDetail = '未登录：请扫码登录你的 Telegram 账号';
      return;
    }

    this.state = 'connecting';
    this.stateDetail = '正在连接 Telegram…';
    try {
      const factory = this.transportFactory ?? (await defaultTelegramTransportFactory());
      const pr = await this.resolveProxy();
      if (gen !== this.transportGen) return;
      const t = factory({ ...effectiveAccountCredentials(this.cfg), sessionString: this.cfg.sessionString, ...(pr.proxy ? { proxy: pr.proxy } : {}) });
      this.transport = t;
      const self = await t.start(this.makeHandlers(gen));
      if (gen !== this.transportGen) {
        try { await t.stop(); } catch { /* ignore */ }
        return;
      }
      if (!self) {
        this.cfg.sessionString = '';
        persistTelegramConfig(this.cfg);
        this.self = null;
        this.state = 'disabled';
        this.stateDetail = '登录态已失效或远端已注销，请重新扫码登录';
        return;
      }
      this.self = self;
      const saved = t.getSessionString();
      if (saved && saved !== this.cfg.sessionString) {
        this.cfg.sessionString = saved;
        persistTelegramConfig(this.cfg);
      }
      this.state = 'connected';
      this.stateDetail = '已连接，仅响应「收藏夹（Saved Messages）」里的本人消息';
    } catch (e) {
      if (gen !== this.transportGen) return;
      this.state = 'error';
      this.stateDetail = friendlyTelegramError(e);
    }
  }

  async stop(): Promise<void> {
    this.transportGen++;
    this.cancelQrInternal(false);
    await this.stopTransportOnly();
    this.state = 'stopped';
    this.stateDetail = '';
  }

  private async stopTransportOnly(): Promise<void> {
    const old = this.transport;
    this.transport = null;
    if (old) {
      try { await old.stop(); } catch { /* 忽略停止异常 */ }
    }
  }

  private makeHandlers(gen: number): TelegramTransportHandlers {
    return {
      onMessage: (e) => {
        if (gen !== this.transportGen) return;
        return this.handleMessage(e);
      },
      onState: (s, detail) => {
        if (gen !== this.transportGen) return;
        if (this.loginAbort && this.state !== 'connected') {
          this.qr = { ...this.qr, message: detail ?? this.qr.message };
          return;
        }
        this.state = s;
        if (detail !== undefined) this.stateDetail = detail;
      },
      onPasswordPrompt: (info) => {
        if (gen !== this.transportGen) return;
        this.qr = {
          ...this.qr,
          status: 'password',
          passwordHint: info.hint,
          passwordAttempts: info.attempts,
          message: info.wrongPassword ? '两步验证密码不正确，请重新输入' : info.hint ? `该账号开启了两步验证（提示：${info.hint}），请输入密码完成登录` : '该账号开启了两步验证，请输入两步验证密码完成登录',
        };
      },
    };
  }

  async startQrLogin(): Promise<TelegramViewDto> {
    if ((this.qr.status === 'waiting' || this.qr.status === 'password') && this.loginAbort) {
      return this.view();
    }

    this.cancelQrInternal(false);
    const prevGen = this.transportGen;
    await this.stopTransportOnly();
    if (prevGen === this.transportGen) this.transportGen++;

    const transportGen = ++this.transportGen;
    const loginGen = ++this.loginGen;
    const ctrl = new AbortController();
    this.loginAbort = ctrl;
    this.qr = { ...defaultQr('正在连接 Telegram 并生成二维码…'), status: 'connecting' };

    let notifyFirstQr!: () => void;
    const firstQr = new Promise<void>((resolve) => { notifyFirstQr = resolve; });
    let firstSettled = false;
    const settleFirst = () => {
      if (firstSettled) return;
      firstSettled = true;
      notifyFirstQr();
    };

    const factory = this.transportFactory ?? (await defaultTelegramTransportFactory());
    if (loginGen !== this.loginGen || transportGen !== this.transportGen) return this.view();

    let proxyOpt: TelegramProxyOption | undefined;
    let proxyNote = '';
    try {
      const pr = await this.resolveProxy();
      proxyOpt = pr.proxy;
      proxyNote = pr.note;
    } catch (err) {
      this.qr = { ...this.qr, status: 'error', message: err instanceof Error ? err.message : '代理配置无效' };
      this.loginAbort = null;
      return this.view();
    }
    if (loginGen !== this.loginGen || transportGen !== this.transportGen) return this.view();

    const t = factory({ ...effectiveAccountCredentials(this.cfg), sessionString: '', ...(proxyOpt ? { proxy: proxyOpt } : {}) });
    this.transport = t;

    const run = (async () => {
      try {
        const existing = await t.start(this.makeHandlers(transportGen));
        if (existing && !ctrl.signal.aborted) {
          if (loginGen === this.loginGen) {
            this.self = existing;
            this.cfg.sessionString = t.getSessionString();
            this.cfg.enabled = true;
            persistTelegramConfig(this.cfg);
            this.state = 'connected';
            this.stateDetail = '已连接，仅响应「收藏夹（Saved Messages）」里的本人消息';
            this.qr = { ...defaultQr('已恢复现有 Telegram 登录'), status: 'connected' };
            this.loginAbort = null;
          }
          settleFirst();
          return;
        }

        const user = await t.loginWithQr({
          signal: ctrl.signal,
          onQrCode: ({ url, expiresAt }) => {
            if (loginGen !== this.loginGen || ctrl.signal.aborted) return;
            if (!url.startsWith('tg://login?token=')) return;
            const matrix = qrMatrixForUrl(url);
            this.qr = {
              ...this.qr,
              status: this.qr.status === 'password' ? 'password' : 'waiting',
              url,
              matrix,
              expiresAt,
              message: this.qr.status === 'password'
                ? this.qr.message
                : '请用手机 Telegram「设置 → 设备 → 扫描二维码」扫码授权',
            };
            settleFirst();
          },
        });

        if (loginGen !== this.loginGen || ctrl.signal.aborted) return;
        this.self = user;
        this.cfg.sessionString = t.getSessionString();
        this.cfg.enabled = true;
        persistTelegramConfig(this.cfg);
        this.state = 'connected';
        this.stateDetail = '已连接，仅响应「收藏夹（Saved Messages）」里的本人消息';
        this.qr = {
          ...defaultQr(`扫码登录成功，已连接 ${accountLabelOf(this.self) || '你的 Telegram 账号'}`),
          status: 'connected',
          passwordAttempts: this.qr.passwordAttempts,
        };
        this.loginAbort = null;
        runtime().audit.append({ traceId: `tg:login:${user.id}`, actor: 'human', action: 'Telegram 扫码授权登录成功', decision: 'allow', detail: { accountIdTail: user.id.slice(-4) } });
        settleFirst();
      } catch (err) {
        settleFirst();
        if (loginGen !== this.loginGen) return;
        const aborted = ctrl.signal.aborted || (err instanceof Error && (err.name === 'AbortError' || err.message === 'AUTH_USER_CANCEL'));
        if (this.transport === t) await this.stopTransportOnly();
        this.loginAbort = null;
        this.state = 'disabled';
        if (aborted) {
          this.qr = { ...this.qr, status: 'cancelled', url: '', matrix: [], message: '已取消扫码登录' };
        } else {
          this.qr = { ...this.qr, status: 'error', url: '', matrix: [], message: friendlyTelegramError(err) };
          this.state = 'error';
          this.stateDetail = friendlyTelegramError(err);
        }
      }
    })();
    void run.catch(() => undefined);

    await Promise.race([
      firstQr,
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 15_000);
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
    if (this.qr.status === 'connecting') {
      this.qr = {
        ...this.qr,
        message: proxyNote
          ? `仍在连接 Telegram（${proxyNote}）…如长时间无二维码，请确认代理软件正在运行`
          : '仍在连接 Telegram 服务器…当前网络可能需要开启代理，或在下方「网络代理」填写 socks5:// 地址',
      };
    }
    return this.view();
  }

  submitQrPassword(password: string): TelegramViewDto {
    const pw = typeof password === 'string' ? password : '';
    if (!pw) return this.view();
    const t = this.transport;
    const prevAttempts = this.qr.passwordAttempts;
    const ok = t ? t.submitTwoFactorPassword(pw) : false;
    if (!ok) {
      this.qr = { ...this.qr, message: '当前不在等待两步验证密码阶段' };
    } else if (this.qr.passwordAttempts === prevAttempts) {
      this.qr = { ...this.qr, status: 'password', message: '正在校验两步验证密码…' };
    }
    return this.view();
  }

  cancelQrLogin(): TelegramViewDto {
    const hadLogin = Boolean(this.loginAbort) || this.qr.status === 'waiting' || this.qr.status === 'password' || this.qr.status === 'connecting';
    this.cancelQrInternal(true);
    if (hadLogin && this.state !== 'connected') {
      void this.stopTransportOnly();
      if (!this.cfg.sessionString) this.state = 'disabled';
      this.stateDetail = this.cfg.sessionString ? '已停止登录流程' : '未登录：请扫码登录你的 Telegram 账号';
    }
    return this.view();
  }

  private cancelQrInternal(markCancelled: boolean): void {
    this.loginGen++;
    if (this.loginAbort) {
      try { this.loginAbort.abort(); } catch { /* ignore */ }
      this.loginAbort = null;
    }
    if (markCancelled) {
      this.qr = { ...this.qr, status: 'cancelled', url: '', matrix: [], expiresAt: 0, message: '已取消扫码登录' };
    } else if (this.qr.status === 'waiting' || this.qr.status === 'password' || this.qr.status === 'connecting') {
      this.qr = defaultQr('');
    }
  }

  async logout(): Promise<TelegramViewDto> {
    this.cancelQrInternal(false);
    this.transportGen++;
    const t = this.transport;
    this.transport = null;
    if (t) {
      try { await t.logout(); } catch { /* 远端注销失败也强制清本地 session */ }
      try { await t.stop(); } catch { /* ignore */ }
    }
    this.cfg.sessionString = '';
    this.cfg.enabled = false;
    persistTelegramConfig(this.cfg);
    this.self = null;
    this.state = 'disabled';
    this.stateDetail = '已退出 Telegram 登录并注销本机授权';
    this.qr = defaultQr('已退出登录');
    this.messaging.reset();
    runtime().audit.append({ traceId: `tg:logout:${Date.now().toString(36)}`, actor: 'human', action: '退出 Telegram 登录并注销本机授权', decision: 'allow' });
    return this.view();
  }

  handleMessage(e: TelegramIncomingMessage): Promise<void> {
    return this.messaging.handleMessage(e);
  }

  tick(): Promise<void> {
    return this.messaging.tick();
  }
}

let defaultFactoryCache: TelegramTransportFactory | null = null;
async function defaultTelegramTransportFactory(): Promise<TelegramTransportFactory> {
  if (!defaultFactoryCache) {
    const mod = await import('./mtproto-transport.js');
    defaultFactoryCache = mod.createTelegramTransport;
  }
  return defaultFactoryCache;
}

let singleton: TelegramChannel | null = null;

export function initTelegramChannel(deps: TelegramBridgeDeps): TelegramChannel {
  if (!singleton) singleton = new TelegramChannel(deps);
  return singleton;
}

export function getTelegramChannel(): TelegramChannel {
  if (!singleton) {
    singleton = new TelegramChannel(createUnavailableBridgeDeps());
  }
  return singleton;
}

export function resetTelegramChannelForTest(): void {
  singleton = null;
  resetTelegramConfigMemoryForTest();
}
