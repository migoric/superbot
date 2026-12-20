/**
 * Bot 定义（数据驱动）—— 「新建 bot」不靠改代码。
 *
 * 一条 BotDef 就是一位专员：名字、角色标签、一句话职责、身份色。
 * 内置三条（小研 / 小墨 / 小操）写死在 SEED 里；用户新建的存在
 * .superdesk/bots.json（可用 SUPERDESK_BOTS 覆盖路径），升级代码不会冲掉。
 *
 * 只有 kind='text' 的 bot 能由 Workers.delegate 执行（纯文本专员，无副作用）。
 * kind='ops'（小操）是带审批闸的本机操作工具组，写死在 LocalTools 里：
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
  kind: 'text' | 'ops';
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
  },
  {
    id: 'writer',
    name: '小墨',
    role: '写稿整理',
    brief: '把素材写成成品文本：邮件、摘要、周报、润色、起草。',
    hue: 1,
    kind: 'text',
    builtin: true,
  },
  {
    id: 'ops',
    name: '小操',
    role: '本机操作',
    brief: '在用户 Mac 上读界面、点按钮、写文本；写操作要用户批准。',
    hue: 3,
    kind: 'ops',
    builtin: true,
  },
];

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
          .map((b) => ({ ...b, kind: b.kind === 'ops' ? 'ops' : 'text', builtin: false }))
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

/** 用户新建的纯文本 bot（Router 的 system 名单只列这些，内置两位有固定方法） */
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
  const kind = input.kind === 'ops' ? 'ops' : 'text';
  if (kind === 'ops') fail('自己新建的 bot 只能是纯文本专员：碰本机的操作要审批闸，目前只有内置的小操');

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

  const bot: BotDef = {
    id: `bot_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    name,
    role,
    brief,
    hue,
    kind: 'text',
    builtin: false,
    createdAt: Date.now(),
  };
  saveCustoms([...loadCustoms(), bot]);
  return bot;
}

/** 测试用：丢掉内存缓存（下次从文件读） */
export function resetBotCache(): void {
  customs = null;
}
