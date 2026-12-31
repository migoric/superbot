/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：tasks-api — 任务动作、插话队列、上下文与运行归因
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError, postJson, getJson } from "./http-api";
import type {
  TaskChangesDto,
  TaskInsightsDto,
  TaskRecord,
} from "../protocol/protocol-types";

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

/**
 * 打开任务实时流（SSE 推送）：后端按 Accept 协商返回 text/event-stream（60ms 合并一帧），
 * 旧后端/中间层仍可能回单次 JSON。调用方需检查 content-type 决定读流还是降级轮询。
 */
export async function openTaskLiveStream(taskId: string, signal?: AbortSignal): Promise<Response> {
  return apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/live-stream`, {
    headers: { accept: "text/event-stream" },
    ...(signal ? { signal } : {}),
  });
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
