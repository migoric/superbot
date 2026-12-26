import { Clipboard, Overlay, Text, View, createMotion, signal } from "nsh";
import { Button as BaseButton, TextView } from "nsh/base";
import type { TextViewRef } from "nsh/base";
import type { Bounds, JSX } from "nsh";
import { quoteIntoComposer, tasks, bots } from "../features/state/store";
import { taskCode } from "../features/core/task-model";

/**
 * AI 产出的正文统一走 NSH 原生 TextView 渲染 Markdown：
 * - 标题、列表、加粗、行内代码、代码块（语法着色 + 右上角一键复制）、引用、GFM 表格、原生公式排版都按原生阅读排版显示；
 * - preserveLineBreaks: true 保留模型回复里的单换行，避免短句被并成一段；
 * - html: false 避免代码或路径里的 <div> / <path> 等被当作 HTML 标签吞掉；
 * - links="open" 让回复里的外部链接点击后通过系统浏览器打开（TextView 默认 "report" 只回调不打开，会表现为链接点了没反应）。
 *
 * 选区交互（开启 `quote` 时）：
 * - 选中文字松开后，通过 `Overlay` 按选区根坐标 `pageBounds` 在上方浮出「引用追问 / 复制」小胶囊（不被父级 overflow 裁剪）；
 * - 右键菜单统一提供：复制、复制为 Markdown、引用选段追问，链接上额外提供打开链接、复制链接。
 */
const MARKDOWN_OPTIONS = { preserveLineBreaks: true, html: false };
// 流式模式：半截 ** / 反引号 / 链接自动按闭合渲染，只重绘变化的块（NSH TextView 原生能力）
const STREAM_MARKDOWN_OPTIONS = { preserveLineBreaks: true, html: false, streaming: true };
const CODE_BLOCK_ACTIONS = [{ id: "copy", label: "复制代码" }];
const MARKDOWN_CONTEXT_MENU = [
  { id: "copy" },
  { id: "copyMarkdown", label: "复制为 Markdown" },
  { id: "quote", label: "引用选段追问" },
  { id: "openLink" },
  { id: "copyLink" },
];
// 自定义内联节点：@专员名 → 专员胶囊；SB-XXXX → 任务短编号胶囊（匹配不到真实对象时在 renderCustom 里回退纯文本）
const MARKDOWN_EXTENSIONS = [
  { name: "botMention", pattern: "@([^\\s@.,，。:：、!！?？;；（）()【】\\[\\]]+)" },
  { name: "taskCode", pattern: "SB-([0-9A-Za-z]{4})" },
];

const MARKDOWN_CLASSES = {
  paragraph: "leading-[1.8]",
  heading: "font-semibold text-foreground",
  heading1: "text-[20px]",
  heading2: "text-[17px]",
  heading3: "text-[15px]",
  strong: "font-semibold text-foreground",
  code: "text-[13px]",
  codeBlockCode: "text-[12.5px]",
  codeBlock: "border-border/70",
};

export function MarkdownBody(props: {
  text: string | null | undefined;
  testID?: string;
  class?: string;
  streaming?: boolean;
  streamingCaret?: JSX.Element;
  quote?: boolean;
}) {
  const testID = () => props.testID ?? "markdown";
  let viewRef: TextViewRef | null = null;
  const selectedText = signal("");
  const selectedBounds = signal<Bounds | null>(null);

  const pop = createMotion({
    enter: {
      spring: { stiffness: 520, damping: 34, mass: 1 },
      keyframes: [
        { opacity: 0, translateY: 6, scale: 0.95 },
        { opacity: 1, translateY: 0, scale: 1 },
      ],
    },
  });

  const clearSelection = () => {
    selectedText.set("");
    selectedBounds.set(null);
    viewRef?.node.clearSelection();
  };

  const quoteSelection = (text: string) => {
    const t = text.trim();
    if (!t) return;
    clearSelection();
    quoteIntoComposer(t);
  };

  const doCopySelection = (text: string) => {
    const t = text.trim();
    if (!t) return;
    clearSelection();
    void Clipboard.writeText(t);
  };

  const view = (
    <TextView
      ref={(r) => {
        viewRef = r;
      }}
      testID={props.testID}
      markdown={props.text ?? ""}
      options={props.streaming ? STREAM_MARKDOWN_OPTIONS : MARKDOWN_OPTIONS}
      extensions={MARKDOWN_EXTENSIONS}
      // 内联自定义节点只承担视觉排版（TextView 选中文本手势拥有行内指针事件），不放假按钮
      renderCustom={(node) => {
        if (node.name === "botMention") {
          const raw = node.text ?? "";
          const name = node.attributes?.["1"] ?? raw.replace(/^@/, "");
          const b = bots().find((item) => item.name === name);
          if (!b) return <Text>{raw}</Text>;
          return (
            <View class="align-middle h-5 flex-row items-center rounded-full bg-signal/10 px-1.5" style={{ verticalAlign: "middle" }}>
              <Text class="text-[13px] font-medium leading-5 text-signal-ink">{`@${name}`}</Text>
            </View>
          );
        }
        if (node.name === "taskCode") {
          const raw = node.text ?? "";
          const code = raw.toUpperCase();
          const known = tasks().some((t) => taskCode(t.id) === code);
          if (!known) return <Text>{raw}</Text>;
          return (
            <View class="h-5 flex-row items-center rounded-md bg-secondary px-1.5" style={{ verticalAlign: "middle" }}>
              <Text class="font-mono text-[12px] font-medium leading-4 text-foreground">{raw}</Text>
            </View>
          );
        }
        return <Text>{node.text ?? ""}</Text>;
      }}
      selectable
      links="open"
      contextMenu={MARKDOWN_CONTEXT_MENU}
      onContextMenuSelect={({ id }) => {
        if (id === "copyMarkdown") {
          if (!viewRef) return;
          void viewRef.selectedText({ format: "markdown" }).then((text) => {
            if (text.trim()) void Clipboard.writeText(text);
          });
        } else if (id === "quote") {
          if (!viewRef) return;
          void viewRef.selectedText().then((text) => quoteSelection(text));
        }
      }}
      onSelectionChange={
        props.quote
          ? (e) => {
              if (e.dragging || !e.text.trim()) {
                if (!e.text.trim()) selectedText.set("");
                return;
              }
              selectedText.set(e.text);
              if (e.pageBounds) selectedBounds.set(e.pageBounds);
            }
          : undefined
      }
      codeBlockActions={CODE_BLOCK_ACTIONS}
      class={props.class ?? "w-full text-[14px] text-foreground"}
      classes={MARKDOWN_CLASSES}
      {...(props.streamingCaret !== undefined ? { streamingCaret: props.streamingCaret } : {})}
    />
  );

  if (!props.quote) return view;

  return (
    <View class="w-full">
      {view}
      <If when={selectedText().trim() !== "" && selectedBounds() !== null}>
        <Overlay
          anchor={selectedBounds()}
          placement="top"
          align="center"
          offset={8}
          margin={8}
          onPressOutside={clearSelection}
          onCancel={clearSelection}
          style={{ zIndex: 50 }}
        >
          <View
            testID={`${testID()}-selection-bar`}
            style={pop.style}
            class="flex-row items-center gap-1 rounded-full border border-border bg-popover p-1 shadow-lg"
          >
            <BaseButton
              testID={`${testID()}-quote-action`}
              onPress={() => quoteSelection(selectedText())}
              class="h-7 flex-row items-center gap-1.5 rounded-full px-2.5 transition-colors hover:bg-secondary active:opacity-80"
            >
              <Text class="text-caption font-medium text-signal-ink">引用追问</Text>
            </BaseButton>
            <BaseButton
              testID={`${testID()}-copy-action`}
              onPress={() => doCopySelection(selectedText())}
              class="h-7 flex-row items-center rounded-full px-2.5 transition-colors hover:bg-secondary active:opacity-80"
            >
              <Text class="text-caption text-popover-foreground">复制</Text>
            </BaseButton>
          </View>
        </Overlay>
      </If>
    </View>
  );
}
