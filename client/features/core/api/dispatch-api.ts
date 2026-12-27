/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：dispatch-api — 派活、路由预判与起手式建议
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError } from "./http-api";
import type {
  CodeOptsDto,
  RoutePlanDto,
  SuggestionsDto,
} from "../protocol/protocol-types";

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
