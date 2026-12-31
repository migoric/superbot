import { cleanup, effect, lifecycle, List, signal, Text, View, wakeCount } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "../../../ui/icon";
import { MarkdownBody } from "./markdown-body";
import { MONO } from "../../../ui/foundation/type";
import { springRise } from "../../../ui/foundation/motion";
import { fetchTaskLiveStream, openTaskLiveStream, type TaskLiveStreamDto, type LiveThinkingChunkDto } from "../../core/api/client";
import type { Task } from "../../state/store";

/** 降级轮询间隔（旧后端 / 非事件流响应 / SSE 中断时的兜底） */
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

function isLiveStreamDto(v: unknown): v is TaskLiveStreamDto {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.streamText === "string" && Array.isArray(o.thinking) && typeof o.phase === "string";
}

/**
 * 读取任务实时流（SSE）直到服务端收口。返回 true 表示服务端确实按事件流应答；
 * 返回 false 表示拿到的是单次 JSON（旧后端），调用方据此降级轮询。
 * 帧格式：`data: {完整快照 JSON}\n\n`，`: ping` 注释心跳与空帧直接忽略，坏帧跳过（下一帧是全量状态）。
 */
async function readLiveStream(
  taskId: string,
  signal: AbortSignal,
  onSnapshot: (dto: TaskLiveStreamDto) => void,
): Promise<boolean> {
  const res = await openTaskLiveStream(taskId, signal);
  if (!res.ok) throw new Error(`live-stream HTTP ${res.status}`);
  const contentType = res.headers.get("content-type") ?? "";
  const body = res.body;
  if (!contentType.includes("text/event-stream") || !body) {
    try {
      const dto = (await res.json()) as unknown;
      if (isLiveStreamDto(dto)) onSnapshot(dto);
    } catch {
      /* 响应不可解析时交给调用方降级 */
    }
    return false;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const flushFrame = (frame: string): void => {
    const payload = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    if (!payload) return;
    try {
      const dto = JSON.parse(payload) as unknown;
      if (isLiveStreamDto(dto)) onSnapshot(dto);
    } catch {
      /* 坏帧忽略，下一帧全量对齐 */
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let cut = buf.indexOf("\n\n");
    while (cut >= 0) {
      flushFrame(buf.slice(0, cut));
      buf = buf.slice(cut + 2);
      cut = buf.indexOf("\n\n");
    }
  }
  if (buf.trim()) flushFrame(buf);
  return true;
}

/**
 * 运行期间实时跟随任务：优先 SSE 推送（服务端 60ms 合并一帧，思考与正文增量直接送达），
 * 服务端不支持/中途断开时降级 450ms 轮询；进入后台不保持连接，回前台或系统唤醒后立即重连补帧。
 */
export function useLiveStream(task: () => Task) {
  const snap = signal<TaskLiveStreamDto | null>(null);
  const trackedId = signal("");
  const trackedActive = signal(false);
  // 连接生命周期只跟随「任务 id + 是否在跑」：看板刷新带来的 steps/字段变化不打断 SSE 长连接
  effect(() => {
    const t = task();
    if (t.id !== trackedId()) {
      trackedId.set(t.id);
      snap.set(null);
    }
    trackedActive.set(isStreamingTask(t));
  });
  effect(() => {
    const id = trackedId();
    const active = trackedActive();
    const foreground = lifecycle() !== "background";
    void wakeCount();
    if (!id || !foreground) return;
    let stopped = false;
    let inflight = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const abort = new AbortController();
    const apply = (next: TaskLiveStreamDto): void => {
      if (stopped) return;
      if (!sameSnapshot(snap(), next)) snap.set(next);
    };
    const pull = (): void => {
      if (stopped || inflight) return;
      inflight = true;
      void fetchTaskLiveStream(id)
        .then(apply)
        .catch(() => {
          // 旧后端或未启动路由时静默降级为静态详情，不打断页面
        })
        .finally(() => {
          inflight = false;
        });
    };
    const startPolling = (): void => {
      if (stopped || pollTimer !== null) return;
      pull();
      if (active) pollTimer = setInterval(pull, POLL_MS);
    };
    if (active) {
      void readLiveStream(id, abort.signal, apply)
        .then((wasStream) => {
          if (stopped) return;
          // 服务端在终态收口（最后一帧 active=false）后不必再轮询，等看板状态刷新切到结果区；
          // 流被中途截断（末帧仍 active）或旧后端不支持流时降级轮询，保证内容不迟到
          if (wasStream && snap()?.active === false) return;
          startPolling();
        })
        .catch(() => {
          if (!stopped) startPolling();
        });
    } else {
      pull();
    }
    return () => {
      stopped = true;
      abort.abort();
      if (pollTimer !== null) clearInterval(pollTimer);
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
 * 打字机平滑缓冲（rAF 时间切片）：
 * - 上游按帧到达（SSE 约 60ms 一帧的整段增量），直接渲染会「一大段一大段往外蹦」；
 *   这里把待显示部分按显示帧推进（120Hz 屏每 8.3ms、60Hz 每 16.7ms 一次，不会同帧多次重绘）。
 * - 按帧间隔做指数收敛（时间常数 ≈ tickMs × 9.5，与旧版每拍追 1/10 的手感一致），
 *   剩不到 1 字时直接补齐，绝不因取整停在差一点；
 * - 只在新字可吐时挂 rAF，追平立即取消——旧版每段思考常驻 setInterval 空转，展开多段时每秒数百次空唤醒。
 */
function useSmoothText(target: () => string, tickMs: number) {
  const shown = signal("");
  let current = "";
  let goal = "";
  let frame: number | undefined;
  let shownFrac = 0;
  let lastTime = 0;
  const tau = Math.max(16, tickMs * 9.5);
  const stop = (): void => {
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
      frame = undefined;
    }
    lastTime = 0;
  };
  const step = (time: number): void => {
    frame = undefined;
    const dt = lastTime === 0 ? 16.7 : Math.min(50, Math.max(1, time - lastTime));
    lastTime = time;
    if (!goal.startsWith(current)) {
      current = "";
      shownFrac = 0;
      shown.set("");
    }
    if (current.length >= goal.length) {
      lastTime = 0;
      return;
    }
    shownFrac += (goal.length - shownFrac) * (1 - Math.exp(-dt / tau));
    let next = Math.floor(shownFrac);
    if (goal.length - shownFrac < 1) {
      shownFrac = goal.length;
      next = goal.length;
    }
    if (next > current.length) {
      current = goal.slice(0, Math.min(next, goal.length));
      shown.set(current);
    }
    if (current.length < goal.length) frame = requestAnimationFrame(step);
    else lastTime = 0;
  };
  const kick = (): void => {
    if (frame === undefined && current.length < goal.length) {
      lastTime = 0;
      frame = requestAnimationFrame(step);
    }
  };
  effect(() => {
    const next = target();
    goal = next;
    if (!next || !next.startsWith(current)) {
      stop();
      current = "";
      shownFrac = 0;
      shown.set("");
    }
    kick();
  });
  effect(() => {
    cleanup(stop);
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
