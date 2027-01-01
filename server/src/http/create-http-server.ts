/**
 * HTTP 服务装配：公开路由（鉴权前）→ 协作鉴权与角色路由权限 → 空间解析 → 领域路由分派。
 * 同时封装远程监听地址热切换（close → listen 新地址，失败自动回滚原地址）。
 */
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { isLoopbackRequest } from '../auth.js';
import {
  authenticateCollabRequest, authorizeCollabRoute, DEFAULT_SPACE_ID, getSpace, memberSpaceId,
} from '../collab/collab-store.js';
import { flushCollabEventWaiters } from '../collab/collab-events.js';
import { createRouter, json, type PublicRouteContext } from './router.js';
import { checkPrivateApiRequest } from './origin-guard.js';
import type { HttpServices } from './services.js';
import { createPublicRoutes } from './public-routes.js';
import { createCollabRoutes } from './routes/collab.js';
import { createDispatchRoutes } from './routes/dispatch.js';
import { createTaskRoutes } from './routes/tasks.js';
import { closeLiveStreams } from './routes/live-stream.js';
import { createSettingsRoutes } from './routes/settings.js';
import { createGovernanceRoutes } from './routes/governance.js';
import { createSkillRoutes } from './routes/skills.js';
import { createBotRoutes } from './routes/bots.js';
import { createAgentEvolutionRoutes } from './routes/agent-evolution.js';
import { createAutomationRoutes } from './routes/automations.js';
import { createCoderRoutes } from './routes/coders.js';
import { createMcpRoutes } from './routes/mcp.js';
import { createFeishuRoutes } from './routes/feishu.js';
import { createTelegramRoutes } from './routes/telegram.js';
import { isMcpReverseActive } from '../mcp/mcp-reverse.js';

export interface HttpServerBundle {
  server: HttpServer;
}

export function createHttpServer(initialHost: string, services: HttpServices, webRoot: string): HttpServerBundle {
  let listeningHost = initialHost;
  let rebindingRemote = false;

  // rebind 方法原地写回 services，使所有路由闭包里的 s 都拿到同一组回调
  Object.assign(services, {
    getListeningHost: () => listeningHost,
    isRebindingRemote: () => rebindingRemote,
    scheduleRemoteRebind: (targetHost: string) => {
      setTimeout(() => {
        const previousHost = listeningHost;
        rebindingRemote = true;
        // 先结束在途 SSE 长连接，否则 server.close() 会一直等它们自然断开导致切址卡死
        closeLiveStreams();
        void new Promise<void>((resolve) => server.close(() => resolve()))
          .then(() => new Promise<void>((resolveListen, rejectListen) => {
            const onError = (error: Error): void => rejectListen(error);
            server.once('error', onError);
            server.listen(services.port, targetHost, () => {
              server.off('error', onError);
              resolveListen();
            });
          }))
          .then(() => {
            listeningHost = targetHost;
            console.log(`[remote-access] 监听地址已切换为 http://${listeningHost}:${services.port}`);
          })
          .catch((error) => {
            console.error('[remote-access] 切换监听地址失败，正在恢复原地址：', error);
            server.listen(services.port, previousHost, () => { listeningHost = previousHost; });
          })
          .finally(() => { rebindingRemote = false; });
      }, 200);
    },
  });

  const publicRouter = createRouter<PublicRouteContext>(createPublicRoutes(services, webRoot));
  const authedRouter = createRouter([
    ...createCollabRoutes(services),
    ...createDispatchRoutes(services),
    ...createTaskRoutes(services),
    ...createSettingsRoutes(services),
    ...createGovernanceRoutes(services),
    ...createSkillRoutes(services),
    ...createAgentEvolutionRoutes(services),
    ...createBotRoutes(services),
    ...createAutomationRoutes(services),
    ...createCoderRoutes(services),
    ...createMcpRoutes(services),
    ...createFeishuRoutes(),
    ...createTelegramRoutes(),
  ]);

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const { pathname } = url;
      // MCP 反向桥启用时，/mcp 报文由 createMcpServer 挂在本 server 上的监听器独立应答（这里不再写响应）
      if (pathname === '/mcp' && isMcpReverseActive()) return;

      // 1) 免全局鉴权的公开端点（/healthz、/hooks/:id、静态 '/'）
      if (await publicRouter.dispatch(req, res, { url, pathname, params: {} })) return;

      // 1.5) 私有 API 边界：Host 白名单（防 DNS rebinding）+ Origin/Sec-Fetch-Site/Content-Type 防跨源 CSRF
      const originCheck = checkPrivateApiRequest(req);
      if (!originCheck.ok) {
        json(res, originCheck.status, { error: originCheck.error });
        return;
      }

      // 2) 协作身份认证与角色路由权限闸门
      const rawApiKey = req.headers['x-api-key'];
      const apiKeyHeader = Array.isArray(rawApiKey) ? rawApiKey[0] : rawApiKey;
      const auth = authenticateCollabRequest(apiKeyHeader, isLoopbackRequest(req), process.env.API_KEY);
      if (!auth.ok) {
        json(res, auth.status, { error: auth.error });
        return;
      }
      let identity = auth.identity;
      const routeAccess = authorizeCollabRoute(identity, req.method ?? 'GET', pathname);
      if (!routeAccess.ok) {
        json(res, routeAccess.status, { error: routeAccess.error });
        return;
      }
      // 空间解析：成员令牌强制绑定本人空间（忽略客户端伪造的 x-space-id）；主密钥/回环可用 x-space-id 或 ?spaceId= 切换空间
      const rawSpaceHeader = req.headers['x-space-id'];
      const requestedSpace = String(Array.isArray(rawSpaceHeader) ? rawSpaceHeader[0] : (rawSpaceHeader ?? '')).trim() || (url.searchParams.get('spaceId') ?? '').trim();
      let spaceId = identity.via === 'member' ? memberSpaceId(identity.id) : DEFAULT_SPACE_ID;
      if (identity.via !== 'member' && requestedSpace) {
        if (!getSpace(requestedSpace)) return json(res, 400, { error: `空间不存在：${requestedSpace}` });
        spaceId = requestedSpace;
      }
      identity = { ...identity, spaceId };

      // 3) 领域路由分派（未匹配落 404）
      if (await authedRouter.dispatch(req, res, { url, pathname, params: {}, identity, spaceId })) return;
      json(res, 404, { error: 'not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // agentia 排队段背压（TaskQueueFullError，自带 status=503）：按框架约定回 503 + Retry-After，不混成 400 入参错误
      if ((err as { name?: string })?.name === 'TaskQueueFullError') {
        res.setHeader('Retry-After', '5');
        return json(res, 503, { error: '任务排队已满，请稍后重试（已在跑和已排队的任务不受影响）', code: 'TASK_QUEUE_FULL' });
      }
      const rawStatus = (err as { status?: unknown })?.status;
      const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600
        ? rawStatus
        : (err as Error)?.name === 'TaskInputError' ? 400 : 500;
      if (!res.writableEnded) json(res, status, { error: msg });
    }
  });

  server.on('close', () => {
    closeLiveStreams();
    flushCollabEventWaiters();
  });
  services.httpServer = server;
  server.listen(services.port, initialHost, () => {
    console.log(`[superdesk] 统一入口已启动 http://${initialHost}:${services.port}  ${services.mock ? '(mock 模式)' : ''}`);
    console.log(`[superdesk] 任务持久化：${services.tasksFile}`);
  });

  return { server };
}
