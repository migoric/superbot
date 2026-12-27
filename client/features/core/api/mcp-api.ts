/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：mcp-api — MCP 服务与反向桥
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError } from "./http-api";
import type {
  McpServerDto,
} from "../protocol/protocol-types";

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
