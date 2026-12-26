import { Scroll, Text, View, signal } from "nsh";
import type { MenuButtonItem } from "nsh/base";
import { Button as BaseButton, ContextMenu, Dialog, Input, MenuItem, MenuSeparator } from "nsh/base";
import { BotAvatar } from "../../ui/avatar";
import { ProgressiveBlur } from "../../ui/blur";
import { Icon } from "../../ui/icon";
import { springRise, waveDelay } from "../../ui/foundation/motion.ts";
import { hapticSelection } from "../../ui/foundation/native.ts";
import { Button } from "../../ui/button";
import {
  actionError,
  approve,
  botById,
  canApproveTask,
  collabState,
  isViewer,
  botFilter,
  taskMood,
  cancelTask,
  closeRenameTask,
  connection,
  elapsed,
  isTaskActive,
  openRenameTask,
  openTaskInDesktop,
  hasMoreOlder,
  loadOlderTasks,
  query,
  redispatch,
  reject,
  selectedId,
  selectedTask,
  selectTask,
  submitRenameTask,
  summaryOf,
  taskRenameDraft,
  taskRenameSaving,
  taskRenamingId,
  tasks,
  toggleArchiveTask,
  togglePinTask,
  view,
  visibleTasks,
  type Task,
} from "../state/store";

/**
 * 任务流水（v32「清风」）：软圆角白瓷行 + 莫兰迪角色图标头像。
 * 选中行是一整块淡青薄雾色（无边框黑线），右侧用状态圆点或「待批」琥珀胶囊提示。
 */

const SECTIONS: { id: string; title: string; match: (t: Task) => boolean }[] = [
  { id: "approval", title: "待你拍板", match: (t) => t.state === "needs_approval" },
  { id: "running", title: "正在执行", match: (t) => t.state === "running" || t.state === "queued" },
  { id: "ended", title: "已结束", match: (t) => t.state === "done" || t.state === "failed" },
];

const MENU_POPUP =
  "min-w-[188px] origin-top-left rounded-2xl border border-border/60 bg-popover/85 p-1.5 shadow-xl transition-[opacity,transform] duration-150 ease-out";
const MENU_START = "opacity-0 -translate-y-1 scale-[0.98]";
const MENU_END = "opacity-0 scale-[0.98]";
const MENU_ITEM =
  "h-8 flex-row items-center gap-2 rounded-xl px-2.5 text-small text-foreground transition-colors duration-100 hover:bg-accent focus:bg-accent active:bg-selected";

/** 「我负责」本地筛选：跨列表视图保留开关状态 */
export const onlyMine = signal(false);

const listBaseTasks = (): Task[] => {
  const mine = onlyMine();
  if (!mine) return visibleTasks();
  const myId = collabState()?.me.id ?? "host-owner";
  return visibleTasks().filter((t) => (t.collab?.assigneeId ?? null) === myId);
};

function TaskRow(props: { task: () => Task; index: number }) {
  const task = () => props.task();
  const selected = () => view() === "tasks" && selectedTask()?.id === task().id;
  const waiting = () => task().state === "needs_approval";
  const bot = () => botById(task().botId);
  const enter = springRise({ delay: waveDelay(props.index, 24), distance: 8 });

  // iOS / Android 使用系统菜单（iOS 为 UIContextMenuInteraction 长按抬起预览 + SF Symbols）；
  // 桌面端 items 参数自动忽略，走下方带图标的 MenuItem 与 macOS menu 材质浮层。
  const systemItems = (): MenuButtonItem[] => [
    ...(task().state === "needs_approval" && canApproveTask(task())
      ? [
          { id: "approve", label: "批准", icon: "checkmark.circle" },
          { id: "reject", label: "拒绝", icon: "xmark.circle", destructive: true },
        ]
      : []),
    ...(task().state === "failed" && !isViewer() ? [{ id: "redispatch", label: "再派一次", icon: "arrow.clockwise" }] : []),
    ...(isTaskActive(task()) && !isViewer() ? [{ id: "cancel", label: "取消任务", icon: "xmark.circle", destructive: true }] : []),
    { id: "detail", label: "查看详情", icon: "doc.text.magnifyingglass" },
    ...(!isViewer() ? [
      { id: "pin", label: task().pinned ? "取消置顶" : "置顶", icon: "pin" },
      { id: "rename", label: "重命名", icon: "pencil" },
      { id: "archive", label: task().archived ? "取消归档" : "归档", icon: "archivebox" },
    ] : []),
    {
      id: "filter-bot",
      label: bot()?.name ? `只看 ${bot()!.name}` : "只看这位专员",
      icon: "person.crop.circle",
    },
  ];

  const runSystemItem = ({ id }: { id: string }) => {
    if (id === "approve") approve(task().id);
    else if (id === "reject") reject(task().id);
    else if (id === "redispatch") void redispatch(task().id);
    else if (id === "cancel") void cancelTask(task().id);
    else if (id === "pin") void togglePinTask(task().id);
    else if (id === "rename") openRenameTask(task().id);
    else if (id === "archive") void toggleArchiveTask(task().id);
    else if (id === "detail") {
      hapticSelection();
      openTaskInDesktop(task().id);
    } else if (id === "filter-bot") {
      hapticSelection();
      botFilter.set(botFilter() === task().botId ? null : task().botId);
    }
  };

  const row = (
    <View class="px-2.5 pb-0.5" style={enter.style}>
      <BaseButton
        testID={`task-${task().id}`}
        onPress={() => {
          if (!selected()) hapticSelection();
          selectTask(task().id);
        }}
        class={`w-full flex-row items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition-colors duration-150 ${
          selected() ? "bg-selected" : "hover:bg-secondary/70"
        }`}
      >
        <BotAvatar
          hue={bot()?.hue ?? 1}
          mood={taskMood(task())}
          name={bot()?.name}
          botId={bot()?.id}
          size="sm"
        />
        <View class="min-w-0 flex-1 gap-1">
          <Text
            class={`truncate text-body leading-5 ${selected() ? "font-semibold" : "font-medium"} text-foreground`}
            style={{ numberOfLines: 1 }}
          >
            {task().title}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <Text class="shrink-0 text-caption leading-4 text-muted-foreground">{bot()?.name ?? "中枢"}</Text>
            <Text class="shrink-0 text-caption leading-4 text-faint">·</Text>
            <If when={task().pinned === true}>
              <Text class="shrink-0 text-[10px] font-medium leading-4 text-signal-ink">置顶</Text>
              <Text class="shrink-0 text-caption leading-4 text-faint">·</Text>
            </If>
            <If when={task().source === "automation"}>
              <View class="shrink-0 rounded bg-signal/10 px-1.5 py-px">
                <Text class="text-[10px] font-medium leading-4 text-signal-ink">定时</Text>
              </View>
            </If>
            <If when={(task().collab?.assigneeName ?? "") !== ""}>
              <View class="shrink-0 rounded bg-primary/10 px-1.5 py-px">
                <Text testID={`task-assignee-badge-${task().id}`} class="text-[10px] font-medium leading-4 text-primary">{task().collab?.assigneeName ?? ""}</Text>
              </View>
            </If>
            <If when={(task().collab?.notesCount ?? 0) > 0}>
              <Text testID={`task-notes-badge-${task().id}`} class="shrink-0 text-[10px] leading-4 text-muted-foreground">{`备注 ${task().collab?.notesCount ?? 0}`}</Text>
            </If>
            <Text
              class={`min-w-0 flex-1 truncate text-caption leading-4 ${task().state === "failed" ? "text-muted-foreground" : "text-faint"}`}
              style={{ numberOfLines: 1 }}
            >
              {summaryOf(task())}
            </Text>
          </View>
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <If
            when={waiting()}
            else={
              <View class="flex-row items-center gap-1.5">
                <If when={task().state === "failed"}>
                  <View class={`size-1.5 rounded-full ${task().cancelled ? "bg-faint" : "bg-failed"}`} />
                </If>
                <Text class="text-caption tabular-nums leading-4 text-faint">{elapsed(task())}</Text>
              </View>
            }
          >
            <View class="flex-row items-center gap-1">
              <View class="size-1.5 rounded-full bg-approval" />
              <Text class="text-caption font-medium leading-4 text-approval">待批</Text>
            </View>
          </If>
        </View>
      </BaseButton>
    </View>
  );

  return (
    <ContextMenu
      items={systemItems()}
      title={task().title}
      onSelect={runSystemItem}
      popupClass={MENU_POPUP}
      popupMacos={{ backdrop: { material: "menu", blending: "behindWindow", state: "active" } }}
      popupStartingClass={MENU_START}
      popupEndingClass={MENU_END}
      backdropClass="bg-black/15"
      trigger={row}
    >
      <If when={task().state === "needs_approval" && canApproveTask(task())}>
        <MenuItem
          class={MENU_ITEM}
          onSelect={() => approve(task().id)}
        >
          <Icon name="check" class="size-3.5 tint-foreground" />
          <Text>批准</Text>
        </MenuItem>
        <MenuItem class={MENU_ITEM} destructive onSelect={() => reject(task().id)}>
          <Icon name="x" class="size-3.5 tint-destructive" />
          <Text class="text-destructive">拒绝</Text>
        </MenuItem>
        <MenuSeparator class="mx-2 my-1 h-px bg-border/70" />
      </If>
      <If when={task().state === "failed" && !isViewer()}>
        <MenuItem class={MENU_ITEM} onSelect={() => void redispatch(task().id)}>
          <Icon name="breeze-refresh" class="size-3.5 tint-muted-foreground" />
          <Text>再派一次</Text>
        </MenuItem>
        <MenuSeparator class="mx-2 my-1 h-px bg-border/70" />
      </If>
      <If when={isTaskActive(task()) && !isViewer()}>
        <MenuItem testID={`menu-cancel-${task().id}`} class={MENU_ITEM} onSelect={() => void cancelTask(task().id)}>
          <Icon name="x" class="size-3.5 tint-destructive" />
          <Text class="text-destructive">取消任务</Text>
        </MenuItem>
      </If>
      <MenuItem class={MENU_ITEM} onSelect={() => selectedId.set(task().id)}>
        <Icon name="breeze-chevron-right" class="size-3.5 tint-muted-foreground" />
        <Text>查看详情</Text>
      </MenuItem>
      <If when={!isViewer()}>
        <MenuSeparator class="mx-2 my-1 h-px bg-border/70" />
        <MenuItem class={MENU_ITEM} onSelect={() => void togglePinTask(task().id)}>
          <Icon name="pin" class="size-3.5 tint-muted-foreground" />
          <Text>{task().pinned ? "取消置顶" : "置顶"}</Text>
        </MenuItem>
        <MenuItem class={MENU_ITEM} onSelect={() => openRenameTask(task().id)}>
          <Icon name="pencil" class="size-3.5 tint-muted-foreground" />
          <Text>重命名</Text>
        </MenuItem>
        <MenuItem testID={`menu-archive-${task().id}`} class={MENU_ITEM} onSelect={() => void toggleArchiveTask(task().id)}>
          <Icon name="archive" class="size-3.5 tint-muted-foreground" />
          <Text>{task().archived ? "取消归档" : "归档"}</Text>
        </MenuItem>
        <MenuSeparator class="mx-2 my-1 h-px bg-border/70" />
      </If>
      <MenuItem
        class={MENU_ITEM}
        onSelect={() => {
          botFilter.set(botFilter() === task().botId ? null : task().botId);
        }}
      >
        <Icon name="user" class="size-3.5 tint-muted-foreground" />
        <Text>{`只看 ${bot()?.name ?? "这位专员"}`}</Text>
      </MenuItem>
    </ContextMenu>
  );
}

function Section(props: { id: string; title: string; match: (t: Task) => boolean }) {
  const rows = () => listBaseTasks().filter(props.match);
  const amber = () => props.id === "approval";
  return (
    <If when={rows().length > 0}>
      <View class="pt-3.5">
        <View class="h-6 flex-row items-center gap-1.5 px-4 pb-1">
          <Text class={`shrink-0 text-caption font-medium ${amber() ? "text-approval" : "text-muted-foreground"}`}>
            {props.title}
          </Text>
          <Text class="shrink-0 text-caption tabular-nums text-faint">
            {rows().length}
          </Text>
        </View>
        <View>
          <Each of={rows()} key={(t) => t.id}>
            {(task, index) => <TaskRow task={task} index={index()} />}
          </Each>
        </View>
      </View>
    </If>
  );
}

function Skeleton() {
  return (
    <If when={connection() === "connecting" && tasks().length === 0}>
      <View class="gap-2.5 px-5 pt-5">
        <Each of={[0, 1, 2]} key={(n) => String(n)}>
          {(n) => (
            <View class="flex-row items-center gap-3 rounded-2xl bg-secondary/35 p-3">
              <View class="size-[26px] shrink-0 rounded-[9px] bg-secondary animate-pulse" />
              <View class="min-w-0 flex-1 flex-col gap-2">
                <View class={`h-3 rounded-full bg-secondary animate-pulse ${n() === 0 ? "w-40" : n() === 1 ? "w-32" : "w-44"}`} />
                <View class="h-2.5 w-24 rounded-full bg-secondary animate-pulse" />
              </View>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

function Empty() {
  const searching = () => query().trim().length > 0 || onlyMine();
  const enter = springRise({ distance: 6 });
  return (
    <If when={listBaseTasks().length === 0 && connection() !== "connecting"}>
      <View class="items-center px-6 py-14" style={enter.style}>
        <Text class="text-body font-semibold text-foreground">{searching() ? "没有匹配的任务" : "这里还没有任务"}</Text>
        <Text class="mt-1.5 text-center text-small leading-relaxed text-muted-foreground">
          {onlyMine() && !query().trim() ? "「我负责」筛选开启中，还没有指派给你的任务" : searching() ? "换个关键词，或者清空搜索" : "在上面输入一句话，或点右上角「快捷派活」，它就会出现在这里"}
        </Text>
      </View>
    </If>
  );
}

function RenameDialog() {
  return (
    <Dialog
      open={taskRenamingId() !== null}
      animation="fade"
      onOpenChange={(e) => {
        if (!e.open) closeRenameTask();
      }}
      backdropClass="bg-black/30"
      accessibilityLabel="重命名任务"
      class="relative m-auto w-[420px] max-w-[90%]"
    >
      <View class="gap-3 rounded-2xl border border-border/60 bg-popover p-5">
        <Text class="text-body font-semibold text-popover-foreground">重命名任务</Text>
        <Text class="text-caption text-muted-foreground">只改界面上的显示名，不动原始派活内容与执行记录。</Text>
        <Input
          testID="task-rename-input"
          value={taskRenameDraft()}
          onChange={({ value }) => taskRenameDraft.set(value)}
          onSubmit={() => void submitRenameTask()}
          submitBehavior="submit"
          class="h-10 rounded-xl border border-border bg-background/60 px-3 text-body text-foreground placeholder:text-faint"
        />
        <View class="flex-row items-center justify-end gap-2 pt-1">
          <Button label="取消" variant="ghost" size="sm" onPress={closeRenameTask} disabled={taskRenameSaving()} />
          <Button
            testID="task-rename-save"
            label={taskRenameSaving() ? "保存中…" : "保存"}
            size="sm"
            disabled={taskRenameSaving() || taskRenameDraft().trim().length === 0}
            onPress={() => void submitRenameTask()}
          />
        </View>
      </View>
    </Dialog>
  );
}

export function TaskList() {
  return (
    <View class="relative min-h-0 flex-1">
      <If when={actionError() !== null}>
        <View class="mx-3 mb-1 flex-row items-center gap-2 rounded-xl bg-destructive/10 px-3 py-2">
          <Text testID="task-action-error" class="min-w-0 flex-1 text-small text-destructive">{actionError() ?? ""}</Text>
          <BaseButton onPress={() => actionError.set(null)} class="flex-row size-5 items-center justify-center rounded-md hover:bg-destructive/10">
            <Icon name="breeze-x" class="size-3 tint-destructive" />
          </BaseButton>
        </View>
      </If>
      <Scroll class="min-h-0 flex-1" fadingEdgeLength={8}>
        <View class="pb-5 pt-1.5">
          <Skeleton />
          <Each of={SECTIONS} key={(s) => s.id}>
            {(section) => <Section id={section().id} title={section().title} match={section().match} />}
          </Each>
          <Empty />
          <If when={hasMoreOlder()}>
            <View class="items-center pt-2">
              <Button testID="load-more-tasks" label="加载更早的任务" variant="ghost" size="sm" onPress={() => void loadOlderTasks()} />
            </View>
          </If>
        </View>
      </Scroll>
      <ProgressiveBlur radius={14} height={26} edge="top" />
      <RenameDialog />
    </View>
  );
}
