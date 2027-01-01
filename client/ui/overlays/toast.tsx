import { cleanup, effect, Overlay, signal, Text, View } from "nsh";
import { Button as BaseButton, Toast, ToastManager, ToastStack, type ToastEntry } from "nsh/base";
import { Icon, type IconName } from "../icon";
import { SHADOW_TOAST } from "../../ui/foundation/atmosphere";

/**
 * 全应用统一通知（基于 `nsh/base` 的 ToastManager + ToastStack + Toast，官方 Gallery `toast.tsx` 模式）：
 * - `showToast({ title, description, kind })` 在任意组件/回调里调用即可，右上层叠弹出，悬停展开，右滑划走，Esc 关闭最新一条；
 * - 支持主/次动作按钮（如「查看结果」「重试」「撤销」），点击动作后自动关闭该条通知；`updateToast(id, patch)` 可原位更新文案与动作；
 * - 生命周期（入场、驻留、退场移除）由原生 `ToastManager` 驱动，UI 用 50ms 时钟推进 `advance` 并在栈为空时自动停表；
 * - Overlay 平时 `pointerEvents: "none"` 完全不挡鼠标，仅在有通知时为 `"box-none"`（自身穿透，通知卡片可点）。
 */

export type ToastKind = "success" | "error" | "info" | "loading";

export interface ToastContent {
  /** 传同一个 id 会原位替换旧通知 */
  id?: string;
  title: string;
  description?: string;
  kind?: ToastKind;
  /** 驻留毫秒数（默认 4500）；Infinity 表示不自动消失，直到用户划走或手动关闭 */
  duration?: number;
  /** 主行动按钮文案与回调（点击后先关闭通知再执行回调） */
  actionLabel?: string;
  onAction?: () => void;
  /** 次行动按钮（低调样式，如「查看」） */
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
}

const LIMIT = 3;
const TICK_MS = 50;

const manager = new ToastManager();
const entries = signal<ToastEntry[]>([]);
const expanded = signal(false);
const contents = signal<Record<string, ToastContent>>({});
let timer: ReturnType<typeof setInterval> | undefined;
let seq = 0;

function sync(): void {
  entries.set(manager.visible(LIMIT));
}

function tick(): void {
  const advanced = manager.advance(expanded());
  if (advanced.removed.length > 0) {
    const next = { ...contents() };
    for (const gone of advanced.removed) delete next[gone.id];
    contents.set(next);
  }
  if (advanced.changed || advanced.removed.length > 0) sync();
  if (manager.isEmpty() && timer !== undefined) {
    clearInterval(timer);
    timer = undefined;
  }
}

function run(): void {
  sync();
  if (timer === undefined) timer = setInterval(tick, TICK_MS);
}

export function showToast(content: ToastContent): string {
  const id = content.id ?? `toast-${++seq}`;
  contents.set({ ...contents(), [id]: content });
  manager.push(id, id, { timeout: content.duration ?? 4500 });
  run();
  return id;
}

export function dismissToast(id?: string): void {
  if (id === undefined) manager.dismissAll();
  else manager.dismiss(id);
  run();
}

/** 原位更新某条通知的文案、类型或动作（不改其剩余驻留时间） */
export function updateToast(id: string, patch: Partial<Omit<ToastContent, "id">>): void {
  const cur = contents()[id];
  if (!cur) return;
  contents.set({ ...contents(), [id]: { ...cur, ...patch, id } });
}

/** 测试或卸载前清理，避免跨用例残留栈项或计时器 */
function resetToasts(): void {
  if (timer !== undefined) {
    clearInterval(timer);
    timer = undefined;
  }
  manager.dismissAll();
  manager.advance(true);
  contents.set({});
  entries.set([]);
}

const KIND_MARK: Record<ToastKind, { icon: IconName; tint: string }> = {
  success: { icon: "breeze-check-circle", tint: "tint-signal-ink" },
  error: { icon: "circle-x", tint: "tint-destructive" },
  info: { icon: "sparkles", tint: "tint-primary" },
  loading: { icon: "refresh", tint: "tint-muted-foreground" },
};

function ToastItem(props: { entry: ToastEntry }) {
  const content = () => contents()[props.entry.id] ?? { title: "" };
  const kind = () => props.entry && (content().kind ?? "info");
  return (
    <Toast
      testID={`toast-${props.entry.id}`}
      transitionStatus={props.entry.status}
      accessibilityLabel={[content().title, content().description].filter(Boolean).join("。")}
      onDismissRequest={() => dismissToast(props.entry.id)}
      swipeDirection="right"
      class="transition-all duration-200 ease-out"
      startingClass="opacity-0 translate-x-4"
      endingClass="opacity-0 scale-95"
      swipingClass="transition-none"
      style={{ boxShadow: SHADOW_TOAST }}
    >
      <View class="w-full flex-row items-start gap-3 rounded-lg border border-border bg-popover px-3.5 py-3">
        <View class="pt-0.5">
          <Icon name={KIND_MARK[kind()].icon} class={`size-4 ${KIND_MARK[kind()].tint}`} />
        </View>
        <View class="min-w-0 flex-1 gap-1">
          <Text class="text-small font-semibold leading-5 text-popover-foreground">{content().title}</Text>
          <If when={Boolean(content().description)}>
            <Text class="text-caption leading-4 text-muted-foreground">{content().description ?? ""}</Text>
          </If>
          <If when={Boolean(content().actionLabel || content().secondaryActionLabel)}>
            <View class="mt-1 flex-row flex-wrap items-center gap-1.5">
              <If when={Boolean(content().actionLabel)}>
                <BaseButton
                  testID={`toast-action-${props.entry.id}`}
                  onPress={() => {
                    const c = content();
                    const fn = c.onAction;
                    dismissToast(props.entry.id);
                    fn?.();
                  }}
                  class="h-6 flex-row items-center justify-center self-start rounded-md bg-signal/10 px-2 transition-colors hover:bg-signal/20"
                >
                  <Text class="text-caption font-medium text-signal-ink">{content().actionLabel ?? ""}</Text>
                </BaseButton>
              </If>
              <If when={Boolean(content().secondaryActionLabel)}>
                <BaseButton
                  testID={`toast-secondary-${props.entry.id}`}
                  onPress={() => {
                    const c = content();
                    const fn = c.onSecondaryAction;
                    dismissToast(props.entry.id);
                    fn?.();
                  }}
                  class="h-6 flex-row items-center justify-center self-start rounded-md px-2 transition-colors hover:bg-secondary"
                >
                  <Text class="text-caption text-muted-foreground">{content().secondaryActionLabel ?? ""}</Text>
                </BaseButton>
              </If>
            </View>
          </If>
        </View>
        <View
          role="button"
          accessibilityLabel="关闭通知"
          onPress={() => dismissToast(props.entry.id)}
          class="size-6 shrink-0 items-center justify-center rounded-md hover:bg-secondary"
        >
          <Icon name="x" class="size-3.5 tint-muted-foreground" />
        </View>
      </View>
    </Toast>
  );
}

export function Toaster() {
  effect(() => {
    resetToasts();
    cleanup(() => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    });
  });

  return (
    <Overlay
      style={{
        pointerEvents: entries().length > 0 ? "box-none" : "none",
        top: 0,
        left: 0,
        right: 0,
        paddingTop: 60,
        paddingHorizontal: 20,
      }}
    >
      <View class="w-full flex-row justify-end" style={{ pointerEvents: "box-none" }}>
        <ToastStack
          placement="topRight"
          style={{ width: 340 }}
          onExpandedChange={({ expanded: open }) => expanded.set(open)}
          onCancel={() => {
            const newest = entries().filter((e) => e.status !== "ending").at(-1);
            if (newest) dismissToast(newest.id);
          }}
        >
          <Each of={entries()} key={(e: ToastEntry) => e.id}>
            {(entry) => <ToastItem entry={entry()} />}
          </Each>
        </ToastStack>
      </View>
    </Overlay>
  );
}
