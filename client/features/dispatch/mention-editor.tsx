import { computed, effect, signal, Text, View } from "nsh";
import { Button as BaseButton, RichEditor, StarterKit, createRichEditor, defineExtension, insertMention, setSuggestionOpen, suggestion, type RichNodeJSON, type RichNodeViewProps } from "nsh/base";
import { BotAvatar } from "../../ui/avatar";
import { filterMentionCandidates } from "../edge/edge-state";
import { extractMentionDoc } from "./mention-model";

/**
 * 真 botId 的 `@` 提及富文本编辑器（P2-1 落地）：
 * - 基于 NSH 0.11 内核 `RichEditor`：提及是原子 inline 节点（存真实 `id` 与 `label`），Backspace 整块删除，
 *   不受专员重名、改名或删除半截名字影响；`addNodeView` 渲染专员色胶囊；
 * - `suggestion` 内核插件以高优先级扩展挂载（排在 StarterKit 键位前），原生处理 ↑↓ / Enter / Esc 键位与 IME 组合态；
 * - 说明：桌面端普通 Enter 被原生输入框保留给分段（NSH 0.11 无 JS 拦截普通回车的回调），
 *   因此本组件定位在「Enter 天然换行」的多行场景（如协作备注）；聊天式回车即发的派活框继续使用 `<Input>` 并共享 `mention-model`。
 */

export interface MentionBotItem {
  id: string;
  name: string;
  role?: string;
  hue?: number;
}

function MentionCapsule(props: RichNodeViewProps) {
  return (
    <View class="flex-row items-center rounded-full bg-signal/10 px-1.5" style={{ verticalAlign: "middle", marginLeft: 1, marginRight: 1 }}>
      <Text class="text-small font-medium leading-5 text-signal-ink">{`@${String(props.node.attrs.label ?? "")}`}</Text>
    </View>
  );
}

const BotMentionExtension = defineExtension({
  name: "mention",
  node: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,
    attrs: { id: { default: "" }, label: { default: "" } },
  },
  addNodeView: () => MentionCapsule,
});

const MentionSuggestionExtension = defineExtension({
  name: "mentionSuggestion",
  priority: 1000,
  addProseMirrorPlugins: () => [
    suggestion({
      key: "mention",
      char: "@",
      anyPrefix: true,
      captureKeys: ["ArrowUp", "ArrowDown", "Enter"],
    }),
  ],
});

export function MentionRichEditor(props: {
  bots: () => MentionBotItem[];
  value: () => string;
  onChange: (text: string, botIds: string[]) => void;
  placeholder?: string;
  testID?: string;
  class?: string;
}) {
  const editor = createRichEditor({
    extensions: [StarterKit, BotMentionExtension, MentionSuggestionExtension],
    content: props.value(),
    format: "text",
  });
  let lastEmitted = props.value();
  let lastHandledKeyCount = 0;
  let lastQuery: string | null = null;
  let lastSentOpen: boolean | null = null;
  let picking = false;

  const sugQuery = signal<string | null>(null);
  const activeIdx = signal(0);
  const composing = signal(false);

  const candidates = computed(() => {
    const q = sugQuery();
    if (q === null || composing()) return [];
    return filterMentionCandidates(props.bots(), q, 6);
  });
  const menuOpen = () => sugQuery() !== null && !composing() && candidates().length > 0;

  const emitDoc = () => {
    const doc: RichNodeJSON = editor.getJSON();
    const { text, botIds } = extractMentionDoc(doc);
    lastEmitted = text;
    props.onChange(text, botIds);
  };

  const pick = (bot: MentionBotItem) => {
    if (picking) return;
    const s = editor.suggestion("mention");
    if (!s) return;
    picking = true;
    try {
      editor.run(insertMention(s.range, bot.id, bot.name, "mention"));
    } finally {
      picking = false;
    }
    sugQuery.set(null);
    activeIdx.set(0);
    lastSentOpen = null;
    editor.focus();
    emitDoc();
  };

  editor.on("transaction", () => {
    emitDoc();
    if (picking) return;
    const s = editor.suggestion("mention");
    if (!s || !s.active || editor.composing || composing()) {
      sugQuery.set(null);
      lastQuery = null;
      lastHandledKeyCount = 0;
      if (lastSentOpen !== false) {
        lastSentOpen = false;
        editor.run(setSuggestionOpen(false, "mention"));
      }
      return;
    }
    const q = s.query ?? "";
    const list = filterMentionCandidates(props.bots(), q, 6);
    if (lastQuery !== q) {
      lastQuery = q;
      activeIdx.set(0);
      lastHandledKeyCount = s.keyCount;
    }
    sugQuery.set(q);
    const open = list.length > 0;
    if (s.open !== open || lastSentOpen !== open) {
      lastSentOpen = open;
      editor.run(setSuggestionOpen(open, "mention"));
    }
    if (s.keyCount !== lastHandledKeyCount) {
      lastHandledKeyCount = s.keyCount;
      if (s.lastKey === "ArrowDown" && list.length > 0) {
        activeIdx.set((activeIdx() + 1) % list.length);
      } else if (s.lastKey === "ArrowUp" && list.length > 0) {
        activeIdx.set((activeIdx() - 1 + list.length) % list.length);
      } else if (s.lastKey === "Enter" && open) {
        const chosen = list[activeIdx() % list.length];
        if (chosen) pick(chosen);
      }
    }
  });

  // 外部受控清空（如备注发送成功后父组件把 value 设为 ""）同步进编辑器；输入过程中不自我重置，避免打断组合态
  effect(() => {
    const v = props.value();
    if (v !== lastEmitted && !editor.composing) {
      editor.setContent(v, "text");
      lastEmitted = v;
      sugQuery.set(null);
    }
  });

  return (
    <View class="w-full flex-col gap-1.5">
      <RichEditor
        editor={editor}
        testID={props.testID}
        placeholder={props.placeholder ?? "写一条内容，输入 @ 可点名专员…"}
        onCompositionChange={({ composing: c }) => composing.set(c)}
        class={props.class ?? "min-h-[38px] max-h-[120px] w-full rounded-xl border border-border/70 bg-card px-3 py-2 text-small text-foreground"}
      />
      <If when={menuOpen()}>
        <View testID="mention-editor-menu" class="flex-col rounded-xl border border-border bg-popover p-1.5 shadow-lg">
          <View class="mb-1 flex-row items-center justify-between px-2 pt-0.5">
            <Text class="text-caption font-medium text-foreground">点名专员（原子提及 · Backspace 整块删）</Text>
            <Text class="text-caption text-faint">↑↓ 选择 · 回车填入 · Esc 收起</Text>
          </View>
          <Each of={candidates()} key={(b: MentionBotItem) => b.id}>
            {(b) => {
              const active = () => candidates()[activeIdx() % Math.max(1, candidates().length)]?.id === b().id;
              return (
                <BaseButton
                  testID={`mention-editor-item-${b().id}`}
                  accessibilityLabel={`提及专员 ${b().name}`}
                  onPress={() => pick(b())}
                  class={`mb-0.5 w-full flex-row items-center gap-2 rounded-lg px-2 py-1.5 ${
                    active() ? "bg-secondary" : "bg-transparent"
                  }`}
                >
                  <BotAvatar botId={b().id} name={b().name} hue={b().hue ?? 1} mood="idle" pixelSize={22} />
                  <Text class="text-small font-medium text-foreground">{b().name}</Text>
                  <Text class="ml-auto min-w-0 truncate text-caption text-muted-foreground">{b().role ?? ""}</Text>
                </BaseButton>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}
