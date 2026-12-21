/**
 * 纯文本 Worker —— Router 分派给它们，各自独立上下文。
 *
 * 重要发现（记入架构）：带 @Tool 审批闸的本地操作**不能**放在 @SubAgent 内部。
 * agentia 的 subagent.js:132-139 会把子 agent 的 suspended 转成 is_error
 * 的 tool_result 回主 agent，不向上传播 —— 于是 HITL 挂起被吞掉，
 * 顶层 run 直接走到 end_turn，手机端永远收不到审批请求。
 *
 * 因此：
 * - 纯文本 Worker（researcher / writer）用 @SubAgent —— 隔离、无副作用、无挂起。
 * - 本地操作（带审批）作为 Router 顶层工具，直接挂 LocalTools —— 挂起能到 run 层。
 *   这是 agentia 约束下的正确落点，也仍符合 super-agent 的"Router 不自己干活"：
 *   Router 只是调用工具，真正的界面操作在 LocalTools 里、由 bridge 执行。
 */
import { SubAgent } from '@migor/agentia';
import { findBot } from '../bots.js';
import { rulesOf } from '../rules.js';

/**
 * delegate 的子 agent system：按 task.botId 从 .superdesk/bots.json 现取定义拼。
 * 所以「新建 bot」不需要改代码、不需要新装饰器 —— 一个通用 delegate 吃下所有纯文本专员。
 */
function delegateSystem(task: Record<string, unknown>): string {
  const botId = typeof task.botId === 'string' ? task.botId : '';
  const bot = findBot(botId);
  if (!bot || bot.kind !== 'text') {
    return `找不到名为「${botId}」的纯文本专员（可能不存在，或者它是本机操作工具组）。直接说明找不到该助手，请主 agent 核对 system 里的助手名单。`;
  }
  const lines = [
    `你是${bot.name}（${bot.role}），这个工作台里的专员助手。`,
    `职责：${bot.brief}`,
    '你在独立上下文里执行交来的活：直接产出成品文本交回主 agent，不解释你的过程，也不要转述任务。',
    '中文默认简洁书面语；信息不足时明确说缺什么，不要编造事实。',
    '（运行提示：全部中间过程不外传；你的最终回复将作为报告原样交回主 agent。）',
  ];
  // 长期规矩（用户说「以后……」沉淀下来的）：每次开工都带上，和 Mira 的助手规矩一样
  const rules = rulesOf(bot.id);
  if (rules.length > 0) {
    lines.push('长期规矩（用户明确要求以后都照做，必须遵守）：');
    for (const r of rules) lines.push(`- ${r.text}`);
  }
  return lines.join('\n');
}

export class Workers {
  /**
   * 调研：需要多步推理、查资料、且不希望污染主对话的任务。
   * 纯文本、零副作用，Router 可以放心并行派多个。
   */
  @SubAgent({
    description:
      '独立调研一个话题并给出简明结论。适合「查清楚 X 是怎么回事」「对比 A 和 B」「帮我分析这份材料」这类需要多步思考但不碰本机界面的任务。',
    schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '要调研的问题或材料' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    system:
      '你是调研专员。就给定问题给出结构化、可执行的结论。\n' +
      '先列关键事实，再给判断，最后给建议。不要复述问题。\n' +
      '信息不足时明确说缺什么，不要编。回报控制在 300 字内。',
  })
  researcher(_input: { question: string }): void {}

  /**
   * 写稿：把素材整理成成品文本。同样纯文本、零副作用。
   */
  @SubAgent({
    description:
      '把给定素材写成成品文本：邮件、摘要、笔记、方案草稿。适合「把这段整理成邮件」「写个周报」「帮我润色」这类任务。',
    schema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: '写作要求与素材' },
      },
      required: ['brief'],
      additionalProperties: false,
    },
    system:
      '你是写作专员。按 brief 直接产出成品，不解释过程。\n' +
      '中文默认简洁书面语；邮件要有称呼和落款位；摘要先结论后细节。\n' +
      '不要杜撰事实——素材里没有的信息留空或标注「待补」。',
  })
  writer(_input: { brief: string }): void {}

  /**
   * 自定义专员（用户新建的纯文本 bot）：Router 按 system 里的名单把 botId 传进来，
   * system 在调用时从 BotDef 现拼。default 位置留出来而不是写第 N 个 @SubAgent。
   */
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
    system: (task) => delegateSystem(task),
  })
  delegate(_input: { botId: string; task: string }): void {}

  /**
   * 翻译：中英互译、润色措辞、保留术语。纯文本、零副作用，独立上下文。
   * 和 researcher / writer 一样是内置专员（小翻），也可以由用户新建的 delegate 专员承担垂直领域翻译。
   */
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
    system:
      '你是翻译专员。直接给出译文，不解释过程、不复述原文。\n' +
      '保留术语、数字、专有名词与原文格式；语气贴合场景（邮件正式、聊天自然）。\n' +
      '拿不准的专有名词保留原文并在译文后括号注明。',
  })
  translator(_input: { text: string; target?: string }): void {}
}
