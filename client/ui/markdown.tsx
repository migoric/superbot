import { TextView } from "nsh/base";
import type { JSX } from "nsh";

/**
 * AI 产出的正文统一走 NSH 原生 TextView 渲染 Markdown：
 * - 标题、列表、加粗、行内代码、代码块（语法着色 + 右上角一键复制）、引用、GFM 表格都按原生阅读排版显示，不再裸显 ** 和反引号；
 * - preserveLineBreaks: true 保留模型回复里的单换行，避免短句被并成一段；
 * - html: false 避免代码或路径里的 <div> / <path> 等被当作 HTML 标签吞掉。
 * 工具 stdout / 审批参数 / 错误栈不是 Markdown，仍用普通 Text 原样展示。
 *
 * 性能：options / classes / codeBlockActions 提升为模块级常量，引用恒定，
 * 父组件（如每秒 tick 的列表）重渲染时不会触发 TextView 重新解析 Markdown。
 */
const MARKDOWN_OPTIONS = { preserveLineBreaks: true, html: false };
// 流式模式：半截 ** / 反引号 / 链接自动按闭合渲染，只重绘变化的块（NSH TextView 原生能力）
const STREAM_MARKDOWN_OPTIONS = { preserveLineBreaks: true, html: false, streaming: true };
const CODE_BLOCK_ACTIONS = [{ id: "copy", label: "复制代码" }];
const MARKDOWN_CLASSES = {
  paragraph: "leading-[1.8]",
  heading: "font-semibold text-foreground",
  heading1: "text-[20px]",
  heading2: "text-[17px]",
  heading3: "text-[15px]",
  strong: "font-semibold text-foreground",
  code: "text-[13px]",
  codeBlockCode: "text-[12.5px]",
};

export function MarkdownBody(props: { text: string | null | undefined; testID?: string; class?: string; streaming?: boolean; streamingCaret?: JSX.Element }) {
  return (
    <TextView
      testID={props.testID}
      markdown={props.text ?? ""}
      options={props.streaming ? STREAM_MARKDOWN_OPTIONS : MARKDOWN_OPTIONS}
      selectable
      codeBlockActions={CODE_BLOCK_ACTIONS}
      class={props.class ?? "w-full text-[14px] text-foreground"}
      classes={MARKDOWN_CLASSES}
      {...(props.streamingCaret !== undefined ? { streamingCaret: props.streamingCaret } : {})}
    />
  );
}
