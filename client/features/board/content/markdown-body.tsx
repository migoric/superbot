import { Clipboard, Overlay, Text, View, computed, createMotion, effect, signal } from "nsh";
import { Button as BaseButton, TextView } from "nsh/base";
import type { TextViewRange, TextViewRef } from "nsh/base";
import type { Bounds, JSX } from "nsh";
import { quoteIntoComposer, handCodeToCoder, tasks, bots } from "../../state/store";
import { taskCode } from "../../core/protocol/task-model";
import { MONO } from "../../../ui/foundation/type";
import { HintTooltip } from "../../../ui/overlays/tooltip";
import { Icon } from "../../../ui/icon";
import { applyTaskCheckOverrides, taskCheckOverridesFor, toggleTaskCheckOverride } from "./task-checks";
import { ImagePreviewDialog } from "../../../ui/overlays/image-viewer";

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
 *
 * 其它原生能力：
 * - 传入 `highlight` 时走 `searchMatches` 原生字形底色高亮，支持上一处/下一处 `revealRange` 跳转；
 * - 正文图片点击后用原生 `Dialog` 弹出大图查看。
 */
const MARKDOWN_OPTIONS = { preserveLineBreaks: true, html: false };
// 流式模式：半截 ** / 反引号 / 链接自动按闭合渲染，只重绘变化的块（NSH TextView 原生能力）
const STREAM_MARKDOWN_OPTIONS = { preserveLineBreaks: true, html: false, streaming: true };
const CODE_BLOCK_ACTIONS = [
  { id: "copy", label: "复制代码" },
  { id: "edit-with-coder", label: "让鲁班改这段" },
];
const MARKDOWN_CONTEXT_MENU = [
  { id: "copy" },
  { id: "copyMarkdown", label: "复制为 Markdown" },
  { id: "quote", label: "引用选段追问" },
  { id: "openLink" },
  { id: "copyLink" },
];
// 自定义内联节点：日期+分类简报前缀 → 浅灰日期+分类小胶囊；@专员名 → 专员胶囊；SB-XXXX → 任务短编号胶囊（匹配不到真实对象时在 renderCustom 里回退纯文本）
const DATE_SRC = "(?:\\d{4}[-./]\\d{1,2}[-./]\\d{1,2}|\\d{1,2}[/.]\\d{1,2}|\\d{1,2}月\\d{1,2}日)";
const DIGEST_EXT_PATTERN = `(${DATE_SRC})\\s*[｜|]\\s*([^\\s：:|｜*\\n][^：:|｜*\\n]{0,14}?)[：:]`;
const DIGEST_BOLD_PREFIX_RE = new RegExp(
  `^(\\s*[-*+]\\s+)\\*\\*(${DATE_SRC}\\s*[｜|]\\s*[^*：:\\n]{1,20}?)([：:])?\\*\\*([：:])?`,
  "gm",
);

const MARKDOWN_EXTENSIONS = [
  // 匹配「12/27｜开源模型：」「2026-12-27 | 商业新方向:」「12月27日｜热瓜：」等摘要前缀，把粗体前缀拆成轻量标签排版
  { name: "digestMeta", pattern: DIGEST_EXT_PATTERN },
  { name: "botMention", pattern: "@([^\\s@.,，。:：、!！?？;；（）()【】\\[\\]]+)" },
  { name: "taskCode", pattern: "SB-([0-9A-Za-z]{4})" },
];

const MARKDOWN_CLASSES = {
  // 正文用温润深墨灰（比死黑 #1c2523 浅一档），让真正的粗体（保留近黑 semibold）有前后层次
  root: "text-[#2e3b36]",
  paragraph: "leading-[1.75]",
  heading: "font-semibold text-foreground tracking-[-0.01em]",
  heading1: "mt-5 mb-2.5 text-[20px]",
  heading2: "mt-4 mb-2 text-[17px]",
  heading3: "mt-3.5 mb-1.5 text-[15px]",
  // 列表列容器单独设条目间距（10px），与条目内折行行距拉开分组感；列表前后与引导句留白
  list: "my-2.5 gap-2.5",
  unorderedList: "gap-2.5",
  orderedList: "gap-2.5",
  listItemContent: "gap-1",
  strong: "font-semibold text-foreground",
  link: "font-medium text-primary",
  code: "rounded bg-secondary/70 px-1 py-0.5 text-[12.5px] text-foreground",
  codeBlockCode: "text-[12.5px] leading-[1.65]",
  codeBlock: "my-2 rounded-[10px] border-border/70",
  blockquote: "my-2.5 border-l-2 border-primary/35 pl-3.5 text-muted-foreground",
  rule: "my-5 border-border/50",
};

/**
 * 把列表项行首的「**MM/DD｜分类**[：:]」或「**MM/DD｜分类[：:]**」粗体前缀剥掉 **（只去格式符、不改任何文字字符）。
 * 模型常把冒号写在 ** 外，导致扩展 pattern 无法跨 strong 节点匹配；去掉 ** 后整段前缀落在同一文本节点，
 * 由 digestMeta 扩展渲染成「浅灰日期 + 淡青分类胶囊」，plainText / 搜索坐标 / 复制结果保持纯净。
 */
export function normalizeDigestPrefixes(md: string): string {
  // 快速路径：流式正文每帧都会进来，不含 ** 或日期分隔符时直接跳过全文正则（绝大多数尾段无前缀）
  if (!md.includes("**") || !(md.includes("｜") || md.includes("|"))) return md;
  return md.replace(
    DIGEST_BOLD_PREFIX_RE,
    (_m, bullet: string, prefix: string, colonIn?: string, colonOut?: string) => `${bullet}${prefix}${colonIn ?? colonOut ?? "："}`,
  );
}

// searchMatches 的坐标系是 TextView.plainText 的 UTF-16 下标：按原文缓存纯文本，查询词逐字输入时不必重新解析 Markdown
const PLAIN_CACHE = new Map<string, string>();
const MAX_MATCHES = 200;

function plainTextOf(src: string): string {
  const hit = PLAIN_CACHE.get(src);
  if (hit !== undefined) return hit;
  const doc = TextView.parse(src, MARKDOWN_OPTIONS, MARKDOWN_EXTENSIONS);
  const plain = TextView.plainText(doc);
  if (PLAIN_CACHE.size > 32) PLAIN_CACHE.clear();
  PLAIN_CACHE.set(src, plain);
  return plain;
}

export function MarkdownBody(props: {
  text: string | null | undefined;
  testID?: string;
  class?: string;
  streaming?: boolean;
  streamingCaret?: JSX.Element;
  quote?: boolean;
  highlight?: string | null;
  /** 传入任务标识后开启 `- [ ]` 任务清单可勾选，勾选状态按该标识持久化到本机 Storage */
  taskCheckKey?: string;
}) {
  const testID = () => props.testID ?? "markdown";
  let viewRef: TextViewRef | null = null;
  const selectedText = signal("");
  const selectedBounds = signal<Bounds | null>(null);
  const matchIdx = signal(0);
  const viewingImage = signal<{ src: string; alt?: string } | null>(null);

  const renderedMarkdown = () => {
    const key = props.taskCheckKey;
    const base = normalizeDigestPrefixes(props.text ?? "");
    return key ? applyTaskCheckOverrides(base, taskCheckOverridesFor(key)) : base;
  };

  const searchRanges = computed<TextViewRange[]>(() => {
    const q = (props.highlight ?? "").trim().toLowerCase();
    if (!q || props.streaming) return [];
    const lower = plainTextOf(renderedMarkdown()).toLowerCase();
    const out: TextViewRange[] = [];
    let from = 0;
    while (out.length < MAX_MATCHES) {
      const idx = lower.indexOf(q, from);
      if (idx < 0) break;
      out.push({ start: idx, end: idx + q.length });
      from = idx + Math.max(1, q.length);
    }
    return out;
  });

  // 换搜索词或换正文时回到第一处：用非响应式 key 比对，避免组件重渲染/慢机调度重跑 effect 把 matchIdx 冲回 0
  let lastResetKey: string | null = null;
  effect(() => {
    const key = `${props.highlight ?? ""}\u0000${props.text ?? ""}`;
    if (key === lastResetKey) return;
    lastResetKey = key;
    matchIdx.set(0);
  });

  // 当前命中变化时让原生 TextView 把它滚到阅读位置中间（去重 + 容错，滚动失败不影响翻页）
  let lastRevealKey = "";
  effect(() => {
    const list = searchRanges();
    const r = list[matchIdx()];
    if (!r || !viewRef) return;
    const key = `${r.start}:${r.end}:${matchIdx()}`;
    if (key === lastRevealKey) return;
    lastRevealKey = key;
    try {
      viewRef.revealRange(r);
    } catch {
      // 忽略原生滚动异常
    }
  });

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

  return (
    <View class="w-full">
      <If when={searchRanges().length > 0}>
        <View class="mb-2 flex-row items-center justify-end gap-1">
          <Text testID={`${testID()}-search-count`} class="mr-1 text-caption tabular-nums text-muted-foreground">
            {`${Math.min(matchIdx() + 1, searchRanges().length)} / ${searchRanges().length} 处命中`}
          </Text>
          <BaseButton
            testID={`${testID()}-search-prev`}
            accessibilityLabel="上一处搜索命中"
            tooltip={<HintTooltip text="上一处" placement="top" />}
            onPress={() => matchIdx.set((matchIdx() - 1 + searchRanges().length) % searchRanges().length)}
            class="size-6 flex-row items-center justify-center rounded-md text-caption text-foreground transition-colors hover:bg-secondary"
          >
            <Text class="text-caption text-foreground">↑</Text>
          </BaseButton>
          <BaseButton
            testID={`${testID()}-search-next`}
            accessibilityLabel="下一处搜索命中"
            tooltip={<HintTooltip text="下一处" placement="top" />}
            onPress={() => matchIdx.set((matchIdx() + 1) % searchRanges().length)}
            class="size-6 flex-row items-center justify-center rounded-md text-caption text-foreground transition-colors hover:bg-secondary"
          >
            <Text class="text-caption text-foreground">↓</Text>
          </BaseButton>
        </View>
      </If>

      <TextView
        ref={(r) => {
          viewRef = r;
        }}
        testID={props.testID}
        markdown={renderedMarkdown()}
        options={props.streaming ? STREAM_MARKDOWN_OPTIONS : MARKDOWN_OPTIONS}
        extensions={MARKDOWN_EXTENSIONS}
        // 内联自定义节点只承担视觉排版（TextView 选中文本手势拥有行内指针事件），不放假按钮
        renderCustom={(node) => {
          if (node.name === "digestMeta") {
            const raw = node.text ?? "";
            const date = (node.attributes?.["1"] ?? raw.split(/[｜|]/)[0] ?? "").trim();
            const tag = (node.attributes?.["2"] ?? raw.split(/[｜|]/)[1]?.replace(/[：:]$/, "") ?? "").trim();
            if (!date || !tag) return <Text>{raw}</Text>;
            return (
              <View class="mr-1.5 flex-row items-center gap-2" style={{ verticalAlign: "middle" }}>
                <Text class="text-[11.5px] tabular-nums text-faint" style={{ fontFamily: MONO }}>{date}</Text>
                <View class="h-[21px] flex-row items-center justify-center rounded-full bg-[#e6f1ec] px-2">
                  <Text class="text-[11px] font-medium leading-4 text-signal-ink">{tag}</Text>
                </View>
              </View>
            );
          }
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
        searchMatches={searchRanges()}
        currentSearchMatch={searchRanges().length > 0 ? Math.min(matchIdx(), searchRanges().length - 1) : null}
        onImagePress={({ image }) => {
          if (image.src) viewingImage.set({ src: image.src, alt: image.alt ?? undefined });
        }}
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
        renderCodeBlockAction={(action) => {
          if (action.id === "edit-with-coder") {
            return (
              <View testID={`${testID()}-code-coder`} tooltip={<HintTooltip text="让鲁班改这段" placement="top" />} class="size-3.5 items-center justify-center">
                <Icon name="terminal" class="size-3.5 tint-muted-foreground" />
              </View>
            );
          }
          return <Text class="text-caption text-muted-foreground">{action.label ?? action.id}</Text>;
        }}
        onCodeBlockAction={({ id, code }) => {
          if (id === "edit-with-coder") handCodeToCoder({ code: code.code, language: code.language });
        }}
        onTaskPress={
          props.taskCheckKey
            ? ({ index, checked }) => {
                const key = props.taskCheckKey;
                if (key) toggleTaskCheckOverride(key, props.text ?? "", index, checked);
              }
            : undefined
        }
        class={props.class ?? "w-full text-[13.5px] leading-[1.75] text-[#2e3b36]"}
        classes={MARKDOWN_CLASSES}
        {...(props.streamingCaret !== undefined ? { streamingCaret: props.streamingCaret } : {})}
      />

      <If when={props.quote && selectedText().trim() !== "" && selectedBounds() !== null}>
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
              class="justify-center shrink-0 h-7 flex-row items-center gap-1.5 rounded-full px-2.5 transition-colors hover:bg-secondary active:opacity-80"
            >
              <Text class="text-caption font-medium text-signal-ink">引用追问</Text>
            </BaseButton>
            <BaseButton
              testID={`${testID()}-copy-action`}
              onPress={() => doCopySelection(selectedText())}
              class="justify-center shrink-0 h-7 flex-row items-center rounded-full px-2.5 transition-colors hover:bg-secondary active:opacity-80"
            >
              <Text class="text-caption text-popover-foreground">复制</Text>
            </BaseButton>
          </View>
        </Overlay>
      </If>

      <ImagePreviewDialog image={viewingImage()} onClose={() => viewingImage.set(null)} />
    </View>
  );
}
