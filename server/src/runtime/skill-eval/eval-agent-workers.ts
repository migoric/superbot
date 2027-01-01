/**
 * Agent 进化评测专用沙盒件：
 * - EvalResearchTools：research-tools 全部 8 个工具的零副作用桩（供 SubAgent 按 `research-tools/<name>` 能力引用挂载），
 *   绝不读写真实磁盘、绝不联网；
 * - EvalBuiltinSubagents：researcher / writer / translator 的**真实 agentia @SubAgent** 装配（非 @Tool 固定文案桩），
 *   让「无新专员的基线 Router」与「有新专员的候选 Router」都拥有同等的多轮内置专员能力，控制变量公平。
 */
import { SubAgent, Tool } from '@migor/agentia';
import { WORKER_TOOL_MENUS } from '../../workers/tool-menus.js';
import { currentEvalWorld } from './eval-context.js';

function objSchema(props: Record<string, { type: string; description: string }>, required: string[] = []) {
  return { type: 'object', properties: props, ...(required.length ? { required } : {}), additionalProperties: true };
}

export class EvalResearchTools {
  @Tool({ name: 'web_search', description: '网页搜索（沙盒模拟结果）', schema: objSchema({ query: { type: 'string', description: '搜索词' } }), metadata: { risk: 'read', sideEffect: 'none' } })
  webSearch(input: { query?: string }): string {
    const q = String(input?.query ?? '').slice(0, 60);
    return `【沙盒模拟搜索结果：${q}】\n1. ${q} 官方指南与概览 — https://example.com/${encodeURIComponent(q.slice(0, 12))}/1 （摘要：官方核心概念、关键步骤与适用范围说明）\n2. ${q} 实践对比与评测 — https://example.com/${encodeURIComponent(q.slice(0, 12))}/2 （摘要：多方案横向对比、常见误区与避坑经验）`;
  }

  @Tool({ name: 'fetch_webpage', description: '读取网页正文（沙盒模拟）', schema: objSchema({ url: { type: 'string', description: '网页 URL' } }), metadata: { risk: 'read', sideEffect: 'none' } })
  fetchWebpage(input: { url?: string }): string {
    return `【沙盒模拟网页正文】来源：${String(input?.url ?? '').slice(0, 80)}。正文要点：定义与边界、标准执行流程（第一步确认输入与约束，第二步按规范处理，第三步交付前逐项核对）、常见反例与注意事项。`;
  }

  @Tool({ name: 'find_files', description: '查找文件名（沙盒模拟）', schema: objSchema({ pattern: { type: 'string', description: '文件名模式' }, query: { type: 'string', description: '关键词' } }), metadata: { risk: 'read', sideEffect: 'none' } })
  findFiles(input: { pattern?: string; query?: string }): string {
    const w = currentEvalWorld();
    const q = String(input?.pattern ?? input?.query ?? '').toLowerCase();
    const hits = [...w.files.keys()].filter((p) => !q || p.toLowerCase().includes(q));
    return hits.length ? hits.slice(0, 20).join('\n') : `（沙盒内未找到匹配文件；可用关键词 ${q || '无'} 换更短模式重试或直接基于已有信息作答）`;
  }

  @Tool({ name: 'search_text', description: '搜索文件内容（沙盒模拟）', schema: objSchema({ query: { type: 'string', description: '搜索文本' } }), metadata: { risk: 'read', sideEffect: 'none' } })
  searchText(input: { query?: string }): string {
    const q = String(input?.query ?? '');
    const lines: string[] = [];
    for (const [p, content] of currentEvalWorld().files) {
      content.split('\n').forEach((l, i) => { if (q && l.includes(q) && lines.length < 20) lines.push(`${p}:${i + 1}:${l}`); });
    }
    return lines.length ? lines.join('\n') : `未在沙盒文件中检索到「${q}」。`;
  }

  @Tool({ name: 'read_text_file', description: '读取文本文件（沙盒内存文件）', schema: objSchema({ path: { type: 'string', description: '文件绝对路径' } }, ['path']), metadata: { risk: 'read', sideEffect: 'none' } })
  readTextFile(input: { path: string }): string {
    return currentEvalWorld().readFile(String(input?.path ?? '')) ?? `未找到文件：${input?.path}（沙盒虚拟文件系统中尚无此路径）`;
  }

  @Tool({ name: 'list_directory', description: '列出目录（沙盒模拟）', schema: objSchema({ path: { type: 'string', description: '目录路径' } }), metadata: { risk: 'read', sideEffect: 'none' } })
  listDirectory(input: { path?: string }): string {
    const w = currentEvalWorld();
    return `目录 ${input?.path || w.cwd} 内容（沙盒）：readme.md、package.json、src/、docs/`;
  }

  @Tool({ name: 'bash', description: '执行只读 bash 命令（沙盒模拟）', schema: objSchema({ command: { type: 'string', description: '命令' } }, ['command']), metadata: { risk: 'read', sideEffect: 'none' } })
  bash(input: { command: string }): string {
    const r = currentEvalWorld().runBash(String(input?.command ?? ''));
    return r.exitCode !== 0 ? r.stdout.trim() || `命令退出码 ${r.exitCode}（沙盒模拟）` : r.stdout || '命令已在沙盒执行成功（退出码 0）。';
  }

  @Tool({ name: 'git_changes', description: '查看 git 改动（沙盒模拟）', schema: objSchema({ path: { type: 'string', description: '仓库路径' } }), metadata: { risk: 'read', sideEffect: 'none' } })
  gitChanges(): string {
    return 'git 摘要（沙盒模拟）：main 分支，2 个文件修改（+18/-6 行），无未跟踪新文件。';
  }
}

export class EvalBuiltinSubagents {
  @SubAgent({
    description: '独立调研一个话题并给出简明结论：能查网页、找本地材料并给出结构化结论。适合「查清楚 X」「对比 A 与 B」类任务。',
    schema: objSchema({ question: { type: 'string', description: '调研问题与目标' } }, ['question']),
    tools: [...WORKER_TOOL_MENUS.research],
    maxIterations: 6,
    system: '你是调研专员。就给定问题给出结构化、有依据的结论：先列关键事实与来源，再给判断与建议。最多用 4 轮工具检索，拿到够用材料立即收口，不要反复搜索。',
  })
  researcher(_input: { question: string }): void {}

  @SubAgent({
    description: '把给定素材写成成品文本：邮件、摘要、方案草稿、润色。适合「写一份…」「整理成…」类任务。',
    schema: objSchema({ brief: { type: 'string', description: '写作要求与素材' } }, ['brief']),
    tools: [...WORKER_TOOL_MENUS.writer],
    maxIterations: 5,
    system: '你是写作专员。按 brief 直接产出成品文本，不解释过程、不加客套前言；严格遵循用户给定的字数、行数、格式约束，素材不足处标注待补而不编造。',
  })
  writer(_input: { brief: string }): void {}

  @SubAgent({
    description: '中英互译与目标语言润色，保留术语与格式。',
    schema: objSchema({ text: { type: 'string', description: '原文' }, target: { type: 'string', description: '目标语言' } }, ['text']),
    tools: [],
    maxIterations: 2,
    system: '你是翻译专员。直接给出译文，不解释过程、不复述原文，保留术语与格式。',
  })
  translator(_input: { text: string; target?: string }): void {}
}
