/**
 * 每次编程任务的真实工作区改动快照（按 taskId 存取，重启后详情页仍能看 diff）。
 * 默认跟随 SUPERDESK_TASKS 所在目录落盘，测试自动隔离。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GitChangesSnapshot } from './git-inspect.js';

const TASKS_FILE = process.env.SUPERDESK_TASKS ?? '.superdesk/tasks.jsonl';
const FILE =
  process.env.SUPERDESK_CODING_RUNS ??
  (TASKS_FILE === ':memory:' ? ':memory:' : join(dirname(TASKS_FILE), 'coding-runs.json'));

export interface CodingRunRecord {
  taskId: string;
  engine: string;
  mode: string;
  updatedAt: number;
  git: GitChangesSnapshot;
}

let cache: Record<string, CodingRunRecord> | null = null;

function load(): Record<string, CodingRunRecord> {
  if (cache) return cache;
  cache = {};
  if (FILE !== ':memory:' && existsSync(FILE)) {
    try {
      const raw = JSON.parse(readFileSync(FILE, 'utf8')) as unknown;
      if (raw && typeof raw === 'object') cache = raw as Record<string, CodingRunRecord>;
    } catch {
      cache = {};
    }
  }
  return cache;
}

export function saveCodingRun(taskId: string, record: CodingRunRecord): void {
  const all = load();
  all[taskId] = record;
  const keys = Object.keys(all).sort((a, b) => (all[a]?.updatedAt ?? 0) - (all[b]?.updatedAt ?? 0));
  for (const k of keys.slice(0, Math.max(0, keys.length - 40))) delete all[k];
  if (FILE === ':memory:') return;
  mkdirSync(dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, 'utf8');
  renameSync(tmp, FILE);
}

export function getCodingRun(taskId: string): CodingRunRecord | undefined {
  return load()[taskId];
}

export function codingRunTaskIds(): Set<string> {
  return new Set(Object.keys(load()));
}
