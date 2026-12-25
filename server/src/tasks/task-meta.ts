/**
 * 任务元数据（置顶 / 归档 / 自定义标题）与演示任务标记。
 *
 * 物理任务记录仍由框架 FileTaskStore 管理；这里存用户侧的管理状态与来源标记，
 * 默认跟随 SUPERDESK_TASKS 所在目录落盘（测试传临时 tasks 路径时自动隔离）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { siblingDataPath } from '../paths.js';
function resolveDataPath(envKey: string, name: string): string | undefined {
  const file = siblingDataPath(envKey, name);
  return file === ':memory:' ? undefined : file;
}

function metaFilePath(): string | undefined {
  return resolveDataPath('SUPERDESK_TASK_META', 'task-meta.json');
}

function mockFilePath(): string | undefined {
  return resolveDataPath('SUPERDESK_MOCK_TASKS', 'mock-tasks.json');
}

export interface TaskMeta {
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  steeredToTaskId?: string;
  updatedAt: number;
}

let metaCache: Record<string, TaskMeta> | null = null;
let metaCacheFor: string | undefined;
let mockCache: Set<string> | null = null;
let mockCacheFor: string | undefined;

function loadMeta(): Record<string, TaskMeta> {
  const file = metaFilePath();
  if (metaCache && metaCacheFor === file) return metaCache;
  metaCacheFor = file;
  metaCache = {};
  if (file && existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (raw && typeof raw === 'object') metaCache = raw as Record<string, TaskMeta>;
    } catch {
      /* 损坏时以空表起步，不删原文件 */
    }
  }
  return metaCache;
}

function persistJson(file: string | undefined, value: unknown): void {
  if (!file) return;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

function loadMock(): Set<string> {
  const file = mockFilePath();
  if (mockCache && mockCacheFor === file) return mockCache;
  mockCacheFor = file;
  mockCache = new Set();
  if (file && existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      const arr = Array.isArray(raw) ? raw : (raw as { taskIds?: unknown })?.taskIds;
      if (Array.isArray(arr)) for (const x of arr) if (typeof x === 'string') mockCache.add(x);
    } catch {
      /* ignore */
    }
  }
  return mockCache;
}

export function markMockTask(taskId: string): void {
  const set = loadMock();
  if (set.has(taskId)) return;
  set.add(taskId);
  persistJson(mockFilePath(), [...set]);
}

export function mockTaskIdSet(): Set<string> {
  return new Set(loadMock());
}

export function taskMetaView(taskId: string): { customTitle?: string; archived: boolean; pinned: boolean; steeredToTaskId?: string } {
  const m = loadMeta()[taskId];
  return {
    ...(m?.title ? { customTitle: m.title } : {}),
    archived: Boolean(m?.archived),
    pinned: Boolean(m?.pinned),
    ...(m?.steeredToTaskId ? { steeredToTaskId: m.steeredToTaskId } : {}),
  };
}

export function markTaskSteeredTo(taskId: string, newTaskId: string): void {
  const all = loadMeta();
  const cur: TaskMeta = { ...(all[taskId] ?? {}), updatedAt: Date.now(), steeredToTaskId: newTaskId };
  all[taskId] = cur;
  persistJson(metaFilePath(), all);
}

export function updateTaskMeta(
  taskId: string,
  patch: { title?: unknown; archived?: unknown; pinned?: unknown },
): { customTitle?: string; archived: boolean; pinned: boolean } {
  const all = loadMeta();
  const cur: TaskMeta = { ...(all[taskId] ?? {}), updatedAt: Date.now() };
  if (patch.title !== undefined) {
    const t = typeof patch.title === 'string' ? patch.title.trim().slice(0, 120) : '';
    if (t) cur.title = t;
    else delete cur.title;
  }
  if (patch.archived !== undefined) cur.archived = Boolean(patch.archived);
  if (patch.pinned !== undefined) cur.pinned = Boolean(patch.pinned);
  all[taskId] = cur;
  persistJson(metaFilePath(), all);
  return taskMetaView(taskId);
}

/** 测试隔离：清缓存（文件本身由测试临时目录自行清理） */
export function resetTaskMetaCache(): void {
  metaCache = null;
  metaCacheFor = undefined;
  mockCache = null;
  mockCacheFor = undefined;
}

/** 孤儿元数据 GC：清除已不存在于任务库（且非降级空库）的 taskId 对应 meta，返回清理条数 */
export function pruneOrphanTaskMeta(validTaskIds: Set<string>): number {
  const all = loadMeta();
  let removed = 0;
  for (const id of Object.keys(all)) {
    if (!validTaskIds.has(id)) {
      delete all[id];
      removed++;
    }
  }
  if (removed > 0) persistJson(metaFilePath(), all);
  return removed;
}
