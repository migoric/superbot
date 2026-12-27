import { effect, List, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "../../../ui/icon";
import { MarkdownBody } from "./markdown-body";
import { MONO } from "../../../ui/foundation/type";
import { springRise } from "../../../ui/foundation/motion";
import { fetchTaskLiveStream, type TaskLiveStreamDto, type LiveThinkingChunkDto } from "../../core/api/client";
import type { Task } from "../../state/store";

const POLL_MS = 450;

function isStreamingTask(t: Task): boolean {
  return t.state === "running" || t.state === "queued";
}

function sameSnapshot(a: TaskLiveStreamDto | null, b: TaskLiveStreamDto): boolean {
  if (!a) return false;
  if (a.phase !== b.phase || a.streamText !== b.streamText || a.thinking.length !== b.thinking.length) return false;
  const la = a.thinking[a.thinking.length - 1];
  const lb = b.thinking[b.thinking.length - 1];
  return la?.id === lb?.id && la?.text.length === lb?.text.length;
}

/** 运行期间按 0.9s 拉取本地服务的实时快照；任务切换/结束时通过 effect cleanup 清定时器与在途标记 */
export function useLiveStream(task: () => Task) {
  const snap = signal<TaskLiveStreamDto | null>(null);
  let lastId = "";
  effect(() => {
    const t = task();
    const id = t.id;
    const active = isStreamingTask(t);
    if (id !== lastId) {
      lastId = id;
      snap.set(null);
    }
    let stopped = false;
    let inflight = false;
    const pull = () => {
      if (stopped || inflight) return;
      inflight = true;
      void fetchTaskLiveStream(id)
        .then((next) => {
          if (stopped) return;
          if (!sameSnapshot(snap(), next)) snap.set(next);
        })
        .catch(() => {
          // 旧后端或未启动路由时静默降级为静态详情，不打断页面
        })
        .finally(() => {
          inflight = false;
        });
    };
    pull();
    const timer = active ? setInterval(pull, POLL_MS) : null;
    return () => {
      stopped = true;
      if (timer !== null) clearInterval(timer);
    };
  });
  return { snap };
}

function phaseLabel(phase: TaskLiveStreamDto["phase"]): string {
  if (phase === "tool") return "正在调用工具";
  if (phase === "writing") return "正在成稿";
  return "正在思考";
}

/**
 * 打字机平滑缓冲：上游网关按 ~300ms / ~30字 攒包、前端按轮询批量拿快照，
 * 直接渲染就会「一大段一大段往外蹦」。这里把到达目标文本拆成小步按固定节拍连续吐出，
 * 积压多时按比例加速追赶（约 10 个节拍内追平），追平后恢复细腻小步，绝不落后生成进度。
 */
function useSmoothText(target: () => string, tickMs: number) {
  const shown = signal("");
  let current = "";
  let goal = "";
  effect(() => {
    const next = target();
    goal = next;
    if (!next || !next.startsWith(current)) {
      current = "";
      shown.set("");
    }
  });
  effect(() => {
    const timer = setInterval(() => {
      if (current.length >= goal.length) return;
      const remaining = goal.length - current.length;
      const step = Math.max(3, Math.ceil(remaining / 10));
      current = goal.slice(0, Math.min(goal.length, current.length + step));
      shown.set(current);
    }, tickMs);
    return () => clearInterval(timer);
  });
  return { text: () => shown() };
}

function ThinkingChunkRow(props: { chunk: () => LiveThinkingChunkDto; showSource: boolean; full: boolean; onToggleFull: () => void }) {
  const smooth = useSmoothText(() => props.chunk().text, 42);
  const isLong = () => props.chunk().text.length > 600;
  const display = () => (isLong() && !props.full ? `…${smooth.text().slice(-600)}` : smooth.text());
  return (
    <View class="gap-1.5 border-l-2 border-border pl-3">
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-caption text-faint" style={{ fontFamily: MONO }}>
          {props.showSource ? `${props.chunk().source} · ${new Date(props.chunk().at).toLocaleTimeString("zh-CN", { hour12: false })}` : props.chunk().source}
        </Text>
        <If when={isLong()}>
          <BaseButton
            testID={`live-thinking-full-${props.chunk().id}`}
            onPress={props.onToggleFull}
            class="flex-row items-center justify-center rounded px-1 py-0.5 transition-colors hover:bg-secondary"
          >
            <Text class="text-caption text-signal-ink">{props.full ? "收起" : "全文"}</Text>
          </BaseButton>
        </If>
      </View>
      <If
        when={props.full}
        else={
          <View class="h-[120px] flex-col justify-end overflow-hidden" testID={`live-thinking-tail-${props.chunk().id}`}>
            <Text class="text-small leading-6 text-muted-foreground">{display()}</Text>
          </View>
        }
      >
        <Text class="text-small leading-6 text-muted-foreground">{props.chunk().text}</Text>
      </If>
    </View>
  );
}

/**
 * 运行中的信息流主角：思考过程卡 + 实时成稿卡（Markdown 流式渲染 + 呼吸光标）。
 * 终态后由 ResultSection 无缝接管正文，避免同一段内容重复展示两遍。
 */
const LIVE_ANSWER_ITEMS = [{ key: "answer" }];

export function LiveStreamPanel(props: { task: () => Task }) {
  const { snap } = useLiveStream(props.task);
  const open = signal(true);
  const showAllThinking = signal(false);
  const fullThinkingIds = signal<string[]>([]);
  let lastId = "";
  effect(() => {
    const id = props.task().id;
    if (id !== lastId) {
      lastId = id;
      open.set(true);
      showAllThinking.set(false);
      fullThinkingIds.set([]);
    }
  });

  const live = () => isStreamingTask(props.task());
  const thinkingList = () => snap()?.thinking ?? [];
  const visibleThinking = () => {
    const list = thinkingList();
    return showAllThinking() ? list : list.slice(-2);
  };
  const streamText = () => snap()?.streamText ?? "";
  const smoothAnswer = useSmoothText(streamText, 58);
  // 贴底跟随交给 List 原生 maintainVisibleContentPosition：在阈值 36px 内随内容增长贴底，用户上翻超过阈值后保持位置不再拽回
  const hasStreamText = () => streamText().trim().length > 0;
  const showThinkingCard = () => live() && (thinkingList().length > 0 || snap()?.phase === "thinking" || (!hasStreamText() && snap()?.phase !== "tool"));
  const showLiveEmptyStatus = () => live() && !hasStreamText() && !showThinkingCard();
  const runningStepTitle = () => {
    const running = props.task().steps.filter((s) => s.state === "running");
    return running[running.length - 1]?.label ?? "正在拆解目标与规划下一步";
  };
  const enter = springRise({ distance: 10, preset: "snappy" });

  return (
    <View class="gap-3">
      <If when={showThinkingCard()}>
        <View
          testID="live-thinking-card"
          class="gap-3 rounded-2xl border border-border/55 bg-secondary/25 px-4 py-3.5"
          style={enter.style}
        >
          <BaseButton
            testID="live-thinking-toggle"
            onPress={() => open.set(!open())}
            class="justify-center flex-row items-center gap-2 rounded-lg py-0.5 text-start"
          >
            <View class="size-2 rounded-full bg-signal animate-pulse" />
            <Text class="text-small font-semibold text-foreground">思考过程</Text>
            <If when={thinkingList().length > 0}>
              <Text class="text-caption tabular-nums text-faint">{`${thinkingList().length} 段`}</Text>
            </If>
            <View class="flex-1" />
            <Text class="text-caption text-muted-foreground">{phaseLabel(snap()?.phase ?? "thinking")}</Text>
            <Icon name={open() ? "chevron-down" : "chevron-right"} class="size-3.5 tint-faint" />
          </BaseButton>

          <If when={open()}>
            <View class="gap-3 pt-0.5">
              <If when={thinkingList().length === 0}>
                <View class="flex-row items-center gap-2.5 border-l-2 border-signal/35 pl-3">
                  <Text class="text-caption leading-relaxed text-muted-foreground">
                    模型正在接入推理流，思考片段马上逐段滚动到这里；成稿正文随后实时上屏。
                  </Text>
                </View>
              </If>
              <Each of={visibleThinking()} key={(c) => c.id}>
                {(chunk) => (
                  <ThinkingChunkRow
                    chunk={chunk}
                    showSource={thinkingList().length > 1}
                    full={fullThinkingIds().includes(chunk().id)}
                    onToggleFull={() => {
                      const id = chunk().id;
                      fullThinkingIds.set(fullThinkingIds().includes(id) ? fullThinkingIds().filter((x) => x !== id) : [...fullThinkingIds(), id]);
                    }}
                  />
                )}
              </Each>
              <If when={thinkingList().length > 2}>
                <View class="flex-row">
                  <BaseButton
                    testID="live-thinking-more"
                    onPress={() => showAllThinking.set(!showAllThinking())}
                    class="flex-row items-center justify-center rounded-md px-1.5 py-0.5 transition-colors hover:bg-secondary"
                  >
                    <Text class="text-caption text-signal-ink">
                      {showAllThinking() ? "只保留最近 2 段" : `展开全部 ${thinkingList().length} 段思考`}
                    </Text>
                  </BaseButton>
                </View>
              </If>
            </View>
          </If>
        </View>
      </If>

      <If when={showLiveEmptyStatus()}>
        <View class="flex-row items-center gap-2.5 rounded-xl border border-border/45 bg-secondary/15 px-3.5 py-2.5">
          <View class="size-1.5 rounded-full bg-signal animate-pulse" />
          <Text class="min-w-0 flex-1 truncate text-small text-muted-foreground">{runningStepTitle()}</Text>
          <Text class="shrink-0 text-caption tabular-nums text-faint">实时同步中</Text>
        </View>
      </If>

      <If when={live() && hasStreamText()}>
        <View
          testID="live-answer-card"
          class="gap-3 rounded-2xl border border-signal/25 bg-signal/[0.03] px-5 py-4"
          style={enter.style}
        >
          <View class="flex-row items-center gap-2">
            <View class="size-1.5 rounded-full bg-signal animate-pulse" />
            <Text class="text-small font-medium text-signal-ink">正在生成回答</Text>
            <View class="flex-1" />
            <Text class="text-caption tabular-nums text-faint" style={{ fontFamily: MONO }}>
              {`${streamText().length} 字`}
            </Text>
          </View>
          <List
            each={LIVE_ANSWER_ITEMS}
            keyExtractor={(r) => r.key}
            estimatedItemSize={280}
            testID="live-answer-scroll"
            class="h-[280px]"
            scrollbar={false}
            maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 36 }}
          >
            {() => (
              <MarkdownBody
                testID="live-answer-markdown"
                text={smoothAnswer.text()}
                streaming
                streamingCaret={<View class="h-3.5 w-1.5 rounded-full bg-signal animate-pulse" />}
                class="w-full text-body text-foreground"
              />
            )}
          </List>
        </View>
      </If>
    </View>
  );
}
