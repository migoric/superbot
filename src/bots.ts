/**
 * Bot 定义（数据驱动）—— 「新建 bot」不靠改代码。
 *
 * 一条 BotDef 就是一位专员：名字、角色标签、一句话职责、身份色。
 * 内置三条（小研 / 小墨 / 小操）写死在 SEED 里；用户新建的存在
 * .superdesk/bots.json（可用 SUPERDESK_BOTS 覆盖路径），升级代码不会冲掉。
 *
 * kind='text' 的 bot 由 Workers.delegate 执行（纯文本专员，无副作用）。
 * kind='ops'（小操）是带审批闸的本机操作工具组，写死在 LocalTools 里：
 * kind='code'（小码）是 coding 专员，实际由 Router 顶层的 claude_code 工具
 * 调用用户本机的 Claude Code 干活（见 workers/coding.ts / coders.ts）。
 * agentia 不会把 @SubAgent 内部的挂起冒泡到 run 层（见 workers/index.ts 注释），
 * 所以带 approval 的工具只能挂在 Router 顶层，暂不支持自建这类 bot。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface BotDef {
  id: string;
  name: string;
  /** 侧栏里的四字标签，如「调研分析」 */
  role: string;
  /** 一句话职责：Router 靠它决定派不派给这个 bot，也每次开工都带上 */
  brief: string;
  /** 身份色 1–5，对应前端的 chart-1…chart-5 */
  hue: number;
  kind: 'text' | 'ops' | 'code';
  /** 擅长的事（2–6 个短标签）：Router 靠它 + brief 决定派不派，蜂巢里按它展示 */
  skills: string[];
  /** 内置 bot 不能删除，列表里也不算「自定义」 */
  builtin?: boolean;
  createdAt?: number;
}

const BOTS_FILE = process.env.SUPERDESK_BOTS ?? '.superdesk/bots.json';

const SEED: BotDef[] = [
  {
    id: 'research',
    name: '小研',
    role: '调研分析',
    brief: '查清楚、做分析、对比、多步推理的问题，给出结构化结论。',
    hue: 2,
    kind: 'text',
    builtin: true,
    skills: ['检索', '对比', '分析', '多步推理'],
  },
  {
    id: 'writer',
    name: '小墨',
    role: '写稿整理',
    brief: '把素材写成成品文本：邮件、摘要、周报、润色、起草。',
    hue: 1,
    kind: 'text',
    builtin: true,
    skills: ['起草', '润色', '摘要', '邮件'],
  },
  {
    id: 'ops',
    name: '小操',
    role: '本机操作',
    brief: '在用户 Mac 上读界面、点按钮、写文本；写操作要用户批准。',
    hue: 3,
    kind: 'ops',
    builtin: true,
    skills: ['读界面', '点击', '填表', '发消息'],
  },
  {
    id: 'coder',
    name: '小码',
    role: '写代码',
    brief: '在项目里写代码、修 bug、重构、跑测试——交给用户本机的 Claude Code 干，动手前要用户批准。',
    hue: 4,
    kind: 'code',
    builtin: true,
    skills: ['改代码', '修 bug', '重构', '跑测试'],
  },
  {
    id: 'translator',
    name: '小翻',
    role: '翻译',
    brief: '中英互译、润色措辞、保留术语——把一段话变成另一种语言的地道表达。',
    hue: 5,
    kind: 'text',
    builtin: true,
    skills: ['中英互译', '保留术语', '地道表达'],
  },
];

/** 每位 bot 带的工具（蜂巢档案里摊给人看）：纯文本专员是独立上下文的 delegate，小操是 screen_*，小码是 claude_code */
export function toolsOf(bot: BotDef): string[] {
  if (bot.kind === 'ops') return ['screen_snapshot', 'screen_click', 'screen_set_text'];
  if (bot.kind === 'code') return ['claude_code'];
  if (bot.id === 'research') return ['researcher'];
  if (bot.id === 'writer') return ['writer'];
  if (bot.id === 'translator') return ['translator'];
  return ['delegate'];
}

let customs: BotDef[] | null = null;

function loadCustoms(): BotDef[] {
  if (customs) return customs;
  if (!existsSync(BOTS_FILE)) {
    customs = [];
    return customs;
  }
  try {
    const raw = JSON.parse(readFileSync(BOTS_FILE, 'utf8')) as unknown;
    const list = Array.isArray(raw) ? raw : (raw as { bots?: unknown })?.bots;
    customs = Array.isArray(list)
      ? list
          .filter((b): b is BotDef => Boolean(b && typeof b === 'object'))
          // 自建文件里只可能是纯文本专员；带审批闸的 ops / code 写死在内置 SEED 里
          .map((b) => ({
            ...b,
            kind: 'text' as const,
            builtin: false,
            skills: Array.isArray(b.skills) ? (b.skills as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 6) : [],
          }))
      : [];
  } catch {
    customs = [];
  }
  return customs;
}

function saveCustoms(list: BotDef[]): void {
  mkdirSync(dirname(BOTS_FILE), { recursive: true });
  writeFileSync(BOTS_FILE, JSON.stringify({ bots: list }, null, 2) + '\n', 'utf8');
  customs = list;
}

/** 全部 bot：内置三条 + 用户新建的（按创建顺序） */
export function listBots(): BotDef[] {
  return [...SEED, ...loadCustoms()];
}

export function findBot(id: string): BotDef | undefined {
  return listBots().find((b) => b.id === id);
}

/** 用户新建的纯文本 bot（Router 的 system 名单只列这些，内置的有固定工具/方法） */
export function customBots(): BotDef[] {
  return loadCustoms().filter((b) => b.kind === 'text');
}

function fail(msg: string): never {
  const err = new Error(msg) as Error & { statusCode?: number };
  err.statusCode = 400;
  throw err;
}

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

export interface CreateBotInput {
  name?: unknown;
  role?: unknown;
  brief?: unknown;
  hue?: unknown;
  kind?: unknown;
  skills?: unknown;
}

/** 擅长标签：接受数组或用逗号 / 顿号 / 斜杠分开的一串字；去重、裁到 6 个、每个最多 8 字 */
export function parseSkills(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，、/|]+/) : [];
  const out: string[] = [];
  for (const p of parts) {
    const v = typeof p === 'string' ? p.trim().slice(0, 8) : '';
    if (v && !out.includes(v)) out.push(v);
    if (out.length >= 6) break;
  }
  return out;
}

/**
 * 新建一位专员。只接受 kind='text'（或省略 → text）：
 * 自建 bot 没有工具、没有副作用，因此不需要审批闸，也就能安全地跑在 delegate 里。
 */
export function createBot(input: CreateBotInput): BotDef {
  const name = str(input.name, 12);
  const role = str(input.role, 8) || '自定义';
  const brief = str(input.brief, 160);
  if (!name) fail('缺少名字');
  if (!brief) fail('写一句话说明它帮你做什么（brief）');
  const kind = input.kind === 'ops' || input.kind === 'code' ? input.kind : 'text';
  if (kind === 'ops') fail('自己新建的 bot 只能是纯文本专员：碰本机的操作要审批闸，目前只有内置的小操');
  if (kind === 'code') fail('coding 专员固定是内置的小码（调你本机的 Claude Code）：要审批闸的能力不能进自建名单，自建 bot 目前只做纯文本');

  const all = listBots();
  if (all.some((b) => b.name === name)) fail(`已经有一个叫「${name}」的 bot`);
  if (all.some((b) => b.id === name)) fail('名字与某个 bot 的 id 冲突');

  const hueRaw = Number(input.hue);
  const used = new Set(all.map((b) => b.hue));
  let hue = Number.isInteger(hueRaw) && hueRaw >= 1 && hueRaw <= 5 ? hueRaw : 0;
  if (!hue) {
    // 没指定：挑一个还没被占用的身份色
    for (let i = 1; i <= 5; i++) {
      if (!used.has(i)) {
        hue = i;
        break;
      }
    }
    if (!hue) hue = ((all.length % 5) + 1) as number;
  }

  const skills = parseSkills(input.skills);
  const bot: BotDef = {
    id: `bot_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    name,
    role,
    brief,
    hue,
    kind: 'text',
    builtin: false,
    skills: skills.length > 0 ? skills : [role],
    createdAt: Date.now(),
  };
  saveCustoms([...loadCustoms(), bot]);
  return bot;
}

/** 测试用：丢掉内存缓存（下次从文件读） */
export function resetBotCache(): void {
  customs = null;
}
