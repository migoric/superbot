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
}
