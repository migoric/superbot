/**
 * 专员（Bot）增改查、长期规矩增删、助手市场与蜂巢视图路由。
 */
import type { HttpServices } from '../services.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { runtime } from '../../runtime/index.js';
import { createBot, deleteBot, findBot, listBots, updateBot } from '../../bots/bots.js';
import { addRule, allRules, removeRule, removeRulesForBot, rulesOf } from '../../bots/rules.js';
import { installMarket, listMarket } from '../../bots/market.js';
import { buildHive } from '../../bots/hive.js';
import { mockTaskIdSet } from '../../tasks/task-meta.js';
import { isMockRecord } from '../../tasks/task-space.js';
import { taskViewsOf } from '../../tasks/task-view.js';

export function createBotRoutes(s: HttpServices): RouteDef[] {
  const { runner, mock: MOCK } = s;
  const botViews = () => listBots().map((b) => ({ ...b, rules: rulesOf(b.id) }));
  return [
  {
    method: 'GET',
    pattern: '/bots',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      json(res, 200, { bots: botViews() });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/bots',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      try {
      const bot = createBot(body);
      await s.rebuildRouter();
      json(res, 201, { bot });
      } catch (e) {
      const status = (e as { statusCode?: number }).statusCode ?? 400;
      json(res, status, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/market/install',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      try {
      const res0 = installMarket(body.kind, body.id);
      await s.rebuildRouter();
      json(res, 201, { ...res0, bots: res0.bots.map((b) => ({ ...b, rules: rulesOf(b.id) })) });
      } catch (e) {
      const status = (e as { statusCode?: number }).statusCode ?? 400;
      json(res, status, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    },
  },
  {
    method: 'GET',
    pattern: '/market',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      json(res, 200, listMarket());
      return;
    },
  },
  {
    method: 'GET',
    pattern: '/hive',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const mockSet = MOCK ? new Set<string>() : mockTaskIdSet();
      const records = (taskViewsOf(await runner.list())).filter(
      (r) => !isMockRecord(r, mockSet),
      );
      json(res, 200, buildHive(records, listBots(), runner.inFlight, allRules()));
      return;
    },
  },
  {
    method: 'PATCH',
    pattern: '/bots/:id',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      try {
      const bot = updateBot(params.id, body);
      await s.rebuildRouter();
      json(res, 200, { bot: { ...bot, rules: rulesOf(bot.id) } });
      } catch (e) {
      const status = (e as { statusCode?: number }).statusCode ?? 400;
      json(res, status, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/bots/:botId/rules',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const botId = params.botId;
      if (!findBot(botId)) return json(res, 404, { error: '专员不存在' });
      const body = await readBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (text.length < 3) return json(res, 400, { error: '规矩太短了，写清楚以后要照做的那句' });
      const rule = addRule(botId, text);
      await s.rebuildRouter();
      const rt = runtime();
      rt.memory.writeFact(`rule:${botId}:${rule.id}`, rule.text, 'user', `rule:${botId}:${rule.id}`);
      rt.audit.append({
      traceId: `rule:${rule.id}`,
      actor: 'human',
      action: `记住规矩：${rule.text}`,
      decision: 'record',
      detail: { botId, source: 'profile' },
      });
      json(res, 201, { rule });
      return;
    },
  },
  {
    method: 'DELETE',
    pattern: '/bots/:id',
    handler: async (req, res, ctx) => {
      const { params } = ctx;
      try {
      const removed = deleteBot(params.id);
      const rules = removeRulesForBot(params.id);
      await s.rebuildRouter();
      const rt = runtime();
      for (const r of rules) rt.memory.revoke(`rule:${params.id}:${r.id}`);
      rt.audit.append({
        traceId: `bot_del:${params.id}`,
        actor: 'human',
        action: `删除自建专员「${removed.name}」`,
        decision: 'record',
        detail: { botId: params.id, removedRules: rules.length },
      });
      json(res, 200, { ok: true, id: removed.id });
      } catch (e) {
      const status = (e as { statusCode?: number }).statusCode ?? 400;
      json(res, status, { error: e instanceof Error ? e.message : String(e) });
      }
      return;
    },
  },
  {
    method: 'DELETE',
    pattern: '/bots/:botId/rules/:ruleId',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const botId = params.botId;
      const ruleId = params.ruleId;
      const ok = removeRule(botId, ruleId);
      if (!ok) return json(res, 404, { error: '没有这条规矩' });
      await s.rebuildRouter();
      const rt = runtime();
      rt.memory.revoke(`rule:${botId}:${ruleId}`);
      rt.audit.append({
      traceId: `rule:${ruleId}`,
      actor: 'human',
      action: `删除规矩（${botId}）`,
      decision: 'record',
      detail: { botId, ruleId },
      });
      json(res, 200, { ok: true });
      return;
    },
  },
  ];
}
