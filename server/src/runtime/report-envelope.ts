/** Router 子代理回报防注入信封：把 delegate/researcher/writer/translator 的回报包进不可信数据标记 */import type { CapabilityMiddleware } from '@migor/agentia';
import { wrapSubagentReportEnvelope } from './untrusted.js';
import { findBot } from '../bots/bots.js';

const REPORT_TOOLS = new Set(['researcher', 'writer', 'translator', 'delegate']);

export function createReportEnvelopeMiddleware(): CapabilityMiddleware {
  return async (call, next) => {
    const out = await next();
    const tool = call.capability.name;
    if (!REPORT_TOOLS.has(tool) || typeof out !== 'string' || !out.trim()) return out;
    if (out.includes('<<<UNTRUSTED_EXTERNAL_CONTENT')) return out;
    const botId = tool === 'delegate' && typeof (call.input as { botId?: unknown })?.botId === 'string' ? String((call.input as { botId: string }).botId) : tool;
    const label = findBot(botId)?.name ?? botId;
    return wrapSubagentReportEnvelope(label, out);
  };
}
