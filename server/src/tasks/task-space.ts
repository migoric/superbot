/**
 * 任务所属协作空间判定：优先取协作索引显式空间，其次取提交时写入 blackboard 的持久化 spaceId，空间已删除则回退默认空间。
 * 单一实现供 /board、/tasks/*、DispatchService 等所有读写路径共用。
 */
import { DEFAULT_SPACE_ID, getSpace, taskCollabSpace } from '../collab/collab-store.js';

export function taskSpaceOfRecord(rec: Record<string, unknown>): string {
  const id = String(rec.taskId ?? '');
  const fromEntry = id ? taskCollabSpace(id) : undefined;
  if (fromEntry && getSpace(fromEntry)) return fromEntry;
  const spec = rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined;
  const bb = spec?.options?.blackboard?.spaceId;
  if (typeof bb === 'string' && getSpace(bb)) return bb;
  return DEFAULT_SPACE_ID;
}

/** 非 MOCK 模式下统一排除演示任务（同时检查持久化黑名单与 record 上的 source 标记，双保险防漏过滤） */
export function isMockRecord(rec: Record<string, unknown>, mockSet: Set<string>): boolean {
  const id = String(rec.taskId ?? '');
  if (mockSet.has(id)) return true;
  const spec = rec.spec as { source?: unknown } | undefined;
  return spec?.source === 'mock';
}
