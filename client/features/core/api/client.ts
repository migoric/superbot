/**
 * superdesk 的 HTTP 客户端。SuperBot 不自己造任务：列表从 GET /board 来，
 * 派活 POST /dispatch，批准/拒绝 POST /tasks/:id/approve。
 *
 * 服务默认跑在本机 8788（superdesk 的 .env.example 里的 PORT）。
 * nsh.json 的 capabilities.network.hosts 已放行 127.0.0.1 / localhost。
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

export * from "../protocol/protocol-types";
import type {
  UsageTotal,
  TraceEvent,
  TraceSpan,
  ContentBlock,
  ApprovalRecord,
  LiveStepDto,
  MemberRole,
  ApprovalPolicy,
  CollabWorkspaceDto,
  CollabIdentityDto,
  SpaceDto,
  MemberUsageDto,
  PushChannelStatusDto,
  MyPushSettingsDto,
  MyPushInput,
  MyPushTestResultDto,
  CollabEventBatchDto,
  PublicMemberDto,
  CollabStateDto,
  TaskCollabNoteDto,
  TaskCollabSummaryDto,
  TaskCollabDetailDto,
  TaskRecord,
  DeliveryVerificationDto,
  DeliberationSpeechDto,
  DeliberationRoundDto,
  DeliberationViewDto,
  Board,
  RuleDto,
  BotDto,
  HiveBotDto,
  HiveResponse,
  RouteStepDto,
  RoutePlanDto,
  TemplateDto,
  RecentDto,
  SuggestionsDto,
  CoderDto,
  CoderCredentialStatusDto,
  CoderCredentialsDto,
  CodersPayload,
  RouterConfigDto,
  DiscoveredModelCandidateDto,
  CodeOptsDto,
  GitFileChangeDto,
  TaskChangesDto,
  ProjectDto,
  CodeDefaultsDto,
  NotificationScope,
  NotificationPrefsDto,
  RemoteNotifyDto,
  AppSettingsDto,
  RemoteSendResultDto,
  BotInput,
  MarketBotDto,
  MarketTeamDto,
  MarketSingleDto,
  MarketDto,
  AutomationScheduleDto,
  AutomationRunDto,
  AutomationPrecheckDto,
  AutomationDto,
  WebhookDto,
  McpServerDto,
  TaskInsightsDto,
  RemoteAccessDto,
  TrustCandidateDto,
  GatewayPolicyDto,
  AuditDto,
  MemoryDto,
} from "../protocol/protocol-types";











































async function errorText(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    return body.error ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/** 带 HTTP status 的 Error：4xx 是业务拒绝（如「没听出几点」），不该把连接状态误报成 offline */
async function httpError(res: Response): Promise<Error> {
  const err = new Error(await errorText(res)) as Error & { status?: number };
  err.status = res.status;
  return err;
}

export async function fetchBoard(opts?: { limit?: number; offset?: number; q?: string; archived?: boolean }): Promise<Board> {
  let qs = "";
  if (opts) {
    const params = new URLSearchParams({ limit: String(opts.limit ?? 30), offset: String(opts.offset ?? 0) });
    if (opts.q && opts.q.trim()) params.set("q", opts.q.trim());
    if (opts.archived) params.set("archived", "1");
    qs = `?${params.toString()}`;
  }
  const res = await apiFetch(`${API_BASE}/board${qs}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as Board;
}





/** 真取消任务：POST /tasks/:id/cancel（终止运行中的内部循环与子进程组） */
export interface PaletteFileItem {
  name: string;
  path: string;
  isDir: boolean;
}

/** ⌘K 面板的文件联想：查后端 GET /search/files（围绕项目目录的限时限量只读搜索，1.5s 客户端超时兜底） */
export async function searchFilesForPalette(q: string, cwd?: string): Promise<PaletteFileItem[]> {
  const clean = q.trim();
  if (!clean) return [];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const params = new URLSearchParams({ q: clean });
    if (cwd && cwd.trim()) params.set("cwd", cwd.trim());
    const res = await apiFetch(`${API_BASE}/search/files?${params.toString()}`, {
      headers: { accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { files?: PaletteFileItem[] };
    return Array.isArray(body.files) ? body.files : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function postCancelTask(taskId: string): Promise<{ taskId?: string; status?: string }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: "POST",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { taskId?: string; status?: string };
}

/** 任务元数据：自定义标题 / 归档 / 置顶 */
export async function postTaskMeta(
  taskId: string,
  patch: { title?: string; archived?: boolean; pinned?: boolean },
): Promise<{ ok: boolean; meta: { customTitle?: string; archived: boolean; pinned: boolean } }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/meta`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { ok: boolean; meta: { customTitle?: string; archived: boolean; pinned: boolean } };
}

export async function postTaskExport(taskId: string): Promise<{ path: string; filename: string; markdown: string }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/export`, {
    method: "POST",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { path: string; filename: string; markdown: string };
}

export async function postDataBackup(): Promise<{ path: string; filename: string; files: string[]; skippedSecrets: string[] }> {
  const res = await apiFetch(`${API_BASE}/backup`, {
    method: "POST",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { path: string; filename: string; files: string[]; skippedSecrets: string[] };
}

export async function fetchDataBackups(): Promise<Array<{ filename: string; size: number; updatedAt: number }>> {
  const res = await apiFetch(`${API_BASE}/backup/list`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { backups?: Array<{ filename: string; size: number; updatedAt: number }> };
  return Array.isArray(body.backups) ? body.backups : [];
}

export async function postRestoreDataBackup(filename: string): Promise<{ ok: boolean; restored: string[]; skipped: string[]; snapshotPath: string; requiresRestart: boolean; note: string }> {
  const res = await apiFetch(`${API_BASE}/backup/restore`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ filename, confirm: true }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { ok: boolean; restored: string[]; skipped: string[]; snapshotPath: string; requiresRestart: boolean; note: string };
}

export async function fetchTaskChanges(taskId: string): Promise<TaskChangesDto> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/changes`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TaskChangesDto;
}

export async function fetchTaskDiff(taskId: string, file: string): Promise<{ file: string; diff: string }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/diff?file=${encodeURIComponent(file)}`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { file: string; diff: string };
}

export async function fetchProjects(): Promise<ProjectDto[]> {
  const res = await apiFetch(`${API_BASE}/projects`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { projects?: ProjectDto[] };
  return body.projects ?? [];
}


export async function fetchCodeDefaults(): Promise<CodeDefaultsDto> {
  const res = await apiFetch(`${API_BASE}/settings/code-defaults`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { codeDefaults?: CodeDefaultsDto };
  return body.codeDefaults ?? { engine: "auto", mode: "edit", cwd: "" };
}

export async function patchCodeDefaults(input: Partial<CodeDefaultsDto>): Promise<CodeDefaultsDto> {
  const res = await apiFetch(`${API_BASE}/settings/code-defaults`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { codeDefaults?: CodeDefaultsDto };
  return body.codeDefaults ?? { engine: "auto", mode: "edit", cwd: "" };
}




export const DEFAULT_REMOTE_NOTIFY: RemoteNotifyDto = {
  enabled: false,
  barkUrl: "",
  wechatWebhook: "",
  webhookUrl: "",
  events: "attention",
};


const DEFAULT_NOTIFICATIONS: NotificationPrefsDto = { enabled: true, scope: "all" };

function normalizeRemote(r?: Partial<RemoteNotifyDto>): RemoteNotifyDto {
  return {
    enabled: typeof r?.enabled === "boolean" ? r.enabled : DEFAULT_REMOTE_NOTIFY.enabled,
    barkUrl: typeof r?.barkUrl === "string" ? r.barkUrl : "",
    wechatWebhook: typeof r?.wechatWebhook === "string" ? r.wechatWebhook : "",
    webhookUrl: typeof r?.webhookUrl === "string" ? r.webhookUrl : "",
    events: r?.events === "all" ? "all" : "attention",
  };
}

export async function fetchAppSettings(): Promise<AppSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as Partial<AppSettingsDto>;
  return {
    codeDefaults: body.codeDefaults ?? { engine: "auto", mode: "edit", cwd: "" },
    notifications: body.notifications ?? DEFAULT_NOTIFICATIONS,
    remoteNotify: normalizeRemote(body.remoteNotify),
    ...(typeof body.utilityModel === 'string' ? { utilityModel: body.utilityModel } : {}),
    ...(typeof body.maxRunTokens === 'number' ? { maxRunTokens: body.maxRunTokens } : {}),
  };
}

export async function patchAppSettings(input: {
  codeDefaults?: Partial<CodeDefaultsDto>;
  notifications?: Partial<NotificationPrefsDto>;
  remoteNotify?: Partial<RemoteNotifyDto>;
  utilityModel?: string;
  maxRunTokens?: number;
}): Promise<AppSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as Partial<AppSettingsDto>;
  return {
    codeDefaults: body.codeDefaults ?? { engine: "auto", mode: "edit", cwd: "" },
    notifications: body.notifications ?? DEFAULT_NOTIFICATIONS,
    remoteNotify: normalizeRemote(body.remoteNotify),
    ...(typeof body.utilityModel === 'string' ? { utilityModel: body.utilityModel } : {}),
    ...(typeof body.maxRunTokens === 'number' ? { maxRunTokens: body.maxRunTokens } : {}),
  };
}


/** 真实发送一条远程推送测试（支持未保存的草稿地址，由后端直接发 HTTP 到 Bark / 企微 / Webhook） */
export async function postRemoteNotifyTest(
  input?: Partial<RemoteNotifyDto>,
): Promise<{ ok: boolean; results: RemoteSendResultDto[]; error?: string }> {
  const res = await apiFetch(`${API_BASE}/settings/notifications/test-remote`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input ? { remoteNotify: input } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; results?: RemoteSendResultDto[]; error?: string };
  if (!res.ok) throw new Error(body.error ?? `测试推送失败（HTTP ${res.status}）`);
  return { ok: Boolean(body.ok), results: body.results ?? [], ...(body.error ? { error: body.error } : {}) };
}

/** 单条任务详情：含 result.trace（列表已剥离 trace）与完整 deliberation，供详情步骤/会话/圆桌渲染 */
export async function fetchTask(taskId: string): Promise<TaskRecord> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TaskRecord;
}

const JSON_ACCEPT_HEADERS = { "content-type": "application/json", accept: "application/json" };

export async function fetchCollabState(): Promise<CollabStateDto> {
  const res = await apiFetch(`${API_BASE}/collab/state`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as CollabStateDto;
}

export async function patchCollabWorkspace(input: Partial<CollabWorkspaceDto>): Promise<CollabWorkspaceDto> {
  const res = await apiFetch(`${API_BASE}/collab/workspace`, {
    method: "PATCH",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { workspace: CollabWorkspaceDto }).workspace;
}

export async function createCollabSpace(input: { name: string; approvalPolicy?: ApprovalPolicy }): Promise<SpaceDto> {
  const res = await apiFetch(`${API_BASE}/collab/spaces`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { space: SpaceDto }).space;
}

export async function updateCollabSpace(id: string, patch: { name?: string; approvalPolicy?: ApprovalPolicy }): Promise<SpaceDto> {
  const res = await apiFetch(`${API_BASE}/collab/spaces/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { space: SpaceDto }).space;
}

export async function deleteCollabSpace(id: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/collab/spaces/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
}

export async function fetchMyPush(): Promise<MyPushSettingsDto> {
  const res = await apiFetch(`${API_BASE}/collab/me/push`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { push: MyPushSettingsDto }).push;
}

export async function patchMyPush(input: MyPushInput): Promise<MyPushSettingsDto> {
  const res = await apiFetch(`${API_BASE}/collab/me/push`, {
    method: "PATCH",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { push: MyPushSettingsDto }).push;
}

export async function testMyPush(input: MyPushInput): Promise<MyPushTestResultDto> {
  const res = await apiFetch(`${API_BASE}/collab/me/push/test`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => null)) as MyPushTestResultDto | null;
  if (body && typeof body.ok === "boolean") return body;
  if (!res.ok) throw await httpError(res);
  return { ok: true };
}

export async function pollCollabEvents(since?: number, timeoutMs = 15000, externalSignal?: AbortSignal): Promise<CollabEventBatchDto> {
  const ctrl = new AbortController();
  const onExternalAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs + 8000);
  try {
    const qs = since === undefined ? "" : `?since=${encodeURIComponent(String(since))}&timeout=${encodeURIComponent(String(timeoutMs))}`;
    const res = await apiFetch(`${API_BASE}/collab/events${qs}`, {
      headers: { accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as CollabEventBatchDto;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function createCollabMember(input: { name: string; role: MemberRole; spaceId?: string; monthlyTokenLimit?: number | null }): Promise<{ member: PublicMemberDto; token: string }> {
  const res = await apiFetch(`${API_BASE}/collab/members`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { member: PublicMemberDto; token: string };
}

export async function updateCollabMember(
  memberId: string,
  patch: { name?: string; role?: MemberRole; active?: boolean; spaceId?: string; monthlyTokenLimit?: number | null },
): Promise<PublicMemberDto> {
  const res = await apiFetch(`${API_BASE}/collab/members/${encodeURIComponent(memberId)}`, {
    method: "PATCH",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { member: PublicMemberDto }).member;
}

export async function rotateCollabMemberToken(memberId: string): Promise<{ member: PublicMemberDto; token: string }> {
  const res = await apiFetch(`${API_BASE}/collab/members/${encodeURIComponent(memberId)}/rotate`, {
    method: "POST",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { member: PublicMemberDto; token: string };
}

export async function deleteCollabMember(memberId: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/collab/members/${encodeURIComponent(memberId)}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
}

export async function claimTaskCollab(taskId: string, expectedVersion?: number): Promise<TaskCollabDetailDto> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/claim`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(expectedVersion === undefined ? {} : { expectedVersion }),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { collab: TaskCollabDetailDto }).collab;
}

export async function assignTaskCollab(taskId: string, assigneeId: string | null, expectedVersion?: number): Promise<TaskCollabDetailDto> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/assign`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify({ assigneeId, ...(expectedVersion === undefined ? {} : { expectedVersion }) }),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { collab: TaskCollabDetailDto }).collab;
}

export async function addTaskNote(taskId: string, text: string): Promise<TaskCollabDetailDto> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/notes`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { collab: TaskCollabDetailDto }).collab;
}

/** 撤销一条长期记忆（若为规矩记忆会同步删除专员身上的规矩真值） */
export async function revokeMemory(key: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/memory/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key }),
  });
  if (!res.ok) throw await httpError(res);
}

export async function postDispatch(
  task: string,
  opts?: {
    botId?: string;
    source?: string;
    deliberate?: boolean;
    botIds?: string[];
    contextId?: string;
    codeOpts?: CodeOptsDto;
    attachments?: Array<{ name: string; text: string; path?: string }>;
  },
): Promise<{ taskId: string }> {
  const codeOpts = opts?.codeOpts && Object.keys(opts.codeOpts).length > 0 ? opts.codeOpts : undefined;
  const res = await apiFetch(`${API_BASE}/dispatch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      task,
      source: opts?.source ?? "botfloor",
      ...(opts?.botId ? { botId: opts.botId } : {}),
      ...(opts?.deliberate ? { deliberate: true } : {}),
      ...(opts?.botIds && opts.botIds.length > 0 ? { botIds: opts.botIds } : {}),
      ...(opts?.contextId ? { contextId: opts.contextId } : {}),
      ...(codeOpts ? { codeOpts } : {}),
      ...(opts?.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
    }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { taskId: string };
}

/** 显式写入一条长期偏好/事实（POST /memory，敏感凭据会被后端过滤器拦下并返回 400） */
export async function postMemoryFact(text: string, topic?: string, kind?: string): Promise<MemoryDto> {
  const res = await apiFetch(`${API_BASE}/memory`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ text, ...(topic ? { topic } : {}), ...(kind ? { kind } : {}) }),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { entries?: MemoryDto["entries"] };
  return { entries: body.entries ?? [], count: (body.entries ?? []).length };
}

/** 读取本机一个文本文件作为任务上下文（后端拦截 .env/密钥/二进制/超大文件） */
export async function readContextFile(path: string): Promise<{ name: string; path: string; chars: number; content: string }> {
  const res = await apiFetch(`${API_BASE}/context/file`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { name: string; path: string; chars: number; content: string };
}

/** decisions: { tool_use_id: true | false } —— 和 superdesk 的 /approve 契约一致 */
export async function postDecision(
  taskId: string,
  decisions: Record<string, boolean>,
  decidedBy: string,
  reason?: string,
): Promise<void> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      decisions,
      decidedBy,
      ...(reason && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
    }),
  });
  if (!res.ok) throw await httpError(res);
}

export async function fetchBots(): Promise<BotDto[]> {
  const res = await apiFetch(`${API_BASE}/bots`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { bots: BotDto[] };
  return body.bots;
}


/** 新建一位纯文本专员：superdesk 写盘、重建 Router 名单，返回落盘的定义 */
export async function postBot(input: BotInput): Promise<BotDto> {
  const res = await apiFetch(`${API_BASE}/bots`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { bot: BotDto };
  return body.bot;
}

/** 改一位自建专员的设置（对照 Mira 的「助手设置」）：逐字段合并，缺省的保持原样 */
export async function patchBot(id: string, input: Partial<BotInput>): Promise<BotDto> {
  const res = await apiFetch(`${API_BASE}/bots/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { bot: BotDto };
  return body.bot;
}

/** 给某位专员添加一条长期规矩 */
export async function postBotRule(botId: string, text: string): Promise<RuleDto> {
  const res = await apiFetch(`${API_BASE}/bots/${encodeURIComponent(botId)}/rules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { rule: RuleDto };
  return body.rule;
}

/** 删除一位自建专员（内置专员服务端会拒绝） */
export async function deleteBot(id: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/bots/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await httpError(res);
}

/** 删掉某位专员的一条长期规矩 */
export async function deleteBotRule(botId: string, ruleId: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/bots/${encodeURIComponent(botId)}/rules/${encodeURIComponent(ruleId)}`, {
    method: "DELETE",
  });
  if (!res.ok) throw await httpError(res);
}





export async function fetchMarket(): Promise<MarketDto> {
  const res = await apiFetch(`${API_BASE}/market`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as MarketDto;
}

export async function postMarketInstall(kind: "team" | "single", id: string): Promise<{ bots: BotDto[]; skipped: string[] }> {
  const res = await apiFetch(`${API_BASE}/market/install`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, id }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { bots: BotDto[]; skipped: string[] };
}





export async function postAutomationStructured(input: {
  title: string;
  botId?: string | null;
  schedule: AutomationScheduleDto;
  precheck?: AutomationPrecheckDto | null;
}): Promise<AutomationDto> {
  const res = await apiFetch(`${API_BASE}/automations`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { automation: AutomationDto };
  return body.automation;
}

export async function patchAutomation(
  id: string,
  patch: {
    title?: string;
    botId?: string | null;
    schedule?: AutomationScheduleDto;
    enabled?: boolean;
    precheck?: AutomationPrecheckDto | null;
  },
): Promise<AutomationDto> {
  const res = await apiFetch(`${API_BASE}/automations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { automation: AutomationDto };
  return body.automation;
}

export async function fetchAutomations(): Promise<AutomationDto[]> {
  const res = await apiFetch(`${API_BASE}/automations`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { automations: AutomationDto[] };
  return body.automations;
}

export async function postAutomation(text: string, botId?: string): Promise<AutomationDto> {
  const res = await apiFetch(`${API_BASE}/automations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, ...(botId ? { botId } : {}) }),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { automation: AutomationDto };
  return body.automation;
}

export async function postAutomationRun(id: string): Promise<{ taskId: string }> {
  const res = await apiFetch(`${API_BASE}/automations/${encodeURIComponent(id)}/run`, { method: "POST" });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { taskId: string };
}

export async function postAutomationToggle(id: string, enabled: boolean): Promise<AutomationDto> {
  const res = await apiFetch(`${API_BASE}/automations/${encodeURIComponent(id)}/toggle`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { automation: AutomationDto };
  return body.automation;
}

export async function deleteAutomation(id: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/automations/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await httpError(res);
}


export async function fetchWebhooks(): Promise<WebhookDto[]> {
  const res = await apiFetch(`${API_BASE}/webhooks`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { webhooks: WebhookDto[] }).webhooks ?? [];
}

export async function postWebhook(input: { name: string; task: string; botId?: string | null; targetTaskId?: string | null }): Promise<{ webhook: WebhookDto; token: string }> {
  const res = await apiFetch(`${API_BASE}/webhooks`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { webhook: WebhookDto; token: string };
}

export async function patchWebhook(id: string, patch: { name?: string; task?: string; botId?: string | null; enabled?: boolean; targetTaskId?: string | null }): Promise<WebhookDto> {
  const res = await apiFetch(`${API_BASE}/webhooks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { webhook: WebhookDto }).webhook;
}

export async function rotateWebhook(id: string): Promise<{ webhook: WebhookDto; token: string }> {
  const res = await apiFetch(`${API_BASE}/webhooks/${encodeURIComponent(id)}/rotate`, { method: "POST", headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { webhook: WebhookDto; token: string };
}

export async function deleteWebhook(id: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/webhooks/${encodeURIComponent(id)}`, { method: "DELETE", headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
}

export async function fetchCoders(): Promise<CodersPayload> {
  const res = await apiFetch(`${API_BASE}/coders`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { coders: CoderDto[]; credentials?: CoderCredentialsDto };
  return { coders: body.coders ?? [], credentials: body.credentials ?? null };
}

/** 保存 DeepSeek / Kimi 的 API 密钥（apiKey 留空表示只改模型/接口地址、沿用已存密钥）；保存即生效 */
export async function postCoderCredential(input: {
  engine: "deepseek" | "kimi";
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}): Promise<CodersPayload> {
  const res = await apiFetch(`${API_BASE}/coders/credentials`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { credentials?: CoderCredentialsDto; coders?: CoderDto[] };
  return { coders: body.coders ?? [], credentials: body.credentials ?? null };
}

export async function deleteCoderCredential(engine: "deepseek" | "kimi"): Promise<CodersPayload> {
  const res = await apiFetch(`${API_BASE}/coders/credentials/${encodeURIComponent(engine)}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { credentials?: CoderCredentialsDto; coders?: CoderDto[] };
  return { coders: body.coders ?? [], credentials: body.credentials ?? null };
}


export async function fetchRemoteAccess(): Promise<RemoteAccessDto> {
  const res = await apiFetch(`${API_BASE}/settings/remote-access`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { remoteAccess: RemoteAccessDto }).remoteAccess;
}

/** 本机回环桌面端通过专用只读接口读取配对状态与完整密钥（不改监听、不重绑定），供「复制配对」一次复制地址+密钥 */
export async function fetchLanPairing(): Promise<{ remoteAccess: RemoteAccessDto; apiKey: string | null }> {
  const res = await apiFetch(`${API_BASE}/settings/remote-access/pairing-info`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { remoteAccess: RemoteAccessDto; apiKey?: string | null };
  return { remoteAccess: body.remoteAccess, apiKey: typeof body.apiKey === "string" && body.apiKey ? body.apiKey : null };
}

export async function updateRemoteAccess(input: { enabled: boolean; rotateKey?: boolean }): Promise<{ remoteAccess: RemoteAccessDto; apiKey: string }> {
  const res = await apiFetch(`${API_BASE}/settings/remote-access`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { remoteAccess: RemoteAccessDto; apiKey: string };
}

export async function fetchRouterConfig(): Promise<RouterConfigDto> {
  const res = await apiFetch(`${API_BASE}/settings/router`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { router: RouterConfigDto }).router;
}

export async function patchRouterConfig(input: {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  fallbackModels?: string[];
  test?: boolean;
  protocol?: "anthropic" | "openai";
}): Promise<RouterConfigDto> {
  const res = await apiFetch(`${API_BASE}/settings/router`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { router: RouterConfigDto }).router;
}

export async function deleteRouterConfig(): Promise<RouterConfigDto> {
  const res = await apiFetch(`${API_BASE}/settings/router`, { method: "DELETE", headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { router: RouterConfigDto }).router;
}

export async function fetchDiscoveredModels(refresh = false): Promise<DiscoveredModelCandidateDto[]> {
  const suffix = refresh ? "?refresh=1" : "";
  const res = await apiFetch(`${API_BASE}/settings/router/discover${suffix}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { candidates: DiscoveredModelCandidateDto[] }).candidates;
}

export async function applyDiscoveredModelConfig(candidateId: string, model?: string): Promise<RouterConfigDto> {
  const res = await apiFetch(`${API_BASE}/settings/router/apply-discovered`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ candidateId, ...(model ? { model } : {}) }),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { router: RouterConfigDto }).router;
}

export async function fetchRouterModels(input: { baseUrl?: string; candidateId?: string }): Promise<string[]> {
  const res = await apiFetch(`${API_BASE}/settings/router/models`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { models: string[] }).models;
}

/** 蜂巢投影：专员状态 / 技能 / 工具 / 统计（老服务没有这个端点时由 store 本地兜底） */
export async function fetchHive(): Promise<HiveResponse> {
  const res = await apiFetch(`${API_BASE}/hive`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as HiveResponse;
}

/** 派活预判：这句话大概交给谁、要不要批准 */
export async function postRoute(
  task: string,
  botId?: string,
  opts?: { deliberate?: boolean; botIds?: string[] },
): Promise<RoutePlanDto> {
  const res = await apiFetch(`${API_BASE}/route`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      task,
      ...(botId ? { botId } : {}),
      ...(opts?.deliberate ? { deliberate: true } : {}),
      ...(opts?.botIds && opts.botIds.length > 0 ? { botIds: opts.botIds } : {}),
    }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as RoutePlanDto;
}

/** 快捷派活的起手式 + 最近派过的活 */
export async function fetchSuggestions(): Promise<SuggestionsDto> {
  const res = await apiFetch(`${API_BASE}/suggestions`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as SuggestionsDto;
}





export async function fetchGatewayPolicy(): Promise<GatewayPolicyDto> {
  const res = await apiFetch(`${API_BASE}/gateway/policy`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as GatewayPolicyDto;
}

/** 按工具开启/收回免审批放权（开启前由 UI 做显式二次确认） */
export async function postGatewayTrust(
  tool: string,
  enabled: boolean,
  cwd?: string,
  ttlMinutes?: number,
): Promise<{ ok: boolean; trust: NonNullable<GatewayPolicyDto["trust"]> }> {
  const res = await apiFetch(`${API_BASE}/gateway/trust`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      tool,
      enabled,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
    }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { ok: boolean; trust: NonNullable<GatewayPolicyDto["trust"]> };
}

export async function fetchAudit(): Promise<AuditDto> {
  const res = await apiFetch(`${API_BASE}/audit`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as AuditDto;
}

export async function fetchMemory(): Promise<MemoryDto> {
  const res = await apiFetch(`${API_BASE}/memory`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as MemoryDto;
}


// ---------------------------------------------------------------- RSI / 记忆治理 / 插话队列 / 专员手艺库 API

export type MemoryItemDto = MemoryDto["entries"][number];
export type MemoryKind = "fact" | "preference" | "guardrail";
export type MemoryScopeDto = { kind: "global" | "workspace" | "project" | "bot"; id?: string };

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await apiFetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as T;
}

async function getJson<T>(path: string): Promise<T> {
  const res = await apiFetch(`${API_BASE}${path}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as T;
}

export async function postMemoryConfirm(keyOrId: string): Promise<MemoryDto> {
  return postJson<MemoryDto>("/memory/confirm", { key: keyOrId });
}

export async function postMemoryReject(keyOrId: string): Promise<MemoryDto> {
  return postJson<MemoryDto>("/memory/reject", { key: keyOrId });
}

export async function postMemoryUpdate(input: {
  key: string;
  text?: string;
  kind?: MemoryKind;
  scope?: MemoryScopeDto;
}): Promise<MemoryDto> {
  return postJson<MemoryDto>("/memory/update", input);
}

export async function postMemoryLearn(input: {
  text: string;
  botId?: string;
  scope?: MemoryScopeDto;
  apply?: boolean;
}): Promise<{ ok: boolean; written: number; pending: number } & MemoryDto> {
  return postJson("/memory/learn", input);
}

export interface SourceReachabilityDto {
  host: string;
  ok7d: number;
  fail7d: number;
  samples7d: number;
  successRate7d: number;
  avoid: boolean;
  lastError?: string;
}

export interface SourceStatsDto {
  domains: SourceReachabilityDto[];
  avoid: SourceReachabilityDto[];
  hint: string;
}

export async function fetchSourceStats(): Promise<SourceStatsDto> {
  return getJson<SourceStatsDto>("/web/source-stats");
}

export async function postSourceStatsReset(input: { domain?: string; all?: boolean }): Promise<SourceStatsDto> {
  return postJson<SourceStatsDto>("/web/source-stats/reset", input);
}

export interface FeedbackEventDto {
  id: string;
  at: number;
  signal: string;
  taskId: string;
  chainId?: string;
  botId?: string;
  text?: string;
  meta?: Record<string, unknown>;
  tokens?: number;
  durationMs?: number;
}

export interface BotFeedbackStatsDto {
  botId: string;
  succeeded: number;
  failed: number;
  cancelled: number;
  toolApproved: number;
  toolRejected: number;
  praised: number;
  criticized: number;
  steered: number;
  reroutedFrom: number;
  followups: number;
  loopTrips: number;
  tokens: number;
  successRate: number;
}

export interface FeedbackSummaryDto {
  totals: Record<string, number>;
  byBot: BotFeedbackStatsDto[];
}

export interface FeedbackDto {
  events: FeedbackEventDto[];
  summary7d: FeedbackSummaryDto;
  summaryAll: FeedbackSummaryDto;
}

export async function fetchFeedback(limit = 80): Promise<FeedbackDto> {
  return getJson<FeedbackDto>(`/feedback?limit=${limit}`);
}

export async function postTaskFeedback(taskId: string, rating: "up" | "down", note?: string): Promise<{ ok: boolean }> {
  return postJson(`/tasks/${encodeURIComponent(taskId)}/feedback`, { rating, ...(note ? { note } : {}) });
}

export interface SteerQueueItemDto {
  id: string;
  chainId: string;
  originTaskId: string;
  spaceId: string;
  text: string;
  source: string;
  botId?: string;
  status: "pending" | "dispatched" | "cancelled" | "failed";
  createdAt: number;
  dispatchedTaskId?: string;
  lastError?: string;
}

export interface SteerResponseDto {
  ok: boolean;
  mode: "steer" | "queue";
  queued?: boolean;
  dispatched?: boolean;
  taskId?: string;
  queueItem?: SteerQueueItemDto;
  items?: SteerQueueItemDto[];
  task?: TaskRecord;
}

export async function postTaskSteer(
  taskId: string,
  text: string,
  mode: "steer" | "queue",
  botId?: string,
): Promise<SteerResponseDto> {
  return postJson(`/tasks/${encodeURIComponent(taskId)}/steer`, { text, mode, ...(botId ? { botId } : {}) });
}

export async function fetchTaskQueue(taskId: string): Promise<{ chainId: string; items: SteerQueueItemDto[]; pendingCount: number }> {
  return getJson(`/tasks/${encodeURIComponent(taskId)}/queue`);
}

export async function cancelTaskQueueItem(taskId: string, queueId: string): Promise<{ ok: boolean }> {
  return postJson(`/tasks/${encodeURIComponent(taskId)}/queue/cancel`, { queueId });
}

export interface EvolvingSkillDto {
  id: string;
  name: string;
  description: string;
  status: "draft" | "active" | "canary" | "paused" | "archived";
  ownerBots: string[];
  triggers: string[];
  createdAt: number;
  updatedAt: number;
  latestVersion: number;
  liveVersion: number | null;
  previousLiveVersion?: number | null;
  canaryRatio?: number;
  lastValidation?: SkillValidationDto;
  versions: Array<{ version: number; at: number; note: string; sourceTaskIds: string[]; distilledBy: "llm" | "template" | "manual"; chars: number }>;
  stats: { uses: number; praises?: number; criticisms?: number; lastUsedAt?: number };
}

export interface SkillValidationDto {
  version: number;
  at: number;
  mode: "simulation" | "static";
  scoreBaseline: number;
  scoreCandidate: number;
  delta: number;
  tokenOverheadPct: number;
  verdict: "pass" | "fail";
  securityPass: boolean;
  securityIssues: string[];
  sampleTaskIds: string[];
  simulated: boolean;
  report: string;
}

export interface SkillCatalogItemDto {
  id: string;
  name: string;
  description: string;
  source: "claude" | "superbot";
  ownerBots?: string[];
  triggers?: string[];
  scopeLabel?: string;
  canary?: boolean;
}

export interface SkillConsolidationDto {
  unused: Array<{ id: string; name: string }>;
  overlapping: Array<{ aId: string; aName: string; bId: string; bName: string; sharedTriggers: string[] }>;
}

export interface SkillsDto {
  skills: EvolvingSkillDto[];
  catalog: SkillCatalogItemDto[];
  consolidation?: SkillConsolidationDto;
}

export interface SkillDetailDto {
  skill: EvolvingSkillDto;
  draftContent: string | null;
  liveContent: string | null;
}

export async function fetchSkills(includeArchived = false): Promise<SkillsDto> {
  return getJson<SkillsDto>(`/skills${includeArchived ? "?archived=1" : ""}`);
}

export async function fetchSkillDetail(id: string): Promise<SkillDetailDto> {
  return getJson<SkillDetailDto>(`/skills/${encodeURIComponent(id)}`);
}

export async function postSkillPropose(input: {
  taskIds?: string[];
  chainId?: string;
  botId?: string;
  skillId?: string;
  nameHint?: string;
  instruction?: string;
}): Promise<{ ok: boolean; skill: EvolvingSkillDto; content: string; distilledBy: "llm" | "template" }> {
  return postJson("/skills/propose", input);
}

export async function postSkillAction(
  id: string,
  action: "approve" | "pause" | "archive" | "rollback" | "delete" | "canary",
  extra?: Record<string, unknown>,
): Promise<{ ok: boolean; skill?: EvolvingSkillDto }> {
  return postJson(`/skills/${encodeURIComponent(id)}/${action}`, extra ?? {});
}

export async function postSkillEdit(
  id: string,
  input: { content: string; approve?: boolean; name?: string; description?: string },
): Promise<{ ok: boolean; skill: EvolvingSkillDto }> {
  return postJson(`/skills/${encodeURIComponent(id)}/edit`, input);
}

export async function postSkillValidate(id: string, mode: "simulation" | "static" = "simulation"): Promise<{ ok: boolean; skill: EvolvingSkillDto; validation: SkillValidationDto }> {
  return postJson(`/skills/${encodeURIComponent(id)}/validate`, { mode });
}

export interface ContextStatsDto {
  chainId: string;
  contextChars: number;
  estimatedContextTokens: number;
  contextBudgetTokens: number;
  contextUsageRatio: number;
  chainTotalTokens: number;
  taskCount: number;
  compacted: boolean;
  compactedAt?: number;
  lastCompaction?: { beforeChars: number; afterChars: number; savedPct: number; method: "model" | "rule" };
}

export interface CompactResultDto {
  ok: boolean;
  beforeChars: number;
  afterChars: number;
  savedPct: number;
  method: "model" | "rule";
}

export async function fetchContextStats(taskId: string): Promise<ContextStatsDto> {
  return getJson<ContextStatsDto>(`/tasks/${encodeURIComponent(taskId)}/context-stats`);
}

export interface LiveThinkingChunkDto {
  id: string;
  source: string;
  text: string;
  at: number;
}

export interface TaskLiveStreamDto {
  active: boolean;
  phase: "thinking" | "writing" | "tool";
  streamText: string;
  thinking: LiveThinkingChunkDto[];
  updatedAt: number;
}

export async function fetchTaskLiveStream(taskId: string): Promise<TaskLiveStreamDto> {
  return getJson<TaskLiveStreamDto>(`/tasks/${encodeURIComponent(taskId)}/live-stream`);
}

export async function postContextCompact(taskId: string): Promise<CompactResultDto> {
  return postJson<CompactResultDto>(`/tasks/${encodeURIComponent(taskId)}/context/compact`, {});
}

export interface ExternalClaudeSessionDto {
  id: string;
  sessionId: string;
  cwd: string;
  projectDirLabel: string;
  gitBranch?: string;
  startedAt?: number;
  lastActiveAt: number;
  messageCount: number;
  summary: string;
  lastReply?: string;
}

export interface ExternalSessionsDto {
  sessions: ExternalClaudeSessionDto[];
  rootDir: string;
  scannedAt: number;
}

export async function fetchExternalSessions(limit = 10, force = false): Promise<ExternalSessionsDto> {
  return getJson<ExternalSessionsDto>(`/external-sessions?limit=${limit}${force ? "&refresh=1" : ""}`);
}

// ---------------------------------------------------------------- agentia 扩展能力（事件叫醒 / 分叉重跑 / 运行归因 / MCP）

export async function postTaskEvent(taskId: string, input: { payload: string; type?: string; eventId?: string }): Promise<{ ok: boolean; eventId: string; status: string; deduplicated?: boolean }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/events`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { ok: boolean; eventId: string; status: string; deduplicated?: boolean };
}

export async function postTaskFork(taskId: string, input: { atTurn?: number; instruction: string }): Promise<{ taskId: string; status: string; forkedFrom: string; atTurn: number; mainTurns: number }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { taskId: string; status: string; forkedFrom: string; atTurn: number; mainTurns: number };
}

export async function fetchTaskInsights(taskId: string): Promise<{ insights: TaskInsightsDto | null; mainTurns: number }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/insights`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { insights: TaskInsightsDto | null; mainTurns: number };
}

export interface McpOverviewDto {
  servers: McpServerDto[];
  summary: { total: number; ready: number; connecting: number; error: number; toolCount: number };
  reverse: McpReverseStatusDto;
}

export interface McpReverseStatusDto {
  enabled: boolean;
  path: string;
  url: string;
  tools: string[];
  exposedTools: string[];
  configJson: string;
  note: string;
}

export async function fetchMcpOverview(includeKey = false): Promise<McpOverviewDto> {
  const res = await apiFetch(`${API_BASE}/mcp/servers${includeKey ? "?includeKey=1" : ""}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as McpOverviewDto;
}

export async function createMcpServerApi(input: Record<string, unknown>): Promise<{ server: McpServerDto; servers: McpServerDto[] }> {
  const res = await apiFetch(`${API_BASE}/mcp/servers`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { server: McpServerDto; servers: McpServerDto[] };
}

export async function importMcpServersApi(config: Record<string, unknown>): Promise<{ imported: McpServerDto[]; errors: Array<{ name: string; error: string }>; servers: McpServerDto[] }> {
  const res = await apiFetch(`${API_BASE}/mcp/servers/import`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(config),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { imported: McpServerDto[]; errors: Array<{ name: string; error: string }>; servers: McpServerDto[] };
}

export async function toggleMcpServerApi(id: string, enabled: boolean): Promise<{ servers: McpServerDto[] }> {
  const res = await apiFetch(`${API_BASE}/mcp/servers/${encodeURIComponent(id)}/toggle`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { servers: McpServerDto[] };
}

export async function refreshMcpServerApi(id: string): Promise<{ server: McpServerDto; servers: McpServerDto[] }> {
  const res = await apiFetch(`${API_BASE}/mcp/servers/${encodeURIComponent(id)}/refresh`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: "{}",
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { server: McpServerDto; servers: McpServerDto[] };
}

export async function deleteMcpServerApi(id: string): Promise<{ ok: boolean; servers: McpServerDto[] }> {
  const res = await apiFetch(`${API_BASE}/mcp/servers/${encodeURIComponent(id)}`, { method: "DELETE", headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { ok: boolean; servers: McpServerDto[] };
}

export async function setMcpReverseApi(enabled: boolean): Promise<McpReverseStatusDto> {
  const res = await apiFetch(`${API_BASE}/mcp/reverse`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as McpReverseStatusDto;
}

export async function harvestTasksApi(input: { limit?: number; taskIds?: string[] }): Promise<{ count: number; combinedSource: string }> {
  const res = await apiFetch(`${API_BASE}/skills/rsi/harvest-failed`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { count: number; combinedSource: string };
}

// ---------------------------------------------------------------- 飞书长连接双向通道

export type FeishuConnStateDto = "disabled" | "connecting" | "connected" | "reconnecting" | "error" | "stopped";

export interface FeishuSettingsDto {
  enabled: boolean;
  domain: "feishu" | "lark";
  appId: string;
  hasSecret: boolean;
  appSecretPreview: string;
  notifyEnabled: boolean;
  allowedOpenIds: string[];
  boundCount: number;
  bindCode: string;
  state: FeishuConnStateDto;
  detail: string;
}

export interface FeishuSettingsPatch {
  enabled?: boolean;
  domain?: "feishu" | "lark";
  appId?: string;
  appSecret?: string;
  notifyEnabled?: boolean;
}

export async function fetchFeishuSettings(): Promise<FeishuSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/feishu`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as FeishuSettingsDto;
}

export async function patchFeishuSettings(patch: FeishuSettingsPatch): Promise<FeishuSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/feishu`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as FeishuSettingsDto;
}

export async function postFeishuConnectionTest(draft?: { appId?: string; appSecret?: string; domain?: string }): Promise<{ ok: boolean; botName?: string; error?: string }> {
  const res = await apiFetch(`${API_BASE}/settings/feishu/test`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(draft ?? {}),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { ok: boolean; botName?: string; error?: string };
}

export async function postFeishuBindCodeRotate(): Promise<FeishuSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/feishu/bind-code`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as FeishuSettingsDto;
}

export async function postFeishuUnbind(openId: string): Promise<FeishuSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/feishu/unbind`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ openId }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as FeishuSettingsDto;
}

export type FeishuQrStateDto = "idle" | "waiting" | "connected" | "expired" | "cancelled" | "error";

export interface FeishuQrStatusDto {
  sessionId: string | null;
  status: FeishuQrStateDto;
  url: string;
  matrix: string[];
  expireAt: number;
  message: string;
  appId: string;
}

export async function postFeishuQrStart(): Promise<FeishuQrStatusDto> {
  const res = await apiFetch(`${API_BASE}/settings/feishu/qr/start`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as FeishuQrStatusDto;
}

export async function fetchFeishuQr(): Promise<FeishuQrStatusDto> {
  const res = await apiFetch(`${API_BASE}/settings/feishu/qr`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as FeishuQrStatusDto;
}

export async function postFeishuQrCancel(): Promise<FeishuQrStatusDto> {
  const res = await apiFetch(`${API_BASE}/settings/feishu/qr/cancel`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as FeishuQrStatusDto;
}


// ---------------------------------------------------------------- Telegram 通道设置

export type TelegramConnStateDto = "disabled" | "connecting" | "connected" | "reconnecting" | "error" | "stopped";
export type TelegramQrStateDto = "idle" | "connecting" | "waiting" | "password" | "connected" | "cancelled" | "error";

export interface TelegramQrDto {
  status: TelegramQrStateDto;
  url: string;
  matrix: string[];
  expiresAt: number;
  message: string;
  passwordHint: string;
  passwordAttempts: number;
}

export interface TelegramSettingsDto {
  enabled: boolean;
  notifyEnabled: boolean;
  state: TelegramConnStateDto;
  detail: string;
  hasSession: boolean;
  accountLabel: string;
  accountUsername: string;
  accountPhoneTail: string;
  usingCustomCredentials: boolean;
  customApiId: number;
  hasCustomApiHash: boolean;
  customApiHashPreview: string;
  proxyUrl: string;
  proxyNotice: string;
  qr: TelegramQrDto;
}

export interface TelegramSettingsPatch {
  enabled?: boolean;
  notifyEnabled?: boolean;
  customApiId?: number;
  customApiHash?: string;
  resetCredentials?: boolean;
  proxyUrl?: string;
}

export async function fetchTelegramSettings(): Promise<TelegramSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/telegram`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TelegramSettingsDto;
}

export async function patchTelegramSettings(patch: TelegramSettingsPatch): Promise<TelegramSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/telegram`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TelegramSettingsDto;
}

export async function postTelegramQrStart(): Promise<TelegramSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/telegram/qr/start`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TelegramSettingsDto;
}

export async function postTelegramQrPassword(password: string): Promise<TelegramSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/telegram/qr/password`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TelegramSettingsDto;
}

export async function postTelegramQrCancel(): Promise<TelegramSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/telegram/qr/cancel`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TelegramSettingsDto;
}

export async function postTelegramLogout(): Promise<TelegramSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/telegram/logout`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TelegramSettingsDto;
}


export interface TelegramBotSettingsDto {
  mode: "bot" | "account";
  enabled: boolean;
  hasToken: boolean;
  botTokenPreview: string;
  notifyEnabled: boolean;
  streamingEnabled: boolean;
  allowedUserIds: string[];
  boundCount: number;
  bindCode: string;
  proxyUrl: string;
  proxyNotice: string;
  state: TelegramConnStateDto;
  detail: string;
  botUsername: string;
}

export interface TelegramBotSettingsPatch {
  mode?: "bot" | "account";
  enabled?: boolean;
  botToken?: string;
  notifyEnabled?: boolean;
  streamingEnabled?: boolean;
  proxyUrl?: string;
}

export async function fetchTelegramBotSettings(): Promise<TelegramBotSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/telegram/bot`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TelegramBotSettingsDto;
}

export async function patchTelegramBotSettings(patch: TelegramBotSettingsPatch): Promise<TelegramBotSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/telegram/bot`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TelegramBotSettingsDto;
}

export async function postTelegramBotTest(draft?: { botToken?: string; proxyUrl?: string }): Promise<{ ok: boolean; botName?: string; error?: string }> {
  const res = await apiFetch(`${API_BASE}/settings/telegram/bot/test`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(draft ?? {}),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { ok: boolean; botName?: string; error?: string };
}

export async function postTelegramBotBindCodeRotate(): Promise<TelegramBotSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/telegram/bot/bind-code`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TelegramBotSettingsDto;
}

export async function postTelegramBotUnbind(userId: string): Promise<TelegramBotSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings/telegram/bot/unbind`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ userId }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TelegramBotSettingsDto;
}
