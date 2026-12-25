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

export type RemoteNotifyEvents = 'attention' | 'all';

export interface RemoteNotifyPrefs {
  /** 远程推送总开关（手机 Bark / 企业微信机器人 / 通用 Webhook，在后端真实发出 HTTP 请求） */
  enabled: boolean;
  /** Bark 完整推送地址（如 https://api.day.app/<你的key>） */
  barkUrl: string;
  /** 企业微信群机器人 Webhook 完整地址 */
  wechatWebhook: string;
  /** 通用 Webhook（POST JSON { title, body, source, at }） */
  webhookUrl: string;
  /** attention=仅待批准与失败；all=连完成也推 */
  events: RemoteNotifyEvents;
}

export interface AppSettings {
  codeDefaults: CodeDefaults;
  notifications: NotificationPrefs;
  remoteNotify: RemoteNotifyPrefs;
  /** 后台经验提炼/技能蒸馏专用轻量模型名（空 = 后台自动任务零 token 规则降级；用户手动触发可借用主模型） */
  utilityModel: string;
  /** 单次任务累计 token 硬顶（含子代理；0 = 使用内置默认 交互 50 万 / 自动化 40 万） */
  maxRunTokens: number;
}

const ENGINES: readonly string[] = ['auto', 'claude', 'codex', 'kimi', 'deepseek'];
const MODES: readonly string[] = ['edit', 'plan'];
const SCOPES: readonly string[] = ['all', 'approval', 'attention'];
const REMOTE_EVENTS: readonly string[] = ['attention', 'all'];
const DEFAULTS: CodeDefaults = { engine: 'auto', mode: 'edit', cwd: '' };
const NOTIF_DEFAULTS: NotificationPrefs = { enabled: true, scope: 'all' };
const REMOTE_DEFAULTS: RemoteNotifyPrefs = {
  enabled: false,
  barkUrl: '',
  wechatWebhook: '',
  webhookUrl: '',
  events: 'attention',
};

import { TASKS_FILE } from '../paths.js';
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
  return {
    codeDefaults: { ...value.codeDefaults },
    notifications: { ...value.notifications },
    remoteNotify: { ...value.remoteNotify },
    utilityModel: value.utilityModel ?? '',
    maxRunTokens: value.maxRunTokens ?? 0,
  };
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
  const next: AppSettings = {
    codeDefaults: { ...DEFAULTS },
    notifications: { ...NOTIF_DEFAULTS },
    remoteNotify: { ...REMOTE_DEFAULTS },
    utilityModel: '',
    maxRunTokens: 0,
  };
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
  const savedRemote = raw.remoteNotify as Record<string, unknown> | undefined;
  if (savedRemote && typeof savedRemote === 'object') {
    if (typeof savedRemote.enabled === 'boolean') next.remoteNotify.enabled = savedRemote.enabled;
    if (isOptionalHttpUrl(savedRemote.barkUrl)) next.remoteNotify.barkUrl = savedRemote.barkUrl.trim();
    if (isOptionalHttpUrl(savedRemote.wechatWebhook)) next.remoteNotify.wechatWebhook = savedRemote.wechatWebhook.trim();
    if (isOptionalHttpUrl(savedRemote.webhookUrl)) next.remoteNotify.webhookUrl = savedRemote.webhookUrl.trim();
    if (typeof savedRemote.events === 'string' && REMOTE_EVENTS.includes(savedRemote.events)) {
      next.remoteNotify.events = savedRemote.events as RemoteNotifyEvents;
    }
  }
  if (typeof raw.utilityModel === 'string') next.utilityModel = raw.utilityModel.trim().slice(0, 120);
  if (typeof raw.maxRunTokens === 'number' && Number.isFinite(raw.maxRunTokens) && raw.maxRunTokens >= 0) next.maxRunTokens = Math.floor(raw.maxRunTokens);
  cache = next;
  return next;
}

function persist(value: AppSettings): void {
  if (!SETTINGS_FILE) return;
  mkdirSync(dirname(SETTINGS_FILE), { recursive: true });
  const existing = readRawFile();
  const merged = {
    ...existing,
    codeDefaults: value.codeDefaults,
    notifications: value.notifications,
    remoteNotify: value.remoteNotify,
  };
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

  if (body.remoteNotify !== undefined) {
    if (!body.remoteNotify || typeof body.remoteNotify !== 'object' || Array.isArray(body.remoteNotify)) {
      throw new Error('remoteNotify 必须是对象');
    }
    applyRemotePatch(cur.remoteNotify, body.remoteNotify as Record<string, unknown>);
  }

  if (body.utilityModel !== undefined) {
    if (typeof body.utilityModel !== 'string' || body.utilityModel.trim().length > 120) {
      throw new Error('utilityModel 必须是 120 字以内的模型名字符串（留空则清除）');
    }
    cur.utilityModel = body.utilityModel.trim();
  }

  if (body.maxRunTokens !== undefined) {
    const n = Number(body.maxRunTokens);
    if (!Number.isFinite(n) || n < 0 || n > 50_000_000) throw new Error('maxRunTokens 必须是 0–50000000 的数字（0 为默认）');
    cur.maxRunTokens = Math.floor(n);
  }

  applyCodePatch(cur.codeDefaults, codeBody);
  if (notifBody) applyNotifPatch(cur.notifications, notifBody);

  persist(cur);
  cache = cur;
  return clone(cur);
}

function isOptionalHttpUrl(v: unknown): v is string {
  return typeof v === 'string' && isValidHttpUrl(v.trim());
}

function isValidHttpUrl(s: string): boolean {
  if (s === '') return true;
  if (s.length > 500) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function applyRemotePatch(target: RemoteNotifyPrefs, body: Record<string, unknown>): void {
  if ('enabled' in body) {
    if (typeof body.enabled !== 'boolean') throw new Error('remoteNotify.enabled 必须是布尔值');
    target.enabled = body.enabled;
  }
  for (const k of ['barkUrl', 'wechatWebhook', 'webhookUrl'] as const) {
    if (k in body) {
      if (!isOptionalHttpUrl(body[k])) {
        throw new Error(`remoteNotify.${k} 必须是 http(s) 链接（留空表示不配置）且长度不超过 500`);
      }
      target[k] = (body[k] as string).trim();
    }
  }
  if ('events' in body) {
    if (typeof body.events !== 'string' || !REMOTE_EVENTS.includes(body.events)) {
      throw new Error(`remoteNotify.events 必须是 ${REMOTE_EVENTS.join(' / ')} 之一`);
    }
    target.events = body.events as RemoteNotifyEvents;
  }
}

/** 校验外部直接传入的一份 remoteNotify 草稿（用于未保存先测试推送） */
export function validateRemoteNotifyDraft(input: Record<string, unknown>): RemoteNotifyPrefs {
  const base = getRemoteNotify();
  applyRemotePatch(base, input);
  return base;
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

export function getRemoteNotify(): RemoteNotifyPrefs {
  return getAppSettings().remoteNotify;
}
