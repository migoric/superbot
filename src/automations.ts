/**
 * 自动化（定时任务）—— 用户说「每天早上 9 点，把昨天的工作区改动汇总成几句话发给我」，
 * 就建一条自动化，到点由服务自己派活（POST /dispatch 的同一条链路，source=automation）。
 *
 * 对照 Mira：说一句「每天早上 9 点……」会建一条自动化，到点开会话去做；这里把它落成数据：
 * - parseAutomation 只认「每天 / 每周X + 时间」这类句子，不调模型；
 * - 存在 .superdesk/automations.json（SUPERDESK_AUTOMATIONS 可改路径）；
 * - main.ts 每 30 秒看一次谁到点了（dueAutomations），到点自动派活并推进 nextRunAt。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface AutomationSchedule {
  freq: 'daily' | 'weekly';
  hour: number;
  minute: number;
  /** 仅 weekly 单周几：1=周一 … 7=周日 */
  weekday?: number;
  /** weekly 多星期区间（如周一至周五 [1,2,3,4,5]），优先级高于 weekday */
  days?: number[];
}

export interface Automation {
  id: string;
  /** 到点要派的活（原话里去掉时间短语后的那句） */
  title: string;
  /** 点名交给哪位专员；null = 小助自己分 */
  botId: string | null;
  schedule: AutomationSchedule;
  /** 给人看的排期，如「每天 09:00」「每周一 09:00」 */
  human: string;
  enabled: boolean;
  createdAt: number;
  lastRunAt: number | null;
  lastTaskId: string | null;
  nextRunAt: number;
}

export interface ParsedAutomation {
  title: string;
  schedule: AutomationSchedule;
  human: string;
  /** 原句里有没有明确听出几点（没有时 /dispatch 不静默按 09:00 建） */
  hasTime: boolean;
}

const FILE = process.env.SUPERDESK_AUTOMATIONS ?? '.superdesk/automations.json';
const WEEK_NAMES = ['一', '二', '三', '四', '五', '六', '日'];
const CN_WEEKDAY: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };

let cache: Automation[] | null = null;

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

/** 从 from 起算的下一次触发时间（严格晚于 from） */
export function nextOccurrence(s: AutomationSchedule, from: number): number {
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

/**
 * 解析「每天 / 每周X + 时间」的句子。识别不了返回 null。
 * 例：每天早上 9 点，把昨天这个工作区的改动汇总成几句话发给我
 *    → 每天 09:00，活是「把昨天这个工作区的改动汇总成几句话发给我」。
 */
export function parseAutomation(text: string): ParsedAutomation | null {
  const raw = text.trim();
  if (!raw) return null;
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

  // 时间只在前半句里找（第一个逗号 / 句号之前，或前 24 个字），避免把任务正文里的数字当时间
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
}): Automation {
  const now = input.now ?? Date.now();
  const a: Automation = {
    id: `auto_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    title: input.title.trim().slice(0, 200),
    botId: input.botId ?? null,
    schedule: input.schedule,
    human: humanOf(input.schedule),
    enabled: true,
    createdAt: now,
    lastRunAt: null,
    lastTaskId: null,
    nextRunAt: nextOccurrence(input.schedule, now),
  };
  save([...load(), a]);
  return a;
}

export function removeAutomation(id: string): boolean {
  const list = load();
  const next = list.filter((a) => a.id !== id);
  if (next.length === list.length) return false;
  save(next);
  return true;
}

export function setAutomationEnabled(id: string, enabled: boolean): Automation | null {
  const list = load();
  const i = list.findIndex((a) => a.id === id);
  if (i < 0) return null;
  const updated: Automation = {
    ...list[i],
    enabled,
    // 重新启用时，从此刻起算下一次（不会补跑暂停期间错过的）
    nextRunAt: enabled ? nextOccurrence(list[i].schedule, Date.now()) : list[i].nextRunAt,
  };
  const next = [...list];
  next[i] = updated;
  save(next);
  return updated;
}

/** 记一次运行：手动跑只记 lastRunAt / lastTaskId；到点自动跑还要把 nextRunAt 推到下一次 */
export function recordAutomationRun(id: string, taskId: string, advance: boolean, now = Date.now()): Automation | null {
  const list = load();
  const i = list.findIndex((a) => a.id === id);
  if (i < 0) return null;
  const updated: Automation = {
    ...list[i],
    lastRunAt: now,
    lastTaskId: taskId,
    nextRunAt: advance ? nextOccurrence(list[i].schedule, now) : list[i].nextRunAt,
  };
  const next = [...list];
  next[i] = updated;
  save(next);
  return updated;
}

/** 到点的（启用中且 nextRunAt <= now） */
export function dueAutomations(now = Date.now()): Automation[] {
  return load().filter((a) => a.enabled && a.nextRunAt <= now);
}
