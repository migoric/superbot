/**
 * 应用级用户偏好（默认编程参数 + 系统通知偏好）。
 *
 * 默认跟随 SUPERDESK_TASKS 所在目录落盘到 settings.json（与 task-meta / trust-policy 一致），
 * 测试传临时 tasks 路径时自动隔离；原子写（tmp + rename）避免半写文件。
 * 安全敏感的放权策略不放这里：由 trust-policy.ts 独立落盘 trust-policy.json，损坏时 fail-closed。
 * 写回时与磁盘已有 JSON 对象合并，保证多个偏好字段之间以及未知扩展字段互不被覆盖。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type CodeDefaultEngine = 'auto' | 'claude' | 'codex' | 'kimi' | 'deepseek';

export interface CodeDefaults {
  engine: CodeDefaultEngine;
  mode: 'edit' | 'plan';
  cwd: string;
}

export type NotificationScope = 'all' | 'approval' | 'attention';

export interface NotificationPrefs {
  /** 应用内通知总开关：关闭后即使系统已授权也不弹横幅（不影响任务与角标） */
  enabled: boolean;
  /** 提醒范围：all=待批准与完成/失败；approval=仅待批准；attention=待批准与失败 */
  scope: NotificationScope;
}

export interface AppSettings {
  codeDefaults: CodeDefaults;
  notifications: NotificationPrefs;
}

const ENGINES: readonly string[] = ['auto', 'claude', 'codex', 'kimi', 'deepseek'];
const MODES: readonly string[] = ['edit', 'plan'];
const SCOPES: readonly string[] = ['all', 'approval', 'attention'];
const DEFAULTS: CodeDefaults = { engine: 'auto', mode: 'edit', cwd: '' };
const NOTIF_DEFAULTS: NotificationPrefs = { enabled: true, scope: 'all' };

const TASKS_FILE = process.env.SUPERDESK_TASKS ?? '.superdesk/tasks.jsonl';
const SETTINGS_FILE =
  process.env.SUPERDESK_SETTINGS ?? (TASKS_FILE === ':memory:' ? undefined : join(dirname(TASKS_FILE), 'settings.json'));

let cache: AppSettings | null = null;

function isEngine(v: unknown): v is CodeDefaultEngine {
  return typeof v === 'string' && ENGINES.includes(v);
}

function isMode(v: unknown): v is 'edit' | 'plan' {
  return v === 'edit' || v === 'plan';
}

function isScope(v: unknown): v is NotificationScope {
  return typeof v === 'string' && SCOPES.includes(v);
}

function isExistingDir(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function clone(value: AppSettings): AppSettings {
  return { codeDefaults: { ...value.codeDefaults }, notifications: { ...value.notifications } };
}

function readRawFile(): Record<string, unknown> {
  if (!SETTINGS_FILE || !existsSync(SETTINGS_FILE)) return {};
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function load(): AppSettings {
  if (cache) return cache;
  const next: AppSettings = { codeDefaults: { ...DEFAULTS }, notifications: { ...NOTIF_DEFAULTS } };
  const raw = readRawFile();
  // 兼容早期文件直接以 codeDefaults 字段平铺的写法
  const savedCode = (raw.codeDefaults as Record<string, unknown> | undefined) ?? raw;
  if (savedCode && typeof savedCode === 'object') {
    if (isEngine(savedCode.engine)) next.codeDefaults.engine = savedCode.engine;
    if (isMode(savedCode.mode)) next.codeDefaults.mode = savedCode.mode;
    if (typeof savedCode.cwd === 'string') next.codeDefaults.cwd = savedCode.cwd;
  }
  const savedNotif = raw.notifications as Record<string, unknown> | undefined;
  if (savedNotif && typeof savedNotif === 'object') {
    if (typeof savedNotif.enabled === 'boolean') next.notifications.enabled = savedNotif.enabled;
    if (isScope(savedNotif.scope)) next.notifications.scope = savedNotif.scope;
  }
  cache = next;
  return next;
}

function persist(value: AppSettings): void {
  if (!SETTINGS_FILE) return;
  mkdirSync(dirname(SETTINGS_FILE), { recursive: true });
  const existing = readRawFile();
  const merged = { ...existing, codeDefaults: value.codeDefaults, notifications: value.notifications };
  const tmp = `${SETTINGS_FILE}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  renameSync(tmp, SETTINGS_FILE);
}

function applyCodePatch(target: CodeDefaults, body: Record<string, unknown>): void {
  if ('engine' in body) {
    if (!isEngine(body.engine)) throw new Error(`engine 必须是 ${ENGINES.join(' / ')} 之一`);
    target.engine = body.engine;
  }
  if ('mode' in body) {
    if (!isMode(body.mode)) throw new Error('mode 必须是 edit 或 plan');
    target.mode = body.mode;
  }
  if ('cwd' in body) {
    if (typeof body.cwd !== 'string') throw new Error('cwd 必须是字符串路径（空字符串表示自动选目录）');
    const cwd = body.cwd.trim();
    if (cwd.length > 512) throw new Error('cwd 路径过长');
    if (cwd !== '' && !isExistingDir(cwd)) throw new Error(`默认目录不存在或不是文件夹：${cwd}`);
    target.cwd = cwd;
  }
}

function applyNotifPatch(target: NotificationPrefs, body: Record<string, unknown>): void {
  if ('enabled' in body) {
    if (typeof body.enabled !== 'boolean') throw new Error('notifications.enabled 必须是布尔值');
    target.enabled = body.enabled;
  }
  if ('scope' in body) {
    if (!isScope(body.scope)) throw new Error(`notifications.scope 必须是 ${SCOPES.join(' / ')} 之一`);
    target.scope = body.scope;
  }
}

export function getAppSettings(): AppSettings {
  return clone(load());
}

/** 部分更新并一次性校验：任一分组非法则整次拒绝，绝不写一半 */
export function updateAppSettings(body: Record<string, unknown>): AppSettings {
  const cur = clone(load());
  const codeBody: Record<string, unknown> = {};
  for (const k of ['engine', 'mode', 'cwd']) {
    if (k in body) codeBody[k] = body[k];
  }
  if (body.codeDefaults !== undefined) {
    if (!body.codeDefaults || typeof body.codeDefaults !== 'object' || Array.isArray(body.codeDefaults)) {
      throw new Error('codeDefaults 必须是对象');
    }
    Object.assign(codeBody, body.codeDefaults as Record<string, unknown>);
  }
  let notifBody: Record<string, unknown> | null = null;
  if (body.notifications !== undefined) {
    if (!body.notifications || typeof body.notifications !== 'object' || Array.isArray(body.notifications)) {
      throw new Error('notifications 必须是对象');
    }
    notifBody = body.notifications as Record<string, unknown>;
  }

  applyCodePatch(cur.codeDefaults, codeBody);
  if (notifBody) applyNotifPatch(cur.notifications, notifBody);

  persist(cur);
  cache = cur;
  return clone(cur);
}

export function getCodeDefaults(): CodeDefaults {
  return getAppSettings().codeDefaults;
}

export function updateCodeDefaults(body: Record<string, unknown>): CodeDefaults {
  return updateAppSettings(body).codeDefaults;
}

export function getNotificationPrefs(): NotificationPrefs {
  return getAppSettings().notifications;
}
