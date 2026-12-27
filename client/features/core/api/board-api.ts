/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：board-api — 看板与任务详情读取
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError } from "./http-api";
import type {
  Board,
  TaskRecord,
} from "../protocol/protocol-types";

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

/** 单条任务详情：含 result.trace（列表已剥离 trace）与完整 deliberation，供详情步骤/会话/圆桌渲染 */
export async function fetchTask(taskId: string): Promise<TaskRecord> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TaskRecord;
}
