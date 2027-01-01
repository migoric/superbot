import { Scroll, Text, View, createAnimatedValue, effect, signal, type ScrollRef, type ViewRef } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { StatusBadge } from "../../../ui/controls/badge";
import { Button } from "../../../ui/controls/button";
import { Icon } from "../../../ui/icon";
import { BotAvatar } from "../../../ui/brand/avatar";
import { MONO } from "../../../ui/foundation/type";
import { springRise } from "../../../ui/foundation/motion";
import { ProgressLine } from "../../../ui/controls/progress";
import { hapticSelection } from "../../../ui/foundation/native";
import {
  botById,
  botFilter,
  bots,
  detailMode,
  detailTab,
  elapsed,
  formatClock,
  formatTokens,
  isTaskActive,
  isViewer,
  progressOf,
  selectedId,
  selectedTask,
  setDetailMode,
  taskCode,
  type DetailTabId,
  type Task,
} from "../../state/store";
import { DelegationTopology } from "../topology/delegation-topology";
import { RoundtablePanel } from "../topology/deliberation";
import { ApprovalCard } from "./approval";
import { ChangesCard } from "./changes";
import { CollabSection } from "./collab";
import { ContextBudgetCard } from "./context-budget";
import { FollowUpBar } from "./followup";
import { ResultSection } from "./result";
import { TimelineRow, type RailStep } from "./timeline";
import { LiveStreamPanel } from "../content/live-stream";
import { TaskAgentOpsPanel } from "./ops";
import { copied, copyText, FailureBlock, TaskSession } from "../views/session";
import { DetailTopBar } from "./topbar";

/** 详情画布（v3）：原生分段锚点 + 连续纸面文档 + Scroll 外常驻追问坞 */

const detailScroll = signal<ScrollRef>();

const MORE_MENU_POPUP =
  "min-w-[200px] origin-top-right rounded-md border border-border/60 bg-popover/95 p-1.5 shadow-xl transition-[opacity,transform] duration-150 ease-out";
const MORE_MENU_START = "opacity-0 -translate-y-1 scale-[0.98]";
const MORE_MENU_END = "opacity-0 scale-[0.98]";
const MORE_MENU_ITEM =
  "h-8 flex-row items-center gap-2 rounded-lg px-2.5 text-small text-foreground transition-colors duration-100 hover:bg-accent focus:bg-accent active:bg-selected";

/** 完整任务原文折叠块：短标题负责扫读，原始指令与约束放在这里随时展开核对 */
export function OriginalPromptDisclosure(props: { text?: string; title: string; compact?: boolean }) {
  const open = signal(false);
  const full = () => (props.text ?? "").trim();
  const showToggle = () => full().length > 0 && full() !== props.title.trim();
  return (
    <If when={showToggle()}>
      <View class="mt-1.5 gap-1.5" testID="task-original-prompt-box">
        <BaseButton
          testID="task-original-prompt-toggle"
          onPress={() => open.set(!open())}
          class="h-6 flex-row items-center gap-1 self-start rounded-md px-1 hover:bg-secondary/70"
        >
          <Text class="text-caption font-medium text-muted-foreground">{open() ? "收起原始指令" : "查看原始指令 ›"}</Text>
        </BaseButton>
        <If when={open()}>
          <View class={`rounded-sm border border-border/50 bg-secondary/25 ${props.compact ? "px-3 py-2" : "px-3.5 py-2.5"}`}>
            <Text testID="task-original-prompt-text" class={`select-text ${props.compact ? "text-caption" : "text-small"} leading-relaxed text-foreground`}>{full()}</Text>
          </View>
        </If>
      </View>
    </If>
  );
}

function SectionHeading(props: { title: string; meta?: string }) {
  return (
    <View class="mb-2.5 flex-row items-baseline justify-between border-b border-border/45 pb-1.5">
      <Text class="text-small font-semibold text-foreground">{props.title}</Text>
      <If when={props.meta !== undefined}>
        <Text class="text-caption tabular-nums text-faint">{props.meta ?? ""}</Text>
      </If>
    </View>
  );
}

export function TaskDetail(props: { task: () => Task; panelW?: () => number }) {
  const task = () => props.task();
  const panelW = () => props.panelW?.() ?? 760;
  const compact = () => panelW() < 680;
  const bot = () => botById(task().botId);
  const running = () => task().state === "running";
  const queued = () => task().state === "queued";
  const percent = () => progressOf(task());
  const steps = (): RailStep[] => {
    const list = task().steps;
    return list.map((s, i) => ({ id: s.id, label: s.label, state: s.state, at: s.at, note: s.note, last: i === list.length - 1 }));
  };
  const hasResult = () => task().resultText !== null && task().resultText !== "";

  // 连续文档内的四个分区锚点 ref：顶部四段点击后原生 reveal 平滑滚动定位
  const anchors: Partial<Record<DetailTabId, ViewRef>> = {};

  const body = springRise({ distance: 8, preset: "snappy" });
  const detailScrollOffset = createAnimatedValue(0);
  const compactTitleOpacity = detailScrollOffset.interpolate({
    inputRange: [8, 56],
    outputRange: [0, 1],
    extrapolate: "clamp",
  });
  const metaOpacity = detailScrollOffset.interpolate({
    inputRange: [8, 48],
    outputRange: [1, 0],
    extrapolate: "clamp",
  });
  let lastId = "";
  effect(() => {
    const id = task().id;
    if (id === lastId) return;
    lastId = id;
    detailScrollOffset.set(0);
    detailScroll()?.scrollTo({ y: 0, animated: false });
  });
  // 切到会话模式时从头读会话，不沿用文档锚点的滚动位置（跳回文档由 jumpTab 负责定位）
  let lastMode = detailMode();
  effect(() => {
    const m = detailMode();
    if (m === lastMode) return;
    lastMode = m;
    if (m === "session") {
      detailScrollOffset.set(0);
      detailScroll()?.scrollTo({ y: 0, animated: false });
    }
  });

  const jumpTab = (id: DetailTabId) => {
    if (detailMode() !== "doc" || detailTab() !== id) hapticSelection();
    setDetailMode("doc");
    detailTab.set(id);
    setTimeout(() => {
      if (id === "result") detailScroll()?.scrollTo({ y: 0, animated: true });
      else anchors[id]?.reveal({ vertical: "start", animated: true });
    }, 30);
  };

  return (
    <View class="min-h-0 flex-1 flex-col bg-card">
      <DetailTopBar
        task={task}
        panelW={panelW}
        compactTitleOpacity={compactTitleOpacity}
        metaOpacity={metaOpacity}
        onJumpTab={jumpTab}
      />
      <Scroll testID="detail-scroll" ref={detailScroll} class="min-h-0 flex-1" fadingEdgeLength={10} scrollValue={detailScrollOffset}>
        <View class={`${compact() ? "px-4" : "px-8"} pb-10 pt-5`} style={body.style}>
          <View testID="detail-column" class="mx-auto w-full" style={{ maxWidth: panelW() >= 1280 ? 1040 : 1000 }}>
            <If when={detailMode() === "session"} else={
              <View class="gap-7">
                {/* 标题与元信息 */}
                <View ref={(r: ViewRef) => { anchors.result = r; }}>
                  <View class="flex-row items-center gap-2">
                    <Text class="shrink-0 text-body font-semibold text-foreground">{bot()?.name}</Text>
                    <Text class="shrink-0 text-caption text-faint">·</Text>
                    <Text class="truncate text-caption text-muted-foreground">{bot()?.role ?? ""}</Text>
                    <View class="flex-1" />
                    <StatusBadge state={task().state} pulse={running()} cancelled={task().cancelled === true} />
                  </View>
                  <Text
                    class={`mt-2.5 font-semibold leading-[1.32] tracking-[-0.02em] text-foreground ${task().title.length > 40 ? "text-title" : "text-title"}`}
                    style={{ numberOfLines: 3 }}
                  >
                    {task().title}
                  </Text>
                  <View class="mt-2 flex-row flex-wrap items-center gap-x-3 gap-y-1">
                    <Text class="text-caption tabular-nums text-muted-foreground" style={{ fontFamily: MONO }}>
                      {`用时 ${elapsed(task())}`}
                    </Text>
                    <If when={task().steps.length > 0}>
                      <Text class="text-caption tabular-nums text-faint">{`· 进度 ${percent()}%`}</Text>
                    </If>
                    <Text class="text-caption tabular-nums text-faint">{`· ${formatTokens(task().tokens)} tokens`}</Text>
                    <If when={task().cost > 0}>
                      <Text class="text-caption tabular-nums text-faint">{`· $${task().cost.toFixed(4)}`}</Text>
                    </If>
                  </View>
                  <OriginalPromptDisclosure text={task().taskText} title={task().title} />
                  <If when={task().steps.length > 0 && (running() || queued())}>
                    <View class="mt-2.5">
                      <ProgressLine percent={percent} live={() => running() || queued()} />
                    </View>
                  </If>
                  <If when={task().suspendedReason === "timer"}>
                    <View class="mt-3 flex-row items-center gap-2 rounded-sm bg-secondary/50 px-3 py-2">
                      <Icon name="clock" class="size-3.5 tint-muted-foreground" />
                      <Text class="min-w-0 flex-1 text-caption text-muted-foreground">定时睡眠中：到点自动叫醒，也可在下方「过程」区投递事件提前叫醒。</Text>
                    </View>
                  </If>
                </View>

                {/* 拍板与异常优先 */}
                <If when={task().state === "needs_approval"}>
                  <ApprovalCard task={task} />
                </If>
                <If when={task().state === "failed"}>
                  <FailureBlock task={task} />
                </If>
                <If when={task().deliberation !== undefined}>
                  <RoundtablePanel task={task} />
                </If>

                {/* 结果锚点：已交付正文 */}
                <If when={task().deliberation === undefined && hasResult()}>
                  <ResultSection task={task} copied={copied} onCopy={() => copyText(task().resultText ?? "")} />
                </If>

                {/* 过程锚点：在跑实时流 / 拓扑 / 轨迹 / 归因上下文 */}
                <View class="gap-5 border-t border-border/60 pt-6" ref={(r: ViewRef) => { anchors.process = r; }}>
                  <SectionHeading title="过程" meta={task().steps.length > 0 ? `${task().steps.filter((s) => s.state === "done").length}/${task().steps.length} 步` : undefined} />
                  <If when={task().deliberation === undefined && (running() || queued())}>
                    <LiveStreamPanel task={task} />
                  </If>
                  <DelegationTopology task={task} bots={() => bots()} panelW={panelW} onInspectSession={() => setDetailMode("session")} />
                  <If when={task().deliberation === undefined && task().steps.length > 0}>
                    <View class="gap-1">
                      <View class="mb-1 flex-row items-center justify-between">
                        <Text class="text-caption font-medium text-muted-foreground">执行轨迹</Text>
                        <Text class="text-caption tabular-nums text-faint">{`${task().steps.filter((s) => s.state === "done").length}/${task().steps.length}`}</Text>
                      </View>
                      <Each of={steps()} key={(s) => s.id}>
                        {(step, index) => <TimelineRow step={step} index={index()} />}
                      </Each>
                    </View>
                  </If>
                  <TaskAgentOpsPanel task={task} />
                  <If when={(task().deliberation === undefined || task().deliberation?.status === "succeeded") && !isViewer()}>
                    <ContextBudgetCard task={task} />
                  </If>
                </View>

                {/* 变更锚点 */}
                <View ref={(r: ViewRef) => { anchors.changes = r; }}>
                  <ChangesCard task={task} />
                </View>

                {/* 协作锚点：保持在正文最后，满足 live/result 在协作上方的层级测试 */}
                <View ref={(r: ViewRef) => { anchors.collab = r; }}>
                  <CollabSection task={task} />
                </View>
              </View>
            }>
              <TaskSession task={task} />
            </If>
          </View>
        </View>
      </Scroll>

      {/* 常驻追问坞：挂在 Scroll 外，切会话模式/锚点/滚动都不卸载，草稿按任务保留 */}
      <If when={!isViewer()}>
        <FollowUpBar task={task} />
      </If>
    </View>
  );
}

function EmptyInspector() {
  const enter = springRise({ distance: 8 });
  return (
    <View class="relative flex-1 items-center justify-center bg-card px-10" style={enter.style}>
      <View class="w-full max-w-[320px] items-center">
        <View class="mb-3"><BotAvatar botId="assistant" name="中枢" hue={1} mood="idle" pixelSize={64} /></View>
        <Text class="mt-1 text-title font-semibold tracking-[-0.02em] text-foreground">挑一单看看</Text>
        <Text class="mt-2 text-center text-small leading-relaxed text-muted-foreground">选择左侧任务，查看结果与改动。</Text>
      </View>
    </View>
  );
}

export function Inspector() {
  const panelW = signal(760);
  return (
    <View
      class="min-w-0 flex-1 flex-col bg-card"
      onLayout={(e) => {
        const w = e.bounds.size.width;
        if (w > 0 && Math.abs(panelW() - w) > 0.5) panelW.set(w);
      }}
    >
      <If
        when={selectedTask()}
        else={
          <If when={selectedId() !== null} else={<EmptyInspector />}>
            <View class="flex-1 items-center justify-center">
              <Text class="text-small text-muted-foreground">正在读取这条任务的详情…</Text>
            </View>
          </If>
        }
      >
        {(task) => <TaskDetail task={task} panelW={panelW} />}
      </If>
    </View>
  );
}
