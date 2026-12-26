import { BotAvatar } from "../../ui/avatar";
import { StatusBadge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { springRise } from "../../ui/foundation/motion";
import { hapticSelection } from "../../ui/foundation/native";
import { MONO } from "../../ui/foundation/type";
import { Icon } from "../../ui/icon";
import { Kbd } from "../../ui/kbd";
import { PaperGrain } from "../../ui/paper-grain";
import { ProgressLine } from "../../ui/progress";
import { approve, botById, botFilter, bots, canApproveTask, cancelTask, closeDetail, detailMode, elapsed, formatClock, formatTokens, isTaskActive, isViewer, openRenameTask, prepareRedispatchEdit, progressOf, redispatch, reject, selectedTask, setDetailMode, taskCancelling, taskCode, taskMood, toggleArchiveTask, togglePinTask, view, type Task } from "../state/store";
import { DelegationTopology } from "./delegation-topology";
import { RoundtablePanel } from "./deliberation";
import { ApprovalCard } from "./inspector-approval";
import { ChangesCard } from "./inspector-changes";
import { CollabSection } from "./inspector-collab";
import { ContextBudgetCard } from "./inspector-context-budget";
import { FollowUpBar } from "./inspector-followup";
import { exportBusy, exportMarkdownFile, ResultSection } from "./inspector-result";
import { TimelineRow, type RailStep } from "./inspector-timeline";
import { LiveStreamPanel } from "./live-stream";
import { TaskAgentOpsPanel } from "./inspector-ops";
import { copied, copyText, FailureBlock, ModeSwitch, TaskSession } from "./session";
import { createAnimatedValue, effect, Scroll, signal, Text, View, type ScrollRef } from "nsh";
import { Button as BaseButton, Menu, MenuItem, MenuSeparator } from "nsh/base";

/**
 * 详情画布（v32「清风」）：白瓷浮板上的阅读与决策页。
 * 动线：任务归属与标题 → 四枚软色指标胶囊 + 青碧进度条 → 待你拍板（审批前置，最先看见）→ 步骤时间线 → 结果。
 */

const detailScroll = signal<ScrollRef>();

const MORE_MENU_POPUP =
  "min-w-[200px] origin-top-right rounded-2xl border border-border/60 bg-popover/85 p-1.5 shadow-xl transition-[opacity,transform] duration-150 ease-out";

const MORE_MENU_START = "opacity-0 -translate-y-1 scale-[0.98]";

const MORE_MENU_END = "opacity-0 scale-[0.98]";

const MORE_MENU_ITEM =
  "h-8 flex-row items-center gap-2 rounded-xl px-2.5 text-small text-foreground transition-colors duration-100 hover:bg-accent focus:bg-accent active:bg-selected";

/** 完整任务原文折叠块：短标题负责扫读，原始指令与约束放在这里随时展开核对 */
export function OriginalPromptDisclosure(props: { text?: string; title: string; compact?: boolean }) {
  const open = signal(false);
  const full = () => (props.text ?? "").trim();
  const showToggle = () => full().length > 0 && full() !== props.title.trim();
  return (
    <If when={showToggle()}>
      <View class="mt-2 gap-1.5" testID="task-original-prompt-box">
        <BaseButton
          testID="task-original-prompt-toggle"
          onPress={() => open.set(!open())}
          class="h-6 flex-row items-center gap-1 self-start rounded-md px-1.5 hover:bg-secondary/60"
        >
          <Icon name={open() ? "chevron-down" : "chevron-right"} class="size-3 tint-muted-foreground" />
          <Text class="text-caption font-medium text-muted-foreground">{open() ? "收起任务原文" : "查看任务原文"}</Text>
        </BaseButton>
        <If when={open()}>
          <View class={`rounded-xl border border-border/50 bg-secondary/25 ${props.compact ? "px-3 py-2.5" : "px-3.5 py-3"}`}>
            <Text testID="task-original-prompt-text" class={`select-text ${props.compact ? "text-caption" : "text-small"} leading-relaxed text-foreground`}>{full()}</Text>
          </View>
        </If>
      </View>
    </If>
  );
}

export function TaskDetail(props: { task: () => Task; panelW?: () => number }) {
  const task = () => props.task();
  const panelW = () => props.panelW?.() ?? 760;
  const compact = () => panelW() < 560;
  const bot = () => botById(task().botId);
  const running = () => task().state === "running";
  const queued = () => task().state === "queued";
  const percent = () => progressOf(task());
  const steps = (): RailStep[] => {
    const list = task().steps;
    return list.map((s, i) => ({ id: s.id, label: s.label, state: s.state, at: s.at, note: s.note, last: i === list.length - 1 }));
  };
  const hasResult = () => task().resultText !== null && task().resultText !== "";

  // 入场只落位一次；切换任务不再把整屏打回 opacity 0 重播，避免旧内容淡出与列表行延迟叠出「元素停留」
  const body = springRise({ distance: 8, preset: "snappy" });
  // 顶栏随滚动交叉淡入紧凑标题（官方 CollapsingHeader 范式：scrollValue + interpolate 在 UI 线程推进，不走 JS onScroll）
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

  // 自绘下拉菜单（NSH Menu + MenuItem + Icon）：原生 MenuButton 在桌面端不渲染任何菜单图标，改用项目 Icon 库保证一致精致。

  const onMoreSelect = ({ id }: { id: string }) => {
    if (id === "approve") approve(task().id);
    else if (id === "reject") reject(task().id);
    else if (id === "redispatch") void redispatch(task().id);
    else if (id === "redispatch-edit") void prepareRedispatchEdit(task().id);
    else if (id === "cancel") void cancelTask(task().id);
    else if (id === "pin") void togglePinTask(task().id);
    else if (id === "rename") openRenameTask(task().id);
    else if (id === "archive") void toggleArchiveTask(task().id);
    else if (id === "copy-result" && task().resultText) copyText(task().resultText ?? "");
    else if (id === "export-md") void exportMarkdownFile(task().id);
    else if (id === "filter-bot") {
      hapticSelection();
      botFilter.set(botFilter() === task().botId ? null : task().botId);
      if (view() !== "tasks") view.set("tasks");
    }
  };

  return (
    <View class="min-h-0 flex-1 bg-card">
      <View class={`h-[52px] shrink-0 flex-row items-center gap-2.5 border-b border-border/60 ${compact() ? "px-4" : "px-6"}`}>
        <View
          testID="back-to-now"
          onPress={() => closeDetail()}
          class="h-7 flex-row items-center gap-0.5 rounded-md pe-2 transition-colors hover:bg-secondary"
        >
          <Icon name="breeze-chevron-left" class="size-3.5 tint-muted-foreground" />
          <Text class="text-small text-muted-foreground">返回</Text>
        </View>
        <Text class="shrink-0 text-caption tabular-nums text-faint" style={{ fontFamily: MONO }}>
          {taskCode(task().id)}
        </Text>
        <View class="relative h-full min-w-0 flex-1 justify-center">
          <View class="w-full" style={{ opacity: metaOpacity }}>
            <Text class="truncate text-caption tabular-nums text-faint">
              {`${formatClock(task().createdAt)} 创建`}
            </Text>
          </View>
          <View
            testID="detail-compact-title"
            class="absolute left-0 right-0 flex-row items-center"
            style={{ opacity: compactTitleOpacity, pointerEvents: "none" }}
          >
            <Text class="min-w-0 flex-1 truncate text-small font-medium text-foreground" style={{ numberOfLines: 1 }}>
              {task().title}
            </Text>
          </View>
        </View>
        <If when={isTaskActive(task()) && !isViewer()}>
          <Button
            testID="task-cancel-detail"
            label={taskCancelling() === task().id ? "取消中…" : "取消任务"}
            variant="ghost"
            size="sm"
            disabled={taskCancelling() !== null}
            onPress={() => void cancelTask(task().id)}
          />
        </If>
        <ModeSwitch />
        <Menu
          placement="bottom"
          align="end"
          offset={6}
          popupClass={MORE_MENU_POPUP}
          popupMacos={{ backdrop: { material: "menu", blending: "behindWindow", state: "active" } }}
          popupStartingClass={MORE_MENU_START}
          popupEndingClass={MORE_MENU_END}
          trigger={
            <BaseButton
              testID="task-more"
              accessibilityLabel="更多任务操作"
              class="size-8 flex-row items-center justify-center rounded-full border border-border/60 bg-secondary/45 transition-transform active:scale-95"
            >
              <Icon name="breeze-more" class="size-4 tint-foreground" />
            </BaseButton>
          }
        >
          <If when={task().state === "needs_approval" && canApproveTask(task())}>
            <MenuItem testID="more-approve" class={MORE_MENU_ITEM} onSelect={() => onMoreSelect({ id: "approve" })}>
              <Icon name="check" class="size-3.5 tint-foreground" />
              <Text>批准任务</Text>
            </MenuItem>
            <MenuItem testID="more-reject" class={`${MORE_MENU_ITEM} text-destructive`} destructive onSelect={() => onMoreSelect({ id: "reject" })}>
              <Icon name="x" class="size-3.5 tint-destructive" />
              <Text class="text-destructive">拒绝任务</Text>
            </MenuItem>
            <MenuSeparator class="mx-2 my-1 h-px bg-border/70" />
          </If>
          <If when={task().state === "failed" && !isViewer()}>
            <MenuItem testID="more-redispatch" class={MORE_MENU_ITEM} onSelect={() => onMoreSelect({ id: "redispatch" })}>
              <Icon name="refresh" class="size-3.5 tint-muted-foreground" />
              <Text>再派一次</Text>
            </MenuItem>
          </If>
          <If when={!isTaskActive(task()) && !isViewer()}>
            <MenuItem testID="more-redispatch-edit" class={MORE_MENU_ITEM} onSelect={() => onMoreSelect({ id: "redispatch-edit" })}>
              <Icon name="square-pen" class="size-3.5 tint-muted-foreground" />
              <Text>编辑后重派…</Text>
            </MenuItem>
          </If>
          <If when={isTaskActive(task()) && !isViewer()}>
            <MenuItem testID="more-cancel" class={`${MORE_MENU_ITEM} text-destructive`} destructive onSelect={() => onMoreSelect({ id: "cancel" })}>
              <Icon name="x" class="size-3.5 tint-destructive" />
              <Text class="text-destructive">取消任务</Text>
            </MenuItem>
          </If>
          <If when={!isViewer()}>
            <If when={!isTaskActive(task()) || task().state === "failed" || task().state === "needs_approval"}>
              <MenuSeparator class="mx-2 my-1 h-px bg-border/70" />
            </If>
            <MenuItem testID="more-pin" class={MORE_MENU_ITEM} onSelect={() => onMoreSelect({ id: "pin" })}>
              <Icon name="pin" class="size-3.5 tint-muted-foreground" />
              <Text>{task().pinned ? "取消置顶" : "置顶"}</Text>
            </MenuItem>
            <MenuItem testID="more-rename" class={MORE_MENU_ITEM} onSelect={() => onMoreSelect({ id: "rename" })}>
              <Icon name="pencil" class="size-3.5 tint-muted-foreground" />
              <Text>重命名</Text>
            </MenuItem>
            <MenuItem testID="more-archive" class={MORE_MENU_ITEM} onSelect={() => onMoreSelect({ id: "archive" })}>
              <Icon name="archive" class="size-3.5 tint-muted-foreground" />
              <Text>{task().archived ? "取消归档" : "归档"}</Text>
            </MenuItem>
            <MenuSeparator class="mx-2 my-1 h-px bg-border/70" />
          </If>
          <MenuItem testID="more-copy-result" class={`${MORE_MENU_ITEM} disabled:opacity-45`} disabled={!task().resultText} onSelect={() => onMoreSelect({ id: "copy-result" })}>
            <Icon name="copy" class="size-3.5 tint-muted-foreground" />
            <Text>复制结果</Text>
          </MenuItem>
          <MenuItem testID="more-export-md" class={`${MORE_MENU_ITEM} disabled:opacity-45`} disabled={exportBusy()} onSelect={() => onMoreSelect({ id: "export-md" })}>
            <Icon name="download" class="size-3.5 tint-muted-foreground" />
            <Text>{exportBusy() ? "导出中…" : "导出 Markdown 成品"}</Text>
          </MenuItem>
          <MenuItem testID="more-filter-bot" class={MORE_MENU_ITEM} onSelect={() => onMoreSelect({ id: "filter-bot" })}>
            <Icon name="user" class="size-3.5 tint-muted-foreground" />
            <Text>{bot()?.name ? `只看 ${bot()!.name}` : "筛选这位专员"}</Text>
          </MenuItem>
        </Menu>
      </View>

      <Scroll testID="detail-scroll" ref={detailScroll} class="min-h-0 flex-1" fadingEdgeLength={12} scrollValue={detailScrollOffset}>
        <View class={`${compact() ? "px-4" : "px-8"} pb-16 pt-5`} style={body.style}>
          <View testID="detail-column" class="mx-auto w-full" style={{ maxWidth: panelW() >= 1280 ? 1040 : 920 }}>
            <If when={detailMode() === "doc"}>
              <View class="gap-6">
                <View>
                  <View class="flex-row items-center gap-2">
                    <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} size="sm" />
                    <Text class="shrink-0 text-small font-semibold text-foreground">{bot()?.name}</Text>
                    <Text class="truncate text-small text-muted-foreground">{bot()?.role}</Text>
                    <View class="flex-1" />
                    <StatusBadge state={task().state} pulse={running()} cancelled={task().cancelled === true} />
                  </View>

                  <Text
                    class={`mt-3 font-semibold leading-[1.32] tracking-[-0.02em] text-foreground ${task().title.length > 40 ? "text-[20px]" : "text-[24px]"}`}
                    style={{ numberOfLines: 3 }}
                  >
                    {task().title}
                  </Text>
                  <OriginalPromptDisclosure text={task().taskText} title={task().title} />

                  <View class="mt-3.5 flex-row flex-wrap items-center gap-x-4 gap-y-1">
                    <Text class="text-caption tabular-nums text-muted-foreground" style={{ fontFamily: MONO }}>
                      {`${elapsed(task())} 用时`}
                    </Text>
                    <If when={task().steps.length > 0}>
                      <Text class="text-caption tabular-nums text-faint">
                        {`· 进度 ${percent()}%`}
                      </Text>
                    </If>
                    <Text class="text-caption tabular-nums text-faint">
                      {`· ${formatTokens(task().tokens)} tokens`}
                    </Text>
                    <If when={task().cost > 0}>
                      <Text class="text-caption tabular-nums text-faint">{`· $${task().cost.toFixed(4)}`}</Text>
                    </If>
                  </View>
                  <If when={task().steps.length > 0 && (running() || queued())}>
                    <View class="mt-2.5">
                      <ProgressLine percent={percent} live={() => running() || queued()} />
                    </View>
                  </If>
                </View>

                {/* 审批前置：最需要用户拍板的事放在指标带正下方 */}
                <If when={task().state === "needs_approval"}>
                  <ApprovalCard task={task} />
                </If>

                <If when={task().state === "failed"}>
                  <FailureBlock task={task} />
                </If>

                <If when={task().deliberation !== undefined}>
                  <RoundtablePanel task={task} />
                </If>

                <If when={task().deliberation === undefined}>
                  <View class="gap-5">
                    <If when={running() || queued()}>
                      <LiveStreamPanel task={task} />
                    </If>

                    <If when={hasResult()}>
                      <ResultSection task={task} copied={copied} onCopy={() => copyText(task().resultText ?? "")} />
                    </If>

                    <TaskAgentOpsPanel task={task} />

                    <If when={!isViewer()}>
                      <FollowUpBar task={task} />
                    </If>
                  </View>
                </If>

                <DelegationTopology task={task} bots={() => bots()} panelW={panelW} onInspectSession={() => setDetailMode("session")} />
                <If when={task().deliberation === undefined && task().steps.length > 0}>
                  <View class="rounded-2xl border border-border/45 bg-secondary/10 px-4 py-3.5">
                    <View class="mb-1.5 flex-row items-baseline gap-2">
                      <Text class="text-small font-semibold text-foreground">执行轨迹</Text>
                      <Text class="text-caption tabular-nums text-faint">{`${task().steps.filter((s) => s.state === "done").length}/${task().steps.length}`}</Text>
                    </View>
                    <Each of={steps()} key={(s) => s.id}>
                      {(step, index) => <TimelineRow step={step} index={index()} />}
                    </Each>
                  </View>
                </If>

                <ChangesCard task={task} />

                <If when={(task().deliberation === undefined || task().deliberation?.status === "succeeded") && !isViewer()}>
                  <ContextBudgetCard task={task} />
                </If>

                <CollabSection task={task} />
              </View>
            </If>

            <If when={detailMode() === "session"}>
              <TaskSession task={task} />
            </If>
          </View>
        </View>
      </Scroll>
    </View>
  );
}

function KeyHint(props: { keys: string; label: string }) {
  return (
    <View class="flex-row items-center gap-1.5 rounded-full bg-secondary/60 px-2.5 py-1">
      <Kbd label={props.keys} />
      <Text class="text-small text-muted-foreground">{props.label}</Text>
    </View>
  );
}

function EmptyInspector() {
  const enter = springRise({ distance: 8 });
  return (
    <View class="relative flex-1 items-center justify-center overflow-hidden px-10" style={enter.style}>
      <PaperGrain />
      <View class="relative w-full max-w-[360px] items-center px-8 py-10">
        <Icon name="breeze-spark" class="size-5 tint-faint" />
        <Text class="mt-3 text-title font-semibold tracking-[-0.02em] text-foreground">挑一件事细看</Text>
        <Text class="mt-2 text-center text-small leading-relaxed text-muted-foreground">
          点左边任意一条任务，这里会摊开它的步骤、审批与最终结果。
        </Text>
        <View class="mt-6 flex-row items-center gap-2">
          <KeyHint keys="⌘K" label="命令" />
          <KeyHint keys="⌘F" label="搜索" />
          <KeyHint keys="⌘⏎" label="批准" />
        </View>
      </View>
    </View>
  );
}

export function Inspector() {
  const panelW = signal(760);
  return (
    <View
      class="min-w-0 flex-1 bg-card"
      onLayout={(e) => {
        const w = e.bounds.size.width;
        if (w > 0 && Math.abs(panelW() - w) > 0.5) panelW.set(w);
      }}
    >
      <If when={selectedTask()} else={<EmptyInspector />}>
        {(task) => <TaskDetail task={task} panelW={panelW} />}
      </If>
    </View>
  );
}
