import { Scroll, Text, View, effect, signal } from "nsh";
import type { ViewStyle } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { BotAvatar } from "../../ui/brand/avatar";
import { BrandMark } from "../../ui/brand/brand";
import { Icon } from "../../ui/icon";
import { SHADOW_CARD, SHADOW_ROW } from "../../ui/foundation/atmosphere";
import { riseIn, waveDelay } from "../../ui/foundation/motion";
import { hapticSelection } from "../../ui/foundation/native";
import { ProgressLine } from "../../ui/controls/progress";
import { API_BASE } from "../core/api/client";
import {
  approve,
  approvalBlockReason,
  botFilter,
  botById,
  canApproveTask,
  connection,
  counts,
  elapsed,
  openQuick,
  progressOf,
  query,
  reject,
  rejectWithReason,
  selectTask,
  tasks,
  visibleTasks,
  type StepState,
  type Task,
  taskMood,
} from "../state/store";
import { sortApprovals, sortDone, sortRunning, startOfToday } from "../core/protocol/board-filter";

import {
  phoneExpandedApprovalId,
  phoneFilter,
  phoneSearchOpen,
  phoneTodayOnly,
} from "./model/phone-state";
import { openPhoneManageSubpage } from "./model/phone-state";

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

/** 移动端列表副标题时长：人话格式（如 42 秒 / 10 分钟 / 1 小时 5 分），不把毫秒/小数暴露出来 */
export function durationLabel(task: Task): string {
  const end = task.finishedAt ?? Date.now();
  const secs = Math.max(0, Math.round((end - task.createdAt) / 1000));
  if (secs < 60) return `${secs} 秒`;
  if (secs < 3600) return `${Math.floor(secs / 60)} 分钟`;
  const h = Math.floor(secs / 3600);
  const m = Math.round((secs % 3600) / 60);
  return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

/** 移动端相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 */
export function relTimeLabel(task: Task): string {
  const at = task.finishedAt ?? task.createdAt;
  const mins = Math.floor(Math.max(0, Date.now() - at) / 60_000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  return `${Math.floor(hrs / 24)} 天前`;
}

export function metaLine(task: Task): string {
  // 列表不展示百万位 token 与四位小数美元（工程监控数据留在详情统计），只给用时
  return durationLabel(task);
}

const TOOL_NAME_LABEL: Record<string, string> = {
  fetch_webpage: "读取网页",
  web_search: "搜索网页",
  web_fetch: "读取网页",
  bash: "执行命令",
  shell: "执行命令",
  read_file: "读取文件",
  write_file: "写入文件",
  edit_file: "修改文件",
};

/** 后端个别工具步骤的 label 仍是英文工具名时，手机上显示友好中文/可读名称 */
export function stepDisplayLabel(label: string): string {
  if (TOOL_NAME_LABEL[label]) return TOOL_NAME_LABEL[label];
  if (/^[a-z][a-z0-9_]*_[a-z0-9_]+$/.test(label)) return label.replace(/_/g, " ");
  return label;
}

export function PhoneSteps(props: { task: () => Task }) {
  // 进行/排队/待批任务默认展开看进度；已完成/失败任务默认收起，把「结果交付」留给首屏
  const open = signal(true);
  let lastId = "";
  effect(() => {
    const t = props.task();
    if (t.id === lastId) return;
    lastId = t.id;
    open.set(t.state !== "done" && t.state !== "failed");
  });
  const steps = () => props.task().steps;
  return (
    <If when={steps().length > 0}>
      <View class="gap-1">
        <BaseButton
          testID="phone-steps-toggle"
          onPress={() => open.set(!open())}
          class="flex-row min-h-[36px] w-full flex-row items-center justify-between pb-1"
        >
          <Text class="text-small font-semibold text-foreground">步骤</Text>
          <View class="flex-row items-center gap-1.5">
            <Text class="text-caption text-faint">{`${steps().length} 步`}</Text>
            <Icon name={open() ? "chevron-down" : "chevron-right"} class="size-4 tint-faint" />
          </View>
        </BaseButton>
        <If when={open()}>
          <Each of={steps().slice(-6)} key={(s) => s.id}>
            {(step) => (
              <View class="min-h-[32px] flex-row items-center gap-2.5">
                <View class="relative size-2 items-center justify-center">
                  <If when={step().state === "running"}>
                    <View class="absolute size-2 rounded-full bg-running/40 animate-ping" />
                  </If>
                  <View class={`size-1.5 rounded-full ${STEP_DOT[step().state]}`} />
                </View>
                <Text
                  class={`flex-1 truncate text-small ${
                    step().state === "running" || step().state === "blocked" ? "font-medium text-foreground" : "text-muted-foreground"
                  }`}
                >
                  {stepDisplayLabel(step().label)}
                </Text>
                <Text class={`text-xs ${step().state === "blocked" ? "text-approval" : "text-faint"}`}>
                  {STEP_LABEL[step().state]}
                </Text>
              </View>
            )}
          </Each>
        </If>
      </View>
    </If>
  );
}

function liveStepSummary(t: Task): string {
  const cur = t.steps.find((s) => s.state === "running" || s.state === "blocked") ?? t.steps[t.steps.length - 1];
  if (!cur) return "专员已接手，正在准备第一步…";
  const note = (cur.note ?? "").replace(/https?:\/\/\S+/g, "").trim();
  return note.length > 4 ? note.slice(0, 44) : cur.label;
}

/** 审批 Hero 卡：纯瓷白卡 + 细琥珀描边，命令原文摊开，无侧边色条 */
function ApprovalHeroCard(props: { task: () => Task; index: number }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const pending = () => task().pending[0];
  const reasonOpen = signal(false);
  const reasonText = signal("");

  return (
    <View
      testID={`phone-hero-card-${task().id}`}
      class="gap-2.5 rounded-lg border border-approval/25 bg-card p-3.5"
      style={{ ...riseIn({ delay: waveDelay(props.index, 25), distance: 8, duration: 360 }).style, boxShadow: SHADOW_CARD }}
    >
      <View
        testID={`phone-task-${task().id}`}
        onPress={() => selectTask(task().id)}
        class="flex-row items-center gap-2.5"
      >
        <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} pixelSize={34} />
        <View class="flex-1">
          <View class="flex-row items-center gap-1.5">
            <Text class="text-small font-bold text-foreground">{bot()?.name ?? "专员"}</Text>
            <Text class="rounded bg-secondary px-1.5 py-0.5 text-caption text-muted-foreground">{bot()?.role ?? ""}</Text>
          </View>
          <Text class="mt-0.5 text-caption font-medium text-approval">需要你批准</Text>
        </View>
        <Text class="text-caption text-faint">{relTimeLabel(task())}</Text>
      </View>

      <Text onPress={() => selectTask(task().id)} class="text-subhead font-semibold leading-snug text-foreground">
        {task().title}
      </Text>
      <If when={(task().collab?.assigneeName ?? "") !== ""}>
        <Text testID={`phone-assignee-${task().id}`} class="text-caption font-medium text-primary">{`负责人：${task().collab?.assigneeName ?? ""}`}</Text>
      </If>

      <If when={pending()?.command !== undefined && (pending()?.command ?? "").length > 0} else={
        <If when={(pending()?.detail ?? "").length > 0}>
          <View class="rounded-md border border-border/60 bg-secondary/40 px-3 py-2">
            <Text class="text-xs leading-relaxed text-muted-foreground">{`${pending()?.action ?? ""}${(pending()?.detail ?? "").length > 0 ? ` · ${pending()?.detail ?? ""}` : ""}`}</Text>
          </View>
        </If>
      }>
        <View class="gap-1 rounded-md border border-border/70 bg-secondary/50 px-3 py-2.5">
          <Text class="font-mono text-xs leading-5 text-foreground" style={{ numberOfLines: 3 }}>
            {`$ ${pending()?.command ?? ""}`}
          </Text>
          <If when={(pending()?.cwd ?? "").length > 0}>
            <Text class="font-mono text-caption text-faint">{pending()?.cwd}</Text>
          </If>
        </View>
      </If>

      <If when={pending()?.externalContentSeen === true}>
        <Text class="text-caption text-approval">安全提示：本轮读取过外部网页，请核对命令后放行</Text>
      </If>

      <If when={canApproveTask(task())} else={<Text class="text-xs text-muted-foreground">{approvalBlockReason(task())}</Text>}>
        <View class="flex-row items-center gap-2 pt-0.5">
          <BaseButton
            onPress={() => reject(task().id)}
            class="h-11 w-16 flex-row items-center justify-center rounded-md bg-secondary"
          >
            <Text class="text-small font-semibold text-foreground">拒绝</Text>
          </BaseButton>
          <BaseButton
            onPress={() => reasonOpen.set(!reasonOpen())}
            class="h-11 flex-row items-center justify-center rounded-md bg-secondary/60 px-3"
          >
            <Text class="text-small font-medium text-muted-foreground">{reasonOpen() ? "收起" : "意见"}</Text>
          </BaseButton>
          <BaseButton
            onPress={() => approve(task().id)}
            class="h-11 flex-1 flex-row items-center justify-center gap-1.5 rounded-md bg-primary"
          >
            <Icon name="check" class="size-4 tint-primary-foreground" />
            <Text class="text-body font-semibold text-primary-foreground">批准</Text>
          </BaseButton>
        </View>
        <If when={reasonOpen()}>
          <View class="mt-1 gap-2 rounded-md bg-secondary/40 p-2.5">
            <Input
              testID={`phone-reason-input-${task().id}`}
              value={reasonText()}
              onChange={({ value }) => reasonText.set(value)}
              placeholder="哪里不对？退回时专员会按这句改"
              class="h-10 bg-card px-3 text-small text-foreground"
            />
            <BaseButton
              disabled={reasonText().trim().length === 0}
              onPress={() => {
                rejectWithReason(task().id, reasonText());
                reasonText.set("");
                reasonOpen.set(false);
              }}
              class={`h-10 flex-row items-center justify-center self-end rounded-md px-4 ${reasonText().trim().length > 0 ? "bg-primary" : "bg-secondary"}`}
            >
              <Text class={`text-small font-semibold ${reasonText().trim().length > 0 ? "text-primary-foreground" : "text-muted-foreground"}`}>按意见退回</Text>
            </BaseButton>
          </View>
        </If>
      </If>

    </View>
  );
}

/** 非首单折叠审批卡：琥珀小点 + 待批胶囊，点一下原地展开（不含侧边色条） */
function ApprovalCompactCard(props: { task: () => Task }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const expand = () => {
    const next = phoneExpandedApprovalId() === task().id ? null : task().id;
    phoneExpandedApprovalId.set(next);
  };
  const open = () => phoneExpandedApprovalId() === task().id;
  return (
    <View
      onPress={expand}
      class="min-h-[60px] flex-row items-center gap-2.5 rounded-lg border border-border/60 bg-card px-3.5 py-2.5"
      style={{ boxShadow: SHADOW_CARD }}
    >
      <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} pixelSize={28} />
      <View class="min-w-0 flex-1">
        <Text class="text-small font-semibold text-foreground" style={{ numberOfLines: 1 }}>{task().title}</Text>
        <Text class="mt-0.5 text-caption text-approval">{`${bot()?.name ?? "专员"} · 待批准`}</Text>
      </View>
      <View testID={`phone-expand-${task().id}`} class="h-8 flex-row items-center justify-center rounded-full bg-approval/10 px-3">
        <Text class="text-caption font-semibold text-approval">{open() ? "收起" : "展开"}</Text>
      </View>
    </View>
  );
}

function RunningCard(props: { task: () => Task; index: number }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const percent = () => progressOf(task());
  return (
    <View class="gap-2.5 rounded-lg border border-border/60 bg-card p-3.5" style={{ ...riseIn({ delay: waveDelay(props.index, 22), distance: 8, duration: 360 }).style, boxShadow: SHADOW_CARD }}>
      <View class="flex-row items-center gap-2.5">
        <View testID={`phone-task-${task().id}`} onPress={() => selectTask(task().id)} class="flex-row flex-1 items-center gap-2.5">
          <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} pixelSize={34} />
          <View class="flex-1">
            <View class="flex-row items-center gap-1.5">
              <Text class="text-small font-semibold text-foreground">{bot()?.name ?? "专员"}</Text>
              <Text class="rounded bg-primary/10 px-1.5 py-0.5 text-caption font-medium text-primary">
                {task().state === "queued" ? "排队中" : "进行中"}
              </Text>
            </View>
            <Text class="mt-0.5 text-small font-semibold text-foreground" style={{ numberOfLines: 1 }}>{task().title}</Text>
            <If when={(task().collab?.assigneeName ?? "") !== ""}>
              <Text testID={`phone-assignee-${task().id}`} class="mt-0.5 text-caption text-primary">{`负责人：${task().collab?.assigneeName ?? ""}`}</Text>
            </If>
          </View>
        </View>
        <Text class="text-xs tabular-nums text-faint">{elapsed(task())}</Text>
      </View>
      <View class="flex-row items-center justify-between gap-2 rounded-lg bg-secondary/45 px-2.5 py-1.5">
        <View class="flex-1 flex-row items-center gap-1.5">
          <View class="size-1.5 rounded-full bg-primary animate-pulse" />
          <Text class="flex-1 text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{liveStepSummary(task())}</Text>
        </View>
        <View
          testID={`phone-interject-${task().id}`}
          onPress={() => selectTask(task().id)}
          class="h-8 flex-row items-center justify-center rounded-full bg-primary/10 px-3"
        >
          <Text class="text-caption font-semibold text-primary">插话</Text>
        </View>
      </View>
      <ProgressLine percent={percent} live={() => task().state === "running"} />
    </View>
  );
}

function DoneRow(props: { task: () => Task }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const failed = () => task().state === "failed";
  return (
    <View
      testID={`phone-task-${task().id}`}
      onPress={() => selectTask(task().id)}
      class="min-h-[64px] flex-row items-center gap-3 rounded-lg border border-border/40 bg-card px-3.5 py-2.5"
    >
      <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} pixelSize={28} />
      <View class="min-w-0 flex-1">
        <Text class={`text-small line-clamp-1 ${failed() ? "text-foreground" : "font-medium text-foreground"}`}>{task().title}</Text>
        <Text class="mt-0.5 text-caption text-faint">{`${bot()?.name ?? "专员"} · ${relTimeLabel(task())}`}</Text>
        <If when={(task().collab?.assigneeName ?? "") !== ""}>
          <Text testID={`phone-assignee-${task().id}`} class="text-caption text-primary">{`负责人：${task().collab?.assigneeName ?? ""}`}</Text>
        </If>
      </View>
      <If when={task().pinned === true}>
        <Icon name="pin" class="size-3.5 tint-primary" />
      </If>
      <If when={failed()} else={<Icon name="check" class="size-4 tint-faint" />}>
        <View class="h-6 items-center justify-center rounded-full bg-destructive/10 px-2">
          <Text class="text-caption font-semibold text-destructive">失败</Text>
        </View>
      </If>
    </View>
  );
}

export function PhoneWorkbench(props?: { compactHeader?: boolean; topBarStyle?: ViewStyle; compactNav?: boolean }) {
  // 复用桌面共享 visibleTasks：统一 query 全文口径、botFilter、归档过滤与服务端 remoteSearchRecords 合并；手机只叠加自己的分组与「只看今日」视图逻辑
  const all = () => {
    const base = visibleTasks();
    if (!phoneTodayOnly()) return base;
    const start = startOfToday();
    return base.filter((t) => (t.finishedAt ?? t.createdAt) >= start);
  };
  const approvals = () => sortApprovals(all().filter((t) => t.state === "needs_approval"));
  const running = () => sortRunning(all().filter((t) => t.state === "running" || t.state === "queued"));
  const done = () => sortDone(all().filter((t) => t.state === "done" || t.state === "failed"));
  const visible = () => {
    const f = phoneFilter();
    if (f === "approval") return approvals().length > 0;
    if (f === "running") return running().length > 0;
    if (f === "done") return done().length > 0;
    return all().length > 0;
  };
  const showGroup = (g: "approval" | "running" | "done") => {
    const f = phoneFilter();
    return f === "all" || f === g;
  };
  const doneToday = () => {
    const start = startOfToday();
    return tasks().filter((t) => !t.archived && (t.state === "done" || t.state === "failed") && (t.finishedAt ?? t.createdAt) >= start).length;
  };
  const expandedId = (first: Task) => {
    const cur = phoneExpandedApprovalId();
    if (cur && approvals().some((t) => t.id === cur)) return cur;
    return first.id;
  };

  const filterPill = (id: "all" | "approval" | "running" | "done", label: string, count: number) => {
    const on = () => phoneFilter() === id;
    return (
      <BaseButton
        testID={`phone-tab-${id}`}
        onPress={() => {
          hapticSelection();
          phoneFilter.set(id);
        }}
        class={`h-8 flex-1 flex-row items-center justify-center gap-1 rounded-full border ${on() ? "border-border/60 bg-background" : "border-transparent bg-transparent"}`}
        style={on() ? { boxShadow: SHADOW_ROW } : undefined}
      >
        <Text class={`text-xs ${on() ? "font-semibold text-foreground" : "font-medium text-muted-foreground"}`}>{label}</Text>
        <If when={count > 0}>
          <Text class={`text-caption font-semibold ${id === "approval" ? "text-approval" : on() ? "text-foreground" : "text-faint"}`}>{count}</Text>
        </If>
      </BaseButton>
    );
  };

  return (
    <View class="flex-1 bg-transparent">
      {/* 沉浸式固定顶栏（不放进 Scroll）：透明背景透出壳层全屏氛围材质，滚动时操作入口与连接状态常驻 */}
      <View testID="phone-master-topbar" class={`flex-row items-center gap-1.5 ${props?.topBarStyle?.position === "absolute" ? "" : "px-4"}`} style={props?.topBarStyle}>
        <BrandMark tone="adaptive" size={22} />
        <Text class={`font-bold tracking-tight text-foreground ${props?.compactNav ? "text-small" : "text-subhead"}`}>SuperBot</Text>
        <View class="flex-1" />
        <BaseButton
          testID="phone-connection-open"
          accessibilityLabel="连接 Mac 服务"
          onPress={() => openPhoneManageSubpage("conn")}
          class={props?.compactNav
            ? "size-10 flex-row items-center justify-center rounded-full"
            : `h-8 flex-row items-center gap-1.5 rounded-full px-2.5 ${connection() === "online" ? "bg-secondary/70" : "bg-destructive/10"}`}
        >
          <If when={props?.compactNav} else={
            <>
              <View class={`size-1.5 rounded-full ${connection() === "online" ? "bg-done" : connection() === "connecting" ? "bg-approval animate-pulse" : "bg-destructive"}`} />
              <Text class={`text-caption font-medium ${connection() === "online" ? "text-foreground" : "text-destructive"}`}>
                {connection() === "online" ? "Mac 已连接" : connection() === "connecting" ? "连接中" : "未连接"}
              </Text>
            </>
          }>
            <View class={`size-2.5 rounded-full ${connection() === "online" ? "bg-done" : connection() === "connecting" ? "bg-approval animate-pulse" : "bg-destructive"}`} />
          </If>
        </BaseButton>
        <BaseButton
          testID="phone-quick"
          accessibilityLabel="快捷派活浮层"
          onPress={() => openQuick()}
          class="size-10 items-center justify-center rounded-full"
        >
          <Icon name="zap" class="size-5 tint-primary" />
        </BaseButton>
        <BaseButton
          testID="phone-search-toggle"
          accessibilityLabel="搜索任务"
          onPress={() => {
            phoneSearchOpen.set(!phoneSearchOpen());
            if (!phoneSearchOpen()) query.set("");
          }}
          class="size-10 items-center justify-center rounded-full"
        >
          <Icon name="search" class="size-5 tint-foreground" />
        </BaseButton>
      </View>

      {/* 搜索输入与离线提示固定在顶栏下方，不随列表滚走 */}
      <If when={phoneSearchOpen()}>
        <View class="px-4 pb-2 pt-1">
          <Input
            testID="phone-search-input"
            value={query()}
            onChange={({ value }) => query.set(value)}
            placeholder="搜索任务标题或结果…"
            class="h-10 rounded-md border border-border/60 bg-card px-3 text-small text-foreground placeholder:text-faint"
          />
        </View>
      </If>
      <If when={connection() === "offline"}>
        <BaseButton
          testID="phone-offline-banner"
          onPress={() => openPhoneManageSubpage("conn")}
          class="mx-4 mb-2 flex-row items-center gap-2 rounded-md bg-destructive/10 px-3 py-2.5"
        >
          <Text class="min-w-0 flex-1 text-xs leading-snug text-destructive">
            {API_BASE.includes("127.0.0.1") || API_BASE.includes("localhost")
              ? `未连接本地服务（${API_BASE}）：回环指向手机自己，点这里填 Mac 局域网地址 →`
              : `未连接本地服务（${API_BASE}），点这里检查地址与密钥 →`}
          </Text>
        </BaseButton>
      </If>

      <Scroll class="flex-1" fadingEdgeLength={16}>
        <View class="pb-3">
        {/* 大标题与状态一句话（滚入列表区；紧凑头部模式隐藏） */}
        <If when={!props?.compactHeader}>
          <View class="flex-row items-end justify-between px-5 pt-1.5 pb-3">
            <View>
              <Text class="text-hero font-bold leading-tight tracking-tight text-foreground">工作台</Text>
              <Text class={`mt-1 text-xs ${counts().approval > 0 ? "font-medium text-approval" : "text-muted-foreground"}`}>
                {connection() !== "online"
                  ? "等待连接本地 Mac 服务"
                  : counts().approval > 0
                    ? `有 ${counts().approval} 单等你拍板`
                    : counts().running > 0
                      ? `${counts().running} 单正在执行`
                      : "当前没有待办，派一单试试"}
              </Text>
            </View>
            <BaseButton
              testID="phone-today-toggle"
              onPress={() => phoneTodayOnly.set(!phoneTodayOnly())}
              class={`h-8 flex-row items-center justify-center rounded-full px-3 ${phoneTodayOnly() ? "bg-primary" : "bg-secondary/80"}`}
            >
              <Text class={`text-caption font-semibold ${phoneTodayOnly() ? "text-primary-foreground" : "text-muted-foreground"}`}>
                {phoneTodayOnly() ? "今日筛选中" : "只看今日"}
              </Text>
            </BaseButton>
          </View>
        </If>

        {/* 三格轻量统计条（替代手表圆环大卡，直接点击数字筛选对应分组） */}
        <If when={!props?.compactHeader}>
          <View class="mx-4 mb-3 flex-row items-center rounded-lg border border-border/40 bg-card py-2" style={{ boxShadow: SHADOW_CARD }}>
            <BaseButton onPress={() => phoneFilter.set("approval")} class="h-11 flex-1 flex-col items-center justify-center">
              <Text class={`text-body font-bold ${counts().approval > 0 ? "text-approval" : "text-foreground"}`}>{counts().approval}</Text>
              <Text class="text-caption text-muted-foreground">待拍板</Text>
            </BaseButton>
            <View class="h-7 w-px bg-border/60" />
            <BaseButton onPress={() => phoneFilter.set("running")} class="h-11 flex-1 flex-col items-center justify-center">
              <Text class="text-body font-bold text-foreground">{counts().running}</Text>
              <Text class="text-caption text-muted-foreground">进行中</Text>
            </BaseButton>
            <View class="h-7 w-px bg-border/60" />
            <BaseButton onPress={() => phoneFilter.set("done")} class="h-11 flex-1 flex-col items-center justify-center">
              <Text class="text-body font-bold text-foreground">{doneToday()}</Text>
              <Text class="text-caption text-muted-foreground">今日交付</Text>
            </BaseButton>
          </View>
        </If>

        {/* 专员筛选提示 chip（从详情「只看这位专员」进入时可一键清除） */}
        <If when={botFilter() !== null}>
          <View class="px-4 pb-2">
            <BaseButton
              testID="phone-bot-filter-chip"
              onPress={() => botFilter.set(null)}
              class="h-8 flex-row items-center self-start gap-1.5 rounded-full bg-primary/12 px-3"
            >
              <Text class="text-caption font-medium text-primary">{`只看：${botById(botFilter() ?? "")?.name ?? botFilter()}  ×`}</Text>
            </BaseButton>
          </View>
        </If>

        {/* iOS 分段控件风格筛选（统一浅灰轨道 + 瓷白滑块，去掉炭黑胶囊） */}
        <View class="mx-4 mb-3 flex-row rounded-full bg-secondary/80 p-1">
          {filterPill("all", "全部", 0)}
          {filterPill("approval", "待批准", counts().approval)}
          {filterPill("running", "在跑", counts().running)}
          {filterPill("done", "已结束", 0)}
        </View>

        <If when={!visible()}>
          <View class="items-center gap-2 px-8 pt-10">
            <Text class="text-body font-medium text-foreground">
              {connection() === "offline" ? "连不上本地服务" : "这里还没有任务"}
            </Text>
            <Text class="text-center text-small leading-relaxed text-muted-foreground">
              {connection() === "offline" ? "确认本地服务已在运行（默认端口 8788）" : "点下方中央「+」，选一个活交给专员"}
            </Text>
          </View>
        </If>

        {/* 待你拍板分组：首张 Hero 展开，其余折叠无侧边色条 */}
        <If when={showGroup("approval") && approvals().length > 0}>
          <View class="gap-2.5 px-4 pb-3.5">
            <View class="flex-row items-center justify-between px-1">
              <Text class="text-xs font-semibold text-approval">{`待你拍板 · ${approvals().length}`}</Text>
            </View>
            <Each of={approvals()} key={(t) => t.id}>
              {(t, index) => (
                <If
                  when={expandedId(approvals()[0]!) === t().id}
                  else={<ApprovalCompactCard task={t} />}
                >
                  <ApprovalHeroCard task={t} index={index()} />
                </If>
              )}
            </Each>
          </View>
        </If>

        {/* 进行中分组：默认预览前 5 条可一键查看全部；切到「在跑」筛选时展示全部匹配任务 */}
        <If when={showGroup("running") && running().length > 0}>
          <View class="gap-2.5 px-4 pb-3">
            <View class="flex-row items-center justify-between px-1">
              <Text class="text-xs font-semibold text-muted-foreground">{`进行中 · ${running().length}`}</Text>
            </View>
            <Each of={phoneFilter() === "running" ? running() : running().slice(0, 5)} key={(t) => t.id}>
              {(t, index) => <RunningCard task={t} index={index()} />}
            </Each>
            <If when={phoneFilter() !== "running" && running().length > 5}>
              <BaseButton testID="phone-show-all-running" onPress={() => phoneFilter.set("running")} class="h-8 items-center justify-center rounded-lg bg-secondary/50">
                <Text class="text-caption font-medium text-primary">{`查看全部 ${running().length} 条进行中任务 →`}</Text>
              </BaseButton>
            </If>
          </View>
        </If>

        {/* 已结束分组：标题展示真实总数而非截取条数；切到「已结束」或「只看今日」展示全部 */}
        <If when={showGroup("done") && done().length > 0}>
          <View class="gap-2 px-4 pb-3">
            <View class="flex-row items-center justify-between px-1">
              <Text class="text-xs font-semibold text-muted-foreground">
                {phoneTodayOnly() ? `今日完成 · ${done().length}` : `最近已结束 · 共 ${done().length} 条`}
              </Text>
            </View>
            <Each of={phoneFilter() === "done" || phoneTodayOnly() ? done() : done().slice(0, 6)} key={(t) => t.id}>
              {(t) => <DoneRow task={t} />}
            </Each>
            <If when={phoneFilter() !== "done" && !phoneTodayOnly() && done().length > 6}>
              <BaseButton testID="phone-show-all-done" onPress={() => phoneFilter.set("done")} class="h-9 items-center justify-center rounded-md bg-secondary/50">
                <Text class="text-caption font-medium text-primary">{`查看全部 ${done().length} 条已结束任务 →`}</Text>
              </BaseButton>
            </If>
          </View>
        </If>
        </View>
      </Scroll>
    </View>
  );
}
