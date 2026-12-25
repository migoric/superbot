/**
 * 自动化（定时任务）—— 到点由服务自动派活（source=automation）。
 *
 * 支持：
 * - 一句话解析（「每天早上 9 点……」「每周一到周五 8:30……」「每 30 分钟……」）；
 * - 结构化新建 / PATCH 编辑（daily / weekly / interval / once 四种频率）；
 * - 运行历史（最近 20 次，带 taskId / 触发方式 / 状态结算）；
 * - 治理纪律：关机错过的任务不静默补跑（超过 10 分钟视为错过，推进 nextRunAt 并记 missedCount）；
 *   连续失败 3 次自动暂停并标 needsAttention，避免无限烧 token。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export type AutomationFreq = 'daily' | 'weekly' | 'interval' | 'once';

export interface AutomationSchedule {
  freq: AutomationFreq;
  hour: number;
  minute: number;
  /** 仅 weekly 单周几：1=周一 … 7=周日 */
  weekday?: number;
  /** weekly 多星期区间（如周一至周五 [1,2,3,4,5]），优先级高于 weekday */
  days?: number[];
  /** interval：间隔分钟数（5–10080） */
  intervalMinutes?: number;
  /** once：指定触发时刻 epoch 毫秒 */
  runAt?: number;
}

export interface AutomationRunItem {
  /** 预检跳过时不产生任务，故 taskId 可缺省 */
  taskId?: string;
  at: number;
  trigger: 'auto' | 'manual';
  status?: string;
  settled?: boolean;
  skipReason?: string;
}

/** 零模型预检条件：command 走只读 bash 沙箱退出码判定；url_change 比对网页正文哈希 */
export type AutomationPrecheck =
  | { type: 'command'; command: string; cwd?: string }
  | { type: 'url_change'; url: string };

export interface PrecheckState {
  lastHash?: string;
  lastCheckAt?: number;
  lastResult?: string;
}

export interface Automation {
  id: string;
  /** 到点要派的活 */
  title: string;
  /** 点名交给哪位专员；null = 小助自己分 */
  botId: string | null;
  schedule: AutomationSchedule;
  /** 给人看的排期 */
  human: string;
  enabled: boolean;
  createdAt: number;
  lastRunAt: number | null;
  lastTaskId: string | null;
  nextRunAt: number;
  runs?: AutomationRunItem[];
  consecutiveFailures?: number;
  needsAttention?: boolean;
  lastError?: string | null;
  missedCount?: number;
  lastMissedAt?: number | null;
  /** 创建人实名（多人空间共享资产，但标明谁建的） */
  createdByName?: string;
  /** 所属协作空间 ID，缺省归入 default */
  spaceId?: string;
  /** 到点自动跑前的零模型预检（手动「立即跑一次」绕过） */
  precheck?: AutomationPrecheck;
  precheckState?: PrecheckState;
  /** once 预检首次重试锚定的原定触发时刻，用于计算重试宽限期上限 */
  precheckRetrySince?: number;
}

export interface ParsedAutomation {
  title: string;
  schedule: AutomationSchedule;
  human: string;
  /** 原句里有没有明确听出几点（没有时 /dispatch 不静默按 09:00 建） */
  hasTime: boolean;
}

import { siblingDataPath } from '../paths.js';

const FILE = siblingDataPath('SUPERDESK_AUTOMATIONS', 'automations.json');
const WEEK_NAMES = ['一', '二', '三', '四', '五', '六', '日'];
const CN_WEEKDAY: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };

let cache: Automation[] | null = null;

function fail400(msg: string): never {
  const err = new Error(msg) as Error & { statusCode?: number };
  err.statusCode = 400;
  throw err;
}

export function normalizeSchedule(raw: unknown): AutomationSchedule {
  if (!raw || typeof raw !== 'object') fail400('缺少 schedule 排期设置');
  const o = raw as Record<string, unknown>;
  const freq = o.freq;
  if (freq === 'interval') {
    const mins = Number(o.intervalMinutes);
    if (!Number.isFinite(mins) || mins < 1 || mins > 10_080) fail400('间隔分钟数需在 1–10080 之间（最短 1 分钟）');
    return { freq, hour: 0, minute: 0, intervalMinutes: Math.round(mins) };
  }
  if (freq === 'once') {
    const runAt = Number(o.runAt);
    if (!Number.isFinite(runAt) || runAt < Date.now() - 60_000) fail400('单次执行时间 runAt 无效或已过去太久');
    const d = new Date(runAt);
    return { freq, hour: d.getHours(), minute: d.getMinutes(), runAt };
  }
  const hour = Number(o.hour);
  const minute = Number(o.minute ?? 0);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    fail400('小时需在 0–23、分钟需在 0–59');
  }
  if (freq === 'daily') return { freq, hour, minute };
  if (freq === 'weekly') {
    const days = Array.isArray(o.days)
      ? [...new Set(o.days.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))]
      : [];
    if (days.length > 0) return { freq, hour, minute, days };
    const weekday = Number(o.weekday ?? 1);
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) fail400('星期需在周一到周日之间');
    return { freq, hour, minute, weekday };
  }
  return fail400('不支持的排期频率（可选 daily / weekly / interval / once）');
}

function load(): Automation[] {
  if (cache) return cache;
  if (!existsSync(FILE)) {
    cache = [];
    return cache;
  }
  try {
    const raw = JSON.parse(readFileSync(FILE, 'utf8')) as unknown;
    const list = Array.isArray(raw) ? raw : (raw as { automations?: unknown })?.automations;
    cache = Array.isArray(list)
      ? list
          .filter((a): a is Automation => Boolean(a && typeof a === 'object'))
          .map((a) => ({
            ...a,
            botId: typeof a.botId === 'string' ? a.botId : null,
            enabled: a.enabled !== false,
            lastRunAt: typeof a.lastRunAt === 'number' ? a.lastRunAt : null,
            lastTaskId: typeof a.lastTaskId === 'string' ? a.lastTaskId : null,
            runs: Array.isArray(a.runs) ? a.runs.slice(0, 20) : [],
            consecutiveFailures: typeof a.consecutiveFailures === 'number' ? a.consecutiveFailures : 0,
            needsAttention: a.needsAttention === true,
            missedCount: typeof a.missedCount === 'number' ? a.missedCount : 0,
          }))
      : [];
  } catch {
    cache = [];
  }
  return cache;
}

function save(list: Automation[]): void {
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify({ automations: list }, null, 2) + '\n', 'utf8');
  cache = list;
}

export function resetAutomationCache(): void {
  cache = null;
}

export function listAutomations(): Automation[] {
  return [...load()].sort((a, b) => a.createdAt - b.createdAt);
}

export function findAutomation(id: string): Automation | undefined {
  return load().find((a) => a.id === id);
}

export function humanOf(s: AutomationSchedule): string {
  if (s.freq === 'interval') {
    const m = s.intervalMinutes ?? 60;
    if (m === 60) return '每小时';
    if (m % 60 === 0) return `每 ${m / 60} 小时`;
    return `每 ${m} 分钟`;
  }
  if (s.freq === 'once') {
    const d = new Date(s.runAt ?? Date.now());
    const md = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return `单次 ${md} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  const hm = `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
  if (s.freq === 'weekly') {
    if (s.days && s.days.length > 0) {
      const isWorkdays = s.days.length === 5 && [1, 2, 3, 4, 5].every((d, i) => s.days![i] === d);
      if (isWorkdays) return `周一至周五 ${hm}`;
      return `${s.days.map((d) => `周${WEEK_NAMES[(d - 1) % 7]}`).join('、')} ${hm}`;
    }
    return `每周${WEEK_NAMES[(s.weekday ?? 1) - 1]} ${hm}`;
  }
  return `每天 ${hm}`;
}

/** 从 from 起算的下一次触发时间（严格晚于 from，once 除外返回指定时刻） */
export function nextOccurrence(s: AutomationSchedule, from: number): number {
  if (s.freq === 'interval') {
    return from + Math.max(1, s.intervalMinutes ?? 60) * 60_000;
  }
  if (s.freq === 'once') {
    return s.runAt ?? from + 60 * 60_000;
  }
  const target = new Date(from);
  target.setSeconds(0, 0);
  target.setHours(s.hour, s.minute, 0, 0);
  if (s.freq === 'daily') {
    if (target.getTime() <= from) target.setDate(target.getDate() + 1);
    return target.getTime();
  }
  if (s.days && s.days.length > 0) {
    for (let i = 0; i < 14; i++) {
      const cand = new Date(from);
      cand.setSeconds(0, 0);
      cand.setDate(cand.getDate() + i);
      cand.setHours(s.hour, s.minute, 0, 0);
      const cnWd = cand.getDay() === 0 ? 7 : cand.getDay();
      if (s.days.includes(cnWd) && cand.getTime() > from) return cand.getTime();
    }
  }
  const jsWd = (s.weekday ?? 1) === 7 ? 0 : (s.weekday ?? 1);
  let diff = jsWd - target.getDay();
  if (diff < 0) diff += 7;
  target.setDate(target.getDate() + diff);
  if (target.getTime() <= from) target.setDate(target.getDate() + 7);
  return target.getTime();
}

export function parseAutomation(text: string): ParsedAutomation | null {
  const raw = text.trim();
  if (!raw) return null;

  // 「每 30 分钟 / 每隔一小时 / 每小时」间隔频率
  const iv = raw.match(/^每\s*(?:(\d+)\s*分钟|(\d+)\s*小时|一小时|半小时)/);
  if (iv) {
    const minutes = iv[1] ? Number(iv[1]) : iv[2] ? Number(iv[2]) * 60 : /半小时/.test(iv[0]) ? 30 : 60;
    const cut = raw.slice(iv[0].length).replace(/^[，,。；;：:\s]+/, '').trim();
    if (minutes >= 1 && cut.length >= 2) {
      const schedule: AutomationSchedule = { freq: 'interval', hour: 0, minute: 0, intervalMinutes: minutes };
      return { title: cut, schedule, human: humanOf(schedule), hasTime: true };
    }
  }

  const rangeMatch = raw.match(/^(?:每)?(?:周|星期|礼拜)([一二三四五六日天])(?:到|至)(?:周|星期|礼拜)?([一二三四五六日天])/);
  const freqMatch = rangeMatch?.[0] ?? raw.match(/^(?:每天|每日|天天|每个?工作日|每(?:周|星期|礼拜)[一二三四五六日天])/)?.[0];
  if (!freqMatch) return null;
  const freqWord = freqMatch;
  let freq: AutomationSchedule['freq'] = 'daily';
  let weekday: number | undefined;
  let days: number[] | undefined;
  if (rangeMatch) {
    const start = CN_WEEKDAY[rangeMatch[1]];
    const end = CN_WEEKDAY[rangeMatch[2]];
    days = [];
    let cur = start;
    for (let n = 0; n < 7; n++) {
      days.push(cur);
      if (cur === end) break;
      cur = (cur % 7) + 1;
    }
    freq = 'weekly';
  } else {
    const weekly = freqWord.match(/^每(?:周|星期|礼拜)([一二三四五六日天])$/);
    if (weekly) {
      freq = 'weekly';
      weekday = CN_WEEKDAY[weekly[1]];
    } else if (/^每个?工作日$/.test(freqWord)) {
      freq = 'weekly';
      days = [1, 2, 3, 4, 5];
    }
  }

  const stopAt = raw.search(/[，,。；;\n]/);
  const head = stopAt > 0 ? raw.slice(0, stopAt) : raw.slice(0, 24);
  const tm = head.match(/(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里)?\s*(\d{1,2})\s*(?:点|时|:|：)\s*(半|\d{1,2})?\s*分?/);
  let hour = 9;
  let minute = 0;
  if (tm) {
    hour = Number(tm[2]);
    minute = tm[3] === '半' ? 30 : tm[3] ? Number(tm[3]) : 0;
    const ap = tm[1] ?? '';
    if (/下午|傍晚|晚上|夜里/.test(ap) && hour < 12) hour += 12;
    if (/中午/.test(ap) && hour < 11) hour += 12;
    if (/凌晨/.test(ap) && hour === 12) hour = 0;
    if (hour > 23 || minute > 59) return null;
  }
  const cutEnd = tm ? (tm.index ?? freqWord.length) + tm[0].length : freqWord.length;
  const title = raw.slice(cutEnd).replace(/^[，,。；;：:\s]+/, '').trim();
  if (title.length < 2) return null;
  const schedule: AutomationSchedule = {
    freq,
    hour,
    minute,
    ...(weekday !== undefined ? { weekday } : {}),
    ...(days ? { days } : {}),
  };
  return { title, schedule, human: humanOf(schedule), hasTime: tm !== null };
}

export function addAutomation(input: {
  title: string;
  schedule: AutomationSchedule;
  botId?: string | null;
  now?: number;
  createdByName?: string;
  spaceId?: string;
  precheck?: AutomationPrecheck;
}): Automation {
  const now = input.now ?? Date.now();
  const schedule = normalizeSchedule(input.schedule);
  const title = input.title.trim().slice(0, 200);
  if (title.length < 2) fail400('自动化指令太短了，写清楚到点要做什么');
  const a: Automation = {
    id: `auto_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    title,
    botId: input.botId ?? null,
    spaceId: input.spaceId && input.spaceId.trim() ? input.spaceId.trim() : 'default',
    ...(input.createdByName ? { createdByName: input.createdByName.slice(0, 24) } : {}),
    schedule,
    human: humanOf(schedule),
    enabled: true,
    createdAt: now,
    lastRunAt: null,
    lastTaskId: null,
    nextRunAt: nextOccurrence(schedule, now),
    runs: [],
    consecutiveFailures: 0,
    needsAttention: false,
    missedCount: 0,
    ...(input.precheck ? { precheck: input.precheck } : {}),
  };
  save([...load(), a]);
  return a;
}

export function updateAutomation(
  id: string,
  patch: { title?: unknown; botId?: unknown; schedule?: unknown; enabled?: unknown; precheck?: AutomationPrecheck | null },
): Automation | null {
  const list = load();
  const i = list.findIndex((a) => a.id === id);
  if (i < 0) return null;
  const cur = list[i];
  const next: Automation = { ...cur };
  if (patch.precheck !== undefined) {
    if (patch.precheck === null) {
      delete next.precheck;
      delete next.precheckState;
    } else {
      next.precheck = patch.precheck;
      // 预检目标变了，旧哈希基线作废（url_change 下一轮重新建基线）
      delete next.precheckState;
    }
  }
  if (patch.title !== undefined) {
    const t = typeof patch.title === 'string' ? patch.title.trim().slice(0, 200) : '';
    if (t.length < 2) fail400('指令标题至少两个字');
    next.title = t;
  }
  if (patch.botId !== undefined) {
    next.botId = patch.botId === null || patch.botId === 'assistant' ? null : typeof patch.botId === 'string' ? patch.botId : null;
  }
  if (patch.schedule !== undefined) {
    next.schedule = normalizeSchedule(patch.schedule);
    next.human = humanOf(next.schedule);
    next.nextRunAt = nextOccurrence(next.schedule, Date.now());
  }
  if (patch.enabled !== undefined) {
    next.enabled = Boolean(patch.enabled);
    if (next.enabled) {
      next.nextRunAt = nextOccurrence(next.schedule, Date.now());
      next.needsAttention = false;
      next.consecutiveFailures = 0;
      next.missedCount = 0;
    }
  }
  const out = [...list];
  out[i] = next;
  save(out);
  return next;
}

export function removeAutomation(id: string): boolean {
  const list = load();
  const next = list.filter((a) => a.id !== id);
  if (next.length === list.length) return false;
  save(next);
  return true;
}

export function setAutomationEnabled(id: string, enabled: boolean): Automation | null {
  return updateAutomation(id, { enabled });
}

/** 记一次运行：手动跑只记历史与 lastTaskId；到点自动跑还要推进 nextRunAt（once 跑完自动停用） */
export function recordAutomationRun(
  id: string,
  taskId: string,
  advance: boolean,
  now = Date.now(),
  trigger: 'auto' | 'manual' = advance ? 'auto' : 'manual',
): Automation | null {
  const list = load();
  const i = list.findIndex((a) => a.id === id);
  if (i < 0) return null;
  const prev = list[i];
  const item: AutomationRunItem = { taskId, at: now, trigger };
  const runs = [item, ...(prev.runs ?? [])].slice(0, 20);
  const isOnce = prev.schedule.freq === 'once';
  const updated: Automation = {
    ...prev,
    lastRunAt: now,
    lastTaskId: taskId,
    nextRunAt: advance && !isOnce ? nextOccurrence(prev.schedule, now) : prev.nextRunAt,
    enabled: advance && isOnce ? false : prev.enabled,
    missedCount: 0,
    runs,
  };
  if (advance) delete updated.precheckRetrySince;
  const next = [...list];
  next[i] = updated;
  save(next);
  return updated;
}

/** once 预检未通过的重试宽限期：默认从原定触发时刻起 30 分钟内每 5 分钟重试一次，到期仍未通过自动停用 */
export const ONCE_PRECHECK_RETRY_WINDOW_MS = Math.max(
  60_000,
  Number(process.env.SUPERDESK_AUTOMATION_ONCE_PRECHECK_WINDOW_MS ?? 30 * 60_000) || 30 * 60_000,
);

/** 零模型预检未通过：记一条 skipped 运行（无 taskId），推进排期；不算失败、不动 lastTaskId 与连续失败计数 */
export function recordAutomationSkip(
  id: string,
  reason: string,
  advance: boolean,
  now = Date.now(),
  trigger: 'auto' | 'manual' = advance ? 'auto' : 'manual',
  precheckState?: PrecheckState,
): Automation | null {
  const list = load();
  const i = list.findIndex((a) => a.id === id);
  if (i < 0) return null;
  const prev = list[i];
  const isOnce = prev.schedule.freq === 'once';
  // 首次跳过时 prev.nextRunAt 就是原定触发时刻；后续重试沿用 precheckRetrySince，避免 5 分钟顺延把宽限期无限续命
  const retryOrigin = prev.precheckRetrySince ?? prev.nextRunAt;
  const deadline = retryOrigin + ONCE_PRECHECK_RETRY_WINDOW_MS;
  const giveUpOnce = isOnce && advance && now >= deadline;
  const winMinutes = Math.round(ONCE_PRECHECK_RETRY_WINDOW_MS / 60_000);
  const skipReason = giveUpOnce
    ? `${reason}（${winMinutes} 分钟预检重试宽限期内条件始终未满足，已自动停用）`.slice(0, 240)
    : reason.slice(0, 200);
  const item: AutomationRunItem = { at: now, trigger, status: 'skipped', settled: true, skipReason };
  const runs = [item, ...(prev.runs ?? [])].slice(0, 20);
  const nextRunAt = advance
    ? isOnce
      ? Math.min(now + 5 * 60_000, deadline)
      : nextOccurrence(prev.schedule, now)
    : prev.nextRunAt;
  const updated: Automation = {
    ...prev,
    lastRunAt: now,
    nextRunAt,
    runs,
    missedCount: 0,
    ...(giveUpOnce ? { enabled: false, needsAttention: true, lastError: skipReason } : {}),
    ...(precheckState ? { precheckState } : {}),
    ...(isOnce && advance && !giveUpOnce ? { precheckRetrySince: retryOrigin } : {}),
  };
  if (!isOnce || !advance || giveUpOnce) delete updated.precheckRetrySince;
  const next = [...list];
  next[i] = updated;
  save(next);
  return updated;
}

/** 单独更新预检状态（如 url_change 最新基线哈希），不改动运行记录 */
export function saveAutomationPrecheckState(id: string, state: PrecheckState): Automation | null {
  const list = load();
  const i = list.findIndex((a) => a.id === id);
  if (i < 0) return null;
  const updated: Automation = { ...list[i], precheckState: state };
  const next = [...list];
  next[i] = updated;
  save(next);
  return updated;
}

/** 电脑休眠/关机错过超过宽限期的任务：不补跑，直接推进到下一次并记错过次数 */
export function skipMissedAutomation(id: string, now = Date.now()): Automation | null {
  const list = load();
  const i = list.findIndex((a) => a.id === id);
  if (i < 0) return null;
  const prev = list[i];
  const updated: Automation = {
    ...prev,
    nextRunAt: nextOccurrence(prev.schedule, now),
    enabled: prev.schedule.freq === 'once' ? false : prev.enabled,
    missedCount: (prev.missedCount ?? 0) + 1,
    lastMissedAt: prev.nextRunAt,
  };
  const next = [...list];
  next[i] = updated;
  save(next);
  return updated;
}

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);

/** 结算自动化某次运行的最终状态：连续失败 ≥3 自动暂停并标 needsAttention；成功则清零恢复 */
export function settleAutomationRun(id: string, taskId: string, status: string): Automation | null {
  if (!TERMINAL_STATUSES.has(status)) return findAutomation(id) ?? null;
  const list = load();
  const i = list.findIndex((a) => a.id === id);
  if (i < 0) return null;
  const prev = list[i];
  const runs = (prev.runs ?? []).map((r) => (r.taskId === taskId && !r.settled ? { ...r, status, settled: true } : r));
  const target = runs.find((r) => r.taskId === taskId);
  if (!target?.settled || target.status !== status) return prev;
  const alreadyCounted = (prev.runs ?? []).some((r) => r.taskId === taskId && r.settled && r.status === status);
  if (alreadyCounted) return prev;

  let failures = prev.consecutiveFailures ?? 0;
  let needsAttention = prev.needsAttention ?? false;
  let enabled = prev.enabled;
  if (status === 'succeeded') {
    failures = 0;
    needsAttention = false;
  } else {
    failures += 1;
    if (failures >= 3) {
      enabled = false;
      needsAttention = true;
    }
  }
  const updated: Automation = { ...prev, runs, consecutiveFailures: failures, needsAttention, enabled };
  const next = [...list];
  next[i] = updated;
  save(next);
  return updated;
}

/** 到点的（启用中且 nextRunAt <= now） */
export function dueAutomations(now = Date.now()): Automation[] {
  return load().filter((a) => a.enabled && a.nextRunAt <= now);
}
