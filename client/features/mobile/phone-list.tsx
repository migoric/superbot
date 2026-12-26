/** 手机任务列表：筛选标签、任务卡片（内嵌拍板与长按菜单）与详情步骤行 */

import { BotAvatar } from "../../ui/avatar";
import { StatusBadge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { riseIn, waveDelay } from "../../ui/foundation/motion";
import { hapticSelection } from "../../ui/foundation/native";
import { approvalBlockReason, approve, botById, canApproveTask, cancelTask, counts, elapsed, filter, isViewer, redispatch, reject, selectTask, setFilter, taskMood, togglePinTask, type FilterId, type StepState, type Task, visibleTasks } from "../state/store";
import { signal, Text, View } from "nsh";
import { ContextMenu, MenuItem, MenuSeparator, type MenuButtonItem } from "nsh/base";

export const TABS: { id: FilterId; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "approval", label: "待批准" },
  { id: "running", label: "进行中" },
  { id: "done", label: "已结束" },
];

const STEP_LABEL: Record<StepState, string> = {
  pending: "待执行",
  running: "执行中",
  done: "完成",
  blocked: "等你批准",
  skipped: "已跳过",
  failed: "失败",
};

const STEP_DOT: Record<StepState, string> = {
  pending: "border border-input bg-transparent",
  running: "bg-running",
  done: "bg-done",
  blocked: "bg-approval",
  skipped: "bg-faint",
  failed: "bg-failed",
};

const RANK: Record<Task["state"], number> = {
  needs_approval: 0,
  running: 1,
  queued: 1,
  failed: 2,
  done: 3,
};

/** 手机列表的顺序：等你拍板的排最前，其次是进行中，最后是已经结束的；组内新的在上。 */

export function phoneList(): Task[] {
  return [...visibleTasks()].sort((a, b) => RANK[a.state] - RANK[b.state] || b.createdAt - a.createdAt);
}

export function metaLine(task: Task): string {
  const parts = [elapsed(task), `${task.tokens.toLocaleString("en-US")} tokens`];
  if (task.cost > 0) parts.push(`$${task.cost.toFixed(5)}`);
  return parts.join(" · ");
}

export function PhoneTab(props: { id: FilterId; label: string }) {
  const selected = () => filter() === props.id;
  const count = () => {
    const c = counts();
    if (props.id === "all") return c.all;
    if (props.id === "approval") return c.approval;
    if (props.id === "running") return c.running;
    return c.done;
  };
  return (
    <View
      testID={`phone-tab-${props.id}`}
      onPress={() => {
        if (!selected()) hapticSelection();
        setFilter(props.id);
      }}
      class="h-10 flex-col justify-end"
    >
      <View class="flex-row items-center gap-1">
        <Text class={`text-body transition-colors duration-200 ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
          {props.label}
        </Text>
        <If when={count() > 0}>
          <Text class={`text-small tabular-nums ${props.id === "approval" ? "text-approval" : "text-faint"}`}>
            {count()}
          </Text>
        </If>
      </View>
      <View
        class={`mt-1 h-[2px] w-full origin-left rounded-full bg-signal transition-transform ${
          selected() ? "scale-x-100" : "scale-x-0"
        }`}
        style={{ transitionTimingFunction: "spring(420, 30)", transitionDuration: 260 }}
      />
    </View>
  );
}

export function PhoneCard(props: { task: () => Task; index: number }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const firstPending = () => task().pending[0];
  const quiet = () => task().state === "done" || task().state === "failed";
  const enter = riseIn({ delay: waveDelay(props.index, 30), distance: 6, duration: 380 });

  const menuItems = (): MenuButtonItem[] => [
    ...(task().state === "needs_approval" && canApproveTask(task())
      ? [
          { id: "approve", label: "批准", icon: "checkmark.circle" },
          { id: "reject", label: "拒绝", icon: "xmark.circle", destructive: true },
        ]
      : []),
    ...(task().state === "failed" && !isViewer() ? [{ id: "redispatch", label: "再派一次", icon: "arrow.clockwise" }] : []),
    ...( (task().state === "running" || task().state === "queued" || task().state === "needs_approval") && !isViewer()
      ? [{ id: "cancel", label: "取消任务", icon: "xmark.circle", destructive: true }]
      : []),
    ...(!isViewer() ? [{ id: "pin", label: task().pinned ? "取消置顶" : "置顶", icon: "pin" }] : []),
    { id: "detail", label: "查看详情", icon: "doc.text.magnifyingglass" },
  ];

  const onMenuSelect = ({ id }: { id: string }) => {
    if (id === "approve") approve(task().id);
    else if (id === "reject") reject(task().id);
    else if (id === "redispatch") void redispatch(task().id);
    else if (id === "cancel") void cancelTask(task().id);
    else if (id === "pin") void togglePinTask(task().id);
    else if (id === "detail") selectTask(task().id);
  };

  const card = (
    <View class="bg-background" style={enter.style}>
      <View
        testID={`phone-task-${task().id}`}
        onPress={() => selectTask(task().id)}
        class="gap-1.5 px-4 pb-2.5 pt-3 transition-colors duration-150 active:bg-selected"
      >
        <View class="flex-row items-center gap-2">
          <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} size="sm" />
          <Text class="text-small font-medium text-foreground">{bot()?.name}</Text>
          <Text class="text-xs text-faint">{bot()?.role}</Text>
          <View class="flex-1" />
          <StatusBadge state={task().state} pulse={task().state === "running"} />
        </View>
        <Text
          class={`text-body font-medium leading-snug tracking-[-0.01em] ${quiet() ? "text-muted-foreground" : "text-foreground"}`}
          style={{ numberOfLines: 2 }}
        >
          {task().title}
        </Text>
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-small tabular-nums text-faint">{metaLine(task())}</Text>
          <If when={(task().collab?.assigneeName ?? "") !== ""}>
            <Text testID={`phone-assignee-${task().id}`} class="text-caption text-primary">{`负责人：${task().collab?.assigneeName ?? ""}`}</Text>
          </If>
        </View>
      </View>

      <If when={task().state === "needs_approval" && firstPending() !== undefined}>
        <View class="gap-2 px-4 pb-3">
          <Text class="text-xs leading-relaxed text-muted-foreground">
            {`${firstPending()?.action ?? ""}${firstPending()?.detail ? ` · ${firstPending()?.detail}` : ""}`}
          </Text>
          <If when={canApproveTask(task())} else={<Text class="text-xs text-muted-foreground">{approvalBlockReason(task())}</Text>}>
            <View class="flex-row gap-2">
              <Button label="批准" size="lg" class="flex-1" onPress={() => approve(task().id)} />
              <Button label="拒绝" size="lg" variant="secondary" class="flex-1" onPress={() => reject(task().id)} />
            </View>
          </If>
        </View>
      </If>
    </View>
  );

  // iOS：UIContextMenuInteraction 长按抬起卡片预览 + 原生触感 + SF Symbol 菜单
  return (
    <ContextMenu
      items={menuItems()}
      title={task().title}
      onSelect={onMenuSelect}
      presentation="sheet"
      trigger={card}
    >
      <If when={task().state === "needs_approval" && canApproveTask(task())}>
        <MenuItem class="h-11 flex-row items-center px-4 text-body text-foreground" onSelect={() => approve(task().id)}>
          <Text>批准</Text>
        </MenuItem>
        <MenuItem class="h-11 flex-row items-center px-4 text-body text-destructive" onSelect={() => reject(task().id)}>
          <Text>拒绝</Text>
        </MenuItem>
        <MenuSeparator class="mx-3 my-1 h-px bg-border/70" />
      </If>
      <MenuItem class="h-11 flex-row items-center px-4 text-body text-foreground" onSelect={() => selectTask(task().id)}>
        <Text>查看详情</Text>
      </MenuItem>
    </ContextMenu>
  );
}

export function PhoneSteps(props: { task: () => Task }) {
  const steps = () => props.task().steps;
  return (
    <If when={steps().length > 0}>
      <View class="gap-0.5">
        <Text class="pb-1 text-xs font-medium text-faint">步骤</Text>
        <Each of={steps()} key={(s) => s.id}>
          {(step) => (
            <View class="h-8 flex-row items-center gap-2.5">
              <View class="relative size-2 items-center justify-center">
                <If when={step().state === "running"}>
                  <View class="absolute size-2 rounded-full bg-running/45 animate-ping" />
                </If>
                <View class={`size-[6px] rounded-full ${STEP_DOT[step().state]}`} />
              </View>
              <Text
                class={`flex-1 truncate text-body ${
                  step().state === "running" || step().state === "blocked" ? "font-medium text-foreground" : "text-foreground"
                }`}
              >
                {step().label}
              </Text>
              <Text class={`text-xs ${step().state === "blocked" ? "text-approval" : "text-faint"}`}>
                {STEP_LABEL[step().state]}
              </Text>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
