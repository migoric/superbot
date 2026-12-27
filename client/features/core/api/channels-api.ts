/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：channels-api — 飞书 / Telegram 双向通道设置
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError } from "./http-api";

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
