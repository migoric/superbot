/**
 * 纯文本 Worker —— Router 分派给它们，各自独立上下文。
 *
 * 重要发现（记入架构）：带 @Tool 审批闸的本地操作**不能**放在 @SubAgent 内部。
 * agentia 的 subagent.js:132-139 会把子 agent 的 suspended 转成 is_error
 * 的 tool_result 回主 agent，不向上传播 —— 于是 HITL 挂起被吞掉，
 * 顶层 run 直接走到 end_turn，手机端永远收不到审批请求。
 *
 * 因此：
 * - 纯文本 Worker（researcher / writer / translator / delegate）用 @SubAgent —— 隔离、无审批挂起。
 * - 需要真实材料时给它们接 research-tools（只读、无审批、工具内强护栏），
 *   让调研、汇总工作区改动、读素材写稿不再凭空编。
 * - 本地操作（带审批）与 code_agent 作为 Router 顶层工具挂载，挂起能到 run 层。
 */
import { SubAgent, RunContext } from '@migor/agentia';
import { findBot, type BotEffort } from '../bots/bots.js';
import { rulesOf } from '../bots/rules.js';
import { runtime, formatMemoryInjectionLine } from '../runtime/index.js';
import { sourceStats } from '../tools/source-stats.js';


/** 把主代理已 load_skill 加载的技能正文摘要注入子代理 system，避免「Router 学过技能、干活的子代理没学过」 */
function workerLoadedSkillLines(): string[] {
  try {
    const loaded = RunContext.current()?.get('loadedSkills') as Array<{ id: string; name: string; content: string }> | undefined;
    if (!Array.isArray(loaded) || loaded.length === 0) return [];
    const lines: string[] = ['主代理已为本任务加载以下技能指南，请在与你分工相关的部分严格遵循其步骤与避坑纪律：'];
    let budget = 7_000;
    for (const s of loaded.slice(-3)) {
      const body = s.content.slice(0, Math.min(3_000, Math.max(0, budget)));
      if (!body) break;
      lines.push(`【技能：${s.name}】\n${body}`);
      budget -= body.length;
    }
    return lines.length > 1 ? lines : [];
  } catch {
    return [];
  }
}

/**
 * 非「规矩」类长期偏好直达执行专员：Router 转述可能丢细节，专员在自己的隔离 system 里按入参关键词召回一次。
 * 与 rules.ts 的长期规矩分开（规矩已由 rulesLines 注入），只注入真正命中关键词的事实/偏好。
 */
function workerMemoryLines(input: Record<string, unknown>, botId?: string): string[] {
  try {
    const query = Object.values(input)
      .filter((v): v is string => typeof v === 'string')
      .join('\n');
    if (!query.trim()) return workerLoadedSkillLines();
    // 子代理与父 run 共用 RunContext 黑板，取出 spaceId 与项目目录让 workspace / project scope 记忆正常召回
    const rc = RunContext.current();
    const spaceId = (rc?.get('spaceId') as string | undefined) ?? undefined;
    const codeOpts = rc?.get('codeOpts') as { cwd?: string } | undefined;
    const projectId = codeOpts?.cwd || undefined;
    const recalled = runtime().memory.recallPath(query, {
      maxEntries: 3,
      maxChars: 360,
      scope: {
        ...(botId ? { botId, allowBotIds: [botId] } : {}),
        ...(spaceId ? { spaceId } : {}),
        ...(projectId ? { projectId } : {}),
      },
    });
    const usable = recalled.injected.filter((e) => !e.key.startsWith('rule:'));
    if (usable.length === 0) return workerLoadedSkillLines();
    return [
      '用户长期偏好与相关事实（个人偏好与本次任务冲突时以本次明确要求为准；标注为「用户此前观点/主张」的仅供参考）：',
      ...usable.map((e) => formatMemoryInjectionLine(e)),
      ...workerLoadedSkillLines(),
    ];
  } catch {
    return [];
  }
}

const EFFORT_GUIDE: Record<BotEffort, string> = {
  low: '本次推理强度为「低」：直接给核心结论，不做扩展推演，正文控制在 200 字以内。',
  medium: '本次推理强度为「中」：标准分析与交付，正文控制在 450 字以内。',
  high: '本次推理强度为「高」：充分梳理关键事实、权衡与边界条件再给结论，正文可到 800 字。',
  xhigh: '本次推理强度为「极高」：深度推演多视角假设、反例与风险，分步论证后再落结论，正文可到 1600 字。',
};

function effortLine(effort?: BotEffort): string {
  return EFFORT_GUIDE[effort ?? 'medium'];
}

function rulesLines(botId: string): string[] {
  const rules = rulesOf(botId);
  if (rules.length === 0) return [];
  return ['长期规矩（用户明确要求以后都照做，必须遵守）：', ...rules.map((r) => `- ${r.text}`)];
}

function delegateSystem(task: Record<string, unknown>): string {
  const botId = typeof task.botId === 'string' ? task.botId : '';
  const bot = findBot(botId);
  if (!bot || bot.kind !== 'text') {
    return `找不到名为「${botId}」的纯文本专员（可能不存在，或者它是本机操作工具组）。直接说明找不到该助手，请主 agent 核对 system 里的助手名单。`;
  }
  const lines = [
    `你是${bot.name}（${bot.role}），这个工作台里的专员助手。`,
    `职责：${bot.brief}`,
    ...(bot.skills?.length ? [`擅长：${bot.skills.join('、')}`] : []),
    '你在独立上下文里执行交来的活：直接产出成品文本交回主 agent，不解释你的过程，也不要转述任务。',
    '你可以使用只读工具（find_files 按文件名找文件 / search_text 搜文件内容 / bash 只读沙箱执行 find、grep 等 shell 组合命令 / read_text_file 带 offset 分页读文件 / list_directory 看目录 / git_changes 看 git 改动 / fetch_webpage 抓网页）读取真实材料；需要真实数据时先调用工具，绝不编造。找不到准确路径时优先用 find_files 或 bash find/mdfind，不要靠猜目录一层层 list_directory。工具总调用控制在 12 次以内，拿够材料立即交付成品。',
    '中文默认简洁书面语；信息不足时明确说缺什么，不要编造事实。',
    effortLine(bot.effort),
  ];
  lines.push(...rulesLines(bot.id));
  lines.push(...workerMemoryLines(task, bot.id));
  lines.push('（运行提示：全部中间过程不外传；你的最终回复将作为报告原样交回主 agent。）');
  return lines.join('\n');
}

function builtinSystem(botId: string, base: string[], withTools: boolean, extra?: string[], taskInput?: Record<string, unknown>): string {
  const bot = findBot(botId);
  const lines = [...base];
  if (bot) {
    lines.push(`你的职责定位：${bot.brief}`);
    if (bot.skills.length) lines.push(`擅长方向：${bot.skills.join('、')}`);
  }
  if (extra?.length) lines.push(...extra);
  if (withTools) {
    lines.push(
      '可用只读工具：web_search（关键词网页搜索，返回标题/链接/摘要候选，查网页资料首选）、fetch_webpage（精读已知网页正文，RSS 自动整理为条目）、find_files（按文件名子串/glob 全盘或指定目录找文件位置，首选）、search_text（搜文件内容，支持 ignore_case/include/regex，返回绝对路径:行号）、bash（只读沙箱 bash，可自由组合 find/grep/mdfind/ls/git log 等命令，禁写文件禁联网）、read_text_file（读文本，支持 offset/limit 行号分页）、list_directory（看单层目录，含隐藏项）、git_changes（git 近期提交与未提交改动）。',
      '找文件/找代码位置/搜某句话在哪个文件里：优先一次 find_files 或 search_text（或 bash 的 find/grep 组合）直接搜，不要靠猜目录反复 list_directory；拿到绝对路径后再用 read_text_file 按行读取。',
      '凡是涉及真实网页、用户给的本地路径、或「工作区/git 改动汇总」，必须先调对应工具拿到真实材料再作答；纯概念推理题可以不调用。工具报错或提示「结果未列全」时如实报告范围与未搜全的事实，不要假装搜遍了全盘。按需加载技能：涉及特定领域流程时可先 list_skills 查简介再 load_skill 读步骤（只读免审批）。',
    );
  }
  lines.push(effortLine(bot?.effort));
  lines.push(...rulesLines(botId));
  if (taskInput) lines.push(...workerMemoryLines(taskInput, botId));
  return lines.join('\n');
}

export class Workers {
  @SubAgent({
    description:
      '独立调研一个话题并给出简明结论：能按文件名找本机文件（find_files）、全文搜内容（search_text）、跑只读 bash 组合命令、读本地文件、查 git 真实改动与公开网页。适合「帮我找 xxx 文件在哪」「搜一下哪段话在哪个文件里」「查清楚 X 是怎么回事」「把昨天的工作区改动汇总成几句话」这类任务。',
    schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '要调研的问题、材料或汇总目标（涉及本地仓库/文件时带上绝对路径）' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    tools: ['research-tools', 'skill-tools'],
    maxIterations: 10,
    system: (input) =>
      builtinSystem(
        'research',
        [
          '你是调研专员。就给定问题给出结构化、可执行的结论。',
          '先列关键事实（注明来自网页、文件或 git 记录等真实来源），再给判断，最后给建议。不要复述问题。',
          '网页调研工作法：先用 web_search 搜 1–2 个核心词组合（如「OpenAI 新模型」「AI 融资」，国际新闻用英文词时效更好；不要一次输入 4–5 个词，也不要一次并发抓十几个 RSS/搜索页 URL）；需要原文细节时只从候选里挑 2–4 篇最相关的用 fetch_webpage 精读。摘要已足够支撑结论的条目可直接引用并注明「来源摘要」。',
          '止损纪律（硬约束，违反会被框架判失败并丢弃全部检索成果）：你的迭代硬上限只有 10 轮，必须在第 7 轮工具调用之前停止一切工具并输出最终报告正文；新闻/热点汇总默认 2 次 web_search（中英文核心词各一次）+ 最多 2 篇 fetch_webpage 精读就够，搜索候选摘要已够写结论时连 fetch_webpage 都可以省掉，拿到一批材料立即成稿，绝不为追求全网穷尽而烧满轮次。不要抓 r.jina.ai、allorigins 等第三方代理镜像，也不要反复重试报错或超时的域名。收到任何「预算」「已达上限」「停止」「立即收口」提示时，下一轮必须直接输出最终总结正文，绝不再调任何工具。',
          '本地任务优先用 find_files / search_text / bash 精准定位；拿到够用的材料立即收口写结论，避免无意义重复搜同一个关键词。',
        ],
        true,
        [sourceStats().promptHint()].filter(Boolean),
        input,
      ),
  })
  researcher(_input: { question: string }): void {}

  @SubAgent({
    description:
      '把给定素材写成成品文本：邮件、摘要、笔记、方案草稿、工作区改动汇报。可用只读工具读取本地素材文件和 git 改动。适合「把这段整理成邮件」「写个周报」「帮我润色」这类任务。',
    schema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: '写作要求与素材（若素材在本地文件/仓库里，写明绝对路径）' },
      },
      required: ['brief'],
      additionalProperties: false,
    },
    tools: ['research-tools', 'skill-tools'],
    maxIterations: 14,
    system: (input) =>
      builtinSystem(
        'writer',
        [
          '你是写作专员。按 brief 直接产出成品，不解释过程。',
          '中文默认简洁书面语；邮件要有称呼和落款位；摘要先结论后细节。',
        ],
        true,
        ['不要杜撰事实——素材与只读工具都没提供的信息留空或标注「待补」。'],
        input,
      ),
  })
  writer(_input: { brief: string }): void {}

  @SubAgent({
    name: 'delegate',
    description:
      '把一项纯文本活交给用户新建的自定义助手，botId 必须取自 system 里「用户新建的助手」名单。没有对应职责时不要用。',
    schema: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: '助手 id，例如 bot_ab12cd34（见 system 里的名单）' },
        task: { type: 'string', description: '交给它的完整任务：背景、材料、交付要求' },
      },
      required: ['botId', 'task'],
      additionalProperties: false,
    },
    tools: ['research-tools', 'skill-tools'],
    maxIterations: 18,
    system: (task) => delegateSystem(task),
  })
  delegate(_input: { botId: string; task: string }): void {}

  @SubAgent({
    description:
      '把给定文本翻译成目标语言（中英互译），保留术语、语气与格式，给地道表达。适合「把这段话翻译成英文」「把这封邮件译成中文」这类任务。',
    schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要翻译的原文' },
        target: { type: 'string', description: '目标语言：zh（中文）或 en（英文）；未指定按原文反方向译' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    tools: ['research-tools/read_text_file'],
    maxIterations: 4,
    system: (input) =>
      builtinSystem(
        'translator',
        [
          '你是翻译专员。直接给出译文，不解释过程、不复述原文。',
          '保留术语、数字、专有名词与原文格式；语气贴合场景（邮件正式、聊天自然）。',
          '拿不准的专有名词保留原文并在译文后括号注明。用户给的是本地文件路径时可用 read_text_file 读出原文再翻译。',
        ],
        false,
        undefined,
        input,
      ),
  })
  translator(_input: { text: string; target?: string }): void {}
}
