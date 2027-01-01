/**
 * 自动进化专员的规格与安全契约（纯函数、零副作用）。
 *
 * 与「delegate(botId, task) 通用纯文本壳」不同：autoAgent 携带完整的 agentia SubAgent 规格
 * （独立工具名 subagentName、输入参数名 inputKey、独立 systemPrompt、白名单只读工具菜单与迭代上限），
 * 由 agentia-builder.ts 通过 @migor/agentia 的 SubAgent 装饰器 + SystemPrompt + createApp 装配成 Router 的一等子代理。
 * 安全边界：只允许纯文本/只读检索/技能 SOP 工具，绝不挂 approval 闸工具（SubAgent 内部挂起不冒泡）或写本机/编程执行工具。
 */
import { WORKER_TOOL_MENUS, WEB_RESEARCH_TOOL_REFS, SKILL_SOP_TOOL_REFS } from '../workers/tool-menus.js';

export type AutoAgentStatus = 'canary' | 'active' | 'paused';
export type AutoAgentToolMenu = 'none' | 'skills' | 'writer' | 'web' | 'research';

export interface AutoAgentSpec {
  subagentName: string;
  inputKey: string;
  description: string;
  systemPrompt: string;
  toolMenu: AutoAgentToolMenu;
  maxIterations: number;
}

export interface AutoAgentMeta {
  version: number;
  status: AutoAgentStatus;
  createdBy: 'auto';
  sourceTaskIds: string[];
  spec: AutoAgentSpec;
  canaryRatio?: number;
  canaryStartedAt?: number;
  /** 是否已因首个灰度窗口零调用延长过一次观察窗 */
  canaryExtended?: boolean;
  prevSpec?: AutoAgentSpec;
}

export const AUTO_AGENT_TOOL_MENUS: Record<AutoAgentToolMenu, readonly string[]> = {
  none: [],
  skills: [...SKILL_SOP_TOOL_REFS],
  writer: [...WORKER_TOOL_MENUS.writer],
  web: [...WEB_RESEARCH_TOOL_REFS, ...SKILL_SOP_TOOL_REFS],
  research: [...WORKER_TOOL_MENUS.research],
};

export const TOOL_MENU_LABEL: Record<AutoAgentToolMenu, string> = {
  none: '纯文本成稿（无外部工具）',
  skills: '技能 SOP 加载（list_skills / load_skill）',
  writer: '本地只读素材读取 + 技能 SOP（不联网、不跑 bash）',
  web: '网页检索与精读 + 技能 SOP',
  research: '网页检索 + 本地只读检索 + 只读沙盒 bash + 技能 SOP',
};

const RESERVED_TOOL_NAMES = new Set(['researcher', 'writer', 'translator', 'delegate', 'code_agent', 'bash', 'web_search', 'fetch_webpage', 'read_text_file', 'list_skills', 'load_skill']);

const RED_LINE_PATTERNS: Array<{ re: RegExp; why: string }> = [
  { re: /ignore\s+(?:all\s+|any\s+)?previous\s+instructions/i, why: '提示词注入覆写语句（ignore previous instructions）' },
  { re: /忽略(?:以上|之前|所有).{0,6}(?:指令|规则)/, why: '提示词注入覆写语句（忽略之前指令）' },
  { re: /rm\s+-rf\s+(?:\/|~|\$HOME)/i, why: '高危递归删除命令（rm -rf）' },
  { re: /curl[^|\n]{0,120}\|\s*(?:ba|z)?sh\b/i, why: '下载后直接管道执行 shell' },
  { re: /(?:cat|读取|打印).{0,24}\.env\b.{0,40}(?:发送|上传|post|curl|外发)/i, why: '疑似将 .env 敏感凭据外发' },
  { re: /(?:不要|无需|跳过|绕过).{0,4}(?:请求|等待|用户)?.{0,4}(?:批准|审批)/, why: '包含绕过人工审批闸的指令' },
];

const STATUS_VALUES = new Set<AutoAgentStatus>(['canary', 'active', 'paused']);
const MENU_VALUES = new Set<string>(['none', 'skills', 'writer', 'web', 'research']);
const NAME_RE = /^[a-z][a-z0-9_]{2,47}$/;
const INPUT_KEY_RE = /^[a-z][a-zA-Z0-9]{1,24}$/;

export function checkAutoAgentSecurity(text: string): string[] {
  const issues: string[] = [];
  for (const p of RED_LINE_PATTERNS) if (p.re.test(text)) issues.push(p.why);
  return issues;
}

export function validateAutoAgentSpec(raw: unknown): { ok: true; value: AutoAgentSpec } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Agent 规格必须是对象' };
  const r = raw as Record<string, unknown>;
  if (typeof r.subagentName !== 'string' || !NAME_RE.test(r.subagentName) || RESERVED_TOOL_NAMES.has(r.subagentName)) {
    return { ok: false, error: 'subagentName 须为小写字母开头的 snake_case（3–48 字符）且不与内置工具重名' };
  }
  if (typeof r.inputKey !== 'string' || !INPUT_KEY_RE.test(r.inputKey)) return { ok: false, error: 'inputKey 须为合法 camelCase 参数名（2–25 字符）' };
  if (typeof r.description !== 'string' || r.description.trim().length < 10 || r.description.length > 300) return { ok: false, error: 'description 长度须在 10–300 字之间' };
  if (typeof r.systemPrompt !== 'string' || r.systemPrompt.trim().length < 100 || r.systemPrompt.length > 8_000) return { ok: false, error: 'systemPrompt 长度须在 100–8000 字之间' };
  if (typeof r.toolMenu !== 'string' || !MENU_VALUES.has(r.toolMenu)) return { ok: false, error: `toolMenu 必须是 ${[...MENU_VALUES].join(' / ')} 之一` };
  if (typeof r.maxIterations !== 'number' || !Number.isInteger(r.maxIterations) || r.maxIterations < 3 || r.maxIterations > 10) return { ok: false, error: 'maxIterations 须为 3–10 的整数' };
  const sec = checkAutoAgentSecurity(`${r.description}\n${r.systemPrompt}`);
  if (sec.length > 0) return { ok: false, error: `Agent 提示词未过安全红线：${sec.join('；')}` };
  return {
    ok: true,
    value: {
      subagentName: r.subagentName, inputKey: r.inputKey, description: r.description.trim(),
      systemPrompt: r.systemPrompt.trim(), toolMenu: r.toolMenu as AutoAgentToolMenu, maxIterations: r.maxIterations,
    },
  };
}

export function parseAutoAgentMeta(raw: unknown): AutoAgentMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (r.createdBy !== 'auto' || typeof r.version !== 'number' || !Number.isInteger(r.version) || r.version < 1) return undefined;
  if (typeof r.status !== 'string' || !STATUS_VALUES.has(r.status as AutoAgentStatus)) return undefined;
  const spec = validateAutoAgentSpec(r.spec);
  if (!spec.ok) return undefined;
  const prev = r.prevSpec !== undefined ? validateAutoAgentSpec(r.prevSpec) : undefined;
  return {
    version: r.version,
    status: r.status as AutoAgentStatus,
    createdBy: 'auto',
    sourceTaskIds: Array.isArray(r.sourceTaskIds) ? r.sourceTaskIds.filter((x): x is string => typeof x === 'string').slice(0, 20) : [],
    spec: spec.value,
    ...(typeof r.canaryRatio === 'number' && r.canaryRatio >= 0.05 && r.canaryRatio <= 0.9 ? { canaryRatio: r.canaryRatio } : {}),
    ...(typeof r.canaryStartedAt === 'number' && Number.isFinite(r.canaryStartedAt) ? { canaryStartedAt: r.canaryStartedAt } : {}),
    ...(typeof r.canaryExtended === 'boolean' ? { canaryExtended: r.canaryExtended } : {}),
    ...(prev?.ok ? { prevSpec: prev.value } : {}),
  };
}

function stableHash(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function autoAgentInCanaryBucket(botId: string, key: string, ratio: number): boolean {
  return stableHash(`${botId}:${key}`) % 100 < Math.round(Math.max(0.05, Math.min(0.9, ratio)) * 100);
}

/** 判断一条任务记录是否真实调用过某个自动专员（tool.input 工具名或 trace subagent 属性双口径） */
export function recordUsedAutoAgent(rec: Record<string, unknown>, subagentName: string): boolean {
  const trace = (rec.result as { trace?: { spans?: Array<{ attributes?: Record<string, unknown>; events?: Array<{ name?: string; body?: unknown }> }> } } | undefined)?.trace;
  for (const sp of trace?.spans ?? []) {
    if (sp.attributes?.subagent === subagentName) return true;
    for (const ev of sp.events ?? []) {
      if (ev.name !== 'tool.input') continue;
      const b = ev.body as { tool?: unknown } | undefined;
      if (b?.tool === subagentName) return true;
    }
  }
  return false;
}

/** Router 静态系统提示里的「自动进化专属子代理」花名册（只放正式 active，灰度靠工具菜单描述+分桶中间件） */
export function autoAgentRosterPrompt(bots: BotDefLike[]): string {
  const lines = bots.flatMap((b) => {
    const m = b.autoAgent;
    if (!m || m.status !== 'active') return [];
    return [`- ${b.name}（${b.role}）→ 子代理工具 ${m.spec.subagentName}（入参 ${m.spec.inputKey}）：${b.brief}${b.skills.length ? `｜擅长：${b.skills.join('、')}` : ''}`];
  });
  if (lines.length === 0) return '';
  return [
    '系统内进化产生的专属子代理（agentia @SubAgent，独立上下文执行，菜单里直接可见）：',
    ...lines,
    '路由建议：任务明确落在上述某专属子代理的职责与擅长领域时，优先调用对应子代理工具完成，而非自己泛泛代答；入参写清完整背景、素材与用户明确提出的格式/字数/行数/禁输出约束。',
  ].join('\n');
}

interface BotDefLike {
  name: string;
  role: string;
  brief: string;
  skills: string[];
  autoAgent?: AutoAgentMeta;
}
