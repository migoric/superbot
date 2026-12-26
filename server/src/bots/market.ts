/**
 * 助手市场 —— 对照 Mira 的「助手市场」：一类工作配好的几个助手（助手团，由中枢带队分活），
 * 或者单个助手；点一下添加，就直接长进蜂巢（成员 / 专员名册）。
 *
 * 市场里的助手都是数据：添加时走 createBot 写进 .superdesk/bots.json，
 * 之后和手动新建的专员完全一样——可以改设置、记长期规矩、点名派活。
 * 助手团第一位是组长，它的 canCall 指向团里其他成员（协作转交关系）。
 */
import { createBot, listBots, updateBot, type BotDef, type BotAgent, type BotEffort } from './bots.js';

export interface MarketBot {
  name: string;
  role: string;
  brief: string;
  hue?: number;
  skills: string[];
  agent?: BotAgent;
  effort?: BotEffort;
  /** 助手团组长：可以调用团里哪些成员（按名字） */
  canCall?: string[];
}

export interface MarketTeam {
  id: string;
  name: string;
  tagline: string;
  bots: MarketBot[];
}

export interface MarketSingle extends MarketBot {
  id: string;
  tagline: string;
}

export const TEAMS: MarketTeam[] = [
  {
    id: 'content',
    name: '内容团',
    tagline: '选题 → 核查 → 润色：把模糊的念头做成一篇能发的稿',
    bots: [
      {
        name: '观澜',
        role: '选题策划',
        brief: '找选题、定角度、排发布节奏，把模糊的念头变成能开工的提纲。',
        hue: 2,
        skills: ['选题', '角度', '排期'],
        agent: 'agentia',
        effort: 'high',
        canCall: ['明鉴', '琢玉'],
      },
      {
        name: '明鉴',
        role: '事实核查',
        brief: '把稿子里的数字、引文、人名逐一核实，标出没把握、需要来源的地方。',
        hue: 3,
        skills: ['查证', '找来源', '标风险'],
        agent: 'agentia',
        effort: 'high',
      },
      {
        name: '琢玉',
        role: '文字润色',
        brief: '把初稿改顺、改短、改得像人写的，不改事实、不添新观点。',
        hue: 1,
        skills: ['润色', '口语化', '节奏'],
        agent: 'agentia',
        effort: 'medium',
      },
    ],
  },
  {
    id: 'product',
    name: '产品团',
    tagline: '需求拆解 → 验收测试：把一个想法落成能照着验收的清单',
    bots: [
      {
        name: '析理',
        role: '需求拆解',
        brief: '把一句模糊的想法拆成可验收的需求：谁用、解决什么、验收标准、不做什么。',
        hue: 4,
        skills: ['拆需求', '写验收', '排优先级'],
        agent: 'agentia',
        effort: 'high',
        canCall: ['验真'],
      },
      {
        name: '验真',
        role: '验收测试',
        brief: '按需求写验收用例，找出边界和回归风险，给一份能照着点的检查清单。',
        hue: 3,
        skills: ['写用例', '找边界', '回归'],
        agent: 'agentia',
        effort: 'medium',
      },
    ],
  },
  {
    id: 'locale',
    name: '本地化团',
    tagline: '术语统一 + 译文审校：让同一份材料前后一致、读着地道',
    bots: [
      {
        name: '校言',
        role: '译文审校',
        brief: '对照原文审译文：术语是否统一、意思有没有丢、语气是否地道，标出要改的句子。',
        hue: 5,
        skills: ['术语统一', '对照原文', '回译检查'],
        agent: 'agentia',
        effort: 'high',
        canCall: ['正名'],
      },
      {
        name: '正名',
        role: '术语管理',
        brief: '整理中英术语表，给出统一译法和禁用词，让同一份材料前后一致。',
        hue: 1,
        skills: ['术语表', '统一译法', '禁用词'],
        agent: 'agentia',
        effort: 'medium',
      },
    ],
  },
];

export const SINGLES: MarketSingle[] = [
  {
    id: 'meeting',
    name: '会议纪要',
    role: '会议纪要',
    tagline: '把记录、转写整理成结论 + 待办 + 负责人',
    brief: '把会议记录、录音转写整理成纪要：结论、待办、负责人和时间点。',
    hue: 4,
    skills: ['提炼', '行动项', '纪要'],
    agent: 'agentia',
    effort: 'medium',
  },
  {
    id: 'email',
    name: '邮件助理',
    role: '邮件助理',
    tagline: '按对象和场景起草回复、跟进和催办',
    brief: '按对象和场景起草回复、跟进和催办邮件，措辞得体、一句话说清诉求。',
    hue: 1,
    skills: ['回复', '措辞', '跟进'],
    agent: 'agentia',
    effort: 'medium',
  },
  {
    id: 'outline',
    name: '提纲助手',
    role: '提纲',
    tagline: '把主题拆成分节提纲，先说什么后说什么',
    brief: '把主题拆成提纲：分几节、每节说什么、先说什么后说什么。',
    hue: 2,
    skills: ['结构', '分节', '要点'],
    agent: 'agentia',
    effort: 'medium',
  },
  {
    id: 'checklist',
    name: '清单助手',
    role: '清单',
    tagline: '把要做的事变成能照着勾的验收清单',
    brief: '把要做的事变成能照着勾的清单：验收项、检查点、容易漏的坑。',
    hue: 3,
    skills: ['验收', '检查项', '复盘'],
    agent: 'agentia',
    effort: 'medium',
  },
];

function exists(name: string): boolean {
  return listBots().some((b) => b.name === name);
}

export interface MarketView {
  teams: Array<MarketTeam & { installed: boolean }>;
  singles: Array<MarketSingle & { installed: boolean }>;
}

export function listMarket(): MarketView {
  return {
    teams: TEAMS.map((t) => ({ ...t, installed: t.bots.every((b) => exists(b.name)) })),
    singles: SINGLES.map((s) => ({ ...s, installed: exists(s.name) })),
  };
}

function fail(msg: string, status = 400): never {
  const err = new Error(msg) as Error & { statusCode?: number };
  err.statusCode = status;
  throw err;
}

/**
 * 安装一个助手团 / 单个助手：逐个 createBot；已经有的同名专员跳过（不重复建）。
 * 助手团组长在成员建好后补上 canCall（成员名字 → 实际 id）。
 * 一个都没新建出来（全部已存在）→ 400。
 */
export function installMarket(kind: unknown, id: unknown): { bots: BotDef[]; skipped: string[] } {
  if (typeof id !== 'string' || !id) fail('缺少要添加的 id');
  let members: MarketBot[] = [];
  let label = '';
  if (kind === 'team') {
    const team = TEAMS.find((t) => t.id === id);
    if (!team) fail(`助手市场里没有「${id}」这个助手团`, 404);
    members = team.bots;
    label = team.name;
  } else if (kind === 'single') {
    const single = SINGLES.find((s) => s.id === id);
    if (!single) fail(`助手市场里没有「${id}」这个助手`, 404);
    members = [single];
    label = single.name;
  } else {
    fail('kind 只能是 team 或 single');
  }

  const created: BotDef[] = [];
  const skipped: string[] = [];
  const idByName = new Map<string, string>();
  for (const mb of members) {
    const existing = listBots().find((b) => b.name === mb.name);
    if (existing) {
      skipped.push(mb.name);
      idByName.set(mb.name, existing.id);
      continue;
    }
    const bot = createBot({
      name: mb.name,
      role: mb.role,
      brief: mb.brief,
      hue: mb.hue,
      skills: mb.skills,
      agent: mb.agent ?? 'agentia',
      effort: mb.effort ?? 'medium',
    });
    created.push(bot);
    idByName.set(mb.name, bot.id);
  }
  if (created.length === 0) fail(`「${label}」已经在蜂巢里了`);

  // 组长（members[0]）的「可以调用」：只对这次新建出来的组长设置
  const leadSpec = members[0];
  if (leadSpec?.canCall?.length) {
    const lead = created.find((b) => b.name === leadSpec.name);
    if (lead) {
      const ids = leadSpec.canCall.map((n) => idByName.get(n)).filter((x): x is string => Boolean(x));
      if (ids.length > 0) updateBot(lead.id, { canCall: ids });
    }
  }
  return { bots: created.map((b) => listBots().find((x) => x.id === b.id) ?? b), skipped };
}
