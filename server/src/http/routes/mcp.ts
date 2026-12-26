/**
 * MCP 扩展工具（正向桥）与「暴露 SuperBot 为 MCP server」（反向桥）管理路由。
 * 权限：ownerOnly（在 collab-store.ts authorizeCollabRoute 统一收口）。
 */
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import type { HttpServices } from '../services.js';
import { runtime } from '../../runtime/index.js';
import { isLoopbackRequest } from '../../auth.js';
import {
  listMcpServers, createMcpServerEntry, updateMcpServerEntry, removeMcpServerEntry,
  connectMcpServer, importMcpServersJson, mcpConnectionSummary,
} from '../../mcp/mcp-manager.js';
import { mcpReverseStatus, setMcpReverseEnabled } from '../../mcp/mcp-reverse.js';

function errStatus(e: unknown): number {
  const s = (e as { status?: unknown })?.status;
  return typeof s === 'number' && s >= 400 && s < 600 ? s : 400;
}

export function createMcpRoutes(s: HttpServices): RouteDef[] {
  return [
    {
      method: 'GET',
      pattern: '/mcp/servers',
      handler: async (_req, res, ctx) => {
        return json(res, 200, {
          servers: listMcpServers(),
          summary: mcpConnectionSummary(),
          reverse: mcpReverseStatus(s, { includeKey: ctx.url.searchParams.get('includeKey') === '1', loopback: isLoopbackRequest(_req) }),
        });
      },
    },
    {
      method: 'POST',
      pattern: '/mcp/servers',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          const server = await createMcpServerEntry(body);
          await s.rebuildRouter();
          runtime().audit.append({
            traceId: `mcp:${server.id}`,
            actor: 'human',
            action: `新增 MCP 连接器：${server.name}（${server.status}，工具 ${server.toolCount} 个）`,
            decision: 'record',
            detail: { transport: server.transport, requireApproval: server.requireApproval, status: server.status },
          });
          return json(res, 200, { server, servers: listMcpServers() });
        } catch (e) {
          return json(res, errStatus(e), { error: e instanceof Error ? e.message : String(e) });
        }
      },
    },
    {
      method: 'POST',
      pattern: '/mcp/servers/import',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          const result = await importMcpServersJson(body);
          await s.rebuildRouter();
          return json(res, 200, { ...result, servers: listMcpServers() });
        } catch (e) {
          return json(res, errStatus(e), { error: e instanceof Error ? e.message : String(e) });
        }
      },
    },
    {
      method: 'POST',
      pattern: '/mcp/servers/:id/update',
      handler: async (req, res, ctx) => {
        try {
          const body = await readBody(req);
          const server = await updateMcpServerEntry(ctx.params.id, body);
          await s.rebuildRouter();
          return json(res, 200, { server, servers: listMcpServers() });
        } catch (e) {
          return json(res, errStatus(e), { error: e instanceof Error ? e.message : String(e) });
        }
      },
    },
    {
      method: 'POST',
      pattern: '/mcp/servers/:id/toggle',
      handler: async (req, res, ctx) => {
        try {
          const body = await readBody(req);
          const cur = listMcpServers().find((x) => x.id === ctx.params.id);
          if (!cur) return json(res, 404, { error: 'MCP server 不存在' });
          const enabled = typeof body.enabled === 'boolean' ? body.enabled : !cur.enabled;
          const server = await updateMcpServerEntry(ctx.params.id, { enabled });
          await s.rebuildRouter();
          return json(res, 200, { server, servers: listMcpServers() });
        } catch (e) {
          return json(res, errStatus(e), { error: e instanceof Error ? e.message : String(e) });
        }
      },
    },
    {
      method: 'POST',
      pattern: '/mcp/servers/:id/refresh',
      handler: async (_req, res, ctx) => {
        try {
          await connectMcpServer(ctx.params.id);
          await s.rebuildRouter();
          const server = listMcpServers().find((x) => x.id === ctx.params.id);
          if (!server) return json(res, 404, { error: 'MCP server 不存在' });
          return json(res, 200, { server, servers: listMcpServers() });
        } catch (e) {
          return json(res, errStatus(e), { error: e instanceof Error ? e.message : String(e) });
        }
      },
    },
    {
      method: 'DELETE',
      pattern: '/mcp/servers/:id',
      handler: async (_req, res, ctx) => {
        const ok = await removeMcpServerEntry(ctx.params.id);
        if (!ok) return json(res, 404, { error: 'MCP server 不存在' });
        await s.rebuildRouter();
        return json(res, 200, { ok: true, servers: listMcpServers() });
      },
    },
    {
      method: 'GET',
      pattern: '/mcp/reverse',
      handler: async (req, res) => {
        return json(res, 200, mcpReverseStatus(s, {
          includeKey: new URL(req.url ?? '/', 'http://localhost').searchParams.get('includeKey') === '1',
          loopback: isLoopbackRequest(req),
        }));
      },
    },
    {
      method: 'POST',
      pattern: '/mcp/reverse',
      handler: async (req, res) => {
        const body = await readBody(req);
        if (typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled 必须是布尔值' });
        try {
          const httpServer = (s as HttpServices & { httpServer?: import('node:http').Server }).httpServer;
          if (!httpServer) return json(res, 500, { error: 'HTTP server 句柄未就绪' });
          const status = await setMcpReverseEnabled(body.enabled, s, httpServer);
          runtime().audit.append({
            traceId: `mcp-reverse:${Date.now().toString(36)}`,
            actor: 'human',
            action: body.enabled ? '开启「暴露 SuperBot 为 MCP server」' : '关闭「暴露 SuperBot 为 MCP server」',
            decision: body.enabled ? 'confirm' : 'record',
          });
          return json(res, 200, status);
        } catch (e) {
          return json(res, 500, { error: e instanceof Error ? e.message : String(e) });
        }
      },
    },
  ];
}
