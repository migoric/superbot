import { Text, View, type AnimatedNode } from "nsh";
import { Button as BaseButton, Menu, MenuItem, MenuSeparator, Tab, Tabs } from "nsh/base";
import { Button } from "../../../ui/controls/button";
import { Icon } from "../../../ui/icon";
import { MONO } from "../../../ui/foundation/type";
import { CSS_SPRING } from "../../../ui/foundation/motion";
import { HintTooltip } from "../../../ui/overlays/tooltip";
import { hapticSelection } from "../../../ui/foundation/native";
import {
  approve,
  botById,
  botFilter,
  canApproveTask,
  cancelTask,
  closeDetail,
  detailMode,
  detailTab,
  formatClock,
  isTaskActive,
  isViewer,
  openRenameTask,
  originStack,
  popOriginBack,
  prepareRedispatchEdit,
  redispatch,
  reject,
  setDetailMode,
  taskCancelling,
  taskCode,
  toggleArchiveTask,
  togglePinTask,
  view,
  type DetailTabId,
  type Task,
} from "../../state/store";
import { exportBusy, exportMarkdownFile } from "./result";
import { copyText } from "../views/session";

const MORE_MENU_POPUP =
  "min-w-[200px] origin-top-right rounded-[12px] border border-border/60 bg-popover/95 p-1.5 shadow-xl transition-[opacity,transform] duration-150 ease-out";
const MORE_MENU_START = "opacity-0 -translate-y-1 scale-[0.98]";
const MORE_MENU_END = "opacity-0 scale-[0.98]";
const MORE_MENU_ITEM =
  "h-8 flex-row items-center gap-2 rounded-lg px-2.5 text-small text-foreground transition-colors duration-100 hover:bg-accent focus:bg-accent active:bg-selected";

export function DetailTopBar(props: {
  task: () => Task;
  panelW: () => number;
  compactTitleOpacity: AnimatedNode;
  metaOpacity: AnimatedNode;
  onJumpTab: (id: DetailTabId) => void;
}) {
  const task = () => props.task();
  const compact = () => props.panelW() < 680;
  const bot = () => botById(task().botId);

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

  const originTop = () => originStack()[originStack().length - 1];

  return (
      <View class={`h-[50px] shrink-0 flex-row items-center gap-2 border-b border-border/50 ${compact() ? "px-3.5" : "px-5"}`}>
        <If when={originTop() !== undefined}>
          <BaseButton
            testID="origin-back"
            onPress={() => popOriginBack()}
            class="h-7 shrink-0 flex-row items-center rounded-md px-1.5 text-small hover:bg-secondary"
          >
            <Text class="text-caption font-medium text-primary">{`‹ 返回${originTop()?.label ?? "上一处"}`}</Text>
          </BaseButton>
        </If>
        <BaseButton
          testID="back-to-now"
          onPress={() => closeDetail()}
          class="h-7 shrink-0 flex-row items-center gap-0.5 rounded-md pe-1.5 ps-1 transition-colors hover:bg-secondary"
        >
          <Icon name="breeze-chevron-left" class="size-3.5 tint-muted-foreground" />
          <Text class="text-caption text-muted-foreground">收起</Text>
        </BaseButton>
        <BaseButton
          onPress={() => copyText(taskCode(task().id))}
          tooltip={<HintTooltip text="点击复制任务编号" placement="bottom" />}
          class="h-7 shrink-0 flex-row items-center rounded-md px-1 hover:bg-secondary"
        >
          <Text class="text-caption tabular-nums text-muted-foreground" style={{ fontFamily: MONO }}>
            {taskCode(task().id)}
          </Text>
        </BaseButton>

        <View class="relative h-full min-w-0 flex-1 justify-center">
          <View class="w-full" style={{ opacity: props.metaOpacity }}>
            <Text class="truncate text-caption tabular-nums text-faint">{`${formatClock(task().createdAt)} 创建`}</Text>
          </View>
          <View testID="detail-compact-title" class="absolute left-0 right-0 flex-row items-center" style={{ opacity: props.compactTitleOpacity, pointerEvents: "none" }}>
            <Text class="min-w-0 flex-1 truncate text-small font-medium text-foreground" style={{ numberOfLines: 1 }}>{task().title}</Text>
          </View>
        </View>

        <Tabs
          orientation="horizontal"
          accessibilityLabel="详情分段"
          class="h-8 shrink-0 flex-row items-center rounded-[8px] bg-secondary p-0.5"
          indicatorClass="inset-y-0.5 rounded-md bg-card"
          indicatorStyle={{ boxShadow: "0 1px 2px rgba(22, 28, 25, 0.08)" }}
        >
          <Tab
            testID="detail-mode-doc"
            selected={detailMode() === "doc" && detailTab() === "result"}
            onPress={() => props.onJumpTab("result")}
            class="h-7 flex-row items-center justify-center rounded-md px-2.5"
          >
            <Text class={`text-caption leading-4 ${detailMode() === "doc" && detailTab() === "result" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>结果</Text>
          </Tab>
          <Tab
            testID="detail-tab-process"
            selected={detailMode() === "doc" && detailTab() === "process"}
            onPress={() => props.onJumpTab("process")}
            class="h-7 flex-row items-center justify-center rounded-md px-2.5"
          >
            <Text class={`text-caption leading-4 ${detailMode() === "doc" && detailTab() === "process" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>过程</Text>
          </Tab>
          <Tab
            testID="detail-tab-changes"
            selected={detailMode() === "doc" && detailTab() === "changes"}
            onPress={() => props.onJumpTab("changes")}
            class="h-7 flex-row items-center justify-center rounded-md px-2.5"
          >
            <Text class={`text-caption leading-4 ${detailMode() === "doc" && detailTab() === "changes" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>
              变更
            </Text>
          </Tab>
          <Tab
            testID="detail-tab-collab"
            selected={detailMode() === "doc" && detailTab() === "collab"}
            onPress={() => props.onJumpTab("collab")}
            class="h-7 flex-row items-center justify-center rounded-md px-2.5"
          >
            <Text class={`text-caption leading-4 ${detailMode() === "doc" && detailTab() === "collab" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>协作</Text>
          </Tab>
        </Tabs>

        <BaseButton
          testID="detail-mode-session"
          accessibilityLabel="多专员会话流"
          tooltip={<HintTooltip text="多专员会话流" placement="bottom" />}
          onPress={() => {
            setDetailMode(detailMode() === "session" ? "doc" : "session");
          }}
          class={`h-8 shrink-0 flex-row items-center gap-1 rounded-[8px] px-2 transition-colors ${detailMode() === "session" ? "bg-selected" : "hover:bg-secondary"}`}
        >
          <Icon name="breeze-orbit" class={`size-3.5 ${detailMode() === "session" ? "tint-primary" : "tint-muted-foreground"}`} />
          <Text class={`text-caption leading-4 ${detailMode() === "session" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>会话</Text>
        </BaseButton>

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
              class="size-8 shrink-0 flex-row items-center justify-center rounded-[8px] hover:bg-secondary"
              style={{ transitionTimingFunction: CSS_SPRING.press }}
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

  );
}
