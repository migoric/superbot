/**
 * Bot 定义（数据驱动）—— 「新建 bot」不靠改代码。
 *
 * 一条 BotDef 就是一位专员：名字、角色标签、一句话职责、身份色。
 * 内置三条（知微 / 主笔 / 妙手）写死在 SEED 里；用户新建的存在
 * .superdesk/bots.json（可用 SUPERDESK_BOTS 覆盖路径），升级代码不会冲掉。
 *
 * kind='text' 的 bot 由 Workers.delegate 执行（纯文本专员，无副作用）。
 * kind='ops'（妙手）是带审批闸的本机操作工具组，写死在 LocalTools 里：
 * kind='code'（鲁班）是 coding 专员，实际由 Router 顶层的 code_agent 工具
 * 调用多引擎编程层（Claude Code / Codex CLI / Kimi / DeepSeek）干活（见 workers/coding.ts / coders.ts）。
 * agentia 不会把 @SubAgent 内部的挂起冒泡到 run 层（见 workers/index.ts 注释），
 * 所以带 approval 的工具只能挂在 Router 顶层，暂不支持自建这类 bot。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

/** 它背后用哪个智能体干活（对照 Mira 的「模型、推理强度」） */
export type BotAgent = 'agentia' | 'claude-code' | 'local' | 'default';
export type BotEffort = 'low' | 'medium' | 'high' | 'xhigh';
/** 额度来源：auto = 按提问的人选的来，space = 空间额度 */
export type BotQuota = 'auto' | 'space';

export const AGENT_LABEL: Record<BotAgent, string> = {
  agentia: 'Agentia',
  'claude-code': 'Claude Code',
  local: '本机工具',
  default: '跟随空间',
};
export const EFFORT_LABEL: Record<BotEffort, string> = { low: '低', medium: '中', high: '高', xhigh: '极高' };
export const QUOTA_LABEL: Record<BotQuota, string> = { auto: '自动', space: '空间额度' };
const AGENTS: BotAgent[] = ['agentia', 'claude-code', 'local', 'default'];
const EFFORTS: BotEffort[] = ['low', 'medium', 'high', 'xhigh'];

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
  /** 智能体：agentia = 我们的纯文本专员，claude-code = 本机 Claude Code，local = 本机操作工具组 */
  agent?: BotAgent;
  /** 推理强度 */
  effort?: BotEffort;
  /** 额度来源 */
  quota?: BotQuota;
  /** 工作区：没指明位置的活在哪个文件夹里跑；空 = 跟随任务 */
  workspace?: string;
  /** 可以调用哪些其他助手（bot id）：协作转交关系（对照 Mira 的「可以调用」） */
  canCall?: string[];
  /** 内置 bot 不能删除，列表里也不算「自定义」 */
  builtin?: boolean;
  createdAt?: number;
  /** 自动进化生成的 agentia 子代理规格与生命周期（存在时走独立 @SubAgent 工具，不经 delegate） */
  autoAgent?: AutoAgentMeta;
}

import { siblingDataPath } from '../paths.js';
import { parseAutoAgentMeta, type AutoAgentMeta, type AutoAgentSpec, type AutoAgentStatus } from './auto-agent-spec.js';

const BOTS_FILE = siblingDataPath('SUPERDESK_BOTS', 'bots.json');
const OVERRIDES_FILE =
  process.env.SUPERDESK_BOT_OVERRIDES ?? join(dirname(BOTS_FILE), 'bot-overrides.json');

const SEED: BotDef[] = [
  {
    id: 'research',
    name: '知微',
    role: '调研分析',
    brief: '查清楚、做分析、对比、多步推理的问题，给出结构化结论。',
    hue: 2,
    kind: 'text',
    builtin: true,
    skills: ['检索', '对比', '分析', '多步推理'],
    agent: 'agentia',
    effort: 'high',
    quota: 'space',
  },
  {
    id: 'writer',
    name: '主笔',
    role: '写稿整理',
    brief: '把素材写成成品文本：邮件、摘要、周报、润色、起草。',
    hue: 1,
    kind: 'text',
    builtin: true,
    skills: ['起草', '润色', '摘要', '邮件'],
    agent: 'agentia',
    effort: 'medium',
    quota: 'space',
  },
  {
    id: 'ops',
    name: '妙手',
    role: '本机操作',
    brief: '在用户 Mac 上读界面、点按钮、写文本；写操作要用户批准。',
    hue: 3,
    kind: 'ops',
    builtin: true,
    skills: ['读界面', '点击', '填表', '发消息'],
    agent: 'local',
    effort: 'medium',
    quota: 'space',
  },
  {
    id: 'coder',
    name: '鲁班',
    role: '写代码',
    brief: '在项目里写代码、修 bug、重构、跑测试——交给多引擎编程层（Claude Code / Codex / Kimi / DeepSeek）干，动手前要用户批准。',
    hue: 4,
    kind: 'code',
    builtin: true,
    skills: ['改代码', '修 bug', '重构', '跑测试'],
    agent: 'claude-code',
    effort: 'high',
    quota: 'space',
  },
  {
    id: 'translator',
    name: '信雅',
    role: '翻译',
    brief: '中英互译、润色措辞、保留术语——把一段话变成另一种语言的地道表达。',
    hue: 5,
    kind: 'text',
    builtin: true,
    skills: ['中英互译', '保留术语', '地道表达'],
    agent: 'agentia',
    effort: 'medium',
    quota: 'space',
  },
];

/** 每位 bot 带的工具（蜂巢档案里摊给人看）：纯文本专员是独立上下文的 delegate，妙手是 screen_*，鲁班是 code_agent */
export function toolsOf(bot: BotDef): string[] {
  if (bot.kind === 'ops') return ['screen_snapshot', 'screen_click', 'screen_set_text'];
  if (bot.kind === 'code') return ['code_agent'];
  if (bot.id === 'research') return ['researcher', 'read_text_file', 'git_changes', 'fetch_webpage'];
  if (bot.id === 'writer') return ['writer', 'read_text_file', 'git_changes'];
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
            // 纯文本专员统一跑内置模型循环：不声称用 Claude Code（假生效入口已收口）
            agent: 'agentia' as const,
            effort: EFFORTS.includes(b.effort as BotEffort) ? (b.effort as BotEffort) : ('medium' as const),
            quota: b.quota === 'auto' ? ('auto' as const) : ('space' as const),
            workspace: typeof b.workspace === 'string' ? b.workspace.slice(0, 120) : '',
            canCall: Array.isArray(b.canCall) ? (b.canCall as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 8) : [],
            autoAgent: parseAutoAgentMeta(b.autoAgent),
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

let overrides: Record<string, Partial<BotDef>> | null = null;

function loadOverrides(): Record<string, Partial<BotDef>> {
  if (overrides) return overrides;
  overrides = {};
  if (existsSync(OVERRIDES_FILE)) {
    try {
      const raw = JSON.parse(readFileSync(OVERRIDES_FILE, 'utf8')) as unknown;
      if (raw && typeof raw === 'object') overrides = raw as Record<string, Partial<BotDef>>;
    } catch {
      overrides = {};
    }
  }
  return overrides;
}

function saveOverrides(next: Record<string, Partial<BotDef>>): void {
  mkdirSync(dirname(OVERRIDES_FILE), { recursive: true });
  const tmp = `${OVERRIDES_FILE}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  renameSync(tmp, OVERRIDES_FILE);
  overrides = next;
}

/** 内置专员的允许覆盖字段：id / kind / name / role 固定，其余可调 */
function seedWithOverride(seed: BotDef): BotDef {
  const o = loadOverrides()[seed.id];
  if (!o) return { ...seed, skills: [...seed.skills] };
  return {
    ...seed,
    brief: typeof o.brief === 'string' && o.brief ? o.brief : seed.brief,
    hue: typeof o.hue === 'number' && o.hue >= 1 && o.hue <= 5 ? o.hue : seed.hue,
    effort: EFFORTS.includes(o.effort as BotEffort) ? (o.effort as BotEffort) : seed.effort,
    skills: Array.isArray(o.skills) && o.skills.length > 0 ? o.skills.slice(0, 6) : [...seed.skills],
  };
}

/** 全部 bot：内置（带本机覆盖） + 用户新建的（按创建顺序） */
export function listBots(): BotDef[] {
  return [...SEED.map(seedWithOverride), ...loadCustoms()];
}

export function findBot(id: string): BotDef | undefined {
  return listBots().find((b) => b.id === id);
}

/** 删除自建纯文本专员：内置专员拒绝删除；同步从其他专员的「可以调用」名单里摘掉并落盘 */
export function deleteBot(id: string): { id: string; name: string } {
  if (SEED.some((s) => s.id === id)) fail('内置专员不能删除；不需要时可改它的职责说明，或在任务里不点名它');
  const list = loadCustoms();
  const target = list.find((b) => b.id === id);
  if (!target) {
    const err = new Error('专员不存在') as Error & { statusCode?: number };
    err.statusCode = 404;
    throw err;
  }
  const next = list
    .filter((b) => b.id !== id)
    .map((b) => (b.canCall && b.canCall.includes(id) ? { ...b, canCall: b.canCall.filter((c) => c !== id) } : b));
  saveCustoms(next);
  return { id: target.id, name: target.name };
}

/** 用户新建的纯文本 bot（Router 的 system 名单只列这些，内置的有固定工具/方法） */
export function customBots(): BotDef[] {
  return loadCustoms().map((b) => ({ ...b, agent: 'agentia' as const })).filter((b) => b.kind === 'text' && !b.autoAgent);
}

export type UpsertAutoBotInput = Parameters<typeof upsertAutoBot>[0];

/** 新增或迭代自动生成的 agentia 专员（upsertAutoBot 由进化引擎调用；同名冲突检查排除自身） */
export function upsertAutoBot(input: {
  botId?: string; name: string; role: string; brief: string; skills: string[]; spec: AutoAgentSpec;
  status: AutoAgentStatus; canaryRatio?: number; sourceTaskIds: string[];
}): BotDef {
  const name = str(input.name, 12);
  const role = str(input.role, 8) || '专属专家';
  const brief = str(input.brief, 160);
  if (!name || !brief) fail('自动专员缺少合法名字或职责说明（brief）');
  if (listBots().some((b) => b.id !== input.botId && (b.name === name || b.id === name))) fail(`已经有一个叫「${name}」的专员`);
  const all = listBots();
  const usedHues = new Set(all.map((b) => b.hue));
  const hue = [1, 2, 3, 4, 5].find((h) => !usedHues.has(h)) ?? ((all.length % 5) + 1);
  const skills = parseSkills(input.skills);
  const customs = loadCustoms();
  const existing = input.botId ? customs.find((b) => b.id === input.botId) : undefined;
  const prevMeta = existing?.autoAgent;
  const autoAgent: AutoAgentMeta = {
    version: prevMeta ? prevMeta.version + 1 : 1,
    status: input.status,
    createdBy: 'auto',
    sourceTaskIds: input.sourceTaskIds.slice(0, 20),
    spec: input.spec,
    ...(input.status === 'canary' ? { canaryRatio: input.canaryRatio ?? 0.2, canaryStartedAt: prevMeta?.status === 'canary' && prevMeta.spec.subagentName === input.spec.subagentName ? prevMeta.canaryStartedAt : Date.now() } : {}),
    ...(prevMeta && JSON.stringify(prevMeta.spec) !== JSON.stringify(input.spec) ? { prevSpec: prevMeta.spec } : {}),
  };
  const bot: BotDef = existing
    ? { ...existing, name, role, brief, skills: skills.length ? skills : [role], autoAgent }
    : { id: `bot_${randomUUID().replace(/-/g, '').slice(0, 8)}`, name, role, brief, hue, kind: 'text', builtin: false, skills: skills.length ? skills : [role], agent: 'agentia', effort: 'medium', quota: 'space', workspace: '', canCall: [], createdAt: Date.now(), autoAgent };
  saveCustoms(existing ? customs.map((b) => (b.id === existing.id ? bot : b)) : [...customs, bot]);
  return bot;
}

/** 修改自动专员生命周期或回滚其规格；返回 null 表示该专员不是自动进化专员 */
export function patchAutoAgentMeta(id: string, patch: Partial<Omit<AutoAgentMeta, 'createdBy' | 'version'>> & { version?: number }): BotDef | null {
  const customs = loadCustoms();
  const cur = customs.find((b) => b.id === id);
  if (!cur?.autoAgent) return null;
  const autoAgent: AutoAgentMeta = { ...cur.autoAgent, ...patch };
  const next = { ...cur, autoAgent };
  saveCustoms(customs.map((b) => (b.id === id ? next : b)));
  return next;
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
  agent?: unknown;
  effort?: unknown;
  quota?: unknown;
  workspace?: unknown;
  canCall?: unknown;
}

function parseAgent(raw: unknown, fallback: BotAgent = 'agentia'): BotAgent {
  return AGENTS.includes(raw as BotAgent) ? (raw as BotAgent) : fallback;
}
function parseEffort(raw: unknown, fallback: BotEffort = 'medium'): BotEffort {
  return EFFORTS.includes(raw as BotEffort) ? (raw as BotEffort) : fallback;
}
function parseCanCall(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8);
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
  if (kind === 'ops') fail('自己新建的 bot 只能是纯文本专员：碰本机的操作要审批闸，目前只有内置的妙手');
  if (kind === 'code') fail('coding 专员固定是内置的鲁班（多引擎编程层，带审批闸）：要审批闸的能力不能进自建名单，自建 bot 目前只做纯文本');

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
    agent: 'agentia',
    effort: parseEffort(input.effort),
    quota: input.quota === 'auto' ? 'auto' : 'space',
    workspace: str(input.workspace, 120),
    canCall: parseCanCall(input.canCall),
    createdAt: Date.now(),
  };
  saveCustoms([...loadCustoms(), bot]);
  return bot;
}

export interface UpdateBotInput {
  name?: unknown;
  role?: unknown;
  brief?: unknown;
  hue?: unknown;
  skills?: unknown;
  agent?: unknown;
  effort?: unknown;
  quota?: unknown;
  workspace?: unknown;
  canCall?: unknown;
}

/**
 * 改专员设置：
 * - 内置专员：通过 bot-overrides.json 覆盖职责说明 / 擅长标签 / 推理强度 / 颜色；
 *   名称、角色、工具类型固定（否则工具映射与 @点名 会失效）。
 * - 自建专员：逐字段合并（纯文本专员的 agent 恒为 agentia）。
 */
export function updateBot(id: string, input: UpdateBotInput): BotDef {
  const seed = SEED.find((s) => s.id === id);
  if (seed) {
    const cur = seedWithOverride(seed);
    if (input.name !== undefined && str(input.name, 12) !== seed.name) {
      fail(`内置专员「${seed.name}」的名字固定，可修改职责说明、擅长标签与推理强度`);
    }
    const nextO: Partial<BotDef> = { ...(loadOverrides()[id] ?? {}) };
    if (input.brief !== undefined) {
      const brief = str(input.brief, 160);
      if (!brief) fail('写一句话说明它帮你做什么（brief）');
      nextO.brief = brief;
    }
    if (input.hue !== undefined) {
      const hue = Number(input.hue);
      if (Number.isInteger(hue) && hue >= 1 && hue <= 5) nextO.hue = hue;
    }
    if (input.skills !== undefined) nextO.skills = parseSkills(input.skills).length ? parseSkills(input.skills) : cur.skills;
    if (input.effort !== undefined) nextO.effort = parseEffort(input.effort, cur.effort ?? 'medium');
    saveOverrides({ ...loadOverrides(), [id]: nextO });
    return findBot(id)!;
  }
  const list = loadCustoms();
  const i = list.findIndex((b) => b.id === id);
  if (i < 0) {
    const err = new Error('专员不存在') as Error & { statusCode?: number };
    err.statusCode = 404;
    throw err;
  }
  const cur = list[i];
  const next: BotDef = { ...cur };
  if (input.name !== undefined) {
    const name = str(input.name, 12);
    if (!name) fail('缺少名字');
    if (listBots().some((b) => b.id !== id && (b.name === name || b.id === name))) fail(`已经有一个叫「${name}」的 bot`);
    next.name = name;
  }
  if (input.role !== undefined) next.role = str(input.role, 8) || cur.role;
  if (input.brief !== undefined) {
    const brief = str(input.brief, 160);
    if (!brief) fail('写一句话说明它帮你做什么（brief）');
    next.brief = brief;
  }
  if (input.hue !== undefined) {
    const hue = Number(input.hue);
    if (Number.isInteger(hue) && hue >= 1 && hue <= 5) next.hue = hue;
  }
  if (input.skills !== undefined) {
    const skills = parseSkills(input.skills);
    next.skills = skills.length > 0 ? skills : [next.role];
  }
  next.agent = 'agentia';
  if (input.effort !== undefined) next.effort = parseEffort(input.effort, cur.effort ?? 'medium');
  if (input.quota !== undefined) next.quota = input.quota === 'auto' ? 'auto' : 'space';
  if (input.workspace !== undefined) next.workspace = str(input.workspace, 120);
  if (input.canCall !== undefined) next.canCall = parseCanCall(input.canCall);
  const out = [...list];
  out[i] = next;
  saveCustoms(out);
  return next;
}

/** 测试用：丢掉内存缓存（下次从文件读） */
export function resetBotCache(): void {
  customs = null;
  overrides = null;
}
