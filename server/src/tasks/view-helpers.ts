/**
 * 任务视图投影辅助：个人归档/置顶元数据叠加与 trace 剥离。
 * 供 /board、/tasks/:id、/export、/approve 等路由共用。
 */
import { HOST_OWNER_ID, memberMetaFor } from '../collab/collab-store.js';
import { stripTraceForView, withTaskMeta } from './board-view.js';

export function applyPersonalMeta(view: Record<string, unknown>, memberId?: string): Record<string, unknown> {
  if (!memberId || memberId === HOST_OWNER_ID) return view;
  const m = memberMetaFor(memberId, String(view.taskId ?? ''), { archived: Boolean(view.archived), pinned: Boolean(view.pinned) });
  return { ...view, archived: m.archived, pinned: m.pinned };
}

export function withMeta(record: Record<string, unknown>, memberId?: string): Record<string, unknown> {
  return applyPersonalMeta(withTaskMeta(record), memberId);
}

export function stripTraceView(record: Record<string, unknown>, stripResultTrace = false, memberId?: string): Record<string, unknown> {
  return applyPersonalMeta(stripTraceForView(record, stripResultTrace), memberId);
}
