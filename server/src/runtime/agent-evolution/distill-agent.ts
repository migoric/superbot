/**
 * 用 LLM 把一组同领域失败/返工任务簇蒸馏成一份**可直接装配的 agentia SubAgent 规格**（AutoAgentSpec）。
 * - 工具名 subagentName 与入参名 inputKey 由代码确定性生成（合法 snake_case、永不撞内置工具），模型只负责专家人设与 SOP；
 * - toolMenu 限定在纯文本/只读/技能 SOP 白名单枚举内，maxIterations 限制在 3–8；
 * - 结构化提交失败回退一次纯 JSON 文本，最终统一过 validateAutoAgentSpec 安全与边界校验；不合格绝不落库。
 */
import type { JsonSchema } from '@migor/agentia';
import { utilityComplete, utilityCompleteStructured } from '../../settings/utility-model.js';
import { validateAutoAgentSpec, type AutoAgentSpec, type AutoAgentToolMenu } from '../../bots/auto-agent-spec.js';
import { sliceHeadTail } from '../text-slice.js';

export interface AgentDraftParts {
  name: string;
  role: string;
  brief: string;
  skills: string[];
  spec: AutoAgentSpec;
}

export interface AgentDistillInput {
  subagentName: string;
  sharedTerms: string[];
  digests: Array<{ taskText: string; failureReasons: string[]; finalExcerpt: string; status: string }>;
  existingBotSummaries: string[];
}

type StructuredFn = typeof utilityCompleteStructured;
type TextFn = typeof utilityComplete;

const DRAFT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', description: '专家简称（2–10字，如「合同审校」「数据口径核对」）' },
    role: { type: 'string', description: '四字左右角色标签（如「合规审校」「口径分析」）' },
    brief: { type: 'string', description: '一句话职责（≤100字，写清接什么活、不交什么活）' },
    skills: { type: 'array', maxItems: 5, items: { type: 'string' }, description: '3–5 个擅长标签' },
    description: { type: 'string', description: '给主 Router 看的子代理工具描述（30–200字）：什么特征的任务必须派给它' },
    systemPrompt: { type: 'string', description: '该专家独立干活的完整工作规程（250–900字）：编号执行步骤、针对返工根因的硬约束与禁输出项、交付前自检清单；不要写自我介绍寒暄' },
    toolMenu: { type: 'string', enum: ['none', 'skills', 'writer', 'web', 'research'], description: '按完成任务所需的最小工具集选择：纯文本加工选 none 或 skills；基于本地素材选 writer；只需查网页选 web；必须同时查网页与本地只读资料才选 research' },
    maxIterations: { type: 'number', description: '子代理最大工具迭代轮数（3–8 的整数）' },
  },
  required: ['name', 'role', 'brief', 'skills', 'description', 'systemPrompt', 'toolMenu', 'maxIterations'],
  additionalProperties: false,
};

const clean = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').trim().slice(0, max) : '');

export function parseAgentDraftParts(raw: unknown, subagentName: string): { ok: true; value: AgentDraftParts } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: '模型返回的专员草稿不是对象' };
  const r = raw as Record<string, unknown>;
  const name = clean(r.name, 12);
  const brief = clean(r.brief, 160);
  if (!name || !brief) return { ok: false, error: '草稿缺少合法 name 或 brief' };
  const skills = Array.isArray(r.skills) ? r.skills.map((x) => clean(x, 8)).filter(Boolean).slice(0, 5) : [];
  const rawMenu = clean(r.toolMenu, 20) as AutoAgentToolMenu;
  const specCandidate: AutoAgentSpec = {
    subagentName,
    inputKey: 'task',
    description: clean(r.description, 280),
    systemPrompt: typeof r.systemPrompt === 'string' ? r.systemPrompt.trim().slice(0, 7000) : '',
    toolMenu: (['none', 'skills', 'writer', 'web', 'research'] as const).includes(rawMenu) ? rawMenu : 'skills',
    maxIterations: typeof r.maxIterations === 'number' ? Math.round(r.maxIterations) : 5,
  };
  const checked = validateAutoAgentSpec(specCandidate);
  if (!checked.ok) return { ok: false, error: checked.error };
  return { ok: true, value: { name, role: clean(r.role, 8) || '专属专家', brief, skills: skills.length ? skills : [clean(r.role, 8) || '专长'], spec: checked.value } };
}

function extractJsonObject(text: string): unknown {
  const cleaned = text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  try { return JSON.parse(cleaned); } catch { /* 继续用括号截取 */ }
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s >= 0 && e > s) {
    try { return JSON.parse(cleaned.slice(s, e + 1)); } catch { return undefined; }
  }
  return undefined;
}

function buildPrompt(input: AgentDistillInput, formatHint: string): string {
  return [
    '下面这位用户有一类任务反复交给现有专员或主入口处理，却多次失败、验收不过或被点踩返工。请判断根因是否是「缺一位在细分场景有硬约束与专业流程的专属专家」，并设计这样一位新的专属子代理。',
    '硬性要求：',
    '- 必须与下方列出的现有专员职责正交，不要换皮复制「知微/调研」「主笔/写作」「信雅/翻译」或已有自定义助手；',
    '- systemPrompt 必须落到可执行的动作与禁项（例如先核对什么、哪些格式/元话语绝不能输出、什么时候停止检索收口、交付前逐条检查什么），禁止写空话套话；',
    '- 不要硬编码某一次的专有名词、一次性人名或固定数字阈值；把用户原话里的格式纪律提炼为通用规则；',
    '- 只通过规定格式输出，完成后给结构化结果。' + formatHint,
    '',
    `候选子代理工具名（固定，不要改）：${input.subagentName}`,
    `共同主题词：${input.sharedTerms.join('、')}`,
    '现有专员职责清单（避免重复）：',
    ...input.existingBotSummaries.map((s) => `- ${s}`),
    '',
    '反复返工的任务样本摘要（failureReasons 为最高优先级证据；finalExcerpt 首尾保留、中间省略，文末常藏偏差）：',
    JSON.stringify(input.digests.map((d) => ({
      failureReasons: d.failureReasons,
      status: d.status,
      taskText: sliceHeadTail(d.taskText, 1_000, 0.6),
      finalExcerpt: sliceHeadTail(d.finalExcerpt, 1_800, 0.45),
    })), null, 2),
  ].join('\n');
}

export async function distillAgentDraft(
  input: AgentDistillInput,
  opts: { allowMainFallback: boolean },
  deps: { structured?: StructuredFn; text?: TextFn } = {},
): Promise<{ ok: true; draft: AgentDraftParts; costUsd?: number } | { ok: false; error: string; costUsd?: number }> {
  let costUsd = 0;
  const track = (c: number): void => { costUsd += c; };
  const structuredFn: StructuredFn = (prompt, o) => (deps.structured ?? utilityCompleteStructured)(prompt, { ...o, onCost: track });
  const textFn: TextFn = (prompt, o) => (deps.text ?? utilityComplete)(prompt, { ...o, onCost: track });
  const system = '你是资深多智能体架构师与 agentia SubAgent 设计专家，擅长把反复失败的场景设计成有明确边界、硬约束和最小工具集的专属子代理。只通过 submit_result 提交合法结构化结果。';

  const s = await structuredFn(buildPrompt(input, ''), {
    schema: DRAFT_SCHEMA,
    system,
    maxTokens: 2_400,
    timeoutMs: 45_000,
    allowMainFallback: opts.allowMainFallback,
  });
  if (s) {
    const p = parseAgentDraftParts(s, input.subagentName);
    if (p.ok) return { ok: true, draft: p.value, costUsd };
  }

  const raw = await textFn(buildPrompt(input, '\n请只输出一个合法 JSON 对象（不要代码块围栏），字段名与含义同要求。'), {
    system: '只输出合法 JSON 对象，不输出任何额外解释。',
    maxTokens: 2_400,
    timeoutMs: 45_000,
    allowMainFallback: opts.allowMainFallback,
  });
  const parsed = raw ? extractJsonObject(raw) : undefined;
  if (parsed !== undefined) {
    const p = parseAgentDraftParts(parsed, input.subagentName);
    if (p.ok) return { ok: true, draft: p.value, costUsd };
    return { ok: false, error: `模型产出的专员规格未过校验：${p.error}`, costUsd };
  }
  return { ok: false, error: '模型未产出合格的新专员规格（可能未配置模型或输出未通过 schema/安全校验）', costUsd };
}
