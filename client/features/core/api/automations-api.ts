/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：automations-api — 定时自动化与 Webhook
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError } from "./http-api";
import type {
  AutomationDto,
  AutomationPrecheckDto,
  AutomationScheduleDto,
  WebhookDto,
} from "../protocol/protocol-types";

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
