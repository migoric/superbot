import { AlertDialog, Input, Menu, MenuItem, Button as BaseButton } from "nsh/base";
import { Clipboard, Scroll, Text, View, effect, signal } from "nsh";
import type { ViewStyle } from "nsh";
import { BotAvatar } from "../../../ui/brand/avatar";
import { Icon } from "../../../ui/icon";
import { ProgressLine } from "../../../ui/controls/progress";
import { MarkdownBody } from "../../board/content/markdown-body";
import { TaskSession } from "../../board/views/session";
import { RoundtablePanel } from "../../board/topology/deliberation";
import { OriginalPromptDisclosure } from "../../board/inspector";
import { fetchTaskChanges, fetchTaskDiff, postTaskExport } from "../../core/api/client";
import type { TaskChangesDto } from "../../core/api/client";
import {
  botById,
  botFilter,
  cancelTask,
  cleanErrorText,
  closeRenameTask,
  detailOpen,
  executePlan,
  isTaskActive,
  isViewer,
  openRenameTask,
  prepareRedispatchEdit,
  progressOf,
  redispatch,
  submitRenameTask,
  taskCancelling,
  taskRenameDraft,
  taskRenamingId,
  taskRenameSaving,
  toggleArchiveTask,
  togglePinTask,
  type Task,
} from "../../state/store";
import { PhoneSteps, durationLabel } from "../phone-list";
import { DetailApprovalCard, PhoneChangesPanel, PhoneCollabSection, PhoneFollowUp, PhoneVerificationCard } from "./phone-detail-cards";
import { openPhoneDispatch, phoneDetailTab } from "../model/phone-state";
import { SHADOW_ROW } from "../../../ui/foundation/atmosphere";

const detailNotice = signal("");
const detailNoticeError = signal(false);

function showDetailNotice(msg: string, isError = false): void {
  detailNoticeError.set(isError);
  detailNotice.set(msg);
}

const MENU_ITEM_CLASS = "min-h-[44px] flex-row items-center gap-2.5 rounded-md px-3 text-small text-foreground active:bg-secondary";

function DetailSegment(props: { id: "doc" | "changes" | "session"; label: string; testID: string }) {
  const on = () => phoneDetailTab() === props.id;
  return (
    <BaseButton
      testID={props.testID}
      onPress={() => phoneDetailTab.set(props.id)}
      class={`h-8 min-w-[60px] flex-row items-center justify-center rounded-sm px-2.5 ${on() ? "bg-card" : "bg-transparent"}`}
      style={on() ? { boxShadow: SHADOW_ROW } : undefined}
    >
      <Text class={`text-xs ${on() ? "font-semibold text-foreground" : "font-medium text-muted-foreground"}`}>{props.label}</Text>
    </BaseButton>
  );
}

async function confirmCancelTask(t: Task): Promise<void> {
  const res = await AlertDialog.show({
    title: "取消这条任务？",
    description: "专员会停止当前执行，已产出的内容会保留在记录里。",
    presentation: "actionSheet",
    actions: [
      { id: "cancel_task", label: "取消任务", role: "destructive" },
      { id: "keep", label: "继续运行", role: "cancel" },
    ],
  }).catch(() => ({ action: null }));
  if (res.action !== "cancel_task") return;
  await cancelTask(t.id);
  showDetailNotice("已取消这条任务");
}

async function copyResultText(t: Task): Promise<void> {
  const text = (t.resultText ?? "").trim();
  if (!text) {
    showDetailNotice("当前还没有可复制的交付正文", true);
    return;
  }
  await Clipboard.writeText(text).then(
    () => showDetailNotice("结果正文已复制到手机剪贴板，可直接粘贴"),
    () => showDetailNotice("复制失败，请稍后重试", true),
  );
}

export function PhoneDetail(props: { task: () => Task; embedded?: boolean; topBarStyle?: ViewStyle }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const percent = () => progressOf(task());
  const changesData = signal<TaskChangesDto | null>(null);
  const changesTaskId = signal("");
  const selectedDiffFile = signal<string | null>(null);
  const diffText = signal("");
  const loadingDiff = signal(false);
  let lastDetailId = "";

  effect(() => {
    const id = task().id;
    if (id === lastDetailId) return;
    lastDetailId = id;
    phoneDetailTab.set("doc");
    detailNotice.set("");
    changesData.set(null);
    selectedDiffFile.set(null);
    diffText.set("");
    changesTaskId.set(id);
    void fetchTaskChanges(id)
      .then((c) => {
        if (changesTaskId() === id) changesData.set(c);
      })
      .catch(() => undefined);
  });

  const hasChanges = () => (changesData()?.files.length ?? 0) > 0;
  const activeTab = () => {
    const tab = phoneDetailTab();
    if (tab === "changes" && !hasChanges()) return "doc";
    return tab;
  };

  const selectDiffFile = (file: string) => {
    selectedDiffFile.set(file);
    diffText.set("");
    loadingDiff.set(true);
    void fetchTaskDiff(task().id, file)
      .then((d) => {
        if (selectedDiffFile() === file) diffText.set(d.diff);
      })
      .catch((e) => {
        if (selectedDiffFile() === file) diffText.set(e instanceof Error ? e.message : "读取 diff 失败");
      })
      .finally(() => loadingDiff.set(false));
  };

  return (
    <View class="flex-1 bg-transparent">
      {/* 顶栏：返回 + iOS 分段选择器（详情/改动/会话）+ 44pt 原生自适应更多菜单 */}
      <View testID="phone-detail-topbar" class={`flex-row items-center justify-between border-b border-border/40 ${props.topBarStyle?.position === "absolute" ? "border-b-0" : "px-3"}`} style={props.topBarStyle}>
        <If when={!props.embedded} else={<If when={props.topBarStyle?.position !== "absolute"} else={<View />}><View class="w-2" /></If>}>
          <View
            testID="phone-back"
            onPress={() => detailOpen.set(false)}
            class="min-h-[44px] flex-row items-center gap-0.5 rounded-md pe-2 active:bg-secondary/60"
          >
            <Icon name="chevron-left" class="size-5 tint-primary" />
            <Text class="text-small font-medium text-primary">返回</Text>
          </View>
        </If>
        <View class="flex-row rounded-sm bg-secondary/90 p-0.5">
          <DetailSegment id="doc" label="详情" testID="detail-mode-doc" />
          <If when={hasChanges()}>
            <DetailSegment id="changes" label="改动" testID="detail-mode-changes" />
          </If>
          <DetailSegment id="session" label="会话" testID="detail-mode-session" />
        </View>
        <Menu
          presentation="auto"
          placement="bottom"
          align="end"
          offset={4}
          popupClass="min-w-[228px] rounded-lg border border-border/60 bg-popover p-1.5 shadow-xl"
          trigger={
            <BaseButton testID="phone-task-more" accessibilityLabel="更多任务操作" class="size-11 flex-row items-center justify-center rounded-full">
              <Icon name="breeze-more" class="size-5 tint-foreground" />
            </BaseButton>
          }
        >
          <If when={(task().resultText ?? "").trim().length > 0}>
            <MenuItem testID="phone-more-copy" onSelect={() => void copyResultText(task())} class={MENU_ITEM_CLASS}>
              <Icon name="copy" class="size-4 tint-muted-foreground" />
              <Text class="text-small text-foreground">复制结果正文</Text>
            </MenuItem>
          </If>
          <If when={!isViewer()}>
            <MenuItem testID="phone-more-pin" onSelect={() => void togglePinTask(task().id)} class={MENU_ITEM_CLASS}>
              <Icon name="pin" class="size-4 tint-muted-foreground" />
              <Text class="text-small text-foreground">{task().pinned ? "取消置顶" : "置顶到列表前面"}</Text>
            </MenuItem>
            <MenuItem testID="phone-more-rename" onSelect={() => openRenameTask(task().id)} class={MENU_ITEM_CLASS}>
              <Icon name="pencil" class="size-4 tint-muted-foreground" />
              <Text class="text-small text-foreground">重命名任务</Text>
            </MenuItem>
            <MenuItem
              testID="phone-more-edit-redispatch"
              onSelect={() => {
                void prepareRedispatchEdit(task().id).then(() => {
                  detailOpen.set(false);
                  openPhoneDispatch("fan");
                });
              }}
              class={MENU_ITEM_CLASS}
            >
              <Icon name="square-pen" class="size-4 tint-muted-foreground" />
              <Text class="text-small text-foreground">编辑后重派</Text>
            </MenuItem>
            <MenuItem
              testID="phone-more-redispatch"
              onSelect={() => {
                void redispatch(task().id).then(() => detailOpen.set(true));
              }}
              class={MENU_ITEM_CLASS}
            >
              <Icon name="refresh" class="size-4 tint-muted-foreground" />
              <Text class="text-small text-foreground">按原文再派一次</Text>
            </MenuItem>
          </If>
          <MenuItem
            testID="phone-more-bot-only"
            onSelect={() => {
              botFilter.set(task().botId);
              detailOpen.set(false);
            }}
            class={MENU_ITEM_CLASS}
          >
            <Icon name="user" class="size-4 tint-muted-foreground" />
            <Text class="text-small text-foreground">只看这位专员</Text>
          </MenuItem>
          <MenuItem
            testID="phone-more-export-mac"
            onSelect={() => {
              void postTaskExport(task().id)
                .then((saved) => showDetailNotice(`已在 Mac 导出 ${saved.filename}`))
                .catch((e) => showDetailNotice(e instanceof Error ? e.message : "导出失败", true));
            }}
            class={MENU_ITEM_CLASS}
          >
            <Icon name="download" class="size-4 tint-muted-foreground" />
            <Text class="text-small text-foreground">导出 .md 到 Mac</Text>
          </MenuItem>
          <If when={!isViewer()}>
            <MenuItem
              testID="phone-more-archive"
              onSelect={() => {
                void toggleArchiveTask(task().id).then(() => {
                  detailOpen.set(false);
                });
              }}
              class={MENU_ITEM_CLASS}
            >
              <Icon name="archive" class="size-4 tint-muted-foreground" />
              <Text class="text-small text-foreground">{task().archived ? "取消归档" : "归档这条任务"}</Text>
            </MenuItem>
            <If when={isTaskActive(task())}>
              <MenuItem
                testID="phone-more-cancel"
                destructive
                onSelect={() => void confirmCancelTask(task())}
                class="min-h-[44px] flex-row items-center gap-2.5 rounded-md px-3 text-small text-destructive active:bg-secondary"
              >
                <Icon name="circle-x" class="size-4 tint-destructive" />
                <Text class="text-small font-medium text-destructive">{taskCancelling() === task().id ? "正在取消…" : "取消这条任务"}</Text>
              </MenuItem>
            </If>
          </If>
        </Menu>
      </View>

      <If when={detailNotice().length > 0}>
        <View class="px-4 pt-2">
          <Text testID="phone-detail-notice" class={`text-caption ${detailNoticeError() ? "text-destructive" : "text-done"}`}>{detailNotice()}</Text>
        </View>
      </If>

      <Scroll testID="phone-detail-scroll" class="min-h-0 flex-1" fadingEdgeLength={14}>
        <If when={activeTab() === "changes"} else={
          <If when={activeTab() === "session"} else={
            <View class={props.embedded ? "gap-3 px-3.5 pt-3 pb-6" : "gap-3.5 p-4 pb-6"}>
              <If when={props.embedded} else={
                <View class="gap-2.5">
                  <View class="flex-row items-center gap-3">
                    <BotAvatar hue={bot()?.hue ?? 1} name={bot()?.name} botId={bot()?.id} mood="idle" pixelSize={32} />
                    <View class="min-w-0 flex-1">
                      <Text class="text-body font-semibold text-foreground">
                        {bot()?.name ?? "专员"} <Text class="text-caption font-normal text-muted-foreground">{bot()?.role ?? ""}</Text>
                      </Text>
                      <Text class="mt-0.5 text-caption text-muted-foreground">{metaStatus(task())}</Text>
                    </View>
                  </View>
                  <Text class="text-title font-bold leading-snug tracking-tight text-foreground">{task().title}</Text>
                  <OriginalPromptDisclosure text={task().taskText} title={task().title} compact />
                  <Text class="text-caption text-faint">
                    {task().state === "running" || task().state === "queued" ? `已执行 ${durationLabel(task())} · 进度 ${percent()}%` : `用时 ${durationLabel(task())}`}
                  </Text>
                </View>
              }>
                <View class="gap-1.5">
                  <View class="flex-row items-center gap-2">
                    <BotAvatar hue={bot()?.hue ?? 1} name={bot()?.name} botId={bot()?.id} mood="idle" pixelSize={26} />
                    <Text class="min-w-0 flex-1 truncate text-caption font-semibold text-foreground">
                      {bot()?.name ?? "专员"} <Text class="font-normal text-muted-foreground">{metaStatus(task())}</Text>
                    </Text>
                  </View>
                  <Text class="line-clamp-2 text-body font-bold leading-snug text-foreground">{task().title}</Text>
                  <Text class="text-caption text-faint">{`用时 ${durationLabel(task())}`}</Text>
                </View>
              </If>

              <If when={task().state === "running" || task().state === "queued"}>
                <ProgressLine percent={percent} live={() => task().state === "running"} />
              </If>

              <If when={task().state === "needs_approval"}>
                <DetailApprovalCard task={task} />
              </If>

              <If when={task().deliberation !== undefined}>
                <RoundtablePanel task={task} />
              </If>

              <If when={task().resultText !== null && task().resultText !== "" && task().deliberation === undefined}>
                <View class="gap-2.5 rounded-lg border border-border/50 bg-card p-3.5">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-body font-semibold text-foreground">结果交付</Text>
                    <BaseButton
                      testID="phone-export-markdown"
                      onPress={() => void copyResultText(task())}
                      class="h-9 flex-row items-center justify-center gap-1 rounded-full bg-secondary/80 px-3"
                    >
                      <Icon name="copy" class="size-3.5 tint-foreground" />
                      <Text class="text-caption font-medium text-foreground">复制正文</Text>
                    </BaseButton>
                  </View>
                  <MarkdownBody text={task().resultText} class="w-full text-body text-foreground" />
                </View>
              </If>

              {/* 与桌面一致：即使没有自检判据的普通任务也展示反馈入口（卡内判据区为空时自动收起） */}
              <PhoneVerificationCard task={task} />

              <If when={task().deliberation === undefined && task().steps.length > 0}>
                <View class="rounded-lg border border-border/50 bg-card px-3.5 py-2">
                  <PhoneSteps task={task} />
                </View>
              </If>

              <If when={task().state === "failed"}>
                <View class="gap-2 rounded-lg border border-destructive/20 bg-destructive/5 p-3.5">
                  <Text class="text-small font-semibold text-destructive">失败原因</Text>
                  <Text class="text-small leading-relaxed text-muted-foreground">{cleanErrorText(task().error) || "执行失败"}</Text>
                </View>
              </If>

              <PhoneCollabSection task={task} />
            </View>
          }>
            <View class="p-4 pb-6">
              <TaskSession task={task} />
            </View>
          </If>
        }>
          <PhoneChangesPanel
            data={changesData}
            selectedFile={selectedDiffFile}
            diff={diffText}
            loadingDiff={loadingDiff}
            onSelectFile={selectDiffFile}
          />
        </If>
      </Scroll>

      <If when={!isViewer() && taskRenamingId() === task().id}>
        <View testID="phone-rename-bar" class="gap-2 border-t border-border/50 bg-card px-3 py-2.5">
          <Input
            testID="phone-rename-input"
            value={taskRenameDraft()}
            onChange={({ value }) => taskRenameDraft.set(value)}
            placeholder="输入任务名称"
            class="h-10 rounded-md bg-secondary/60 px-3 text-small text-foreground"
          />
          <View class="flex-row items-center justify-end gap-2">
            <BaseButton testID="phone-rename-cancel" onPress={() => closeRenameTask()} class="h-10 items-center justify-center rounded-md px-3">
              <Text class="text-small text-muted-foreground">取消</Text>
            </BaseButton>
            <BaseButton
              testID="phone-rename-save"
              disabled={taskRenameSaving() || taskRenameDraft().trim().length === 0}
              onPress={() => {
                void submitRenameTask().then(() => showDetailNotice("已重命名"));
              }}
              class="h-10 items-center justify-center rounded-md bg-primary px-4"
            >
              <Text class="text-small font-semibold text-primary-foreground">保存</Text>
            </BaseButton>
          </View>
        </View>
      </If>

      <If when={!isViewer()}>
        <PhoneFollowUp task={task} />
      </If>
    </View>
  );
}

function metaStatus(t: Task): string {
  if (t.state === "needs_approval") return "挂起待批 · 等你在手机上拍板";
  if (t.state === "running") return "专员执行中 · 可插话或排队";
  if (t.state === "failed") return "执行未完成 · 可重派或交代补充";
  return "已交付 · 可接着交代";
}
