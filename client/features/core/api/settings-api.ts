/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：settings-api — 应用设置、模型路由、编程引擎与远程访问
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError } from "./http-api";
import type {
  AppSettingsDto,
  CodeDefaultsDto,
  CoderCredentialsDto,
  CoderDto,
  CodersPayload,
  DiscoveredModelCandidateDto,
  NotificationPrefsDto,
  ProjectDto,
  RemoteAccessDto,
  RemoteNotifyDto,
  RemoteSendResultDto,
  RouterConfigDto,
} from "../protocol/protocol-types";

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
