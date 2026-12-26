/**
 * 长期规矩 —— 用户说一句「以后……」，就记成某位专员（或中枢）的长期规矩。
 *
 * 对照 Mira 的 bot：在对话里说「以后……」，它会自动把这句记成规矩，下次开工带上，
 * 不需要回头改配置。这里把它落成数据：
 * - 存在 .superdesk/rules.json（SUPERDESK_RULES 可改路径），按 botId 分组；
 * - 派活时由 main.ts 识别「以后 / 记住」开头的句子并写入（见 extractRule）；
 * - Router 的 system 与 delegate 的子上下文都会带上对应专员的规矩（见 router/router.ts / workers）。
 * 内置专员的规矩也存在这里，代码升级不会冲掉。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BotDef } from './bots.js';

export interface Rule {
  id: string;
  text: string;
  createdAt: number;
}

import { siblingDataPath } from '../paths.js';

const RULES_FILE = siblingDataPath('SUPERDESK_RULES', 'rules.json');
const MAX_PER_BOT = 12;
const MAX_RULE_LEN = 120;

let cache: Record<string, Rule[]> | null = null;

function load(): Record<string, Rule[]> {
  if (cache) return cache;
  if (!existsSync(RULES_FILE)) {
    cache = {};
    return cache;
  }
  try {
    const raw = JSON.parse(readFileSync(RULES_FILE, 'utf8')) as unknown;
    const map: Record<string, Rule[]> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [botId, list] of Object.entries(raw as Record<string, unknown>)) {
        if (!Array.isArray(list)) continue;
        map[botId] = list
          .filter((r): r is Rule => Boolean(r && typeof r === 'object'))
          .map((r) => ({
            id: typeof r.id === 'string' ? r.id : `rule_${randomUUID().slice(0, 6)}`,
            text: typeof r.text === 'string' ? r.text.slice(0, MAX_RULE_LEN) : '',
            createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
          }))
          .filter((r) => r.text.length > 0);
      }
    }
    cache = map;
  } catch {
    cache = {};
  }
  return cache;
}

function save(map: Record<string, Rule[]>): void {
  mkdirSync(dirname(RULES_FILE), { recursive: true });
  writeFileSync(RULES_FILE, JSON.stringify(map, null, 2) + '\n', 'utf8');
  cache = map;
}

export function rulesOf(botId: string): Rule[] {
  return load()[botId] ?? [];
}

export function allRules(): Record<string, Rule[]> {
  return load();
}

/** 清空某位专员的全部规矩并返回被删掉的列表（供删除自建专员时同步撤销记忆） */
export function removeRulesForBot(botId: string): Rule[] {
  const map = { ...load() };
  const removed = map[botId] ?? [];
  if (removed.length === 0) return [];
  delete map[botId];
  save(map);
  return removed;
}

/** 加一条规矩；同一位专员下文字相同的去重（返回已有的那条）。每位最多 12 条，新的挤掉最旧的 */
export function addRule(botId: string, rawText: string): Rule {
  const text = rawText.trim().slice(0, MAX_RULE_LEN);
  const map = { ...load() };
  const list = [...(map[botId] ?? [])];
  const same = list.find((r) => r.text === text);
  if (same) return same;
  const rule: Rule = { id: `rule_${randomUUID().replace(/-/g, '').slice(0, 8)}`, text, createdAt: Date.now() };
  list.push(rule);
  map[botId] = list.slice(-MAX_PER_BOT);
  save(map);
  return rule;
}

export function removeRule(botId: string, ruleId: string): boolean {
  const map = { ...load() };
  const list = map[botId] ?? [];
  const next = list.filter((r) => r.id !== ruleId);
  if (next.length === list.length) return false;
  map[botId] = next;
  save(map);
  return true;
}

export function resetRuleCache(): void {
  cache = null;
}

/**
 * 识别「以后……」「记住……」这类长期规矩的句子，返回要记的规矩正文；不是规矩返回 null。
 * 开头可以带 @某位专员（如「@信雅 以后翻译都保留术语」）。
 */
export function extractRule(text: string): string | null {
  let t = text.trim();
  t = t.replace(/^@[^\s，,：:]+[\s，,：:]*/, '');
  const m = t.match(/^(?:以后|今后|从今往后|往后|记住|请记住|记一下)[，,：:\s]*(.+)$/);
  if (!m) return null;
  const rule = m[1].replace(/^[，,。：:\s]+/, '').trim().slice(0, MAX_RULE_LEN);
  if (rule.length < 3) return null;
  return rule;
}

/** 内置专员旧昵称别名：老用户的输入习惯、历史模板与规则里的 @旧名 依然能点到对应专员 */
export const LEGACY_BOT_ALIASES: Record<string, string> = {
  小助: 'assistant',
  小研: 'research',
  小墨: 'writer',
  小操: 'ops',
  小码: 'coder',
  小翻: 'translator',
};

function mentionTokensFor(bot: BotDef): string[] {
  const legacy = Object.entries(LEGACY_BOT_ALIASES)
    .filter(([, id]) => id === bot.id)
    .map(([name]) => name);
  return [bot.name, bot.id, ...legacy];
}

/** 文本里 @ 了哪位专员（按新名、id 或旧昵称匹配，长名字优先）；没有返回 null */
export function resolveMention(text: string, bots: BotDef[]): BotDef | null {
  const sorted = [...bots].sort((a, b) => b.name.length - a.name.length);
  for (const b of sorted) {
    if (mentionTokensFor(b).some((tok) => text.includes(`@${tok}`))) return b;
  }
  return null;
}

/** 去掉文本里的 @某位专员（派活标题保持干净；新旧昵称与 id 一并剥离） */
export function stripMention(text: string, bot: BotDef | null): string {
  if (!bot) return text.trim();
  let out = text;
  for (const tok of mentionTokensFor(bot)) out = out.replace(`@${tok}`, '');
  return out.trim();
}
