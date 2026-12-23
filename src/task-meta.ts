/**
 * 任务元数据（置顶 / 归档 / 自定义标题）与演示任务标记。
 *
 * 物理任务记录仍由框架 FileTaskStore 管理；这里存用户侧的管理状态与来源标记，
 * 默认跟随 SUPERDESK_TASKS 所在目录落盘（测试传临时 tasks 路径时自动隔离）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const TASKS_FILE = process.env.SUPERDESK_TASKS ?? '.superdesk/tasks.jsonl';
function resolveDataPath(envKey: string, name: string): string | undefined {
  const explicit = process.env[envKey];
  const file = explicit ?? (TASKS_FILE === ':memory:' ? ':memory:' : join(dirname(TASKS_FILE), name));
  return file === ':memory:' ? undefined : file;
}

const META_FILE = resolveDataPath('SUPERDESK_TASK_META', 'task-meta.json');
const MOCK_FILE = resolveDataPath('SUPERDESK_MOCK_TASKS', 'mock-tasks.json');

export interface TaskMeta {
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  updatedAt: number;
}

let metaCache: Record<string, TaskMeta> | null = null;
let mockCache: Set<string> | null = null;

function loadMeta(): Record<string, TaskMeta> {
  if (metaCache) return metaCache;
  metaCache = {};
  if (META_FILE && existsSync(META_FILE)) {
    try {
      const raw = JSON.parse(readFileSync(META_FILE, 'utf8')) as unknown;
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
  if (mockCache) return mockCache;
  mockCache = new Set();
  if (MOCK_FILE && existsSync(MOCK_FILE)) {
    try {
      const raw = JSON.parse(readFileSync(MOCK_FILE, 'utf8')) as unknown;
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
  persistJson(MOCK_FILE, [...set]);
}

export function mockTaskIdSet(): Set<string> {
  return new Set(loadMock());
}

export function taskMetaView(taskId: string): { customTitle?: string; archived: boolean; pinned: boolean } {
  const m = loadMeta()[taskId];
  return {
    ...(m?.title ? { customTitle: m.title } : {}),
    archived: Boolean(m?.archived),
    pinned: Boolean(m?.pinned),
  };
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
  persistJson(META_FILE, all);
  return taskMetaView(taskId);
}

/** 测试隔离：清缓存（文件本身由测试临时目录自行清理） */
export function resetTaskMetaCache(): void {
  metaCache = null;
  mockCache = null;
}
