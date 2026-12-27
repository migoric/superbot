/**
 * 看板任务搜索与分组排序共享纯模型：桌面 `board-store` 与手机 `PhoneWorkbench` 共用同一搜索字段口径和分组排序，
 * 避免同一关键词在桌面能搜到、在手机搜不到。
 */
import type { Task } from "./task-model";

export interface BotSearchInfo {
  name?: string;
  role?: string;
}

/** 统一全文搜索字段：标题、交付正文、错误原因、专员姓名与角色、执行步骤名、待批动作详情 */
export function taskSearchHaystack(t: Task, bot?: BotSearchInfo | null): string {
  return [
    t.title,
    t.taskText ?? "",
    t.resultText ?? "",
    t.error ?? "",
    bot?.name ?? "",
    bot?.role ?? "",
    ...t.steps.map((s) => s.label),
    ...t.pending.flatMap((p) => [p.action, p.detail]),
  ]
    .join("\n")
    .toLowerCase();
}

export function matchesTaskSearch(t: Task, qRaw: string, bot?: BotSearchInfo | null): boolean {
  const q = qRaw.trim().toLowerCase();
  if (!q) return true;
  return taskSearchHaystack(t, bot).includes(q);
}

export function startOfToday(now = Date.now()): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function isFinishedToday(t: Task, now = Date.now()): boolean {
  if (t.state !== "done" && t.state !== "failed") return false;
  return (t.finishedAt ?? t.createdAt) >= startOfToday(now);
}

/** 工作台分组内排序：待拍板按创建时间先后（先排先处理），在跑新任务在上，已结束置顶优先再按结束时间倒序 */
export function sortApprovals(list: Task[]): Task[] {
  return [...list].sort((a, b) => a.createdAt - b.createdAt);
}

export function sortRunning(list: Task[]): Task[] {
  return [...list].sort((a, b) => b.createdAt - a.createdAt);
}

export function sortDone(list: Task[]): Task[] {
  return [...list].sort((a, b) => {
    if ((a.pinned === true) !== (b.pinned === true)) return a.pinned ? -1 : 1;
    return (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt);
  });
}
