/**
 * 飞书通道设置路由（全部挂在 /settings/feishu 下，由 authorizeCollabRoute 自动限定 owner 专属）。
 */
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { getFeishuChannel } from '../../integrations/feishu-channel.js';

export function createFeishuRoutes(): RouteDef[] {
  return [
    {
      method: 'GET',
      pattern: '/settings/feishu',
      handler: (_req, res) => json(res, 200, getFeishuChannel().view()),
    },
    {
      method: 'PATCH',
      pattern: '/settings/feishu',
      handler: async (req, res) => {
        const body = await readBody(req);
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled 必须是布尔值' });
        if (body.domain !== undefined && body.domain !== 'feishu' && body.domain !== 'lark') return json(res, 400, { error: 'domain 只能是 feishu 或 lark' });
        const view = await getFeishuChannel().updateConfig(body);
        json(res, 200, view);
      },
    },
    {
      method: 'POST',
      pattern: '/settings/feishu/test',
      handler: async (req, res) => {
        const body = await readBody(req);
        const r = await getFeishuChannel().testConnection({
          ...(typeof body.appId === 'string' ? { appId: body.appId } : {}),
          ...(typeof body.appSecret === 'string' ? { appSecret: body.appSecret } : {}),
          ...(typeof body.domain === 'string' ? { domain: body.domain } : {}),
        });
        json(res, 200, r);
      },
    },
    {
      method: 'POST',
      pattern: '/settings/feishu/bind-code',
      handler: (_req, res) => json(res, 200, getFeishuChannel().rotateBindCode()),
    },
    {
      method: 'POST',
      pattern: '/settings/feishu/unbind',
      handler: async (req, res) => {
        const body = await readBody(req);
        if (typeof body.openId !== 'string' || !body.openId) return json(res, 400, { error: '缺少 openId' });
        json(res, 200, getFeishuChannel().unbind(body.openId));
      },
    },
    {
      method: 'POST',
      pattern: '/settings/feishu/qr/start',
      handler: async (_req, res) => {
        try {
          json(res, 200, await getFeishuChannel().startQrRegistration());
        } catch (e) {
          json(res, 502, { error: e instanceof Error ? e.message : '获取飞书二维码失败' });
        }
      },
    },
    {
      method: 'GET',
      pattern: '/settings/feishu/qr',
      handler: (_req, res) => json(res, 200, getFeishuChannel().qrStatus()),
    },
    {
      method: 'POST',
      pattern: '/settings/feishu/qr/cancel',
      handler: (_req, res) => json(res, 200, getFeishuChannel().cancelQrRegistration()),
    },
  ];
}
