/**
 * MCP 反向桥：把 SuperBot 的多专员派活能力作为标准 MCP server 暴露给外部客户端（Cursor / Claude Code / 其他 agent）。
 *
 * - 直接挂进既有 http.Server 的 `/mcp` 路径（框架对非 /mcp 请求直接交回，close() 只摘监听不抢 server）；
 *   宿主自己的 HTTP 入口在 isMcpReverseActive() 为 true 时对 pathname === '/mcp' 直接放行。
 * - 只暴露两个明确无嵌套挂起语义的薄工具（提交任务立即返回 taskId、按 taskId 查结果），任务执行中的危险动作
 *   仍走 SuperBot 自己的审批挂起体系；不暴露任何 approval:'required' 工具（agentia 反向桥默认也不暴露）。
 * - 鉴权：复用宿主 authenticateCollabRequest，且要求 owner 角色；host 默认 127.0.0.1（除非用户开启局域网监听）。
 */
import { createMcpServer, type AgentTool, type McpServer, type TaskRecord } from '@migor/agentia';
import type { Server as HttpServer } from 'node:http';
import { siblingDataPath } from '../paths.js';
import { readJsonFileSafe, writeJsonAtomic } from '../runtime/safe-json.js';
import { isLoopbackRequest } from '../auth.js';
import { authenticateCollabRequest, DEFAULT_SPACE_ID, HOST_OWNER_ID, type CollabIdentity } from '../collab/collab-store.js';
import { activeRemoteApiKey } from '../settings/remote-access.js';
import { sharedMetricsSink } from '../runtime/rsi-evidence.js';
import type { HttpServices } from '../http/services.js';

const MCP_PATH = '/mcp';

interface ReverseState {
  enabled: boolean;
  handle: McpServer | null;
  mounting: Promise<McpServer> | null;
  httpServer: HttpServer | null;
  deps: HttpServices | null;
}

const state: ReverseState = { enabled: false, handle: null, mounting: null, httpServer: null, deps: null };

function prefFile(): string {
  return siblingDataPath('SUPERDESK_MCP_REVERSE_FILE', 'mcp-reverse.json');
}

function readEnabledPref(): boolean {
  const f = prefFile();
  if (f === ':memory:') return state.enabled;
  const res = readJsonFileSafe(f);
  return res.ok && (res.raw as { enabled?: unknown })?.enabled === true;
}

function writeEnabledPref(enabled: boolean): void {
  const f = prefFile();
  if (f === ':memory:') return;
  writeJsonAtomic(f, { enabled });
}

export function isMcpReverseActive(): boolean {
  return state.handle !== null;
}

function ownerIdentityForMcp(): CollabIdentity {
  return { id: HOST_OWNER_ID, name: 'MCP 外部客户端', role: 'owner', via: 'master', spaceId: DEFAULT_SPACE_ID };
}

function buildBridgeTools(deps: HttpServices): AgentTool[] {
  const delegate: AgentTool = {
    name: 'superbot_delegate',
    description: '把一项任务派给 SuperBot 多专员团队后台执行（立即返回 taskId，不阻塞等模型跑完；用 superbot_task_result 查询进度与结果）。适合查资料、写稿、翻译、代码分析等。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '任务描述（写清目标、背景与交付要求）' },
        botId: { type: 'string', description: '可选：指定专员 id（如 research / writer / translator）' },
        contextId: { type: 'string', description: '可选：承接上下文链 ID' },
        idempotencyKey: { type: 'string', description: '可选：幂等去重键（重投同键不会重复起任务）' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    run: async (input) => {
      const args = (input ?? {}) as { task?: unknown; botId?: unknown; contextId?: unknown; idempotencyKey?: unknown };
      const task = typeof args.task === 'string' ? args.task.trim().slice(0, 20_000) : '';
      if (!task) throw new Error('task 不能为空');
      const rec = await deps.submitTask(task, {
        source: 'mcp-client',
        ...(typeof args.botId === 'string' && args.botId.trim() ? { botId: args.botId.trim() } : {}),
        ...(typeof args.contextId === 'string' && args.contextId.trim() ? { contextId: args.contextId.trim() } : {}),
        ...(typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim() ? { idempotencyKey: args.idempotencyKey.trim() } : {}),
        spaceId: DEFAULT_SPACE_ID,
        requester: ownerIdentityForMcp(),
      }) as TaskRecord & { coalesced?: boolean };
      return JSON.stringify({ taskId: rec.taskId, status: rec.status, coalesced: Boolean(rec.coalesced), hint: '任务已在后台受理，调用 superbot_task_result 查询结果' });
    },
  };

  const resultTool: AgentTool = {
    name: 'superbot_task_result',
    description: '查询 SuperBot 任务的当前状态与结果文本（非终态返回 status 与等待原因，不阻塞长等）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'superbot_delegate 返回的任务 ID' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    run: async (input) => {
      const taskId = String((input as { taskId?: unknown })?.taskId ?? '').trim();
      if (!taskId) throw new Error('taskId 不能为空');
      const rec = await deps.runner.poll(taskId);
      if (!rec) throw new Error(`任务不存在：${taskId}`);
      const res = (rec.result ?? {}) as { finalText?: unknown; stopReason?: unknown };
      const text = typeof res.finalText === 'string' ? res.finalText : '';
      return JSON.stringify({
        taskId: rec.taskId,
        status: rec.status,
        ...(rec.status === 'suspended' ? { suspendedReason: (rec as { suspendedReason?: unknown }).suspendedReason ?? null, wakeAt: (rec as { wakeAt?: unknown }).wakeAt ?? null } : {}),
        stopReason: res.stopReason ?? null,
        text: text.length > 16_000 ? `${text.slice(0, 16_000)}\n…（正文过长已截断，可在 SuperBot 详情页查看全文）` : text,
        ...(rec.error ? { error: String((rec.error as { message?: unknown })?.message ?? '任务失败').slice(0, 400) } : {}),
      });
    },
  };

  return [delegate, resultTool];
}

async function mountBridge(deps: HttpServices, httpServer: HttpServer): Promise<McpServer> {
  if (state.handle) return state.handle;
  if (state.mounting) return state.mounting;
  const p = (async () => {
    const handle = createMcpServer({ tools: buildBridgeTools(deps) }, {
      transport: 'http',
      server: httpServer,
      path: MCP_PATH,
      name: 'superbot',
      sinks: [sharedMetricsSink()],
      traceLimits: { maxEvents: 200 },
      maxEventChars: 2_000,
      maxToolResultChars: 20_000,
      toolTimeoutMs: 30_000,
      exposeApprovalRequiredTools: false,
      auth: (req) => {
        const rawKey = req.headers['x-api-key'];
        const key = Array.isArray(rawKey) ? rawKey[0] : rawKey;
        const r = authenticateCollabRequest(key, isLoopbackRequest(req), process.env.API_KEY);
        if (!r.ok || r.identity.role !== 'owner') throw new Error('unauthorized');
        return true;
      },
    });
    await handle.ready;
    state.handle = handle;
    state.enabled = true;
    state.httpServer = httpServer;
    state.deps = deps;
    return handle;
  })().finally(() => { state.mounting = null; });
  state.mounting = p;
  return p;
}

export async function initMcpReverse(deps: HttpServices, httpServer: HttpServer): Promise<void> {
  if (readEnabledPref()) {
    try {
      await mountBridge(deps, httpServer);
    } catch (e) {
      console.error('[mcp-reverse] 启动恢复挂载失败：', e instanceof Error ? e.message : e);
    }
  }
}

export function mcpReverseInfo(hostOverride?: string) {
  const host = hostOverride && hostOverride !== '0.0.0.0' ? hostOverride : '127.0.0.1';
  const port = state.deps?.port ?? Number(process.env.PORT ?? 8788);
  return {
    enabled: isMcpReverseActive(),
    path: MCP_PATH,
    url: `http://${host}:${port}${MCP_PATH}`,
    tools: ['superbot_delegate', 'superbot_task_result'],
  };
}

export function mcpReverseStatus(s: HttpServices, opts: { includeKey?: boolean; loopback?: boolean } = {}) {
  const info = mcpReverseInfo(s.getListeningHost());
  const key = opts.includeKey && opts.loopback ? (process.env.API_KEY || activeRemoteApiKey(undefined) || '') : '';
  const headers: Record<string, string> = {};
  if (key) headers['x-api-key'] = key;
  else if (process.env.API_KEY) headers['x-api-key'] = '<填入你的 API Key（x-api-key）>';
  const config = {
    mcpServers: {
      superbot: {
        type: 'http',
        url: info.url,
        ...(Object.keys(headers).length ? { headers } : {}),
      },
    },
  };
  return {
    ...info,
    exposedTools: info.tools,
    configJson: JSON.stringify(config, null, 2),
    note: '外部客户端连接后只能提交任务与读取任务结果；危险工具审批仍由 SuperBot 原生挂起审批承接。',
  };
}

export async function setMcpReverseEnabled(enabled: boolean, deps: HttpServices, httpServer: HttpServer) {
  if (enabled) {
    await mountBridge(deps, httpServer);
  } else if (state.handle) {
    const h = state.handle;
    state.handle = null;
    await h.close();
  }
  state.enabled = enabled && isMcpReverseActive();
  writeEnabledPref(state.enabled);
  return mcpReverseStatus(deps);
}

export async function closeMcpReverse(): Promise<void> {
  if (!state.handle) return;
  const h = state.handle;
  state.handle = null;
  try { await h.close(); } catch { /* 忽略关闭异常 */ }
}
