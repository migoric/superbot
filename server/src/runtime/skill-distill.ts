/**
 * 从成功任务轨迹提炼「专员手艺（SKILL.md）候选提案」：
 * - 用户手动点击触发（allowMainFallback=true，可借用主模型），或配置了 Utility Model 后自动走轻量模型；
 * - 首选 resultSchema 结构化提交（utilityCompleteStructured）拿 name/description/triggers/bodyMarkdown，
 *   失败再退回一次「纯 Markdown 文本」调用（不再让模型把长 Markdown 塞进 JSON 字符串转义）；
 * - 两者都失败或正文 <80 字：直接返回明确 error，**不再静默写入把一次性任务标题拼进正文的模板占位草稿**；
 * - 入库一律 draft 状态（不自动上线），由人在「专员手艺库」审阅 diff/全文并通过安全门控后一键启用。
 */
import type { JsonSchema } from '@migor/agentia';
import { utilityComplete, utilityCompleteStructured } from '../settings/utility-model.js';
import { findBot } from '../bots/bots.js';
import { skillStore, composeSkillMd, type EvolvingSkill } from './skill-store.js';
import type { SkillStore } from './skill-store.js';
import { isInfrastructureFailureRecord } from './skill-eval/failure-filter.js';
import { sliceHeadTail } from './text-slice.js';

export interface SkillDraftParts {
  name: string;
  description: string;
  triggers: string[];
  body: string;
}

export interface SkillDistillDeps {
  structured: typeof utilityCompleteStructured;
  text: typeof utilityComplete;
}

const defaultDeps: SkillDistillDeps = { structured: utilityCompleteStructured, text: utilityComplete };

const SKILL_DRAFT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', description: '简短技能名（≤20字）' },
    description: { type: 'string', description: '一句话说明何时使用（≤50字）' },
    triggers: { type: 'array', maxItems: 6, items: { type: 'string' } },
    bodyMarkdown: { type: 'string', description: '技能正文 Markdown（200–600字）' },
  },
  required: ['name', 'description', 'bodyMarkdown'],
  additionalProperties: false,
};

function cleanInline(s: string, maxLen: number): string {
  return s.replace(/[\r\n]+/g, ' ').replace(/---+/g, '-').replace(/^["'`#*\s]+|["'`\s]+$/g, '').trim().slice(0, maxLen);
}

/** 解析纯 Markdown 技能草稿：优先识别「# 标题」与「适用：…」行，其余为正文；无标题的纯正文也接受，但正文必须 ≥80 字 */
export function parseMarkdownSkillDraft(raw: string, fallbackName: string, fallbackDescription: string): SkillDraftParts | null {
  const cleaned = raw.replace(/^\s*```(?:markdown|md)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  if (!cleaned) return null;
  const lines = cleaned.split('\n');
  let title = '';
  let apply = '';
  const bodyLines: string[] = [];
  let titleTaken = false;
  let applyTaken = false;
  for (const line of lines) {
    const t = line.trim();
    if (!titleTaken && (t.startsWith('# ') || /^名称\s*[:：]/.test(t))) {
      title = t.startsWith('# ') ? cleanInline(t.slice(2), 40) : cleanInline(t.replace(/^名称\s*[:：]\s*/, ''), 40);
      titleTaken = true;
      continue;
    }
    if (!applyTaken && (/^适用\s*[:：]/.test(t) || /^description\s*[:：]/i.test(t))) {
      apply = cleanInline(t.replace(/^(?:适用|description)\s*[:：]\s*/i, ''), 120);
      applyTaken = true;
      continue;
    }
    bodyLines.push(line);
  }
  const body = bodyLines.join('\n').trim();
  if (body.length < 80) return null;
  const name = title || cleanInline(fallbackName, 40) || '标准手艺';
  const description = apply || cleanInline(fallbackDescription, 120) || `${name}的执行步骤与自检纪律`;
  return { name, description, triggers: [], body };
}

function bbOf(r: Record<string, unknown>): Record<string, unknown> {
  return (r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
}

function toolSequenceOf(r: Record<string, unknown>): string[] {
  const out: string[] = [];
  const trace = (r.result as { trace?: { spans?: Array<{ events?: Array<{ name?: string; body?: unknown }> }> } } | undefined)?.trace;
  for (const sp of trace?.spans ?? []) {
    for (const ev of sp.events ?? []) {
      if (ev.name !== 'tool.input') continue;
      const t = String((ev.body as { tool?: unknown })?.tool ?? '');
      if (t && (out.length === 0 || out[out.length - 1] !== t)) out.push(t);
    }
  }
  return out.slice(0, 20);
}

export interface DistillInput {
  records: Array<Record<string, unknown>>;
  skillIds?: string[];
  chainId?: string;
  botId?: string;
  existingSkillId?: string;
  nameHint?: string;
  instruction?: string;
  /** 来源模式：failure 时从失败/被点踩/验收未过任务提炼避坑红线手艺（缺省 success） */
  sourceMode?: 'success' | 'failure';
  /** failure 模式下各任务的具体失败/点踩原因（taskId → 原因摘要列表） */
  failureReasons?: Record<string, string[]>;
  /** 人类反馈信号（用于排除被点踩的任务、优先选被点赞的任务） */
  feedback?: Array<{ taskId: string; signal: string }>;
}

export async function distillSkillProposal(
  input: DistillInput,
  store?: SkillStore,
  deps: SkillDistillDeps = defaultDeps,
): Promise<{ skill: EvolvingSkill; content: string; distilledBy: 'llm'; sourceTaskIds: string[] } | { error: string }> {
  const st = store ?? skillStore();
  const explicitIds = input.skillIds?.length ? new Set(input.skillIds) : null;
  // 人类反馈信誉过滤：最后一次人工反馈是点踩的任务绝不当正面教材；未显式挑任务且存在点赞样本时优先用点赞任务
  const lastHumanByTask = new Map<string, string>();
  for (const e of input.feedback ?? []) {
    if (e.signal === 'task_praised' || e.signal === 'task_criticized') lastHumanByTask.set(e.taskId, e.signal);
  }
  const praisedIds = new Set([...lastHumanByTask.entries()].filter(([, sig]) => sig === 'task_praised').map(([tid]) => tid));
  const failureMode = input.sourceMode === 'failure';
  const notDownvoted = input.records
    .filter((r) => (failureMode ? (r.status !== 'cancelled' && !isInfrastructureFailureRecord(r)) : r.status === 'succeeded'))
    .filter((r) => failureMode || lastHumanByTask.get(String(r.taskId ?? '')) !== 'task_criticized')
    .filter((r) => {
      if (explicitIds) return explicitIds.has(String(r.taskId ?? ''));
      if (failureMode) return r.status === 'failed' || lastHumanByTask.get(String(r.taskId ?? '')) === 'task_criticized';
      if (input.chainId) return bbOf(r).contextId === input.chainId;
      return true;
    });
  const sourcePool = !failureMode && !explicitIds && !input.chainId && praisedIds.size > 0 ? notDownvoted.filter((r) => praisedIds.has(String(r.taskId ?? ''))) : notDownvoted;
  const candidates = sourcePool
    .map((r) => {
      const res = r.result as { finalText?: unknown; error?: { message?: unknown } } | undefined;
      return { r, bb: bbOf(r), ft: String(res?.finalText ?? '').trim(), errText: String(res?.error?.message ?? '').slice(0, 300) };
    })
    .filter(({ bb, ft }) => (failureMode ? String(bb.taskText ?? '').length >= 8 : ft.length >= 30) && (!input.botId || bb.botId === input.botId || (bb.routeDecision as { botId?: string } | undefined)?.botId === input.botId))
    .sort((a, b) => Number(b.r.createdAt ?? 0) - Number(a.r.createdAt ?? 0))
    .slice(0, 5);

  if (candidates.length === 0) {
    return { error: failureMode ? '所选失败/返工样本中找不到带明确任务文本的记录' : explicitIds ? '所选任务中没有被点踩且成功交付的样本可供提炼' : '找不到可用于提炼的成功交付记录（被点踩的任务已自动排除；请先交付并点赞几单好任务，或在详情页手动点提炼）' };
  }

  const sourceTaskIds = candidates.map((c) => String(c.r.taskId ?? '')).filter(Boolean);
  const effectiveBotId = input.botId ?? (candidates[0]!.bb.botId as string | undefined) ?? '';
  const botName = effectiveBotId ? findBot(effectiveBotId)?.name ?? effectiveBotId : '通用';
  const digests = candidates.map(({ r, bb, ft, errText }) => ({
    // failureReasons 与 outcome 放 JSON 最前突出因果证据；正文保留首尾（文末常藏超行/多余解释）
    ...(failureMode
      ? {
          outcome: String(r.status ?? ''),
          failureReasons: (input.failureReasons?.[String(r.taskId ?? '')] ?? []).slice(0, 5),
          error: errText,
          finalExcerpt: sliceHeadTail(ft, 1_600, 0.45),
          taskText: sliceHeadTail(String(bb.taskText ?? ''), 1_000, 0.6),
        }
      : { taskText: sliceHeadTail(String(bb.taskText ?? ''), 800, 0.65), finalText: sliceHeadTail(ft, 1_800, 0.6) }),
    tools: toolSequenceOf(r),
    source: String(bb.taskSource ?? ''),
  }));

  const fallbackName = input.nameHint?.trim() || `${botName}标准手艺·${new Date().toISOString().slice(5, 10)}`;
  const fallbackDesc = `从 ${candidates.length} 次成功交付提炼的${botName}工作方法`;
  const fallbackTriggers = digests[0]!.taskText ? digests[0]!.taskText.split(/[\s，。,、的]+/).filter((w) => w.length >= 2 && w.length <= 6).slice(0, 4) : ['工作总结', '调研'];

  const commonReqs = failureMode
    ? [
        '这些任务都曾失败、验收不过或被用户点踩返工：先归纳导致返工的共性根因（格式走样、约束漏执行、加多余解释、漏核对、工具误用或收口越界），再把根因转成下次必须遵守的硬约束；',
        '- 不要把某一次的专有名词、一次性链接、具体人名或一次性错误数字当成每次必执行参数；把「failureReasons / 验收疑点」翻译成通用的前置检查与禁输出规则；',
        '- 失败样本的 finalExcerpt 采用首尾双向保留（中间以「中段省略」标记隔开）：文末常藏着超行、多余解释或漏收尾等问题，必须结合 failureReasons 对照首尾两段定位根因；',
        '- 正文用简体中文，控制在 350–700 字，包含适用场景、编号硬约束步骤、绝对不能做的事（红线禁项）与 3–5 条交付前必过自检清单。',
      ]
    : [
        '提炼共性流程与判断标准，不要把某一次的专有名词、一次性链接、具体人名或一次性参数当成每次必执行的步骤（典型示例可举 1 个抽象短例）；',
        '- 若素材中包含重复检索/工具顺序，请把「更优的固定工具顺序、何时停手收口」写清楚；',
        '- 正文用简体中文（若用户原话为英文则对应英文），控制在 350–700 字，包含适用场景、编号标准执行步骤、避坑与收口纪律、3 条以内交付自检。',
      ];
  const sceneLabel = failureMode ? '失败返工' : '成功交付';
  const failExtraReq = failureMode ? '- triggers 给 3–6 个用户派这类活时常用的触发关键词（与返工场景一致，方便模型在同类任务提前加载避坑手艺）；' : '- triggers 给 3–6 个用户派活时常用的触发关键词（中文短语）；';

  // 调用方显式指定的技能名优先于模型命名（结构化与 Markdown 兜底两路一致）
  const requestedName = input.nameHint ? cleanInline(input.nameHint, 40) : '';
  const nameReqLine = requestedName ? `- 技能名称必须使用：「${requestedName}」（不要自行改名）；` : '';

  // 第一路：resultSchema 结构化提交（带 schema 强校验，不再有裸 JSON.parse 脆弱点）
  const structured = await deps.structured<{ name?: string; description?: string; triggers?: unknown; bodyMarkdown?: string }>(
    [
      `把下面这位用户最近几单「${sceneLabel}」的真实任务轨迹摘要，提炼成一份可跨任务复用的「${failureMode ? '避坑红线' : '专员手艺'}」技能文档（SKILL.md 正文），目标是让同类任务下次做得更稳、更省 token、更少踩坑。`,
      '- ' + commonReqs.join('\n- '),
      `${failExtraReq}完成后通过 submit_result 提交结构化结果。`,
      nameReqLine,
      input.instruction ? `用户补充的提炼要求：${input.instruction}` : '',
      '',
      JSON.stringify(digests, null, 2),
    ].filter(Boolean).join('\n'),
    {
      schema: SKILL_DRAFT_SCHEMA,
      system: '你是 Agent 技能工程专家，只通过 submit_result 提交合法结构化结果，不输出多余解释。',
      maxTokens: 1_800,
      timeoutMs: 35_000,
      allowMainFallback: true,
    },
  );

  let draft: SkillDraftParts | null = null;
  if (structured && typeof structured.bodyMarkdown === 'string' && structured.bodyMarkdown.trim().length >= 80) {
    draft = {
      name: requestedName || cleanInline(String(structured.name ?? ''), 40) || fallbackName,
      description: cleanInline(String(structured.description ?? ''), 120) || fallbackDesc,
      triggers: Array.isArray(structured.triggers) ? structured.triggers.filter((t): t is string => typeof t === 'string').map((t) => cleanInline(t, 20)).filter(Boolean).slice(0, 6) : fallbackTriggers,
      body: structured.bodyMarkdown.trim(),
    };
  }

  // 第二路：纯 Markdown 文本输出（不套 JSON，杜绝长正文引号转义失败）
  if (!draft) {
    const mdRaw = await deps.text(
      [
        `把下面这位用户最近几单「${sceneLabel}」的真实任务轨迹摘要，提炼成一份可跨任务复用的「${failureMode ? '避坑红线' : '专员手艺'}」SOP。`,
        '要求：',
        '- ' + commonReqs.join('\n- '),
        '- 严格按以下纯 Markdown 格式输出（不要用代码块包裹，不要输出 JSON）：',
        requestedName ? `# ${requestedName}` : '# 技能名（≤20字）',
        '适用：一句话说明什么任务该用它',
        '正文（编号步骤 + 避坑纪律 + 交付自检）',
        nameReqLine,
        input.instruction ? `用户补充的提炼要求：${input.instruction}` : '',
        '',
        JSON.stringify(digests, null, 2),
      ].filter(Boolean).join('\n'),
      {
        system: '你是 Agent 技能工程专家，直接输出规定的纯 Markdown 正文。',
        maxTokens: 1_800,
        timeoutMs: 35_000,
        allowMainFallback: true,
      },
    );
    if (mdRaw) {
      const parsed = parseMarkdownSkillDraft(mdRaw, fallbackName, fallbackDesc);
      if (parsed) draft = { ...parsed, name: requestedName || parsed.name, triggers: fallbackTriggers };
    }
  }

  if (!draft || draft.body.length < 80) {
    return {
      error: `模型暂未产出合格的「${botName}手艺」正文（可能未配置轻量模型、模型超时或正文过短；已停止生成含一次性任务标题的模板占位草稿）。请确认模型可用后重试，或在「提炼要求」中补充具体步骤要点。`,
    };
  }

  const fullMd = composeSkillMd(draft.name, draft.description, draft.body);
  const skill = st.saveProposal({
    ...(input.existingSkillId ? { skillId: input.existingSkillId } : {}),
    name: draft.name,
    description: draft.description,
    content: fullMd,
    ...(effectiveBotId ? { ownerBots: [effectiveBotId] } : {}),
    triggers: draft.triggers.length > 0 ? draft.triggers : fallbackTriggers,
    sourceTaskIds,
    note: input.instruction || (failureMode ? `从 ${sourceTaskIds.length} 次失败/返工任务 LLM 提炼避坑红线` : `从 ${sourceTaskIds.length} 次成功交付 LLM 蒸馏`),
    distilledBy: 'llm',
    sourceKind: failureMode ? 'failure' : 'success',
  });
  return { skill, content: fullMd, distilledBy: 'llm', sourceTaskIds };
}
