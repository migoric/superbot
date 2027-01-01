import { Scroll, signal, Text, View } from "nsh";
import type { MenuButtonItem } from "nsh/base";
import { Button as BaseButton, ContextMenu, Dialog, Input, MenuItem, MenuSeparator } from "nsh/base";
import { Icon } from "../../../ui/icon";
import { MONO } from "../../../ui/foundation/type";
import { BotAvatar } from "../../../ui/brand/avatar";
import { statusWordOf } from "../content/status-copy";
import { springRise, waveDelay } from "../../../ui/foundation/motion";
import { hapticSelection } from "../../../ui/foundation/native";
import { Button } from "../../../ui/controls/button";
import {
  actionError,
  archivingFailed,
  archiveFailedTasks,
  approve,
  botById,
  canApproveTask,
  collabState,
  isViewer,
  botFilter,
  cancelTask,
  closeRenameTask,
  connection,
  elapsed,
  formatClock,
  isTaskActive,
  openRenameTask,
  openTaskInDesktop,
  hasMoreOlder,
  onlyMine,
  loadOlderTasks,
  query,
  redispatch,
  reject,
  selectedId,
  selectedTask,
  selectTask,
  submitRenameTask,
  taskRenameDraft,
  taskRenameSaving,
  taskRenamingId,
  tasks,
  toggleArchiveTask,
  togglePinTask,
  view,
  visibleTasks,
  type Task,
  taskMood,
} from "../../state/store";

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
  "min-w-[188px] origin-top-left rounded-lg border border-border/60 bg-popover/85 p-1.5 shadow-xl transition-[opacity,transform] duration-150 ease-out";
const MENU_START = "opacity-0 -translate-y-1 scale-[0.98]";
const MENU_END = "opacity-0 scale-[0.98]";
const MENU_ITEM =
  "h-8 flex-row items-center gap-2 rounded-md px-2.5 text-small text-foreground transition-colors duration-100 hover:bg-accent focus:bg-accent active:bg-selected";

/** 「我负责」筛选信号统一由 board-store 持有；此处再导出兼容旧 import 路径 */
export { onlyMine };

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
    <View class="px-2 py-0.5" style={enter.style}>
      <BaseButton
        testID={`task-${task().id}`}
        onPress={() => {
          if (!selected()) hapticSelection();
          selectTask(task().id);
        }}
        class={`relative w-full flex-row items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-150 ${
          selected() ? "bg-selected" : "hover:bg-foreground/[0.05]"
        }`}
      >
        <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} pixelSize={34} />
        <View class="min-w-0 flex-1 gap-0.5">
          <Text
            class="truncate text-body font-medium leading-[18px] text-foreground"
            style={{ numberOfLines: 1 }}
          >
            {task().title}
          </Text>
          {/* 第二行只留「两字状态词 + 专员」；角色状态由左侧头像表情与小圆点表达 */}
          <View class="flex-row items-center gap-1.5">
            <Text class="shrink-0 text-caption leading-4 text-muted-foreground">{statusWordOf(task())}</Text>
            <Text class="shrink-0 text-caption leading-4 text-faint">·</Text>
            <Text class="shrink-0 text-caption leading-4 text-muted-foreground">{bot()?.name ?? "中枢"}</Text>
            <If when={task().pinned === true}>
              <Text class="shrink-0 text-caption leading-4 text-faint">·</Text>
              <Text class="shrink-0 text-caption leading-4 text-faint">置顶</Text>
            </If>
            <If when={task().source === "automation" || task().taskSource === "automation"}>
              <Text class="shrink-0 text-caption leading-4 text-faint">·</Text>
              <Text class="shrink-0 text-caption leading-4 text-faint">定时</Text>
            </If>
            <If when={(task().collab?.assigneeName ?? "") !== ""}>
              <Text testID={`task-assignee-badge-${task().id}`} class="shrink-0 text-caption leading-4 text-muted-foreground">
                {`· ${task().collab?.assigneeName ?? ""}`}
              </Text>
            </If>
            <If when={(task().collab?.notesCount ?? 0) > 0}>
              <Text testID={`task-notes-badge-${task().id}`} class="shrink-0 text-caption leading-4 text-faint">{`· 备注 ${task().collab?.notesCount ?? 0}`}</Text>
            </If>
          </View>
        </View>

        <Text class="shrink-0 text-caption tabular-nums leading-4 text-faint" style={{ fontFamily: MONO }}>
          {task().state === "done" || task().state === "failed"
            ? formatClock(task().finishedAt ?? task().createdAt)
            : elapsed(task())}
        </Text>
      </BaseButton>
    </View>
  );

  return (
    <ContextMenu
      items={systemItems()}
      title={task().title}
      onSelect={runSystemItem}
      popupClass={MENU_POPUP}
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

function FailedArchiveButton() {
  const confirmArchive = signal(false);
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  const failedCount = () => tasks().filter((t) => t.state === "failed" && !t.archived).length;
  return (
    <If when={failedCount() > 0 && !isViewer()}>
      <View class="flex-row items-center gap-1">
        <If when={confirmArchive()}>
          <BaseButton testID="archive-failed-cancel" onPress={() => confirmArchive.set(false)} class="h-5 flex-row items-center rounded-sm px-1 hover:bg-secondary">
            <Text class="text-caption text-muted-foreground">取消</Text>
          </BaseButton>
        </If>
        <BaseButton
          testID="archive-failed-btn"
          disabled={archivingFailed()}
          onPress={() => {
            if (!confirmArchive()) {
              confirmArchive.set(true);
              if (confirmTimer) clearTimeout(confirmTimer);
              confirmTimer = setTimeout(() => confirmArchive.set(false), 5000);
              return;
            }
            confirmArchive.set(false);
            void archiveFailedTasks();
          }}
          class="h-5 flex-row items-center rounded-sm px-1 hover:bg-secondary"
        >
          <Text class={`text-caption ${confirmArchive() ? "font-medium text-destructive" : "text-faint"}`}>
            {archivingFailed() ? "归档中…" : confirmArchive() ? `确认归档 ${failedCount()} 条失败？` : `归档 ${failedCount()} 条失败`}
          </Text>
        </BaseButton>
      </View>
    </If>
  );
}

function Section(props: { id: string; title: string; match: (t: Task) => boolean }) {
  const rows = () => listBaseTasks().filter(props.match);
  const dotColor = () => (props.id === "approval" ? "bg-approval" : props.id === "running" ? "bg-primary" : "");
  return (
    <If when={rows().length > 0}>
      <View class="pt-2.5">
        <View class="h-6 flex-row items-center justify-between px-4 pb-0.5">
          <View class="flex-row items-center gap-1.5">
            <If when={props.id !== "ended"}>
              <View class={`size-1.5 rounded-full ${dotColor()}`} />
            </If>
            <Text class="shrink-0 text-caption font-semibold text-muted-foreground">{props.title}</Text>
          </View>
          <View class="flex-row items-center gap-2">
            <If when={props.id === "ended"}>
              <FailedArchiveButton />
            </If>
            <Text class="shrink-0 text-caption tabular-nums text-faint">{rows().length}</Text>
          </View>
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
            <View class="flex-row items-center gap-3 rounded-lg bg-secondary/35 p-3">
              <View class="size-[26px] shrink-0 rounded-sm bg-secondary animate-pulse" />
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
      <View class="items-center px-6 py-10" style={enter.style}>
        <View class="mb-3"><BotAvatar botId="assistant" name="中枢" hue={1} mood="idle" pixelSize={56} /></View>
        <Text class="mt-1 text-body font-semibold text-foreground">{searching() ? "没有匹配的任务" : "这里还没有任务"}</Text>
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
      <View class="gap-3 rounded-lg border border-border/60 bg-popover p-5">
        <Text class="text-body font-semibold text-popover-foreground">重命名任务</Text>
        <Text class="text-caption text-muted-foreground">只改界面上的显示名，不动原始派活内容与执行记录。</Text>
        <Input
          testID="task-rename-input"
          value={taskRenameDraft()}
          onChange={({ value }) => taskRenameDraft.set(value)}
          onSubmit={() => void submitRenameTask()}
          submitBehavior="submit"
          class="h-10 rounded-md border border-border bg-background/60 px-3 text-body text-foreground placeholder:text-faint"
        />
        <View class="flex-row items-center justify-end gap-2 pt-1">
          <Button label="取消" variant="ghost" size="sm" onPress={closeRenameTask} disabled={taskRenameSaving()} />
          <Button variant="primary"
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
        <View class="mx-3 mb-1 flex-row items-center gap-2 rounded-md bg-destructive/10 px-3 py-2">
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
      <RenameDialog />
    </View>
  );
}
