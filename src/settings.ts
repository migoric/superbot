/**
 * 应用级用户偏好（目前为默认编程参数：引擎 / 模式 / 默认目录）。
 *
 * 默认跟随 SUPERDESK_TASKS 所在目录落盘到 settings.json（与 task-meta / trust-policy 一致），
 * 测试传临时 tasks 路径时自动隔离；原子写（tmp + rename）避免半写文件。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type CodeDefaultEngine = 'auto' | 'claude' | 'codex' | 'kimi' | 'deepseek';

export interface CodeDefaults {
  engine: CodeDefaultEngine;
  mode: 'edit' | 'plan';
  cwd: string;
}

const ENGINES: readonly string[] = ['auto', 'claude', 'codex', 'kimi', 'deepseek'];
const MODES: readonly string[] = ['edit', 'plan'];
const DEFAULTS: CodeDefaults = { engine: 'auto', mode: 'edit', cwd: '' };

const TASKS_FILE = process.env.SUPERDESK_TASKS ?? '.superdesk/tasks.jsonl';
const SETTINGS_FILE =
  process.env.SUPERDESK_SETTINGS ?? (TASKS_FILE === ':memory:' ? undefined : join(dirname(TASKS_FILE), 'settings.json'));

let cache: CodeDefaults | null = null;

function isEngine(v: unknown): v is CodeDefaultEngine {
  return typeof v === 'string' && ENGINES.includes(v);
}

function isMode(v: unknown): v is 'edit' | 'plan' {
  return v === 'edit' || v === 'plan';
}

function isExistingDir(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function load(): CodeDefaults {
  if (cache) return cache;
  const next: CodeDefaults = { ...DEFAULTS };
  if (SETTINGS_FILE && existsSync(SETTINGS_FILE)) {
    try {
      const raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) as { codeDefaults?: Record<string, unknown> };
      const saved = raw?.codeDefaults ?? (raw as unknown as Record<string, unknown>);
      if (saved && typeof saved === 'object') {
        if (isEngine(saved.engine)) next.engine = saved.engine;
        if (isMode(saved.mode)) next.mode = saved.mode;
        if (typeof saved.cwd === 'string') next.cwd = saved.cwd;
      }
    } catch {
      /* 文件损坏时回退默认值，不覆盖原文件直到用户主动修改 */
    }
  }
  cache = next;
  return next;
}

function persist(value: CodeDefaults): void {
  if (!SETTINGS_FILE) return;
  mkdirSync(dirname(SETTINGS_FILE), { recursive: true });
  const tmp = `${SETTINGS_FILE}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ codeDefaults: value }, null, 2)}\n`, 'utf8');
  renameSync(tmp, SETTINGS_FILE);
}

export function getCodeDefaults(): CodeDefaults {
  return { ...load() };
}

/** 部分更新并校验；非法字段抛错由路由转 400，绝不把坏值写进内存或磁盘 */
export function updateCodeDefaults(body: Record<string, unknown>): CodeDefaults {
  const cur = load();
  const next: CodeDefaults = { ...cur };

  if ('engine' in body) {
    if (!isEngine(body.engine)) {
      throw new Error(`engine 必须是 ${ENGINES.join(' / ')} 之一`);
    }
    next.engine = body.engine;
  }
  if ('mode' in body) {
    if (!isMode(body.mode)) {
      throw new Error('mode 必须是 edit 或 plan');
    }
    next.mode = body.mode;
  }
  if ('cwd' in body) {
    if (typeof body.cwd !== 'string') {
      throw new Error('cwd 必须是字符串路径（空字符串表示自动选目录）');
    }
    const cwd = body.cwd.trim();
    if (cwd.length > 512) {
      throw new Error('cwd 路径过长');
    }
    if (cwd !== '' && !isExistingDir(cwd)) {
      throw new Error(`默认目录不存在或不是文件夹：${cwd}`);
    }
    next.cwd = cwd;
  }

  persist(next);
  cache = next;
  return { ...next };
}
