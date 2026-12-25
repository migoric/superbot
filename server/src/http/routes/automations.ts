/**
 * 定时自动化与外部 Webhook 管理路由。
 */
import type { HttpServices } from '../services.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { runtime } from '../../runtime/index.js';
import { DEFAULT_SPACE_ID, checkMemberQuota, recordTaskRequester } from '../../collab/collab-store.js';
import { findBot } from '../../bots/bots.js';
import {
  addAutomation, findAutomation, listAutomations, parseAutomation, recordAutomationRun,
  removeAutomation, setAutomationEnabled, updateAutomation,
} from '../../automations/automations.js';
import { normalizePrecheck } from '../../automations/precheck.js';
import {
  createWebhook, findWebhookDto, listWebhooks, removeWebhook, rotateWebhookToken, updateWebhook,
} from '../../automations/webhooks.js';
import { localBridgeAvailable } from '../../bridge/mac.js';

export function createAutomationRoutes(s: HttpServices): RouteDef[] {
  const { runner, mock: MOCK, submitTask } = s;
  return [
  {
    method: 'GET',
    pattern: '/automations',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const records = (await runner.list()) as unknown as Array<Record<string, unknown>>;
      const statusById = new Map(records.map((r) => [String(r.taskId ?? ''), String(r.status ?? '')]));
      json(res, 200, {
      automations: listAutomations().filter((a) => (a.spaceId ?? DEFAULT_SPACE_ID) === spaceId).map((a) => ({
        ...a,
        runs: (a.runs ?? []).map((r) => ({ ...r, status: r.taskId ? statusById.get(r.taskId) ?? r.status ?? null : r.status ?? null })),
        lastStatus: a.lastTaskId ? statusById.get(a.lastTaskId) ?? null : null,
      })),
      });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/automations',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      const rawBot = typeof body.botId === 'string' ? body.botId.trim() : '';
      const target = rawBot && rawBot !== 'assistant' ? findBot(rawBot) : undefined;
      if (rawBot && rawBot !== 'assistant' && !target) return json(res, 400, { error: `没有叫「${rawBot}」的专员` });
      try {
      if (body.schedule && typeof body.schedule === 'object') {
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        if (title.length < 2) return json(res, 400, { error: '缺少 automation 指令标题（title）' });
        const precheck = normalizePrecheck(body.precheck);
        const automation = addAutomation({ title, schedule: body.schedule as never, botId: target?.id ?? null, createdByName: identity.name, spaceId, ...(precheck ? { precheck } : {}) });
        await s.rebuildRouter();
        json(res, 201, { automation });
        return;
      }
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      const parsed = parseAutomation(text);
      if (!parsed) {
        return json(res, 400, { error: '没听出时间：试着说「每天早上 9 点，把昨天的工作区改动汇总成几句话发给我」' });
      }
      const automation = addAutomation({ title: parsed.title, schedule: parsed.schedule, botId: target?.id ?? null, createdByName: identity.name, spaceId });
      await s.rebuildRouter();
      json(res, 201, { automation });
      } catch (e) {
      const status = (e as { statusCode?: number }).statusCode ?? 400;
      json(res, status, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    },
  },
  {
    method: 'PATCH',
    pattern: '/automations/:id',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const autoPatchId = params.id;
      const existingAuto = findAutomation(autoPatchId);
      if (!existingAuto || (existingAuto.spaceId ?? DEFAULT_SPACE_ID) !== spaceId) return json(res, 404, { error: '自动化不存在' });
      const body = await readBody(req);
      try {
      if (typeof body.botId === 'string' && body.botId && body.botId !== 'assistant' && !findBot(body.botId)) {
        return json(res, 400, { error: `没有叫「${body.botId}」的专员` });
      }
      const patchBody: { title?: unknown; botId?: unknown; schedule?: unknown; enabled?: unknown; precheck?: import('../../automations/automations.js').AutomationPrecheck | null } = {
        title: body.title,
        botId: body.botId,
        schedule: body.schedule,
        enabled: body.enabled,
      };
      if (body.precheck !== undefined) patchBody.precheck = body.precheck === null ? null : normalizePrecheck(body.precheck);
      const cleanPatch = Object.fromEntries(Object.entries(patchBody).filter(([, v]) => v !== undefined));
      const updated = updateAutomation(autoPatchId, cleanPatch);
      if (!updated) return json(res, 404, { error: '自动化不存在' });
      await s.rebuildRouter();
      json(res, 200, { automation: updated });
      } catch (e) {
      const status = (e as { statusCode?: number }).statusCode ?? 400;
      json(res, status, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/automations/:id/run',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const a = findAutomation(params.id);
      if (!a || (a.spaceId ?? DEFAULT_SPACE_ID) !== spaceId) return json(res, 404, { error: '自动化不存在' });
      const quota = checkMemberQuota(identity);
      if (!quota.ok) return json(res, quota.status, { error: quota.error });
      if (a.botId === 'ops' && !MOCK && !localBridgeAvailable()) return json(res, 409, { error: '小操的本机界面执行桥当前不可用，无法运行该自动化' });
      const record = await submitTask(a.title, { source: 'automation', botId: a.botId ?? undefined, contextId: `auto-${a.id}`, spaceId });
      recordTaskRequester(record.taskId, identity, spaceId);
      runtime().audit.append({
      traceId: record.taskId,
      actor: 'human',
      action: `手动触发定时：${a.title.slice(0, 48)}`,
      decision: 'record',
      detail: { automationId: a.id, by: identity.name, memberId: identity.id },
      });
      json(res, 202, { taskId: record.taskId, automation: recordAutomationRun(a.id, record.taskId, false, Date.now(), 'manual') });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/automations/:id/toggle',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const a = findAutomation(params.id);
      if (!a || (a.spaceId ?? DEFAULT_SPACE_ID) !== spaceId) return json(res, 404, { error: '自动化不存在' });
      const body = await readBody(req);
      const enabled = typeof body.enabled === 'boolean' ? body.enabled : !a.enabled;
      const updatedAuto = setAutomationEnabled(a.id, enabled);
      await s.rebuildRouter();
      json(res, 200, { automation: updatedAuto });
      return;
    },
  },
  {
    method: 'DELETE',
    pattern: '/automations/:id',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const delAuto = findAutomation(params.id);
      if (!delAuto || (delAuto.spaceId ?? DEFAULT_SPACE_ID) !== spaceId) return json(res, 404, { error: '自动化不存在' });
      if (!removeAutomation(delAuto.id)) return json(res, 404, { error: '自动化不存在' });
      await s.rebuildRouter();
      json(res, 200, { ok: true });
      return;
    },
  },
  {
    method: 'GET',
    pattern: '/webhooks',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      return json(res, 200, { webhooks: listWebhooks() });
    },
  },
  {
    method: 'POST',
    pattern: '/webhooks',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      const botId = typeof body.botId === 'string' && body.botId.trim() ? body.botId.trim() : null;
      if (botId && botId !== 'assistant' && !findBot(botId)) return json(res, 400, { error: `没有叫「${botId}」的专员` });
      try {
      const hookSpace = typeof body.spaceId === 'string' && body.spaceId.trim() ? body.spaceId.trim() : spaceId;
      const created = createWebhook({ ...body, spaceId: hookSpace, botId: botId === 'assistant' ? null : botId });
      runtime().audit.append({
        traceId: created.webhook.id,
        actor: 'human',
        action: `创建外部 Webhook：${created.webhook.name.slice(0, 48)}`,
        decision: 'record',
        detail: { webhookId: created.webhook.id, botId: created.webhook.botId },
      });
      return json(res, 201, created);
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'POST',
    pattern: '/webhooks/:id/rotate',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const rotated = rotateWebhookToken(params.id!);
      if (!rotated) return json(res, 404, { error: 'Webhook 不存在' });
      runtime().audit.append({
      traceId: rotated.webhook.id,
      actor: 'human',
      action: `轮换 Webhook 令牌：${rotated.webhook.name.slice(0, 48)}`,
      decision: 'record',
      detail: { webhookId: rotated.webhook.id },
      });
      return json(res, 200, rotated);
    },
  },
  {
    method: 'PATCH',
    pattern: '/webhooks/:id',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      const botId = body.botId;
      if (typeof botId === 'string' && botId.trim() && botId !== 'assistant' && !findBot(botId.trim())) {
      return json(res, 400, { error: `没有叫「${botId}」的专员` });
      }
      try {
      const webhook = updateWebhook(decodeURIComponent(params.id!), { ...body, ...(botId === 'assistant' ? { botId: null } : {}) });
      if (!webhook) return json(res, 404, { error: 'Webhook 不存在' });
      return json(res, 200, { webhook });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'DELETE',
    pattern: '/webhooks/:id',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      if (!removeWebhook(params.id!)) return json(res, 404, { error: 'Webhook 不存在' });
      return json(res, 200, { ok: true });
    },
  },
  ];
}
