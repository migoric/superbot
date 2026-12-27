/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：http-api — HTTP 基础：地址/密钥/空间状态、统一请求与探测
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { Storage } from "nsh";

export const DEFAULT_API_BASE = "http://127.0.0.1:8788";

const API_BASE_STORAGE_KEY = "superbot.apiBase";

const API_KEY_STORAGE_KEY = "superbot.apiKey";

const ACTIVE_SPACE_STORAGE_KEY = "superbot.activeSpaceId";

/** 当前选中的协作空间（default 为默认空间，不带 x-space-id 头） */
export let ACTIVE_SPACE_ID = "default";

const spaceIdListeners = new Set<(id: string) => void>();

export function onActiveSpaceIdChange(cb: (id: string) => void): () => void {
  spaceIdListeners.add(cb);
  return () => spaceIdListeners.delete(cb);
}

function notifySpaceId(id: string): void {
  for (const cb of spaceIdListeners) cb(id);
}

export function getActiveSpaceId(): string {
  return ACTIVE_SPACE_ID || "default";
}

export async function setActiveSpaceId(id: string | null): Promise<void> {
  const clean = (id ?? "").trim() || "default";
  ACTIVE_SPACE_ID = clean;
  notifySpaceId(clean);
  if (clean === "default") await Storage.removeItem(ACTIVE_SPACE_STORAGE_KEY).catch(() => undefined);
  else await Storage.setItem(ACTIVE_SPACE_STORAGE_KEY, clean).catch(() => undefined);
}

/** 当前生效的后端地址：所有请求都在调用时读取这个变量，改了立即对新请求生效 */
export let API_BASE = DEFAULT_API_BASE;

/** 可选访问密钥：后端配置 API_KEY 时，所有请求自动携带 x-api-key */
export let API_KEY = "";

export function isValidApiBase(url: string): boolean {
  const s = url.trim();
  if (!s.startsWith("http://") && !s.startsWith("https://")) return false;
  try {
    const u = new URL(s);
    return Boolean(u.hostname);
  } catch {
    return false;
  }
}

/** 运行时切换接口地址（传 null 恢复默认 127.0.0.1:8788），并写入 nsh Storage 持久化 */
export async function setApiBase(url: string | null): Promise<void> {
  const clean = url === null ? DEFAULT_API_BASE : url.trim().replace(/\/+$/, "");
  if (!isValidApiBase(clean)) throw new Error("接口地址必须是 http:// 或 https:// 开头的合法地址");
  API_BASE = clean;
  if (clean === DEFAULT_API_BASE) await Storage.removeItem(API_BASE_STORAGE_KEY).catch(() => undefined);
  else await Storage.setItem(API_BASE_STORAGE_KEY, clean).catch(() => undefined);
}

/** 保存或清除访问密钥（传空/null 清除） */
export async function setApiKey(key: string | null, opts?: { preserveSpace?: boolean }): Promise<void> {
  const clean = key ? key.trim() : "";
  API_KEY = clean;
  if (clean) await Storage.setItem(API_KEY_STORAGE_KEY, clean);
  else await Storage.removeItem(API_KEY_STORAGE_KEY).catch(() => undefined);
  if (!opts?.preserveSpace) await setActiveSpaceId(null);
}

/** App 启动时恢复上次保存的接口地址与访问密钥（无保存则保持默认本机地址） */
export async function hydrateApiBase(): Promise<void> {
  try {
    const saved = await Storage.getItem(API_BASE_STORAGE_KEY);
    if (saved && isValidApiBase(saved)) API_BASE = saved.trim().replace(/\/+$/, "");
  } catch {
    // Storage 不可用时静默使用默认本机地址
  }
  try {
    const key = await Storage.getItem(API_KEY_STORAGE_KEY);
    if (key) API_KEY = key.trim();
  } catch {
    // 忽略读取失败
  }
  try {
    const sp = await Storage.getItem(ACTIVE_SPACE_STORAGE_KEY);
    if (sp && sp.trim()) {
      ACTIVE_SPACE_ID = sp.trim();
      notifySpaceId(ACTIVE_SPACE_ID);
    }
  } catch {
    // 忽略读取失败
  }
}

/** 统一请求出口：自动注入 x-api-key，并把 NSH 网络白名单拒绝翻译成人话 */
export async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  await ensureApiBaseHydrated();
  const headers: Record<string, string> = { ...((init?.headers as Record<string, string> | undefined) ?? {}) };
  if (API_KEY && !headers["x-api-key"]) headers["x-api-key"] = API_KEY;
  if (ACTIVE_SPACE_ID && ACTIVE_SPACE_ID !== "default" && !headers["x-space-id"]) headers["x-space-id"] = ACTIVE_SPACE_ID;
  try {
    return await globalThis.fetch(url, { ...init, headers });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const code = String((e as { code?: unknown })?.code ?? "");
    if (/ERR_ACCESS_DENIED/.test(msg) || /ERR_ACCESS_DENIED/.test(code)) {
      const err = new Error("该主机未在应用网络白名单内：请在 nsh.json 的 network.hosts 加入该地址后重新打包");
      (err as Error & { code?: string }).code = "NSH_HOST_DENIED";
      throw err;
    }
    throw e;
  }
}

/** 切换前真实探测目标地址：直连候选 base 请求 /board?limit=1（不走全局 API_BASE），验证是 SuperBot 服务且密钥可用 */
export async function probeBackend(
  base: string,
  key?: string,
  timeoutMs = 5000,
): Promise<{ ok: boolean; error?: string }> {
  const clean = (base || "").trim().replace(/\/+$/, "");
  if (!isValidApiBase(clean)) return { ok: false, error: "地址格式不正确" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const k = (key ?? "").trim();
    const res = await globalThis.fetch(`${clean}/board?limit=1`, {
      headers: { accept: "application/json", ...(k ? { "x-api-key": k } : {}) },
      signal: ctrl.signal,
    });
    if (res.status === 401) return { ok: false, error: "访问密钥或成员令牌不正确（HTTP 401）：请核对后重填；成员令牌被轮换后需向负责人索取新令牌" };
    if (res.status === 403) return { ok: false, error: "访问被拒（HTTP 403）：成员可能已被停用，或后端未开启局域网访问（需负责人开启配对）" };
    if (!res.ok) return { ok: false, error: `目标服务返回 HTTP ${res.status}` };
    const body = (await res.json().catch(() => null)) as { summary?: unknown; recent?: unknown } | null;
    if (!body || (!Array.isArray(body.recent) && typeof body.summary !== "object")) {
      return { ok: false, error: "目标端口可以连上，但响应不是 SuperBot 本地服务的数据格式" };
    }
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const code = String((e as { code?: unknown })?.code ?? "");
    if (ctrl.signal.aborted || /abort/i.test(msg)) return { ok: false, error: "连接超时（5 秒无响应），请检查地址、端口与防火墙" };
    if (/ERR_ACCESS_DENIED/.test(msg) || /ERR_ACCESS_DENIED/.test(code)) {
      return { ok: false, error: "该地址不在应用网络白名单（nsh.json network.hosts）内，已被客户端拦截" };
    }
    return { ok: false, error: `连不上目标服务：${msg}` };
  } finally {
    clearTimeout(timer);
  }
}

let apiBaseReadyPromise: Promise<void> | null = null;

/** 幂等的启动恢复：多个入口（首次请求、设置拉取）await 同一个 promise，避免首请求打到旧地址 */
export function ensureApiBaseHydrated(): Promise<void> {
  if (!apiBaseReadyPromise) apiBaseReadyPromise = hydrateApiBase();
  return apiBaseReadyPromise;
}

async function errorText(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    return body.error ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/** 带 HTTP status 的 Error：4xx 是业务拒绝（如「没听出几点」），不该把连接状态误报成 offline */
export async function httpError(res: Response): Promise<Error> {
  const err = new Error(await errorText(res)) as Error & { status?: number };
  err.status = res.status;
  return err;
}

export const JSON_ACCEPT_HEADERS = { "content-type": "application/json", accept: "application/json" };

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await apiFetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as T;
}

export async function getJson<T>(path: string): Promise<T> {
  const res = await apiFetch(`${API_BASE}${path}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as T;
}
