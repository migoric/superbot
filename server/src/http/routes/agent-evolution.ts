/**
 * 自动专员（Agent）进化闭环 HTTP 路由：状态快照、参数配置、立即跑一轮、人工生命周期动作。
 * 全部路由位于 /agents/auto-evolution 前缀（与 /bots/:id 无匹配冲突），鉴权层已将 /agents 前缀纳入 owner 专属。
 */
import type { HttpServices } from '../services.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';

const HUMAN_ACTIONS = new Set(['promote', 'pause', 'resume', 'delete']);

export function createAgentEvolutionRoutes(s: HttpServices): RouteDef[] {
  return [
    {
      method: 'GET',
      pattern: '/agents/auto-evolution',
      handler: async (_req, res) => {
        if (!s.agentEvolution) return json(res, 503, { error: '专员自动进化引擎未挂载' });
        json(res, 200, await s.agentEvolution.snapshot());
      },
    },
    {
      method: 'POST',
      pattern: '/agents/auto-evolution/config',
      handler: async (req, res) => {
        if (!s.agentEvolution) return json(res, 503, { error: '专员自动进化引擎未挂载' });
        const body = await readBody(req);
        const patch = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
        if (!patch || Object.keys(patch).length === 0) return json(res, 400, { error: '请求体须为包含至少一个配置项的对象' });
        const p = s.agentEvolution.updateConfig(patch);
        if (!p.ok) return json(res, 400, { error: p.error });
        json(res, 200, { ok: true, snapshot: await p.snapshot });
      },
    },
    {
      method: 'POST',
      pattern: '/agents/auto-evolution/run',
      handler: async (_req, res) => {
        if (!s.agentEvolution) return json(res, 503, { error: '专员自动进化引擎未挂载' });
        const result = await s.agentEvolution.runOnceManual();
        json(res, 200, { ok: true, result, snapshot: await s.agentEvolution.snapshot() });
      },
    },
    {
      method: 'POST',
      pattern: '/agents/auto-evolution/action',
      handler: async (req, res) => {
        if (!s.agentEvolution) return json(res, 503, { error: '专员自动进化引擎未挂载' });
        const body = await readBody(req);
        const id = typeof body?.id === 'string' ? body.id.trim() : '';
        const action = typeof body?.action === 'string' ? body.action : '';
        if (!id || !HUMAN_ACTIONS.has(action)) return json(res, 400, { error: '需提供合法 id 与 action（promote / pause / resume / delete）' });
        const r = await s.agentEvolution.humanAction(id, action as 'promote' | 'pause' | 'resume' | 'delete');
        json(res, r.ok ? 200 : 400, { ...r, snapshot: await s.agentEvolution.snapshot() });
      },
    },
  ];
}
