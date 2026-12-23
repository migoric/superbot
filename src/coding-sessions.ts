/**
 * 编程会话续接记录：按 contextId（同一话题承接链）持久化上一次编程引擎的
 * Claude session_id 与最近几轮对话摘要，供下次真续接而不是每次从零开始。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CoderId } from './coders.js';

const TASKS_FILE = process.env.SUPERDESK_TASKS ?? '.superdesk/tasks.jsonl';
const FILE =
  process.env.SUPERDESK_CODING_SESSIONS ??
  (TASKS_FILE === ':memory:' ? ':memory:' : join(dirname(TASKS_FILE), 'coding-sessions.json'));

export interface CodingSessionTurn {
  user: string;
  assistant: string;
}

export interface CodingSessionRecord {
  engine: CoderId;
  sessionId: string | null;
  cwd: string;
  turns: CodingSessionTurn[];
  updatedAt: number;
}

let cache: Record<string, CodingSessionRecord> | null = null;

function load(): Record<string, CodingSessionRecord> {
  if (cache) return cache;
  cache = {};
  if (FILE !== ':memory:' && existsSync(FILE)) {
    try {
      const raw = JSON.parse(readFileSync(FILE, 'utf8')) as unknown;
      if (raw && typeof raw === 'object') cache = raw as Record<string, CodingSessionRecord>;
    } catch {
      /* ignore */
    }
  }
  return cache;
}

function save(all: Record<string, CodingSessionRecord>): void {
  cache = all;
  if (FILE === ':memory:') return;
  mkdirSync(dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, 'utf8');
  renameSync(tmp, FILE);
}

export function getCodingSession(contextId: string | undefined): CodingSessionRecord | undefined {
  if (!contextId) return undefined;
  return load()[contextId];
}

export function recordCodingSession(
  contextId: string | undefined,
  input: { engine: CoderId; sessionId: string | null; cwd: string; user: string; assistant: string },
): void {
  if (!contextId) return;
  const all = load();
  const prev = all[contextId];
  // 引擎换了时不把上一引擎的 Claude session_id 误传过去
  const sameEngine = prev && prev.engine === input.engine;
  const turns: CodingSessionTurn[] = [
    ...((sameEngine ? prev.turns : []) ?? []).slice(-2),
    { user: input.user.slice(0, 1800), assistant: input.assistant.slice(0, 3000) },
  ];
  all[contextId] = {
    engine: input.engine,
    sessionId: sameEngine ? input.sessionId ?? prev?.sessionId ?? null : input.sessionId,
    cwd: input.cwd,
    turns,
    updatedAt: Date.now(),
  };
  // 控制文件体积：只留最近 60 条会话记录
  const keys = Object.keys(all).sort((a, b) => (all[a]?.updatedAt ?? 0) - (all[b]?.updatedAt ?? 0));
  for (const k of keys.slice(0, Math.max(0, keys.length - 60))) delete all[k];
  save(all);
}
