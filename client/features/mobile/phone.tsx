import { Clipboard, cleanup, colorScheme, effect, keyboardFrame, safeArea, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, ContextMenu, Input, MenuButton, MenuItem, MenuSeparator, Switch } from "nsh/base";
import type { MenuButtonItem } from "nsh/base";
import { BotAvatar } from "../../ui/avatar";
import { StatusBadge } from "../../ui/badge";
import { BrandMark } from "../../ui/brand";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { riseIn, springRise, waveDelay } from "../../ui/foundation/motion.ts";
import { glassStyle, hapticSelection } from "../../ui/foundation/native.ts";
import { ProgressLine } from "../../ui/progress";
import { MarkdownBody } from "../board/markdown-body";
import { API_BASE, API_KEY, postTaskExport, probeBackend, setApiBase, setApiKey } from "../core/api";
import {
  approve,
  auditData,
  automations,
  botById,
  bots,
  cancelTask,
  cancelTrustConfirm,
  cleanErrorText,
  confirmCodeCwdEnable,
  confirmTrustEnable,
  continueTask,
  deliberateMode,
  dispatchError,
  followUpError,
  followUpSending,
  gatewayPolicy,
  governanceError,
  phoneManageOpen,
  requestCodeCwdToggle,
  requestTrustToggle,
  trustConfirmCwd,
  trustConfirmTool,
  trustSaving,
  refreshAutomationsNow,
  refreshGovernance,
  removeAutomation,
  removeBotRule,
  runAutomationNow,
  setTargetBot,
  toggleAutomation,
  togglePinTask,
  taskMood,
  composerRef,
  connection,
  counts,
  detailMode,
  detailOpen,
  draft,
  dispatch,
  elapsed,
  filter,
  openQuick,
  previewRouteSoon,
  progressOf,
  quickOpen,
  refresh,
  redispatch,
  reject,
  routePlan,
  routePlanActive,
  routePreview,
  selectedTask,
  selectTask,
  sending,
  setFilter,
  targetBotId,
  tasks,
  visibleTasks,
  type FilterId,
  type StepState,
  type Task,
  approvalBlockReason,
  assignTaskTo,
  authError,
  canApproveTask,
  claimTaskByMe,
  collabState,
  identityViaLabel,
  isViewer,
  loadTaskDetail,
  refreshCollabState,
  roleLabel,
  submitTaskNote,
  taskCollabBusy,
  taskCollabError,
  taskDetails,
} from "../state/store";
import { ModeSwitch, TaskSession } from "../board/session";
import { QuickPanel } from "../dispatch/quick";
import { RoundtablePanel } from "../board/deliberation";

/**
 * 手机端（iOS / Android）：和桌面同一套 store、同一个 superdesk。
 *
 * 手机上的首要问题是「现在有什么在等我拍板」，不是浏览数据库：
 * 顶部是标题和连接状态，下面四个文字标签（当下划线），
 * 列表里待批准的任务把「批准 / 拒绝」直接放在卡片里，不用点进去找；
 * 点卡片进详情看步骤和结果。底部一条派活栏。
 */

const TABS: { id: FilterId; label: string }[] = [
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
function phoneList(): Task[] {
  return [...visibleTasks()].sort((a, b) => RANK[a.state] - RANK[b.state] || b.createdAt - a.createdAt);
}

function metaLine(task: Task): string {
  const parts = [elapsed(task), `${task.tokens.toLocaleString("en-US")} tokens`];
  if (task.cost > 0) parts.push(`$${task.cost.toFixed(5)}`);
  return parts.join(" · ");
}

function PhoneTab(props: { id: FilterId; label: string }) {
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

function PhoneCard(props: { task: () => Task; index: number }) {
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

function PhoneSteps(props: { task: () => Task }) {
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

const phoneExportFeedback = signal("");

function PhoneDetail(props: { task: () => Task }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const percent = () => progressOf(task());
  // 入场落位一次即可，切任务立即换内容，不把整屏重置成透明重播
  const body = springRise({ distance: 10, preset: "snappy" });

  return (
    <View class="flex-1">
      <View class="h-11 flex-row items-center border-b border-border px-1.5">
        <View
          testID="phone-back"
          onPress={() => detailOpen.set(false)}
          class="h-10 flex-row items-center gap-0.5 rounded-md ps-1 pe-2.5 transition-colors duration-150 active:bg-selected"
        >
          <Icon name="chevron-left" class="size-5 tint-foreground" />
          <Text class="text-body text-foreground">返回</Text>
        </View>
        <View class="flex-1" />
        <ModeSwitch />
        <MenuButton
          testID="phone-task-more"
          accessibilityLabel="更多任务操作"
          items={[
            ...(task().state === "needs_approval" && canApproveTask(task())
              ? [
                  { id: "approve", label: "批准", icon: "checkmark.circle" },
                  { id: "reject", label: "拒绝", icon: "xmark.circle", destructive: true },
                ]
              : []),
            ...(task().state === "failed" && !isViewer() ? [{ id: "redispatch", label: "再派一次", icon: "arrow.clockwise" }] : []),
          ]}
          onSelect={({ id }) => {
            if (id === "approve") approve(task().id);
            else if (id === "reject") reject(task().id);
            else if (id === "redispatch") void redispatch(task().id);
          }}
          class="h-8 w-8 flex-row items-center justify-center rounded-full"
        >
          <Icon name="breeze-more" class="size-5 tint-foreground" />
        </MenuButton>
        <StatusBadge state={task().state} pulse={task().state === "running"} />
        <View class="w-2" />
      </View>

      <Scroll testID="phone-detail-scroll" class="flex-1" fadingEdgeLength={14}>
        <If when={detailMode() === "doc"}>
          <View class="gap-4 p-4 pb-6" style={body.style}>
            <View class="flex-row items-center gap-2">
              <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} size="lg" />
              <View class="flex-1">
                <Text class="text-body font-medium text-foreground">{bot()?.name}</Text>
                <Text class="text-xs text-muted-foreground">{bot()?.role}</Text>
              </View>
            </View>

            <Text
              class="text-title font-semibold leading-[1.28] tracking-[-0.03em] text-foreground"
            >
              {task().title}
            </Text>

            <View class="gap-2">
              <View class="flex-row items-center justify-between">
                <Text class="text-small tabular-nums text-muted-foreground">{metaLine(task())}</Text>
                <Text class="text-small tabular-nums text-faint">{`${percent()}%`}</Text>
              </View>
              <ProgressLine percent={percent} live={() => task().state === "running" || task().state === "queued"} />
            </View>

            <View class="h-px bg-border" />

            <If when={task().deliberation === undefined}>
              <PhoneSteps task={task} />
            </If>
            <If when={task().deliberation !== undefined}>
              <RoundtablePanel task={task} />
            </If>

            <If when={task().state === "needs_approval"}>
              <View class="gap-3">
                <View class="h-px bg-border" />
                <View class="gap-2.5">
                  <View class="flex-row items-center gap-1.5">
                    <View class="size-1.5 animate-pulse rounded-full bg-approval" />
                    <Text class="text-small font-medium text-foreground">{canApproveTask(task()) ? "需要你批准" : "等待有权限的成员批准"}</Text>
                  </View>
                  <Each of={task().pending} key={(a) => a.id}>
                    {(approval) => (
                      <View class="gap-1">
                        <Text class="text-base font-medium text-foreground">{approval().action}</Text>
                        <If when={approval().detail.length > 0}>
                          <Text class="text-small leading-relaxed text-muted-foreground">{approval().detail}</Text>
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
                <If when={canApproveTask(task())} else={<Text class="text-xs text-muted-foreground">{approvalBlockReason(task())}</Text>}>
                  <View class="flex-row gap-2">
                    <Button label="批准" size="lg" class="h-11 flex-1 text-subhead" onPress={() => approve(task().id)} />
                    <Button label="拒绝" size="lg" variant="secondary" class="h-11 flex-1 text-subhead" onPress={() => reject(task().id)} />
                  </View>
                  <Text class="text-xs text-faint">批准后继续执行挂起的那一步</Text>
                </If>
              </View>
            </If>

            <PhoneCollabSection task={task} />

            <If when={task().resultText !== null && task().resultText !== "" && task().deliberation === undefined}>
              <View class="gap-2">
                <View class="h-px bg-border" />
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs font-medium text-faint">结果</Text>
                  <Button
                    testID="phone-export-markdown"
                    label="导出并复制路径"
                    variant="ghost"
                    size="xs"
                    onPress={() => {
                      void postTaskExport(task().id)
                        .then(async (saved) => {
                          await Clipboard.writeText(saved.path).catch(() => undefined);
                          phoneExportFeedback.set(`已导出 ${saved.filename}，路径已复制。`);
                        })
                        .catch((error) => phoneExportFeedback.set(error instanceof Error ? error.message : "导出失败"));
                    }}
                  />
                </View>
                <MarkdownBody text={task().resultText} class="w-full text-body text-foreground" />
                <If when={phoneExportFeedback().length > 0}>
                  <Text testID="phone-export-feedback" class="text-caption text-done">{phoneExportFeedback()}</Text>
                </If>
              </View>
            </If>

            <If when={task().state === "failed"}>
              <View class="gap-2">
                <View class="h-px bg-border" />
                <Text class="text-small font-medium text-destructive">失败原因</Text>
                <Text class="text-body leading-relaxed text-muted-foreground">{cleanErrorText(task().error) || "执行失败"}</Text>
              </View>
            </If>
          </View>
        </If>

        <If when={detailMode() === "session"}>
          <View class="p-4 pb-6" style={body.style}>
            <TaskSession task={task} />
          </View>
        </If>
      </Scroll>

      <If when={!isViewer()}>
        <PhoneFollowUp task={task} />
      </If>
    </View>
  );
}

function PhoneCollabSection(props: { task: () => Task }) {
  const task = () => props.task();
  const noteText = signal("");
  const claimArmed = signal(false);
  let lastId = "";
  effect(() => {
    const id = task().id;
    if (id === lastId) return;
    lastId = id;
    noteText.set("");
    claimArmed.set(false);
    void loadTaskDetail(id);
  });

  const summary = () => taskDetails()[task().id]?.collab ?? task().collab;
  const notes = () => taskDetails()[task().id]?.collab?.notes ?? [];
  const assignable = () => (collabState()?.members ?? []).filter((m) => m.active);
  const myId = () => collabState()?.me.id ?? "host-owner";
  const assignedToMe = () => summary()?.assigneeId === myId();

  const sendNote = async () => {
    const text = noteText().trim();
    if (!text || taskCollabBusy()) return;
    if (await submitTaskNote(task().id, text)) noteText.set("");
  };

  return (
    <View testID="phone-collab-card" class="gap-3 rounded-2xl border border-border/60 bg-card/70 p-3.5">
      <View class="flex-row items-center gap-2">
        <Text class="text-small font-semibold text-foreground">协作与跟进</Text>
        <View class="flex-1" />
        <If when={isViewer()}>
          <Text class="text-xs text-faint">只读 · 可评论</Text>
        </If>
      </View>
      <View class="gap-1">
        <Text class="text-xs text-muted-foreground">{`发起人：${summary()?.requesterName ?? (task().source === "automation" ? "定时调度" : "未记录")}`}</Text>
        <Text class="text-xs text-muted-foreground">{`负责人：${summary()?.assigneeName ?? "未指派"}`}</Text>
      </View>
      <If when={!isViewer()}>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Button
            testID="phone-task-claim-btn"
            size="xs"
            variant={assignedToMe() ? "primary" : claimArmed() ? "primary" : "secondary"}
            disabled={taskCollabBusy() !== null || assignedToMe()}
            label={assignedToMe() ? "已由我负责" : claimArmed() ? `确认从 ${summary()?.assigneeName ?? "他人"} 接手` : summary()?.assigneeId ? "接手负责" : "我来跟进"}
            onPress={() => {
              if (summary()?.assigneeId && !assignedToMe() && !claimArmed()) {
                claimArmed.set(true);
                return;
              }
              claimArmed.set(false);
              void claimTaskByMe(task().id);
            }}
          />
          <Each of={assignable()} key={(m) => m.id}>
            {(m) => (
              <Button
                testID={`phone-task-assign-${m().id}`}
                label={m().name}
                size="xs"
                variant={summary()?.assigneeId === m().id ? "primary" : "ghost"}
                disabled={taskCollabBusy() !== null}
                onPress={() => void assignTaskTo(task().id, m().id)}
              />
            )}
          </Each>
        </View>
      </If>
      <View testID="phone-task-notes-list" class="gap-2">
        <Each of={notes()} key={(n) => n.id}>
          {(n) => (
            <View class="gap-0.5 rounded-xl bg-background/70 px-3 py-2">
              <Text class="text-xs font-medium text-foreground">{n().authorName}</Text>
              <Text class="text-small leading-relaxed text-foreground">{n().text}</Text>
            </View>
          )}
        </Each>
      </View>
      <View class="flex-row items-center gap-2">
        <Input
          testID="phone-task-note-input"
          value={noteText()}
          onChange={({ value }) => noteText.set(value)}
          onSubmit={() => void sendNote()}
          submitBehavior="submit"
          placeholder="写一条协作备注…"
          class="h-9 min-w-0 flex-1 rounded-xl bg-secondary/60 px-3 text-small text-foreground placeholder:text-faint"
        />
        <Button testID="phone-task-note-submit" label="发送" size="sm" variant="secondary" disabled={noteText().trim().length === 0 || taskCollabBusy() !== null} onPress={() => void sendNote()} />
      </View>
      <If when={taskCollabError() !== null}>
        <Text testID="phone-task-collab-error" class="text-xs text-destructive">{taskCollabError()}</Text>
      </If>
    </View>
  );
}

function PhoneFollowUp(props: { task: () => Task }) {
  const text = signal("");
  let lastId = "";
  effect(() => {
    const id = props.task().id;
    if (id === lastId) return;
    lastId = id;
    text.set("");
    followUpError.set(null);
  });
  const send = () => {
    const q = text().trim();
    if (!q || followUpSending()) return;
    void continueTask(props.task(), q);
  };
  return (
    <View class="gap-1.5 border-t border-border/60 px-3 pb-2.5 pt-2.5" style={{ backgroundColor: colorScheme() === "dark" ? "#141816" : "#fbfcfb" }}>
      <If when={followUpError() !== null}>
        <Text class="text-caption text-destructive">{followUpError() ?? ""}</Text>
      </If>
      <View class="flex-row items-center gap-2">
        <Input
          testID="followup-input"
          value={text()}
          onChange={({ value }) => text.set(value)}
          onSubmit={send}
          submitBehavior="submit"
          returnKeyType="send"
          placeholder="接着这个活再交代一句…"
          class="h-9 min-w-0 flex-1 rounded-lg bg-muted px-3 text-small text-foreground placeholder:text-faint"
        />
        <Button testID="followup-send" label="接着交代" size="sm" class="h-9 rounded-lg" disabled={text().trim().length === 0 || followUpSending()} onPress={send} />
      </View>
    </View>
  );
}

function PhoneComposer() {
  const route = () => routePreview();
  const raw = () => routePlan();
  const plan = () => routePlanActive();
  const planText = () => (plan()?.steps ?? []).map((s) => s.name).join(" → ");
  const specialText = () =>
    raw()?.intent === "rule"
      ? `记成 ${raw()?.rule?.name ?? ""} 的长期规矩 · 以后每次开工都带上`
      : raw()?.intent === "automate"
        ? `定时自动化 · ${raw()?.automation?.human ?? ""} 到点自己开工`
        : "";
  const offline = () => connection() === "offline";
  // 和桌面同一套 /route 预判（手机也可以一句话拆给多位专员）
  effect(() => {
    previewRouteSoon(draft(), targetBotId());
  });
  return (
    <View
      class="gap-1.5 border-t border-border/60 px-3 pb-2 pt-2"
      ios={{ backdropMaterial: "thin" }}
      style={{
        backdropFilter: "blur(22px)",
        backgroundColor: colorScheme() === "dark" ? "rgba(20, 24, 22, 0.78)" : "rgba(250, 251, 250, 0.78)",
      }}
    >
      <If when={offline()}>
        <Text class="px-1 text-xs text-destructive">{`未连接本地服务（${API_BASE}）`}</Text>
      </If>
      <If when={!offline() && dispatchError() !== null}>
        <Text testID="dispatch-error" class="px-1 text-small text-destructive">{dispatchError() ?? ""}</Text>
      </If>
      <If when={specialText().length > 0}>
        <Text testID="phone-special" class="px-1 text-small font-medium text-signal-ink">{specialText()}</Text>
      </If>
      <If when={plan() !== null} else={
        <If when={route()}>
          {(bot) => (
            <Text class="px-1 text-small text-muted-foreground">
              {`大概交给 ${bot().name}${bot().acts === true ? " · 需要你批准" : ""}`}
            </Text>
          )}
        </If>
      }>
        <Text class="px-1 text-small text-muted-foreground">
          {`预计分工 ${planText()} · ${plan()?.intent === "swarm" ? "并行" : "顺次"}${(plan()?.approvals ?? 0) > 0 ? ` · 需 ${plan()?.approvals ?? 0} 次批准` : ""}`}
        </Text>
      </If>
      <View class="flex-row items-center justify-between px-1">
        <Text class="text-caption text-faint">{deliberateMode() ? "圆桌已开：多人交锋后中枢定稿" : "普通派活 · 中枢分派"}</Text>
        <BaseButton
          testID="phone-deliberate"
          onPress={() => {
            const next = !deliberateMode();
            deliberateMode.set(next);
            previewRouteSoon(draft(), targetBotId());
          }}
          class={`justify-center shrink-0 h-6 flex-row items-center rounded-full px-2.5 ${deliberateMode() ? "bg-primary" : "bg-secondary/80"}`}
        >
          <Text class={`text-caption font-medium ${deliberateMode() ? "text-primary-foreground" : "text-muted-foreground"}`}>圆桌</Text>
        </BaseButton>
      </View>
      <View class="flex-row items-center gap-2">
        <Input
          ref={composerRef}
          testID="dispatch"
          value={draft()}
          onChange={({ value }) => {
            draft.set(value);
            if (dispatchError() !== null) dispatchError.set(null);
          }}
          onSubmit={() => {
            void dispatch();
          }}
          submitBehavior="submit"
          returnKeyType="send"
          placeholder="派一个活…"
          class="h-10 min-w-0 flex-1 rounded-lg bg-muted px-3 text-body text-foreground placeholder:text-faint"
        />
        <Button
          label={sending() ? "派活中" : "派活"}
          size="lg"
          class="h-10 rounded-lg"
          disabled={draft().trim().length === 0 || sending()}
          onPress={() => {
            void dispatch();
          }}
        />
      </View>
    </View>
  );
}

const phoneConnectionRequested = signal(false);

function PhoneHeader() {
  const online = () => connection() === "online";
  const summary = () => {
    if (authError()) return "凭据失效";
    if (connection() === "connecting") return "连接中";
    if (!online()) return "未连接";
    const c = counts();
    return c.approval > 0 ? `${c.approval} 个待批准` : `${tasks().length} 个任务`;
  };
  return (
    <View class="h-12 flex-row items-center gap-2 px-4">
      <BrandMark tone="adaptive" size={30} />
      <Text class="text-subhead font-semibold tracking-tight text-foreground">SuperBot</Text>
      <View class="flex-1" />
      <BaseButton
        testID="phone-connection-open"
        accessibilityLabel="连接 Mac 服务"
        onPress={() => {
          phoneConnectionRequested.set(true);
          detailOpen.set(false);
          phoneSection.set("manage");
          phoneManageOpen.set(true);
        }}
        class="flex-row size-8 items-center justify-center rounded-full bg-secondary/70"
      >
        <Icon name="breeze-settings" class="size-4 tint-foreground" />
      </BaseButton>
      <View
        testID="phone-quick"
        accessibilityLabel="快捷派活"
        onPress={() => {
          hapticSelection();
          openQuick();
        }}
        class="h-8 flex-row items-center rounded-full border border-primary/15 px-3 transition-transform active:scale-95"
        style={glassStyle({
          kind: "regular",
          interactive: true,
          blur: 20,
          tint: "rgba(16, 148, 122, 0.82)",
          background: "rgba(16, 148, 122, 0.16)",
        })}
      >
        <Text class="text-small font-medium text-primary-foreground">快捷派活</Text>
      </View>
      <View
        class={`size-1.5 rounded-full ${
          connection() === "online" ? (counts().approval > 0 ? "bg-approval" : "bg-done") : connection() === "connecting" ? "animate-pulse bg-idle" : "bg-failed"
        }`}
      />
      <Text class={`text-xs ${online() ? "text-muted-foreground" : "text-failed"}`}>{summary()}</Text>
    </View>
  );
}

function PhoneList() {
  const list = () => phoneList();
  return (
    <View class="flex-1">
      <Scroll class="flex-1" fadingEdgeLength={16}>
        <Each of={list()} key={(t) => t.id}>
          {(task, index) => <PhoneCard task={task} index={index()} />}
        </Each>

        <If when={list().length === 0}>
          <View class="items-center gap-1.5 px-6 pt-20">
            <Text class="text-body font-medium text-foreground">
              {connection() === "offline" ? "连不上本地服务" : "这里还没有任务"}
            </Text>
            <Text class="text-center text-small leading-relaxed text-muted-foreground">
              {connection() === "offline" ? "确认本地服务已在运行（默认端口 8788）" : "在下面派一个活，它会出现在这里"}
            </Text>
          </View>
        </If>
      </Scroll>
    </View>
  );
}

function PhoneBody() {
  const task = () => (detailOpen() ? selectedTask() : undefined);
  return (
    <If when={task()} else={<PhoneHeaderAndList />}>
      {(t) => <PhoneDetail task={t} />}
    </If>
  );
}

const phoneSection = signal<"tasks" | "manage">("tasks");

function PhoneMainNav() {
  const items = [
    { id: "tasks" as const, label: "任务", testID: "phone-nav-main" },
    { id: "manage" as const, label: "管理", testID: "phone-nav-manage" },
  ];
  return (
    <View class="flex-row border-t border-border/60 bg-background/95">
      <Each of={items} key={(i) => i.id}>
        {(item) => {
          const on = () => phoneSection() === item().id;
          return (
            <BaseButton
              testID={item().testID}
              onPress={() => {
                phoneSection.set(item().id);
                phoneManageOpen.set(item().id === "manage");
              }}
              class="flex-row h-12 flex-1 items-center justify-center"
            >
              <Text class={`text-small font-semibold ${on() ? "text-primary" : "text-muted-foreground"}`}>{item().label}</Text>
            </BaseButton>
          );
        }}
      </Each>
    </View>
  );
}

function PhoneConnectionPanel() {
  const base = signal(API_BASE);
  const key = signal(API_KEY);
  const busy = signal(false);
  const feedback = signal("");
  const failed = signal(false);

  const save = async () => {
    if (busy()) return;
    const target = base().trim().replace(/\/+$/, "");
    const secret = key().trim();
    busy.set(true);
    feedback.set("");
    try {
      const result = await probeBackend(target, secret);
      if (!result.ok) {
        failed.set(true);
        feedback.set(`未连接：${result.error ?? "目标服务不可达"}`);
        return;
      }
      await setApiKey(secret || null);
      await setApiBase(target);
      feedback.set("");
      failed.set(false);
      await refreshCollabState();
      await refresh();
      feedback.set(`已连接 ${target}，地址和密钥已保存在这台手机。`);
    } catch (error) {
      failed.set(true);
      feedback.set(error instanceof Error ? error.message : "连接失败");
    } finally {
      busy.set(false);
    }
  };

  return (
    <View class="gap-3.5 p-3.5 pb-6" testID="phone-connection-panel">
      <View class="gap-2 rounded-2xl border border-border/50 bg-card p-4">
        <Text class="text-body font-semibold text-foreground">连接 Mac 上的 SuperBot</Text>
        <Text class="text-caption leading-relaxed text-muted-foreground">
          在 Mac 的「设置 → 通用 → 手机局域网配对」开启配对，复制局域网地址和访问密钥。多人协同时，粘贴负责人发给你的成员令牌（sbt_…）即可按自己的角色接入；手机与 Mac 需在同一 Wi-Fi，外网建议用 Tailscale。
        </Text>
        <Text class="text-caption leading-relaxed text-faint">
          远程提醒说明：锁屏或 App 退到后台时的提醒由 Mac 端通过 Bark 或企业微信机器人发送，不是 SuperBot 手机端自建的常驻后台推送。收不到提醒时请检查 Mac 的「设置 → 通用 → 远程推送」与手机上 Bark / 企微的通知权限。
        </Text>
        <If when={collabState() !== null}>
          <View testID="phone-collab-identity" class="flex-row items-center gap-2 rounded-xl bg-secondary/50 px-3 py-2">
            <Text class="min-w-0 flex-1 text-small font-medium text-foreground">
              {`${collabState()?.me.name ?? ""} · ${roleLabel(collabState()?.me.role ?? "owner")}`}
            </Text>
            <Text class="text-caption text-muted-foreground">{identityViaLabel(collabState()?.me.via ?? "loopback")}</Text>
          </View>
        </If>
        <Text class="pt-1 text-small font-medium text-foreground">Mac 服务地址</Text>
        <Input
          testID="phone-api-base-input"
          value={base()}
          onChange={({ value }) => base.set(value)}
          placeholder="http://192.168.1.20:8788"
          autoComplete="off"
          class="h-10 rounded-xl bg-secondary/60 px-3 text-small text-foreground"
        />
        <Text class="text-small font-medium text-foreground">访问密钥</Text>
        <Input
          testID="phone-api-key-input"
          masked
          value={key()}
          onChange={({ value }) => key.set(value)}
          placeholder="粘贴开启配对时生成的密钥"
          autoComplete="off"
          class="h-10 rounded-xl bg-secondary/60 px-3 text-small text-foreground"
        />
        <Button testID="phone-connection-save" label={busy() ? "正在测试连接…" : "测试并保存连接"} disabled={busy()} onPress={() => void save()} />
        <If when={authError() !== null}>
          <Text testID="phone-auth-error-hint" class="text-caption leading-snug text-destructive">{`当前已保存凭据未通过验证：${authError() ?? ""}`}</Text>
        </If>
        <If when={feedback().length > 0}>
          <Text testID="phone-connection-feedback" class={`text-caption leading-snug ${failed() ? "text-destructive" : "text-done"}`}>{feedback()}</Text>
        </If>
      </View>
      <Text class="px-1 text-caption leading-relaxed text-faint">手机填的 127.0.0.1 指向手机自己，不是 Mac；只有 iOS 模拟器与宿主机共享回环时才可直接用默认地址。</Text>
    </View>
  );
}

const LAST_STATUS_SHORT: Record<string, string> = {
  succeeded: "上次成功",
  failed: "上次失败",
  cancelled: "上次取消",
  suspended: "上次待批",
  running: "正在运行",
  queued: "排队中",
};

function lastStatusLabel(st?: string | null): string {
  return st ? (LAST_STATUS_SHORT[st] ?? "已跑过一次") : "已跑过一次";
}

function PhoneManage() {
  const seg = signal<"bots" | "auto" | "gov" | "conn">(phoneConnectionRequested() ? "conn" : "bots");
  const openRulesFor = signal<string | null>(null);
  effect(() => {
    phoneManageOpen.set(true);
    if (phoneConnectionRequested()) {
      seg.set("conn");
      phoneConnectionRequested.set(false);
    }
    void refreshAutomationsNow();
    void refreshGovernance();
    cleanup(() => phoneManageOpen.set(false));
  });

  const segs: Array<{ id: "bots" | "auto" | "gov" | "conn"; label: string; testID: string }> = [
    { id: "bots", label: "专员与规矩", testID: "phone-manage-seg-bots" },
    { id: "auto", label: "定时", testID: "phone-manage-seg-auto" },
    { id: "gov", label: "权限记录", testID: "phone-manage-seg-gov" },
    { id: "conn", label: "连接", testID: "phone-manage-seg-conn" },
  ];

  return (
    <View class="flex-1">
      <View class="border-b border-border/60 px-4 pb-3 pt-3" style={{ backgroundColor: colorScheme() === "dark" ? "#141816" : "#fbfcfb" }}>
        <Text class="text-title font-semibold text-foreground">团队与规则</Text>
        <View class="mt-3 flex-row gap-1.5 rounded-xl bg-muted p-1">
          <Each of={segs} key={(s) => s.id}>
            {(s) => (
              <BaseButton
                testID={s().testID}
                onPress={() => seg.set(s().id)}
                class={`flex-row h-8 flex-1 items-center justify-center rounded-lg ${seg() === s().id ? "bg-card" : ""}`}
              >
                <Text class={`text-small ${seg() === s().id ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{s().label}</Text>
              </BaseButton>
            )}
          </Each>
        </View>
      </View>

      <Scroll testID="phone-manage-scroll" class="min-h-0 flex-1" fadingEdgeLength={12}>
        <If when={seg() === "conn"}>
          <PhoneConnectionPanel />
        </If>
        <If when={seg() === "bots"}>
          <View class="gap-2.5 p-3.5 pb-6">
            <Each of={bots().slice()} key={(b) => b.id}>
              {(b) => (
                <View class="gap-2 rounded-2xl border border-border/50 bg-card p-3.5">
                  <View class="flex-row items-center gap-2.5">
                    <BotAvatar hue={b().hue} mood="idle" name={b().name} botId={b().id} size="sm" />
                    <View class="min-w-0 flex-1">
                      <Text class="text-body font-semibold text-foreground">{b().name}</Text>
                      <Text class="text-caption text-muted-foreground">{b().role}</Text>
                    </View>
                    <BaseButton
                      testID={`phone-bot-target-${b().id}`}
                      onPress={() => {
                        setTargetBot(b().id);
                        detailOpen.set(false);
                        phoneSection.set("tasks");
                        phoneManageOpen.set(false);
                      }}
                      class="flex-row h-8 items-center justify-center rounded-lg bg-secondary px-2.5"
                    >
                      <Text class="text-small font-medium text-foreground">点名派活</Text>
                    </BaseButton>
                    <BaseButton
                      testID={`phone-bot-rules-${b().id}`}
                      onPress={() => openRulesFor.set(openRulesFor() === b().id ? null : b().id)}
                      class="flex-row h-8 items-center justify-center rounded-lg bg-secondary px-2.5"
                    >
                      <Text class="text-small text-foreground">{`规矩 ${b().rules?.length ?? 0}`}</Text>
                    </BaseButton>
                  </View>
                  <If when={openRulesFor() === b().id}>
                    <View class="gap-2 border-t border-border/50 pt-2.5">
                      <If when={(b().rules?.length ?? 0) === 0}>
                        <Text class="text-caption text-faint">还没有规矩，可以在任务页说「以后……」记一条。</Text>
                      </If>
                      <Each of={(b().rules ?? []).slice()} key={(r) => r.id}>
                        {(r) => (
                          <View class="flex-row items-center gap-2 rounded-xl bg-secondary/40 px-3 py-2">
                            <Text class="min-w-0 flex-1 text-small leading-snug text-foreground">{r().text}</Text>
                            <BaseButton
                              testID={`phone-rule-del-${r().id}`}
                              accessibilityLabel={`删除规矩 ${r().text}`}
                              onPress={() => void removeBotRule(b().id, r().id)}
                              class="flex-row h-6 items-center justify-center rounded-md px-2"
                            >
                              <Text class="text-caption font-medium text-destructive">删除</Text>
                            </BaseButton>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={seg() === "auto"}>
          <View class="gap-2.5 p-3.5 pb-6">
            <If when={automations().length === 0}>
              <Text class="px-2 pt-6 text-center text-small text-faint">还没有定时任务，在任务页说「每天早上 9 点……」即可创建。</Text>
            </If>
            <Each of={automations().slice()} key={(a) => a.id}>
              {(a) => (
                <View class="gap-2.5 rounded-2xl border border-border/50 bg-card p-3.5">
                  <View class="flex-row items-start gap-2">
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-body font-medium text-foreground">{a().title}</Text>
                      <Text class="text-caption text-muted-foreground">
                        {`${a().human} · ${a().enabled ? "启用中" : "已暂停"}`}
                      </Text>
                    </View>
                    <Switch
                      testID={`phone-auto-toggle-${a().id}`}
                      checked={a().enabled}
                      accessibilityLabel={a().enabled ? "暂停" : "启用"}
                      onChange={(e) => void toggleAutomation(a().id, e.checked)}
                      trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
                      thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
                    />
                  </View>
                  <If when={a().lastRunAt !== null}>
                    <Text class={`text-caption ${a().lastStatus === "failed" ? "text-destructive" : "text-faint"}`}>
                      {lastStatusLabel(a().lastStatus)}
                    </Text>
                  </If>
                  <View class="flex-row items-center justify-end gap-2">
                    <BaseButton
                      testID={`phone-auto-run-${a().id}`}
                      onPress={() => {
                        void runAutomationNow(a().id);
                        detailOpen.set(true);
                        phoneSection.set("tasks");
                        phoneManageOpen.set(false);
                      }}
                      class="flex-row h-7 rounded-lg bg-secondary px-2.5 items-center justify-center"
                    >
                      <Text class="text-caption font-medium text-foreground">跑一次</Text>
                    </BaseButton>
                    <BaseButton
                      testID={`phone-auto-del-${a().id}`}
                      onPress={() => void removeAutomation(a().id)}
                      class="flex-row h-7 rounded-lg px-2.5 items-center justify-center"
                    >
                      <Text class="text-caption font-medium text-destructive">删除</Text>
                    </BaseButton>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={seg() === "gov"}>
          <View class="gap-3 p-3.5 pb-6">
            <View class="gap-2 rounded-2xl border border-border/50 bg-card p-3.5">
              <Text class="text-body font-semibold text-foreground">工具权限分级</Text>
              <Each of={Object.entries(gatewayPolicy()?.levels ?? {}).slice()} key={(row) => row[0]}>
                {(row) => (
                  <Text class="text-small leading-snug text-muted-foreground">{`${row()[0]} · ${row()[1]}`}</Text>
                )}
              </Each>
              <If when={gatewayPolicy() === null}>
                <Text class="text-caption text-faint">正在读取权限配置…</Text>
              </If>
            </View>

            <View class="gap-2.5 rounded-2xl border border-border/50 bg-card p-3.5" testID="phone-trust-section">
              <View class="flex-row items-center gap-2">
                <Text class="text-body font-semibold text-foreground">免审批放权</Text>
                <View class="flex-1" />
                <Text class={`text-caption ${(gatewayPolicy()?.trust?.autoApprove.length ?? 0) > 0 ? "text-signal-ink" : "text-faint"}`}>
                  {`${gatewayPolicy()?.trust?.autoApprove.length ?? 0} 项已放权`}
                </Text>
              </View>
              <Text class="text-caption leading-snug text-muted-foreground">
                只有你亲手确认开启的工具才自动批准；每次自动批准都会记入下方执行记录。
              </Text>
              <Each of={(gatewayPolicy()?.trust?.candidates ?? []).slice()} key={(c) => c.name}>
                {(c) => (
                  <If
                    when={c().name !== "code_agent"}
                    else={
                      <View class="gap-2 rounded-xl bg-secondary/30 px-3 py-2.5">
                        <View class="gap-0.5">
                          <Text class="text-small font-semibold text-foreground">{c().label}</Text>
                          <Text class="text-caption leading-snug text-faint">
                            按项目目录放权（已放权 {(c().cwds ?? []).length} 个目录），对目录下各编程引擎生效，其他目录仍需人工批准。
                          </Text>
                        </View>
                        <Each
                          of={(() => {
                            const cwds = c().cwds ?? [];
                            const list: Array<{ name: string; path: string }> = [];
                            const seen = new Set<string>();
                            for (const p of gatewayPolicy()?.trust?.projects ?? []) {
                              if (!seen.has(p.path)) {
                                seen.add(p.path);
                                list.push({ name: p.name, path: p.path });
                              }
                            }
                            for (const path of cwds) {
                              if (!seen.has(path)) {
                                seen.add(path);
                                list.push({ name: path.split("/").filter(Boolean).pop() ?? path, path });
                              }
                            }
                            return list;
                          })()}
                          key={(d) => d.path}
                        >
                          {(d) => {
                            const on = () => (c().cwds ?? []).includes(d().path);
                            const key = () => d().path.replace(/[^a-zA-Z0-9_-]/g, "_");
                            return (
                              <View class="gap-2 rounded-lg border border-border/45 bg-card px-3 py-2">
                                <View class="flex-row items-center gap-3">
                                  <View class="min-w-0 flex-1 gap-0.5">
                                    <Text class="text-small font-medium text-foreground">{d().name}</Text>
                                    <Text class="truncate text-caption text-faint">{d().path}</Text>
                                  </View>
                                  <Switch
                                    testID={`phone-trust-cwd-toggle-${key()}`}
                                    checked={on()}
                                    accessibilityLabel={on() ? `收回 ${d().name}` : `开启 ${d().name}`}
                                    onChange={() => requestCodeCwdToggle(d().path, on())}
                                    class="shrink-0"
                                    trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
                                    thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
                                    thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }}
                                  />
                                </View>
                                <If when={trustConfirmCwd() === d().path}>
                                  <View class="gap-2 rounded-lg bg-secondary/40 p-2">
                                    <Text class="text-caption leading-snug text-muted-foreground">
                                      只对 {d().path} 精确匹配的调用免审批，其他目录与它的子目录仍需你批准。
                                    </Text>
                                    <View class="flex-row items-center justify-end gap-2">
                                      <Button testID={`phone-trust-cwd-cancel-${key()}`} label="再想想" variant="ghost" size="sm" onPress={() => cancelTrustConfirm()} />
                                      <Button
                                        testID={`phone-trust-cwd-confirm-${key()}`}
                                        label="确认放权"
                                        variant="primary"
                                        size="sm"
                                        disabled={trustSaving() !== null}
                                        onPress={() => void confirmCodeCwdEnable(d().path)}
                                      />
                                    </View>
                                  </View>
                                </If>
                              </View>
                            );
                          }}
                        </Each>
                      </View>
                    }
                  >
                    <View class="gap-2 rounded-xl bg-secondary/30 px-3 py-2.5">
                      <View class="flex-row items-center gap-3">
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class="text-small font-semibold text-foreground">{c().label}</Text>
                          <Text class="text-caption leading-snug text-faint">{c().autoApprove ? "免审批中 · 拨回立即恢复人工批准" : c().description}</Text>
                        </View>
                        <Switch
                          testID={`phone-trust-toggle-${c().name}`}
                          accessibilityLabel={c().autoApprove ? `收回${c().label}免审批` : `开启${c().label}免审批`}
                          checked={c().autoApprove}
                          onChange={() => requestTrustToggle(c().name, c().autoApprove)}
                          class="shrink-0"
                          trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
                          thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
                          thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }}
                        />
                      </View>
                      <If when={trustConfirmTool() === c().name}>
                        <View class="gap-2 rounded-lg border border-approval/35 bg-card p-2.5">
                          <Text class="text-caption leading-snug text-muted-foreground">{c().warning}</Text>
                          <View class="flex-row items-center justify-end gap-2">
                            <Button testID={`phone-trust-cancel-${c().name}`} label="再想想" variant="ghost" size="sm" onPress={() => cancelTrustConfirm()} />
                            <Button
                              testID={`phone-trust-confirm-${c().name}`}
                              label={trustSaving() === c().name ? "开启中…" : "确认放权"}
                              variant="primary"
                              size="sm"
                              disabled={trustSaving() !== null}
                              onPress={() => void confirmTrustEnable(c().name)}
                            />
                          </View>
                        </View>
                      </If>
                    </View>
                  </If>
                )}
              </Each>
              <If when={governanceError() !== null}>
                <Text testID="phone-trust-error" class="text-caption text-destructive">{governanceError() ?? ""}</Text>
              </If>
            </View>
            <View class="gap-2 rounded-2xl border border-border/50 bg-card p-3.5">
              <Text class="text-body font-semibold text-foreground">最近执行记录</Text>
              <Each of={(auditData()?.events ?? []).slice().reverse().slice(0, 10)} key={(e) => e.seq}>
                {(e) => (
                  <View class="gap-0.5 border-b border-border/40 py-1.5 last:border-b-0">
                    <Text class="text-small leading-snug text-foreground">{e().action}</Text>
                    <Text class="text-caption text-faint">{e().decision === "allow" ? "已放行" : e().decision === "deny" ? "已拒绝" : e().decision === "confirm" ? "待确认" : "记录"}</Text>
                  </View>
                )}
              </Each>
              <If when={(auditData()?.events.length ?? 0) === 0}>
                <Text class="text-caption text-faint">还没有记录。</Text>
              </If>
            </View>
          </View>
        </If>
      </Scroll>
    </View>
  );
}

export function PhoneApp() {
  const inDetail = () => phoneSection() === "tasks" && detailOpen() && selectedTask() !== undefined;
  // 底部让出 home indicator 和弹出的键盘（两个 env 不能相加，直接用读数）
  const bottom = () => safeArea().bottom + keyboardFrame().height;
  const showNav = () => !inDetail() && keyboardFrame().height <= 0;
  return (
    <View class="relative flex-1 bg-background pt-[env(safe-area-inset-top)]" style={{ paddingBottom: bottom() }}>
      <If when={phoneSection() === "tasks"} else={<PhoneManage />}>
        <PhoneBody />
      </If>
      <If when={phoneSection() === "tasks" && !inDetail()}>
        <PhoneComposer />
      </If>
      <If when={showNav()}>
        <PhoneMainNav />
      </If>
      <If when={quickOpen()}>
        <QuickPanel />
      </If>
    </View>
  );
}

function PhoneHeaderAndList() {
  return (
    <View class="flex-1">
      {/* iOS 原生 UIBlurEffect 系统材质顶栏（regular）+ 深浅色自适应半透明压色 */}
      <View
        ios={{ backdropMaterial: "regular" }}
        style={{
          backdropFilter: "blur(24px)",
          backgroundColor: colorScheme() === "dark" ? "rgba(20, 24, 22, 0.76)" : "rgba(250, 251, 250, 0.72)",
        }}
      >
        <PhoneHeader />
        <View class="flex-row items-center gap-7 border-b border-border/50 px-4">
          <Each of={TABS} key={(t) => t.id}>
            {(tab) => <PhoneTab id={tab().id} label={tab().label} />}
          </Each>
        </View>
      </View>
      <PhoneList />
    </View>
  );
}
