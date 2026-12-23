/**
 * 真实远程推送通道：Bark（iPhone）、企业微信群机器人、通用 Webhook。
 *
 * 全部由后端直接发 HTTP POST —— 关掉桌面 App 窗口、锁屏放在一边，只要后端活着就能推到手机。
 * 推送纪律：
 * - 只发用户自己配置的 http(s) 地址，禁止重定向（避免把带 key 的 URL 或消息体转去别处）；
 * - 6 秒超时，单渠道失败不影响其它渠道；
 * - 审计/错误摘要只暴露渠道名与 HTTP 状态，绝不打印含 Bark key 的完整 URL。
 */
import type { RemoteNotifyPrefs } from './settings.js';

export interface RemoteSendResult {
  channel: 'bark' | 'wechat' | 'webhook';
  label: string;
  ok: boolean;
  status?: number;
  error?: string;
}

const CHANNEL_LABEL: Record<RemoteSendResult['channel'], string> = {
  bark: 'Bark',
  wechat: '企业微信',
  webhook: 'Webhook',
};

export function shouldNotifyKind(kind: 'approval' | 'failed' | 'done', events: RemoteNotifyPrefs['events']): boolean {
  if (events === 'all') return true;
  return kind === 'approval' || kind === 'failed';
}

async function postJson(url: string, payload: unknown, timeoutMs = 6000): Promise<{ status: number; text: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const text = (await res.text().catch(() => '')).slice(0, 200);
    return { status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendRemoteMessages(
  title: string,
  body: string,
  cfg: Pick<RemoteNotifyPrefs, 'barkUrl' | 'wechatWebhook' | 'webhookUrl'>,
): Promise<{ ok: boolean; results: RemoteSendResult[] }> {
  const jobs: Array<{ channel: RemoteSendResult['channel']; url: string; payload: unknown; bark?: boolean }> = [];
  if (cfg.barkUrl.trim()) {
    // Bark 支持 POST { title, body } 到 https://api.day.app/<key> 根地址
    jobs.push({
      channel: 'bark',
      url: cfg.barkUrl.trim().replace(/\/+$/, ''),
      payload: { title: title.slice(0, 100), body: body.slice(0, 500), group: 'SuperBot' },
      bark: true,
    });
  }
  if (cfg.wechatWebhook.trim()) {
    jobs.push({
      channel: 'wechat',
      url: cfg.wechatWebhook.trim(),
      payload: { msgtype: 'text', text: { content: `${title}\n${body}`.slice(0, 1500) } },
    });
  }
  if (cfg.webhookUrl.trim()) {
    jobs.push({
      channel: 'webhook',
      url: cfg.webhookUrl.trim(),
      payload: { title: title.slice(0, 100), body: body.slice(0, 1000), source: 'superbot', at: Date.now() },
    });
  }

  const results = await Promise.all(
    jobs.map(async (j): Promise<RemoteSendResult> => {
      const label = CHANNEL_LABEL[j.channel];
      try {
        const { status, text } = await postJson(j.url, j.payload);
        // Bark 与企业微信成功都返回 JSON code=0；非 2xx 或 code 非 0 算失败
        let bizOk = status >= 200 && status < 300;
        let detail = text;
        try {
          const parsed = JSON.parse(text) as { code?: number; errcode?: number; message?: string; errmsg?: string };
          if (j.bark && typeof parsed.code === 'number') {
            bizOk = bizOk && parsed.code === 200;
            if (!bizOk) detail = parsed.message || text;
          }
          if (j.channel === 'wechat' && typeof parsed.errcode === 'number') {
            bizOk = bizOk && parsed.errcode === 0;
            if (!bizOk) detail = parsed.errmsg || text;
          }
        } catch {
          // 非 JSON 响应只要 HTTP 2xx 即视为送达
        }
        if (!bizOk) {
          return { channel: j.channel, label, ok: false, status, error: `HTTP ${status}${detail ? `：${detail.slice(0, 80)}` : ''}` };
        }
        return { channel: j.channel, label, ok: true, status };
      } catch (e) {
        const raw = e instanceof Error ? e.message : String(e);
        const reason = raw.includes('abort') ? '请求超时（6 秒无响应）' : '网络连接失败';
        return { channel: j.channel, label, ok: false, error: reason };
      }
    }),
  );
  return { ok: results.length > 0 && results.every((r) => r.ok), results };
}
