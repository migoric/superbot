/**
 * 蜂巢（Hive）视图的数据：把落盘的任务记录投影到每位专员身上。
 *
 * - 谁碰过这个任务（workersOf）：trace 的 capability span（attributes.subagent）、
 *   spec.messages / trace 的 tool_use（screen_* → 妙手、code_agent → 鲁班、
 *   researcher / writer / translator → 对应专员、delegate → input.botId）；
 * - 归属（executorOf）：只有一位 worker → 归他；多位或没有 → 归中枢（统一入口）；
 * - 状态：suspended → waiting；queued/running → working；其余 idle——仅看「此刻」；
 * - 统计：归到该专员名下的历史任务数 / 完成 / 失败 / tokens / 成本。
 */
import type { BotAgent, BotDef, BotEffort, BotQuota } from './bots.js';
import { listBots, toolsOf } from './bots.js';
import type { Rule } from './rules.js';

type Rec = Record<string, unknown>;
type ToolUse = { name: string; input: Record<string, unknown> };

export type HiveStatus = 'working' | 'waiting' | 'idle';

export interface HiveBot {
  id: string;
  name: string;
  role: string;
  brief: string;
  hue: number;
  kind: 'router' | 'text' | 'ops' | 'code';
  builtin: boolean;
  skills: string[];
  tools: string[];
  /** 动手前要不要人批准：approval = 要，auto = 纯文本直接产出，router = 只调度不直接动手 */
  trust: 'approval' | 'auto' | 'router';
  /** 智能体 / 推理强度 / 额度来源 / 工作区（对照 Mira 的助手设置） */
  agent: BotAgent;
  effort: BotEffort;
  quota: BotQuota;
  workspace: string;
  /** 可以调用哪些其他助手（bot id） */
  canCall: string[];
  /** 长期规矩（用户说「以后……」沉淀下来的） */
  rules: Rule[];
  status: HiveStatus;
  currentTaskId: string | null;
  currentTitle: string | null;
  activeCount: number;
  stats: { total: number; done: number; failed: number; tokens: number; cost: number };
}

export interface HiveSummary {
  total: number;
  inFlight: number;
  needsAction: number;
  tokensTotal: number;
  costTotal: number;
  working: number;
  waiting: number;
  idle: number;
}

export interface HiveResponse {
  summary: HiveSummary;
  bots: HiveBot[];
}

const ROUTER: Omit<HiveBot, 'status' | 'currentTaskId' | 'currentTitle' | 'activeCount' | 'stats' | 'canCall' | 'rules'> = {
  id: 'assistant',
  name: '中枢',
  role: '统一入口',
  brief: '听一句话派活，拆给最合适的专员，再把结果汇总成一段回复。',
  hue: 5,
  kind: 'router',
  builtin: true,
  skills: ['听懂意图', '分工调度', '汇总成稿'],
  tools: ['researcher', 'writer', 'translator', 'delegate', 'screen_*', 'code_agent'],
  trust: 'router',
  agent: 'agentia',
  effort: 'high',
  quota: 'space',
  workspace: '',
};

function parseInput(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const v = JSON.parse(raw) as unknown;
      return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
}

/** 把工具名 + 入参映射到实际动手的专员 id；不认识 → null */
function workerOfTool(tool: string, input: Record<string, unknown>): string | null {
  if (tool.startsWith('screen_')) return 'ops';
  if (tool === 'code_agent' || tool === 'claude_code') return 'coder'; // 兼容历史 trace 里的 claude_code
  if (tool === 'researcher') return 'research';
  if (tool === 'writer') return 'writer';
  if (tool === 'translator') return 'translator';
  if (tool === 'delegate') return typeof input.botId === 'string' && input.botId ? input.botId : 'assistant';
  const autoMatch = listBots().find((b) => b.autoAgent?.spec.subagentName === tool);
  if (autoMatch) return autoMatch.id;
  return null;
}

function subagentId(sub: string): string | null {
  const s = sub.toLowerCase();
  if (s.includes('research')) return 'research';
  if (s.includes('writer')) return 'writer';
  if (s.includes('translat')) return 'translator';
  if (s === 'delegate') return null; // 通用 delegate 的真实专员从 tool_use 的 botId 取
  return null;
}

/** 一次任务里出现过的 worker 集合：屏幕操作 / 代码 / 各纯文本专员 / 自建专员 */
export function workersOf(rec: Rec): Set<string> {
  const workers = new Set<string>();
  const add = (tool: string, input: Record<string, unknown>) => {
    const id = workerOfTool(tool, input);
    if (id) workers.add(id);
  };

  const spec = rec.spec as { messages?: Array<{ content?: unknown }> } | undefined;
  const declared: ToolUse[] = [];
  for (const m of spec?.messages ?? []) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content as Array<Record<string, unknown>>) {
      if (block && block.type === 'tool_use' && typeof block.name === 'string') {
        declared.push({ name: block.name, input: parseInput(block.input) });
      }
    }
  }
  for (const d of declared) add(d.name, d.input);

  const trace = (rec.result as { trace?: { spans?: Array<Record<string, unknown>> } } | undefined)?.trace;
  for (const span of trace?.spans ?? []) {
    const attrs = span.attributes as Record<string, unknown> | undefined;
    if (typeof attrs?.subagent === 'string') {
      const id = subagentId(attrs.subagent);
      if (id) workers.add(id);
    }
    for (const ev of (span.events as Array<Record<string, unknown>> | undefined) ?? []) {
      const body = (ev.body ?? {}) as Record<string, unknown>;
      if (ev.name === 'tool.input') add(String(body.tool ?? ''), parseInput(body.input));
      else if (ev.name === 'approval.requested' && Array.isArray(body.tools)) {
        for (const t of body.tools as unknown[]) if (typeof t === 'string') add(t, {});
      } else if (ev.name === 'tool.output' || ev.name === 'tool.error') {
        // 输出事件里也可能带 tool 名（没有对应 tool.input 的旧记录）
        if (typeof body.tool === 'string') add(body.tool, {});
      }
    }
  }
  return workers;
}

/** 任务归属：只有一位 worker → 归他；多位或没有 → 归中枢（统一入口）。 */
export function executorOf(rec: Rec): string {
  const ids = [...workersOf(rec)];
  return ids.length === 1 ? ids[0] : 'assistant';
}

export function titleOfRecord(rec: Rec): string {
  const spec = rec.spec as { messages?: Array<{ role?: string; content?: unknown }>; options?: { blackboard?: { taskText?: unknown } } } | undefined;
  const bbTask = spec?.options?.blackboard?.taskText;
  const raw =
    typeof bbTask === 'string' && bbTask.trim()
      ? bbTask.trim()
      : (spec?.messages ?? []).map((m) => (m.role === 'user' && typeof m.content === 'string' ? m.content : '')).find((s) => s.trim()) ?? '';
  const firstLine =
    raw
      .replace(/^@\S+\s+/, '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean) ?? '';
  if (!firstLine) return '（没有描述的任务）';
  return firstLine.length > 120 ? `${firstLine.slice(0, 119)}…` : firstLine;
}

function usageOf(rec: Rec): { tokens: number; cost: number } {
  const u = (rec.usageTotal ?? {}) as Record<string, unknown>;
  const n = (k: string) => (typeof u[k] === 'number' ? (u[k] as number) : 0);
  return {
    tokens: n('inputTokens') + n('outputTokens') + n('cacheReadTokens') + n('cacheCreationTokens'),
    cost: n('costEstimate'),
  };
}

function activeStatus(status: string): HiveStatus | null {
  if (status === 'suspended') return 'waiting';
  if (status === 'queued' || status === 'running') return 'working';
  return null;
}

export function buildHive(
  records: Rec[],
  bots: BotDef[],
  inFlight: number,
  rules: Record<string, Rule[]> = {},
): HiveResponse {
  const defs: Array<{
    id: string;
    name: string;
    role: string;
    brief: string;
    hue: number;
    kind: HiveBot['kind'];
    builtin: boolean;
    skills: string[];
    tools: string[];
    trust: HiveBot['trust'];
    agent: BotAgent;
    effort: BotEffort;
    quota: BotQuota;
    workspace: string;
    canCall: string[];
    rules: Rule[];
  }> = [
    { ...ROUTER, canCall: bots.map((b) => b.id), rules: rules.assistant ?? [] },
    ...bots.map((b) => ({
      id: b.id,
      name: b.name,
      role: b.role,
      brief: b.brief,
      hue: b.hue,
      kind: b.kind as HiveBot['kind'],
      builtin: b.builtin === true,
      skills: b.skills ?? [],
      tools: toolsOf(b),
      trust: b.kind === 'ops' || b.kind === 'code' ? ('approval' as const) : ('auto' as const),
      agent: b.agent ?? 'agentia',
      effort: b.effort ?? 'medium',
      quota: b.quota ?? 'space',
      workspace: b.workspace ?? '',
      canCall: b.canCall ?? [],
      rules: rules[b.id] ?? [],
    })),
  ];

  const workerSets = records.map((r) => workersOf(r));
  const executors = workerSets.map((w, i) => (w.size === 1 ? [...w][0] : 'assistant')) ?? [];

  let tokensTotal = 0;
  let costTotal = 0;
  let needsAction = 0;
  for (const r of records) {
    const u = usageOf(r);
    tokensTotal += u.tokens;
    costTotal += u.cost;
    if (r.status === 'suspended') needsAction++;
  }

  const botsOut: HiveBot[] = defs.map((def) => {
    const stats = { total: 0, done: 0, failed: 0, tokens: 0, cost: 0 };
    let status: HiveStatus = 'idle';
    let currentTaskId: string | null = null;
    let currentTitle: string | null = null;
    let activeCount = 0;

    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const involved = def.id === 'assistant' ? executors[i] === 'assistant' : workerSets[i].has(def.id);
      if (involved) {
        stats.total++;
        if (r.status === 'succeeded') stats.done++;
        if (r.status === 'failed' || r.status === 'cancelled') stats.failed++;
        const u = usageOf(r);
        stats.tokens += u.tokens;
        stats.cost += u.cost;
      }
      const active = activeStatus(String(r.status ?? ''));
      // 中枢：所有在飞/挂起都算它调度；专员：只要碰过这个任务就算它此刻在忙/在等
      const busy = def.id === 'assistant' ? active !== null : involved && active !== null;
      if (busy && active) {
        activeCount++;
        if (status !== 'waiting') status = active;
        if (currentTaskId === null) {
          currentTaskId = String(r.taskId ?? '');
          currentTitle = titleOfRecord(r);
        }
      }
    }

    return {
      ...def,
      status,
      currentTaskId,
      currentTitle,
      activeCount,
      stats,
    };
  });

  // 专员格子的三态计数（中枢不算格子里的「在飞」）
  const cells = botsOut.slice(1);
  return {
    summary: {
      total: records.length,
      inFlight: Math.max(0, inFlight),
      needsAction,
      tokensTotal,
      costTotal,
      working: cells.filter((b) => b.status === 'working').length,
      waiting: cells.filter((b) => b.status === 'waiting').length,
      idle: cells.filter((b) => b.status === 'idle').length,
    },
    bots: botsOut,
  };
}
