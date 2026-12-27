/**
 * Telegram 通道设置路由（全部挂在 /settings/telegram 下，由 authorizeCollabRoute 自动限定 owner 专属）。
 * 包含 Bot Token 模式（/settings/telegram/bot*）与个人账号扫码模式（/settings/telegram/qr* 等）。
 */
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { getTelegramChannel, getTelegramBotChannel } from '../../channels/telegram/index.js';

export function createTelegramRoutes(): RouteDef[] {
  return [
    {
      method: 'GET',
      pattern: '/settings/telegram/bot',
      handler: (_req, res) => json(res, 200, getTelegramBotChannel().view()),
    },
    {
      method: 'PATCH',
      pattern: '/settings/telegram/bot',
      handler: async (req, res) => {
        const body = await readBody(req);
        for (const k of ['enabled', 'notifyEnabled', 'streamingEnabled']) {
          if (body[k] !== undefined && typeof body[k] !== 'boolean') return json(res, 400, { error: `${k} 必须是布尔值` });
        }
        if (body.botToken !== undefined && typeof body.botToken !== 'string') return json(res, 400, { error: 'botToken 必须是字符串' });
        if (body.proxyUrl !== undefined && typeof body.proxyUrl !== 'string') return json(res, 400, { error: 'proxyUrl 必须是字符串' });
        try {
          const prevMode = getTelegramBotChannel().view().mode;
          const view = await getTelegramBotChannel().updateConfig(body);
          if (body.mode !== undefined && body.mode !== prevMode) {
            if (view.mode === 'bot') await getTelegramChannel().stop();
            else await getTelegramChannel().restart();
          }
          json(res, 200, view);
        } catch (e) {
          json(res, 400, { error: e instanceof Error ? e.message : '配置无效' });
        }
      },
    },
    {
      method: 'POST',
      pattern: '/settings/telegram/bot/test',
      handler: async (req, res) => {
        const body = await readBody(req);
        const r = await getTelegramBotChannel().testConnection({
          ...(typeof body.botToken === 'string' ? { botToken: body.botToken } : {}),
          ...(typeof body.proxyUrl === 'string' ? { proxyUrl: body.proxyUrl } : {}),
        });
        json(res, 200, r);
      },
    },
    {
      method: 'POST',
      pattern: '/settings/telegram/bot/bind-code',
      handler: (_req, res) => json(res, 200, getTelegramBotChannel().rotateBindCode()),
    },
    {
      method: 'POST',
      pattern: '/settings/telegram/bot/unbind',
      handler: async (req, res) => {
        const body = await readBody(req);
        if (typeof body.userId !== 'string' || !body.userId) return json(res, 400, { error: '缺少 userId' });
        json(res, 200, getTelegramBotChannel().unbind(body.userId));
      },
    },
    {
      method: 'GET',
      pattern: '/settings/telegram',
      handler: (_req, res) => json(res, 200, getTelegramChannel().view()),
    },
    {
      method: 'PATCH',
      pattern: '/settings/telegram',
      handler: async (req, res) => {
        const body = await readBody(req);
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled 必须是布尔值' });
        if (body.notifyEnabled !== undefined && typeof body.notifyEnabled !== 'boolean') return json(res, 400, { error: 'notifyEnabled 必须是布尔值' });
        if (body.customApiId !== undefined && (typeof body.customApiId !== 'number' || !Number.isInteger(body.customApiId) || body.customApiId < 0)) {
          return json(res, 400, { error: 'customApiId 必须是非负整数（0 表示恢复默认）' });
        }
        if (body.proxyUrl !== undefined && typeof body.proxyUrl !== 'string') return json(res, 400, { error: 'proxyUrl 必须是字符串' });
        let view;
        try {
          view = await getTelegramChannel().updateConfig(body);
        } catch (e) {
          return json(res, 400, { error: e instanceof Error ? e.message : '配置无效' });
        }
        json(res, 200, view);
      },
    },
    {
      method: 'POST',
      pattern: '/settings/telegram/qr/start',
      handler: async (_req, res) => {
        try {
          json(res, 200, await getTelegramChannel().startQrLogin());
        } catch (e) {
          json(res, 502, { error: e instanceof Error ? e.message : '生成 Telegram 二维码失败' });
        }
      },
    },
    {
      method: 'POST',
      pattern: '/settings/telegram/qr/password',
      handler: async (req, res) => {
        const body = await readBody(req);
        if (typeof body.password !== 'string' || !body.password) return json(res, 400, { error: '请填写两步验证密码' });
        json(res, 200, getTelegramChannel().submitQrPassword(body.password));
      },
    },
    {
      method: 'POST',
      pattern: '/settings/telegram/qr/cancel',
      handler: (_req, res) => json(res, 200, getTelegramChannel().cancelQrLogin()),
    },
    {
      method: 'POST',
      pattern: '/settings/telegram/logout',
      handler: async (_req, res) => json(res, 200, await getTelegramChannel().logout()),
    },
  ];
}
