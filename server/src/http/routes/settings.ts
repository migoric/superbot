/**
 * 应用设置、远程配对、主模型配置、编程默认值、网关放权与主动打扰查询路由。
 */
import type { HttpServices } from '../services.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { resolve } from 'node:path';
import { runtime, gatewayPolicyView } from '../../runtime/index.js';
import { canMutateTrust, isLoopbackRequest } from '../../auth.js';
import {
  getAppSettings, updateAppSettings, getCodeDefaults, updateCodeDefaults,
  getRemoteNotify, validateRemoteNotifyDraft, type RemoteNotifyPrefs,
} from '../../settings/settings.js';
import { sendRemoteMessages } from '../../settings/remote-notify.js';
import { activeRemoteApiKey, getRemoteAccessStatus, updateRemoteAccess } from '../../settings/remote-access.js';
import {
  getRouterConfigStatus, testRouterConnection, listDiscoveredModelCandidates, applyDiscoveredModel,
  fetchModelsForRouter, saveRouterConfig, clearRouterConfig,
} from '../../settings/router-config.js';

export function createSettingsRoutes(s: HttpServices): RouteDef[] {
  const { trustApprover, port: PORT, projectRefs } = s;
  return [
  {
    method: 'GET',
    pattern: '/settings',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      return json(res, 200, getAppSettings());
    },
  },
  {
    method: 'PATCH',
    pattern: '/settings',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      try {
      return json(res, 200, updateAppSettings(body));
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'GET',
    pattern: '/settings/remote-access',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      return json(res, 200, { remoteAccess: getRemoteAccessStatus(s.getListeningHost(), PORT) });
    },
  },
  {
    method: 'POST',
    pattern: '/settings/remote-access/pairing-info',
    handler: async (req, res, ctx) => {
      // 专供 Mac 桌面「复制配对」一次拿到地址+密钥：仅本机回环可用，只读返回，绝不触发监听重绑定
      if (!isLoopbackRequest(req)) return json(res, 403, { error: '只能在运行服务的这台 Mac 上读取完整配对信息' });
      runtime().audit.append({
        traceId: `remote-access:pairing-info:${Date.now().toString(36)}`,
        actor: 'human',
        action: '本机读取完整局域网配对信息（复制配对）',
        decision: 'record',
      });
      return json(res, 200, {
        ok: true,
        remoteAccess: getRemoteAccessStatus(s.getListeningHost(), PORT),
        apiKey: activeRemoteApiKey(undefined) ?? null,
      });
    },
  },
  {
    method: 'POST',
    pattern: '/settings/remote-access',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
              // 修改监听面会同时改变鉴权边界：即使手机持有有效 API Key，也不允许远程改这个开关。
              if (!isLoopbackRequest(req)) return json(res, 403, { error: '只能在运行服务的这台 Mac 上修改局域网配对设置' });
              const body = await readBody(req);
              if (typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled 必须是布尔值' });
              if (s.isRebindingRemote()) return json(res, 409, { error: '正在切换监听地址，请稍后再试' });
      const updated = updateRemoteAccess(body);
      runtime().audit.append({
      traceId: `remote-access:${Date.now().toString(36)}`,
      actor: 'human',
      action: updated.targetHost === '0.0.0.0' ? '开启局域网手机配对' : '关闭局域网手机配对',
      decision: 'record',
      detail: { enabled: body.enabled, rotatedKey: body.rotateKey === true, listeningHost: updated.targetHost },
      });
      json(res, 200, {
      remoteAccess: getRemoteAccessStatus(updated.targetHost, PORT),
      apiKey: updated.apiKey,
      requiresRebind: true,
      });
              s.scheduleRemoteRebind(updated.targetHost);
              return;
    },
  },
  {
    method: 'GET',
    pattern: '/settings/router',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      return json(res, 200, { router: getRouterConfigStatus() });
    },
  },
  {
    method: 'POST',
    pattern: '/settings/router/test',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      try {
      return json(res, 200, await testRouterConnection(body));
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'GET',
    pattern: '/settings/router/discover',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      try {
      const refresh = url.searchParams.get('refresh') === '1';
      return json(res, 200, { candidates: await listDiscoveredModelCandidates(refresh) });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'POST',
    pattern: '/settings/router/apply-discovered',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      try {
      const modelOverride = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
      const router = await applyDiscoveredModel(String(body.candidateId ?? ''), modelOverride);
      await s.rebuildRouter();
      runtime().audit.append({
        traceId: `router-discover:${Date.now().toString(36)}`,
        actor: 'human',
        action: `应用本机发现的模型配置：${router.model}`,
        decision: 'record',
        detail: { model: router.model, baseUrl: router.baseUrl, source: router.sourceLabel },
      });
      return json(res, 200, { router });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'POST',
    pattern: '/settings/router/models',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      try {
      return json(res, 200, await fetchModelsForRouter(body));
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'PATCH',
    pattern: '/settings/router',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      try {
      const router = await saveRouterConfig(body);
      await s.rebuildRouter();
      runtime().audit.append({
        traceId: `router-config:${Date.now().toString(36)}`,
        actor: 'human',
        action: `更新主模型配置：${router.model}`,
        decision: 'record',
        detail: { model: router.model, baseUrl: router.baseUrl, fallbackModels: router.fallbackModels, tested: body.test === true },
      });
      return json(res, 200, { router });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'DELETE',
    pattern: '/settings/router',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const router = clearRouterConfig();
      await s.rebuildRouter();
      return json(res, 200, { router });
    },
  },
  {
    method: 'GET',
    pattern: '/settings/code-defaults',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      return json(res, 200, { codeDefaults: getCodeDefaults() });
    },
  },
  {
    method: 'PATCH',
    pattern: '/settings/code-defaults',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      try {
      return json(res, 200, { codeDefaults: updateCodeDefaults(body) });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'POST',
    pattern: '/settings/notifications/test-remote',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      let cfg: RemoteNotifyPrefs;
      try {
      cfg = body.remoteNotify && typeof body.remoteNotify === 'object'
        ? validateRemoteNotifyDraft(body.remoteNotify as Record<string, unknown>)
        : getRemoteNotify();
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      const resOut = await sendRemoteMessages(
      'SuperBot 推送测试',
      '这条消息来自你的 Mac 后端：配置成功后，任务等你拍板、失败时会自动推到这里。',
      cfg,
      );
      if (resOut.results.length === 0) {
      return json(res, 400, { ok: false, results: [], error: '还没有填写任何推送地址（Bark / 企业微信 / Webhook 至少填一个）' });
      }
      runtime().audit.append({
      traceId: `push:test:${Date.now().toString(36)}`,
      actor: 'human',
      action: `测试远程推送：${resOut.results.map((r) => `${r.label}${r.ok ? '成功' : '失败'}`).join('、')}`,
      decision: resOut.ok ? 'record' : 'deny',
      detail: { results: resOut.results.map((r) => ({ channel: r.channel, ok: r.ok, status: r.status })) },
      });
      return json(res, 200, resOut);
    },
  },
  {
    method: 'GET',
    pattern: '/gateway/policy',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      trustApprover.poke();
      json(res, 200, gatewayPolicyView(projectRefs()));
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/gateway/trust',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      if (!canMutateTrust(req, process.env.API_KEY)) {
      return json(res, 403, { error: '放权变更仅允许本机回环或持有效 API_KEY 的请求' });
      }
      const body = await readBody(req);
      const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
      const cwd = typeof body.cwd === 'string' && body.cwd.trim().length > 0 ? body.cwd.trim() : undefined;
      if (typeof body.enabled !== 'boolean') {
      return json(res, 400, { error: 'enabled 必须是布尔值（true 开启免审批，false 收回放权）' });
      }
      try {
      const ttlMinutes =
        body.enabled === true && typeof body.ttlMinutes === 'number' && Number.isFinite(body.ttlMinutes)
          ? body.ttlMinutes
          : undefined;
      if (body.enabled && body.ttlMinutes !== undefined && ttlMinutes === undefined) {
        return json(res, 400, { error: 'ttlMinutes 必须是数字（1–1440 分钟）' });
      }
      if (ttlMinutes !== undefined && (ttlMinutes < 1 || ttlMinutes > 1440)) {
        return json(res, 400, { error: 'ttlMinutes 须在 1 到 1440 分钟之间' });
      }
      const before =
        tool === 'code_agent'
          ? cwd !== undefined && runtime().trustPolicy.isAutoApproved(tool, { cwd })
          : runtime().trustPolicy.isAutoApproved(tool);
      if (ttlMinutes !== undefined) {
        runtime().trustPolicy.grantTemp(tool, cwd, ttlMinutes * 60_000);
      } else {
        runtime().trustPolicy.setAutoApprove(tool, body.enabled, cwd);
      }
      if (before !== body.enabled || ttlMinutes !== undefined) {
        const baseLabel = gatewayPolicyView().trust.candidates.find((c) => c.name === tool)?.label ?? tool;
        const label = tool === 'code_agent' && cwd ? `${baseLabel} · 目录 ${resolve(cwd)}` : baseLabel;
        runtime().audit.append({
          traceId: cwd ? `trust:${tool}:${resolve(cwd)}` : `trust:${tool}`,
          actor: 'human',
          action: body.enabled
            ? ttlMinutes !== undefined
              ? `临时放权 ${ttlMinutes} 分钟：${label}（${tool}）`
              : `放权免审批：${label}（${tool}）`
            : `收回放权：${label}（${tool}）`,
          decision: body.enabled ? 'allow' : 'record',
          level: 'L2',
          detail: {
            reason: body.enabled
              ? ttlMinutes !== undefined
                ? `限时 ${ttlMinutes} 分钟内免审批，到期自动恢复每次人工批准，无需手动收回`
                : tool === 'code_agent'
                  ? '你显式确认对该目录开启免审批，仅精确匹配此目录的编程任务（任意编程引擎）自动批准，其他目录仍需你批准'
                  : '你显式确认开启，之后该工具调用将按规则自动批准；每次自动批准仍会单独记入审计'
              : '已恢复每次调用都需你亲自批准',
            tool,
            ...(tool === 'code_agent' && cwd ? { cwd: resolve(cwd) } : {}),
            ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
            autoApprove: body.enabled,
          },
        });
      }
      // 开启后立即扫一遍：当前正挂起等这批工具/目录的任务马上接着跑
      void trustApprover.tick().catch(() => undefined);
      return json(res, 200, { ok: true, trust: gatewayPolicyView(projectRefs()).trust });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'POST',
    pattern: '/proactive/channel',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      const importance = Number(body.importance ?? 0.5);
      const urgency = Number(body.urgency ?? 0.5);
      const quietHours = body.quietHours === true;
      json(res, 200, runtime().channelFor({ importance, urgency, quietHours }));
      return;
    },
  },
  ];
}
