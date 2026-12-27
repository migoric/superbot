/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：backup-api — 数据备份/恢复
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError } from "./http-api";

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
