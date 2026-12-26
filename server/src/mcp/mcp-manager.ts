/**
 * MCP 正向桥管理器：把外部 MCP server（stdio / StreamableHTTP）的工具接进 Router 主菜单。
 *
 * 纪律与边界（对齐 agentia MCP 桥的契约）：
 * - 绝不在 createApp 装配期 await MCP 握手：连接器是惰性构造，后台异步握手；Router 重建时同步读取「已就绪」的 AgentTool[] 缓存。
 * - 单个 server 连接失败不影响任务派活与其他 server：标记 error 并给出原因，菜单里不挂死工具。
 * - 通过 createApp({ tools }) 裸工具缝追加进主菜单：与本地工具同过中间件链（审计/防打转/资源锁/追踪）、同进装配期重名查重。
 * - 不把 MCP 工具塞进 DI providers 或 SubAgent 的字符串 tools 引用（agentia 明确不支持 MCP 工具进 DI）。
 * - requireApproval 包装成 `approval: 'required'`，挂起审批完全走 agentia 原生 AsyncRunner HITL（而非进程内 await）。
 * - env / headers 密钥不回传明文：GET 返回掩码；更新时值为掩码表示保留旧值。落盘原子写 + 0600。
 */
import {
  mcpTools,
  createStdioMcpConnector,
  createStreamableHttpMcpConnector,
  type AgentTool,
  type McpConnector,
} from '@migor/agentia';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { siblingDataPath } from '../paths.js';
import { readJsonFileSafe, writeJsonAtomic } from '../runtime/safe-json.js';

const MASK = '••••••';

export interface McpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  url?: string;
  headers: Record<string, string>;
  enabled: boolean;
  requireApproval: boolean;
  callTimeoutMs: number;
  createdAt: number;
  updatedAt: number;
}

export interface McpServerDto {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  command: string;
  args: string[];
  cwd: string;
  url: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  enabled: boolean;
  requireApproval: boolean;
  callTimeoutMs: number;
  status: 'disabled' | 'connecting' | 'ready' | 'error';
  error: string | null;
  toolCount: number;
  tools: Array<{ name: string; description: string }>;
  createdAt: number;
  updatedAt: number;
}

interface RuntimeEntry {
  status: 'disabled' | 'connecting' | 'ready' | 'error';
  error: string | null;
  tools: AgentTool[];
  connector: McpConnector | null;
  connecting: Promise<void> | null;
}

let storeCache: { file: string; servers: McpServerConfig[] } | null = null;
let memServers: McpServerConfig[] = [];
const runtimes = new Map<string, RuntimeEntry>();
let onToolsChanged: (() => void) | null = null;
let rebuildTimer: ReturnType<typeof setTimeout> | null = null;

function storeFile(): string {
  return siblingDataPath('SUPERDESK_MCP_SERVERS_FILE', 'mcp-servers.json');
}

function loadServers(): McpServerConfig[] {
  const f = storeFile();
  if (f === ':memory:') return memServers.map(cloneConfig);
  if (storeCache && storeCache.file === f) return storeCache.servers.map(cloneConfig);
  const res = readJsonFileSafe(f);
  const raw = res.ok ? res.raw as { servers?: McpServerConfig[] } : {};
  const list = Array.isArray(raw?.servers) ? raw.servers : [];
  storeCache = { file: f, servers: list.map(cloneConfig) };
  return list.map(cloneConfig);
}

function saveServers(list: McpServerConfig[]): void {
  memServers = list.map(cloneConfig);
  const f = storeFile();
  storeCache = { file: f, servers: list.map(cloneConfig) };
  if (f === ':memory:') return;
  mkdirSync(dirname(f), { recursive: true });
  writeJsonAtomic(f, { version: 1, servers: list });
}

function cloneConfig(c: McpServerConfig): McpServerConfig {
  return { ...c, args: [...(c.args ?? [])], env: { ...(c.env ?? {}) }, headers: { ...(c.headers ?? {}) } };
}

function cleanStr(v: unknown, max = 300): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function cleanStrMap(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const key = cleanStr(k, 80);
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (typeof val === 'string' && val.length <= 4_000) out[key] = val;
  }
  return out;
}

function mergeSecretMap(oldMap: Record<string, string>, newMap: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(newMap)) {
    out[k] = v === MASK && k in oldMap ? oldMap[k]! : v;
  }
  return out;
}

function runtimeOf(id: string): RuntimeEntry {
  let r = runtimes.get(id);
  if (!r) {
    r = { status: 'disabled', error: null, tools: [], connector: null, connecting: null };
    runtimes.set(id, r);
  }
  return r;
}

function toDto(c: McpServerConfig): McpServerDto {
  const r = runtimeOf(c.id);
  const status: McpServerDto['status'] = !c.enabled ? 'disabled' : r.status === 'disabled' ? 'connecting' : r.status;
  return {
    id: c.id,
    name: c.name,
    transport: c.transport,
    command: c.command ?? '',
    args: [...c.args],
    cwd: c.cwd ?? '',
    url: c.url ?? '',
    env: Object.fromEntries(Object.keys(c.env).map((k) => [k, MASK])),
    headers: Object.fromEntries(Object.keys(c.headers).map((k) => [k, MASK])),
    enabled: c.enabled,
    requireApproval: c.requireApproval,
    callTimeoutMs: c.callTimeoutMs,
    status,
    error: r.error,
    toolCount: r.tools.length,
    tools: r.tools.map((t) => ({ name: t.name, description: t.description.slice(0, 120) })),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

function notifyToolsChanged(): void {
  if (!onToolsChanged) return;
  if (rebuildTimer) clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(() => {
    rebuildTimer = null;
    try { onToolsChanged?.(); } catch { /* 重建失败下次事件再试 */ }
  }, 300);
  rebuildTimer.unref?.();
}

async function closeRuntimeConnector(r: RuntimeEntry): Promise<void> {
  const conn = r.connector;
  r.connector = null;
  r.tools = [];
  if (conn) {
    try { await conn.close(); } catch { /* 关闭失败不阻塞 */ }
  }
}

function safeServerKey(c: McpServerConfig): string {
  const base = c.id.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 20);
  return base || `s${c.id.length}`;
}

export function listMcpServers(): McpServerDto[] {
  return loadServers().map(toDto);
}

/** 当前已就绪、可直接挂进 Router 菜单的 MCP AgentTool[]（同步、零网络） */
export function mcpReadyTools(): AgentTool[] {
  const out: AgentTool[] = [];
  for (const c of loadServers()) {
    if (!c.enabled) continue;
    const r = runtimeOf(c.id);
    if (r.status === 'ready') out.push(...r.tools);
  }
  return out;
}

export function mcpConnectionSummary(): { total: number; ready: number; connecting: number; error: number; toolCount: number } {
  const list = listMcpServers();
  return {
    total: list.length,
    ready: list.filter((s) => s.status === 'ready').length,
    connecting: list.filter((s) => s.status === 'connecting').length,
    error: list.filter((s) => s.status === 'error').length,
    toolCount: mcpReadyTools().length,
  };
}

export async function connectMcpServer(id: string): Promise<void> {
  const cfg = loadServers().find((c) => c.id === id);
  if (!cfg) throw Object.assign(new Error('MCP server 不存在'), { status: 404 });
  const r = runtimeOf(id);
  if (!cfg.enabled) {
    await closeRuntimeConnector(r);
    r.status = 'disabled';
    r.error = null;
    notifyToolsChanged();
    return;
  }
  if (r.connecting) return r.connecting;
  r.status = 'connecting';
  r.error = null;
  const job = (async () => {
    await closeRuntimeConnector(r);
    let connector: McpConnector | null = null;
    try {
      if (cfg.transport === 'stdio') {
        const cmd = cleanStr(cfg.command, 300);
        if (!cmd) throw new Error('stdio 连接必须填写启动命令 command');
        connector = createStdioMcpConnector([cmd, ...(cfg.args ?? [])], {
          ...(Object.keys(cfg.env).length ? { env: cfg.env } : {}),
          ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
          stderr: 'ignore',
          timeoutMs: 12_000,
          clientInfo: { name: 'superbot', version: '1.0' },
        });
      } else {
        const url = cleanStr(cfg.url, 500);
        if (!/^https?:\/\//i.test(url)) throw new Error('http 连接必须填写 http(s) 接口地址 url');
        connector = createStreamableHttpMcpConnector(url, {
          ...(Object.keys(cfg.headers).length ? { headers: cfg.headers } : {}),
          timeoutMs: 12_000,
          clientInfo: { name: 'superbot', version: '1.0' },
        });
      }
      const key = safeServerKey(cfg);
      const rawTools = await mcpTools(connector, {
        server: key,
        prefix: `mcp_${key}_`,
        timeoutMs: cfg.callTimeoutMs > 0 ? cfg.callTimeoutMs : 60_000,
      });
      const wrapped: AgentTool[] = rawTools.map((t) => ({
        name: t.name,
        description: `[${cfg.name}] ${t.description}`.slice(0, 1_000),
        inputSchema: t.inputSchema,
        ...(t.capability ? { capability: t.capability } : {}),
        ...(cfg.requireApproval ? { approval: 'required' as const } : {}),
        run: (input, ctx) => t.run(input, ctx),
      }));
      r.connector = connector;
      r.tools = wrapped;
      r.status = 'ready';
      r.error = null;
    } catch (e) {
      if (connector) {
        try { await connector.close(); } catch { /* 忽略清理异常 */ }
      }
      r.connector = null;
      r.tools = [];
      r.status = 'error';
      r.error = e instanceof Error ? e.message.slice(0, 300) : String(e);
    } finally {
      r.connecting = null;
      notifyToolsChanged();
    }
  })();
  r.connecting = job;
  return job;
}

function parseServerInput(body: Record<string, unknown>, prev?: McpServerConfig): McpServerConfig {
  const now = Date.now();
  const transport = body.transport === undefined
    ? (prev?.transport ?? 'stdio')
    : body.transport === 'http' || body.transport === 'stdio' ? body.transport : (() => { throw new Error('transport 必须是 stdio 或 http'); })();
  const name = body.name === undefined ? (prev?.name ?? '') : cleanStr(body.name, 60);
  if (name.length < 1) throw new Error('请填写 MCP server 名称');
  const args = body.args === undefined
    ? (prev?.args ?? [])
    : Array.isArray(body.args) ? body.args.map((x) => cleanStr(x, 500)).filter(Boolean).slice(0, 40) : (() => { throw new Error('args 必须是字符串数组'); })();
  const env = body.env === undefined ? (prev?.env ?? {}) : mergeSecretMap(prev?.env ?? {}, cleanStrMap(body.env));
  const headers = body.headers === undefined ? (prev?.headers ?? {}) : mergeSecretMap(prev?.headers ?? {}, cleanStrMap(body.headers));
  const command = body.command === undefined ? (prev?.command ?? '') : cleanStr(body.command, 300);
  const url = body.url === undefined ? (prev?.url ?? '') : cleanStr(body.url, 500);
  if (transport === 'stdio' && !command) throw new Error('stdio 类型需要填写启动命令（如 npx、uvx）');
  if (transport === 'http' && !/^https?:\/\//i.test(url)) throw new Error('http 类型需要填写合法的 http(s) 地址');
  const callTimeoutRaw = body.callTimeoutMs === undefined ? (prev?.callTimeoutMs ?? 60_000) : Number(body.callTimeoutMs);
  if (!Number.isFinite(callTimeoutRaw) || callTimeoutRaw < 1_000 || callTimeoutRaw > 600_000) throw new Error('callTimeoutMs 需在 1000–600000 毫秒之间');
  return {
    id: prev?.id ?? `mcp_${randomBytes(4).toString('hex')}`,
    name,
    transport,
    command: transport === 'stdio' ? command : '',
    args: transport === 'stdio' ? args : [],
    ...(transport === 'stdio' && cleanStr(body.cwd ?? prev?.cwd, 500) ? { cwd: cleanStr(body.cwd ?? prev?.cwd, 500) } : {}),
    env,
    url: transport === 'http' ? url : '',
    headers,
    enabled: typeof body.enabled === 'boolean' ? body.enabled : (prev?.enabled ?? true),
    requireApproval: typeof body.requireApproval === 'boolean' ? body.requireApproval : (prev?.requireApproval ?? false),
    callTimeoutMs: Math.floor(callTimeoutRaw),
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  };
}

export async function createMcpServerEntry(body: Record<string, unknown>): Promise<McpServerDto> {
  const next = parseServerInput(body);
  const list = loadServers();
  list.push(next);
  saveServers(list);
  if (next.enabled) await connectMcpServer(next.id);
  return toDto(loadServers().find((c) => c.id === next.id)!);
}

export async function updateMcpServerEntry(id: string, body: Record<string, unknown>): Promise<McpServerDto> {
  const list = loadServers();
  const idx = list.findIndex((c) => c.id === id);
  if (idx < 0) throw Object.assign(new Error('MCP server 不存在'), { status: 404 });
  const next = parseServerInput(body, list[idx]);
  list[idx] = next;
  saveServers(list);
  const r = runtimeOf(id);
  if (!next.enabled) {
    await closeRuntimeConnector(r);
    r.status = 'disabled';
    r.error = null;
    notifyToolsChanged();
  } else {
    await connectMcpServer(id);
  }
  return toDto(loadServers().find((c) => c.id === id)!);
}

export async function removeMcpServerEntry(id: string): Promise<boolean> {
  const list = loadServers();
  const next = list.filter((c) => c.id !== id);
  if (next.length === list.length) return false;
  saveServers(next);
  const r = runtimeOf(id);
  await closeRuntimeConnector(r);
  runtimes.delete(id);
  notifyToolsChanged();
  return true;
}

/** 粘贴 Claude Desktop / Cursor 的 mcpServers JSON 片段批量导入 */
export async function importMcpServersJson(input: Record<string, unknown>): Promise<{ imported: McpServerDto[]; errors: Array<{ name: string; error: string }> }> {
  const root = input.mcpServers && typeof input.mcpServers === 'object' ? input.mcpServers as Record<string, unknown> : input;
  const imported: McpServerDto[] = [];
  const errors: Array<{ name: string; error: string }> = [];
  for (const [rawName, val] of Object.entries(root)) {
    const name = cleanStr(rawName, 50);
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      errors.push({ name: rawName, error: '配置项必须是对象' });
      continue;
    }
    const obj = val as Record<string, unknown>;
    try {
      const isHttp = typeof obj.url === 'string' || obj.type === 'http' || obj.type === 'streamableHttp' || obj.type === 'sse';
      const body: Record<string, unknown> = {
        name,
        transport: isHttp ? 'http' : 'stdio',
        ...(isHttp ? { url: obj.url ?? obj.serverUrl } : { command: obj.command, args: Array.isArray(obj.args) ? obj.args : [] }),
        ...(obj.env && typeof obj.env === 'object' ? { env: obj.env } : {}),
        ...(obj.headers && typeof obj.headers === 'object' ? { headers: obj.headers } : {}),
        enabled: obj.disabled === true ? false : true,
      };
      const list = loadServers();
      const existing = list.find((c) => c.name === name);
      if (existing) {
        await updateMcpServerEntry(existing.id, body);
        imported.push(listMcpServers().find((s) => s.id === existing.id)!);
      } else {
        imported.push(await createMcpServerEntry(body));
      }
    } catch (e) {
      errors.push({ name: rawName, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { imported, errors };
}

export function initMcpManager(cb: () => void): void {
  onToolsChanged = cb;
  // 后台异步拉起已启用连接，绝不阻塞 boot；每个连上后由 notifyToolsChanged 防抖重建菜单
  for (const c of loadServers()) {
    if (!c.enabled) {
      runtimeOf(c.id).status = 'disabled';
      continue;
    }
    void connectMcpServer(c.id).catch(() => undefined);
  }
}

export async function closeAllMcpServers(): Promise<void> {
  if (rebuildTimer) { clearTimeout(rebuildTimer); rebuildTimer = null; }
  await Promise.all([...runtimes.values()].map((r) => closeRuntimeConnector(r)));
}
