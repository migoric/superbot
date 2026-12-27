/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：collab-api — 协作空间、成员与协作事件
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError, JSON_ACCEPT_HEADERS } from "./http-api";
import type {
  ApprovalPolicy,
  CollabEventBatchDto,
  CollabStateDto,
  CollabWorkspaceDto,
  MemberRole,
  MyPushInput,
  MyPushSettingsDto,
  MyPushTestResultDto,
  PublicMemberDto,
  SpaceDto,
  TaskCollabDetailDto,
} from "../protocol/protocol-types";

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
