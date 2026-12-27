/**
 * 飞书官方 npm SDK 长连接传输实现（@larksuiteoapi/node-sdk WSClient）：
 * - 本机主动连飞书 WSS 网关，无需公网 IP/域名/回调 URL；
 * - 卡片按钮回调（card.action.trigger）返回值由 WSClient 直接回传飞书（toast + 原地刷新卡片）；
 * - 所有 SDK 调用非 0 code 显式抛错，便于上层审计与错误提示。
 */
import * as lark from '@larksuiteoapi/node-sdk';
import type {
  FeishuChannelConfig,
  FeishuConnState,
  FeishuTransport,
  FeishuTransportHandlers,
} from './feishu-channel.js';

function assertCodeOk(res: unknown, label: string): void {
  const r = (res ?? {}) as { code?: unknown; msg?: unknown };
  if (typeof r.code === 'number' && r.code !== 0) {
    throw new Error(`${label}失败（code=${r.code}：${String(r.msg ?? '').slice(0, 120)}）`);
  }
}

function asRecord(x: unknown): Record<string, unknown> {
  return x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
}

export function createLarkTransport(cfg: FeishuChannelConfig): FeishuTransport {
  const domain = cfg.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
  const client = new lark.Client({ appId: cfg.appId, appSecret: cfg.appSecret, domain, loggerLevel: lark.LoggerLevel.error });
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error });
  let ws: lark.WSClient | null = null;
  let stopped = false;

  async function sendInteractiveTo(target: { openId?: string; chatId?: string }, card: Record<string, unknown>): Promise<void> {
    const payload = JSON.stringify(card);
    if (target.openId) {
      const r = await client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: target.openId, msg_type: 'interactive', content: payload },
      });
      assertCodeOk(r, '发送飞书卡片');
      return;
    }
    if (target.chatId) {
      const r = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: target.chatId, msg_type: 'interactive', content: payload },
      });
      assertCodeOk(r, '发送飞书群卡片');
    }
  }

  return {
    async start(handlers: FeishuTransportHandlers): Promise<void> {
      dispatcher.register({
        'im.message.receive_v1': async (raw: unknown) => {
          if (stopped) return;
          const d = asRecord(raw);
          const sender = asRecord(asRecord(d.sender).sender_id);
          const message = asRecord(d.message);
          const header = asRecord(d.header);
          const senderOpenId = String(sender.open_id ?? '');
          // 忽略机器人自身或其它应用消息，防自触发循环
          if (String(asRecord(d.sender).sender_type ?? '') === 'bot') return;
          const msgType = String(message.message_type ?? '');
          if (msgType !== 'text' && msgType !== 'post') return;
          const content = typeof message.content === 'string' ? message.content : '';
          const mentions = Array.isArray(message.mentions) ? message.mentions : [];
          await handlers.onMessage({
            ...(typeof header.event_id === 'string' ? { eventId: header.event_id } : (typeof d.event_id === 'string' ? { eventId: d.event_id } : {})),
            messageId: String(message.message_id ?? ''),
            chatId: String(message.chat_id ?? ''),
            chatType: String(message.chat_type ?? '') === 'group' ? 'group' : 'p2p',
            senderOpenId,
            rawText: content,
            content,
            mentionedBot: mentions.length > 0 || content.includes('@_user_'),
          });
        },
        'card.action.trigger': async (raw: unknown) => {
          const d = asRecord(raw);
          const header = asRecord(d.header);
          const event = asRecord(d.event);
          // SDK 会把 header+event 平铺，也兼容未平铺的嵌套结构
          const operator = asRecord(d.operator ?? event.operator);
          const action = asRecord(d.action ?? event.action);
          const eventId = String(d.event_id ?? header.event_id ?? '');
          return handlers.onCardAction({
            ...(eventId ? { eventId } : {}),
            operatorOpenId: String(operator.open_id ?? ''),
            value: action.value,
          });
        },
      });

      ws = new lark.WSClient({
        appId: cfg.appId,
        appSecret: cfg.appSecret,
        domain,
        loggerLevel: lark.LoggerLevel.error,
        autoReconnect: true,
        onReady: () => { if (!stopped) handlers.onState('connected', '飞书长连接已就绪'); },
        onError: (err: Error) => { if (!stopped) handlers.onState('error', err.message.slice(0, 200)); },
        onReconnecting: () => { if (!stopped) handlers.onState('reconnecting', '连接断开，正在自动重连…'); },
        onReconnected: () => { if (!stopped) handlers.onState('connected', '飞书长连接已恢复'); },
      });
      const clientRef = ws;
      void clientRef.start({ eventDispatcher: dispatcher }).catch((err: unknown) => {
        if (!stopped) handlers.onState('error', err instanceof Error ? err.message.slice(0, 200) : String(err));
      });
      // 立即同步一次当前状态（start 是非阻塞后台握手时也能如实显示 connecting）
      const st = clientRef.getConnectionStatus().state as FeishuConnState | string;
      handlers.onState(st === 'connected' ? 'connected' : 'connecting', st === 'connected' ? '飞书长连接已就绪' : '正在连接飞书网关…');
    },

    async stop(): Promise<void> {
      stopped = true;
      const cur = ws;
      ws = null;
      if (cur) {
        try { cur.close({ force: true }); } catch { /* 关闭异常忽略 */ }
      }
    },

    async sendText(target: { openId?: string; chatId?: string }, text: string): Promise<void> {
      const content = JSON.stringify({ text: text.slice(0, 3_500) });
      if (target.openId) {
        const r = await client.im.message.create({
          params: { receive_id_type: 'open_id' },
          data: { receive_id: target.openId, msg_type: 'text', content },
        });
        assertCodeOk(r, '发送飞书消息');
        return;
      }
      if (target.chatId) {
        const r = await client.im.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { receive_id: target.chatId, msg_type: 'text', content },
        });
        assertCodeOk(r, '发送飞书群消息');
      }
    },

    async replyText(messageId: string, text: string): Promise<void> {
      const r = await client.im.message.reply({
        path: { message_id: messageId },
        data: { msg_type: 'text', content: JSON.stringify({ text: text.slice(0, 3_500) }) },
      });
      assertCodeOk(r, '回复飞书消息');
    },

    async sendCard(openId: string, card: Record<string, unknown>): Promise<void> {
      await sendInteractiveTo({ openId }, card);
    },

    async sendInteractive(target: { openId?: string; chatId?: string }, card: Record<string, unknown>): Promise<void> {
      await sendInteractiveTo(target, card);
    },
  };
}
