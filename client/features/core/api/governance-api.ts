/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：governance-api — 权限放行、审计、记忆与反馈账本
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError, postJson, getJson } from "./http-api";
import type {
  AuditDto,
  GatewayPolicyDto,
  MemoryDto,
} from "../protocol/protocol-types";

/** 撤销一条长期记忆（若为规矩记忆会同步删除专员身上的规矩真值） */
export async function revokeMemory(key: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/memory/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key }),
  });
  if (!res.ok) throw await httpError(res);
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
