/**
 * 按需技能加载工具（主 Router 与只读子代理共用，均免审批只读）：
 * - list_skills：只返回技能名 + 一句话简介 + id，不返回正文，节省上下文；
 * - load_skill：按 list_skills 返回的 id 加载完整 SKILL.md 步骤与附带资源目录提示。
 */
import { Tool } from '@migor/agentia';
import { RunContext } from '@migor/agentia';
import { activeSkillCatalog } from './skill-catalog.js';
import { taskIdForToken } from '../tasks/live.js';

/** 取真实任务 taskId（runToken 只作运行令牌，若直接记进 usageLog 会导致与反馈账本的 taskId 永远匹配不上） */
function resolveRealTaskId(ctx: RunContext | undefined): string | undefined {
  if (!ctx) return undefined;
  const rt = ctx.get('runToken') as string | undefined;
  if (rt) {
    const bound = taskIdForToken(rt);
    if (bound) return bound;
  }
  return (ctx.get('taskId') as string | undefined) || ctx.runId;
}

export class SkillTools {
  @Tool({
    name: 'list_skills',
    description:
      '按需查看当前可用的技能（Skills）目录：只返回技能名称和一句话用途简介，不返回正文。遇到需要特定工作流程的任务时先调用它（可传 query 关键词过滤），再用 load_skill 加载命中的那一项。本机 ~/.claude/skills 与已批准的专员手艺都在这里。',
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选关键词（如「代码审查」「周报」「发布」），不传列出前 80 个技能摘要' },
      },
      required: [],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async list_skills(input: { query?: string }): Promise<string> {
    const ctx = RunContext.current();
    const ctxTaskId = resolveRealTaskId(ctx);
    // 灰度桶按承接链 contextId 稳定粘滞（同一话题多轮不会一会儿进灰度一会儿出灰度）；无 contextId 兜底用 taskId
    const bucketKey = (ctx?.get('contextId') as string | undefined) || ctxTaskId;
    const items = activeSkillCatalog().listFiltered(input?.query, bucketKey);
    if (items.length === 0) {
      return input?.query
        ? `没有找到匹配「${input.query}」的技能。可以不传 query 再列一次全部技能，或直接按常规方式完成任务。`
        : '当前未安装任何本机技能（~/.claude/skills），也还没有已启用的 SuperBot 手艺；可直接按常规方式完成本次任务，不要反复调用本工具。';
    }
    return [
      `可用技能共 ${items.length} 项（仅列简介，命中后用 load_skill 传对应 id 读取完整步骤）：`,
      ...items.map((it) => `- id: ${it.id} ｜ ${it.name} ｜ ${it.scopeLabel ?? (it.source === 'claude' ? '本机技能' : '专员手艺')}${it.canary ? '（灰度试用）' : ''} ｜ ${it.description}`),
    ].join('\n');
  }

  @Tool({
    name: 'load_skill',
    description:
      '按 id 加载某一项技能的完整执行指南（SKILL.md 全文）与附带参考文件位置。必须先通过 list_skills 或系统提示中的技能清单确认 id 后再调用，不要一次加载多个无关技能。',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '技能 id（list_skills 返回的 id，形如 claude:xxx 或 superbot:sk_xxx）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async load_skill(input: { id: string }): Promise<string> {
    const id = String(input?.id ?? '').trim();
    if (!id) throw new Error('id 不能为空，请先调用 list_skills 获取技能 id');
    const ctx = RunContext.current();
    const ctxTaskId = resolveRealTaskId(ctx);
    const bucketKey = (ctx?.get('contextId') as string | undefined) || ctxTaskId;
    const found = activeSkillCatalog().readSkill(id, { taskId: ctxTaskId, bucketKey });
    if (!found) throw new Error(`找不到技能 ${id}（可能已被暂停、归档或删除），请重新调用 list_skills 查看最新清单`);
    if (found.canaryMiss) return `技能「${found.item.name}」正在小范围灰度试用，本任务未分进灰度桶。请按常规方式完成本次任务即可（无需重试加载）。`;
    // 共享到父 run 黑板：后续 @SubAgent 派出的子代理看不到主 Router 上下文，通过黑板把已加载技能要点带给子代理
    try {
      if (ctx) {
        const prev = (ctx.get('loadedSkills') as Array<{ id: string; name: string; content: string }> | undefined) ?? [];
        const nextList = [...prev.filter((x) => x.id !== id), { id, name: found.item.name, content: found.content.slice(0, 6_000) }].slice(-3);
        ctx.set('loadedSkills', nextList);
      }
    } catch { /* 黑板共享失败不影响主代理读取 */ }
    return `技能：${found.item.name}（${found.item.source === 'claude' ? '本机技能' : 'SuperBot 专员手艺'}）\n\n${found.content}`;
  }
}
