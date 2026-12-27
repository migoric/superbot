/**
 * 飞书扫码一键创建应用（基于官方 Node SDK registerApp / OAuth 2.0 Device Authorization Grant）：
 * - 用户用手机飞书扫二维码确认后，自动拿到 App ID / App Secret 与扫码人 open_id；
 * - 只向确认页预填最小增量权限/事件/回调，且 createOnly=true（不覆盖已有应用配置）；
 * - 安全约束：只接受飞书官方 https 域名的授权链接；扫码接口绝不回传 Secret；
 *   进行中的会话重复点击直接复用；取消/超时/进程停止均中止轮询并清理定时器。
 */
import QRCode from 'qrcode';

export type QrRegisterOptions = {
  domain?: string;
  larkDomain?: string;
  source?: string;
  signal?: AbortSignal;
  onQRCodeReady: (info: { url: string; expireIn: number }) => void;
  onStatusChange?: (info: { status: string; interval?: number }) => void;
  appPreset?: { name?: string; desc?: string };
  addons?: {
    scopes?: { tenant?: string[] };
    events?: { items?: { tenant?: string[] } };
    callbacks?: { items?: string[] };
  };
  createOnly?: boolean;
};

export type QrRegisterResult = {
  client_id: string;
  client_secret: string;
  user_info?: { open_id?: string; tenant_brand?: 'feishu' | 'lark' };
};

export type QrRegistrar = (opts: QrRegisterOptions) => Promise<QrRegisterResult>;

export type FeishuQrStatus = 'idle' | 'waiting' | 'connected' | 'expired' | 'cancelled' | 'error';

export interface FeishuQrStatusDto {
  sessionId: string | null;
  status: FeishuQrStatus;
  url: string;
  matrix: string[];
  expireAt: number;
  message: string;
  appId: string;
}

interface QrSessionInternal {
  id: string;
  status: Exclude<FeishuQrStatus, 'idle'>;
  url: string;
  matrix: string[];
  expireAt: number;
  message: string;
  appId: string;
  controller: AbortController;
  settled: boolean;
}

const OFFICIAL_QR_HOSTS = new Set(['open.feishu.cn', 'accounts.feishu.cn', 'open.larksuite.com']);

export function isAllowedFeishuQrUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    if (!OFFICIAL_QR_HOSTS.has(u.hostname)) return false;
    return u.searchParams.has('user_code') || u.pathname.includes('launcher');
  } catch {
    return false;
  }
}

export function qrMatrixForUrl(url: string): string[] {
  const qr = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const rows: string[] = [];
  for (let r = 0; r < size; r++) {
    let line = '';
    for (let c = 0; c < size; c++) line += qr.modules.data[r * size + c] ? '1' : '0';
    rows.push(line);
  }
  return rows;
}

let cachedDefaultRegistrar: QrRegistrar | null = null;
function defaultRegistrar(opts: QrRegisterOptions): Promise<QrRegisterResult> {
  if (!cachedDefaultRegistrar) {
    cachedDefaultRegistrar = async (o) => {
      const lark = await import('@larksuiteoapi/node-sdk');
      return lark.registerApp(o) as Promise<QrRegisterResult>;
    };
  }
  return cachedDefaultRegistrar(opts);
}

export interface FeishuQrCallbacks {
  applyCredentials: (input: { appId: string; appSecret: string; domain: 'feishu' | 'lark'; openId?: string }) => Promise<void>;
}

export class FeishuQrManager {
  private session: QrSessionInternal | null = null;
  private registrar: QrRegistrar = defaultRegistrar;

  constructor(private readonly cb: FeishuQrCallbacks) {}

  setRegistrarForTest(fn: QrRegistrar | null): void {
    this.registrar = fn ?? defaultRegistrar;
  }

  private emptyDto(): FeishuQrStatusDto {
    return { sessionId: null, status: 'idle', url: '', matrix: [], expireAt: 0, message: '', appId: '' };
  }

  status(): FeishuQrStatusDto {
    const s = this.session;
    if (!s) return this.emptyDto();
    // 过期兜底：即便 SDK 的轮询尚未返回，也在过期时间后立刻标记过期并停止轮询
    if (s.status === 'waiting' && s.expireAt > 0 && Date.now() > s.expireAt) {
      s.settled = true;
      s.controller.abort();
      s.status = 'expired';
      s.message = '二维码已过期，请点击重新生成';
    }
    const waiting = s.status === 'waiting';
    return {
      sessionId: s.id,
      status: s.status,
      url: waiting ? s.url : '',
      matrix: waiting ? [...s.matrix] : [],
      expireAt: s.expireAt,
      message: s.message,
      appId: s.appId,
    };
  }

  async start(): Promise<FeishuQrStatusDto> {
    const cur = this.session;
    if (cur && cur.status === 'waiting' && Date.now() < cur.expireAt) return this.status();
    if (cur && !cur.settled) {
      cur.settled = true;
      cur.controller.abort();
    }

    const controller = new AbortController();
    const session: QrSessionInternal = {
      id: `qr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      status: 'waiting',
      url: '',
      matrix: [],
      expireAt: 0,
      message: '请用手机飞书扫码并确认创建',
      appId: '',
      controller,
      settled: false,
    };
    this.session = session;

    let qrReadyResolve!: () => void;
    let qrReadyReject!: (e: unknown) => void;
    const qrReady = new Promise<void>((resolve, reject) => {
      qrReadyResolve = resolve;
      qrReadyReject = reject;
    });
    let qrEmitted = false;

    const run = this.registrar({
      signal: controller.signal,
      source: 'superbot',
      // createOnly=true：落地页只走「新建应用」，防止误选已有应用覆盖其回调配置
      createOnly: true,
      appPreset: { name: 'SuperBot 助手', desc: '{user} 的 SuperBot 远程派活与审批机器人' },
      addons: {
        scopes: { tenant: ['im:message', 'im:message:send_as_bot'] },
        events: { items: { tenant: ['im.message.receive_v1'] } },
        callbacks: { items: ['card.action.trigger'] },
      },
      onQRCodeReady: (info) => {
        if (qrEmitted) return;
        if (!isAllowedFeishuQrUrl(info.url)) {
          qrReadyReject(new Error('飞书返回的授权地址不在官方域名白名单内，已拒绝展示二维码'));
          return;
        }
        qrEmitted = true;
        session.url = info.url;
        session.expireAt = Date.now() + Math.max(60, Math.min(900, info.expireIn || 600)) * 1000;
        try {
          session.matrix = qrMatrixForUrl(info.url);
          qrReadyResolve();
        } catch (e) {
          qrReadyReject(e);
        }
      },
    });

    run.then(
      (result) => {
        if (session.settled || this.session !== session) return;
        session.settled = true;
        void this.finishSuccess(session, result);
      },
      (err) => {
        const e = err as { code?: string; message?: string } | undefined;
        const code = typeof e?.code === 'string' ? e.code : '';
        const msg = typeof e?.message === 'string' ? e.message : String(err);
        if (!qrEmitted) qrReadyReject(err);
        if (session.settled || this.session !== session) return;
        session.settled = true;
        if (controller.signal.aborted || code === 'abort' || /aborted/i.test(msg)) {
          session.status = 'cancelled';
          session.message = '已取消扫码创建';
        } else if (code === 'expired_token' || /expired|timed out/i.test(code + ' ' + msg)) {
          session.status = 'expired';
          session.message = '二维码已过期，请点击重新生成';
        } else if (code === 'access_denied') {
          session.status = 'cancelled';
          session.message = '你在飞书中取消了授权，未做任何改动';
        } else {
          session.status = 'error';
          session.message = `扫码创建失败：${msg.slice(0, 160)}`;
        }
      },
    );

    try {
      await qrReady;
    } catch (e) {
      if (this.session === session) {
        session.settled = true;
        session.status = 'error';
        session.message = e instanceof Error ? e.message : '获取二维码失败，请稍后重试';
      }
    }
    return this.status();
  }

  private async finishSuccess(session: QrSessionInternal, result: QrRegisterResult): Promise<void> {
    if (!result?.client_id || !result?.client_secret) {
      session.status = 'error';
      session.message = '飞书未返回完整的应用凭证，请改用下方手动填写';
      return;
    }
    const openId = result.user_info?.open_id && result.user_info.open_id.startsWith('ou_') ? result.user_info.open_id : undefined;
    const domain = result.user_info?.tenant_brand === 'lark' ? 'lark' : 'feishu';
    try {
      await this.cb.applyCredentials({ appId: result.client_id, appSecret: result.client_secret, domain, ...(openId ? { openId } : {}) });
      session.appId = result.client_id;
      session.status = 'connected';
      session.message = openId
        ? '扫码创建成功：已自动填入凭证、绑定你的飞书账号并启动长连接'
        : '扫码创建成功：已自动填入凭证并启动长连接（如需授权请用下方绑定口令）';
    } catch (e) {
      session.status = 'error';
      session.message = `凭证已获取但保存失败：${e instanceof Error ? e.message.slice(0, 120) : String(e)}`;
    }
  }

  cancel(): FeishuQrStatusDto {
    const s = this.session;
    if (s && !s.settled) {
      s.settled = true;
      s.controller.abort();
      s.status = 'cancelled';
      s.message = '已取消扫码创建';
    }
    return this.status();
  }

  dispose(): void {
    this.cancel();
  }
}
