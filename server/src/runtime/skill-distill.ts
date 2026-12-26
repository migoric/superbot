/**
 * 从成功任务轨迹提炼「专员手艺（SKILL.md）候选提案」：
 * - 用户手动点击触发（allowMainFallback=true，可借用主模型），或配置了 Utility Model 后自动走轻量模型；
 * - LLM 输出结构化 JSON（name/description/triggers/bodyMarkdown），组装合规 frontmatter 的 SKILL.md；
 * - LLM 不可用/解析失败 → 用确定性模板从真实任务摘要生成提案（标 distilledBy='template'，界面如实标注「模板整理，建议人审编辑后再启用」）；
 * - 入库一律 draft 状态（不自动上线），由人在「专员手艺库」审阅 diff/全文后一键启用。
 */
import { utilityComplete } from '../settings/utility-model.js';
import { findBot } from '../bots/bots.js';
import { skillStore, composeSkillMd, type EvolvingSkill } from './skill-store.js';
import type { SkillStore } from './skill-store.js';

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
  /** 人类反馈信号（用于排除被点踩的任务、优先选被点赞的任务） */
  feedback?: Array<{ taskId: string; signal: string }>;
}

export async function distillSkillProposal(
  input: DistillInput,
  store?: SkillStore,
): Promise<{ skill: EvolvingSkill; content: string; distilledBy: 'llm' | 'template'; sourceTaskIds: string[] } | { error: string }> {
  const st = store ?? skillStore();
  const explicitIds = input.skillIds?.length ? new Set(input.skillIds) : null;
  // 人类反馈信誉过滤：最后一次人工反馈是点踩的任务绝不当正面教材；未显式挑任务且存在点赞样本时优先用点赞任务
  const lastHumanByTask = new Map<string, string>();
  for (const e of input.feedback ?? []) {
    if (e.signal === 'task_praised' || e.signal === 'task_criticized') lastHumanByTask.set(e.taskId, e.signal);
  }
  const praisedIds = new Set([...lastHumanByTask.entries()].filter(([, sig]) => sig === 'task_praised').map(([tid]) => tid));
  const notDownvoted = input.records
    .filter((r) => r.status === 'succeeded')
    .filter((r) => lastHumanByTask.get(String(r.taskId ?? '')) !== 'task_criticized')
    .filter((r) => {
      if (explicitIds) return explicitIds.has(String(r.taskId ?? ''));
      if (input.chainId) return bbOf(r).contextId === input.chainId;
      return true;
    });
  const sourcePool = !explicitIds && !input.chainId && praisedIds.size > 0 ? notDownvoted.filter((r) => praisedIds.has(String(r.taskId ?? ''))) : notDownvoted;
  const candidates = sourcePool
    .map((r) => ({ r, bb: bbOf(r), ft: String((r.result as { finalText?: unknown } | undefined)?.finalText ?? '').trim() }))
    .filter(({ bb, ft }) => ft.length >= 30 && (!input.botId || bb.botId === input.botId || (bb.routeDecision as { botId?: string } | undefined)?.botId === input.botId))
    .sort((a, b) => Number(b.r.createdAt ?? 0) - Number(a.r.createdAt ?? 0))
    .slice(0, 5);

  if (candidates.length === 0) {
    return { error: explicitIds ? '所选任务中没有被点踩且成功交付的样本可供提炼' : '找不到可用于提炼的成功交付记录（被点踩的任务已自动排除；请先交付并点赞几单好任务，或在详情页手动点提炼）' };
  }

  const sourceTaskIds = candidates.map((c) => String(c.r.taskId ?? '')).filter(Boolean);
  const effectiveBotId = input.botId ?? (candidates[0]!.bb.botId as string | undefined) ?? '';
  const botName = effectiveBotId ? findBot(effectiveBotId)?.name ?? effectiveBotId : '通用';
  const digests = candidates.map(({ r, bb, ft }, i) => ({
    taskText: String(bb.taskText ?? '').slice(0, 600),
    finalText: ft.slice(0, 1_800),
    tools: toolSequenceOf(r),
    source: String(bb.taskSource ?? ''),
  }));

  const prompt = [
    '下面是一位用户最近几单「成功交付」的真实任务轨迹摘要。请把它提炼成一份可跨任务复用的「专员手艺」技能文档（SKILL.md 正文），目标是让同类任务下次做得更稳、更省 token、更少踩坑。',
    '要求：',
    '- 提炼共性流程与判断标准，不要把某一次的专有名词、一次性链接当成必须步骤（典型示例可举 1 个简短例子）；',
    '- 若素材中包含重复检索/工具顺序，请把「更优的固定工具顺序、何时停手收口」写清楚；',
    '- bodyMarkdown 用简体中文（若用户原话为英文则对应英文），控制在 350–700 字，结构为：`## 适用场景`、`## 标准执行步骤`（编号列表）、`## 避坑与收口纪律`（要点）、`## 交付自检`（3 条以内）；',
    '- triggers 给 3–6 个用户派活时常用的触发关键词（中文短语）；',
    '只输出 JSON：{"name":"简短技能名","description":"一句话说明何时用（≤50字）","triggers":["..."],"bodyMarkdown":"..."}',
    input.instruction ? `用户补充的提炼要求：${input.instruction}` : '',
    '',
    JSON.stringify(digests, null, 2),
  ].join('\n');

  const raw = await utilityComplete(prompt, {
    system: '你是 Agent 技能工程专家，只输出合法 JSON，不输出 markdown 代码围栏。',
    maxTokens: 1_800,
    timeoutMs: 35_000,
    allowMainFallback: true,
  });

  let name = input.nameHint?.trim() || `${botName}标准手艺·${new Date().toISOString().slice(5, 10)}`;
  let description = `从 ${candidates.length} 次成功交付提炼的${botName}工作方法`;
  let triggers = digests[0]!.taskText ? digests[0]!.taskText.split(/[\s，。,、的]+/).filter((w: string) => w.length >= 2 && w.length <= 6).slice(0, 4) : ['工作总结', '调研'];
  let body = '';
  let distilledBy: 'llm' | 'template' = 'llm';

  if (raw) {
    try {
      const cleaned = raw.replace(/```(?:json)?/gi, '').trim();
      const s = cleaned.indexOf('{');
      const e = cleaned.lastIndexOf('}');
      const parsed = JSON.parse(cleaned.slice(s, e + 1)) as Record<string, unknown>;
      if (typeof parsed.name === 'string' && parsed.name.trim()) name = input.nameHint?.trim() || parsed.name.trim().slice(0, 40);
      if (typeof parsed.description === 'string' && parsed.description.trim()) description = parsed.description.trim().slice(0, 120);
      if (Array.isArray(parsed.triggers)) triggers = parsed.triggers.filter((t): t is string => typeof t === 'string').slice(0, 6);
      if (typeof parsed.bodyMarkdown === 'string' && parsed.bodyMarkdown.trim().length >= 40) body = parsed.bodyMarkdown.trim();
    } catch {
      body = '';
    }
  }

  if (!body) {
    distilledBy = 'template';
    name = input.nameHint?.trim() || `${botName}经验流程（待编辑）`;
    body = [
      '## 适用场景',
      `适用于与以下成功任务类似的「${botName}」工作（由历史交付模板整理，建议审阅修改后启用）：`,
      ...digests.slice(0, 3).map((d, i) => `- 参考案例 ${i + 1}：${d.taskText.slice(0, 120)}`),
      '',
      '## 参考执行步骤',
      '1. 先确认任务目标与验收标准；需要真实材料时优先精准检索，避免无目标批量抓取。',
      ...digests[0]!.tools.length > 0
        ? [`2. 参考上次验证有效的工具链顺序：${digests[0]!.tools.join(' → ')}（仅按需取用，不必机械全跑）。`]
        : ['2. 直接基于已知信息组织结论，不重复检索上下文已有材料。'],
      '3. 对照成功样例的结构与颗粒度交付成品。',
      '',
      '## 避坑与收口纪律',
      '- 同一种检索不超过 2 次；拿到能支撑结论的材料立即收口写交付。',
      '- 若遇到来源失败/冷却提示，换替代来源或如实注明「未核实」，不反复重试。',
      '',
      '## 追溯线索（仅作案例索引，不要把一次性结论当规则）',
      ...digests.slice(0, 3).map((d, i) => `- 样本 ${i + 1} 原始要求：${d.taskText.slice(0, 100)}`),
    ].join('\n');
  }

  const fullMd = composeSkillMd(name, description, body);
  const skill = st.saveProposal({
    ...(input.existingSkillId ? { skillId: input.existingSkillId } : {}),
    name,
    description,
    content: fullMd,
    ...(effectiveBotId ? { ownerBots: [effectiveBotId] } : {}),
    triggers,
    sourceTaskIds,
    note: input.instruction || (distilledBy === 'llm' ? `从 ${sourceTaskIds.length} 次成功交付 LLM 蒸馏` : '模板整理（未调用 LLM）'),
    distilledBy,
  });
  return { skill, content: fullMd, distilledBy, sourceTaskIds };
}
