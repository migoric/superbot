import { Scroll, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { BotAvatar } from "../../ui/avatar";
import { BrandMark } from "../../ui/brand";
import { Icon } from "../../ui/icon";
import { StatusBadge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { SHADOW_CARD, surfaceAtmosphere } from "../../ui/foundation/atmosphere";
import { riseIn, waveDelay } from "../../ui/foundation/motion";
import { glassStyle, hapticSelection } from "../../ui/foundation/native";
import { ProgressLine } from "../../ui/progress";
import { API_BASE } from "../core/api";
import { taskCode } from "../core/task-model";
import {
  approve,
  approvalBlockReason,
  botById,
  canApproveTask,
  connection,
  counts,
  elapsed,
  isViewer,
  openQuick,
  progressOf,
  reject,
  rejectWithReason,
  selectTask,
  taskMood,
  tasks,
  type StepState,
  type Task,
} from "../state/store";
import {
  phoneExpandedApprovalId,
  phoneFilter,
  phoneSearchOpen,
  phoneSearchQuery,
  phoneTodayOnly,
} from "./phone-state";
import { openPhoneManageSubpage, phoneSection } from "./phone-state";
import { signal } from "nsh";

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

export function metaLine(task: Task): string {
  const parts = [elapsed(task), `${task.tokens.toLocaleString("en-US")} tok`];
  if (task.cost > 0) parts.push(`$${task.cost.toFixed(4)}`);
  return parts.join(" · ");
}

export function PhoneSteps(props: { task: () => Task }) {
  const steps = () => props.task().steps;
  return (
    <If when={steps().length > 0}>
      <View class="gap-1">
        <Text class="pb-1 text-xs font-semibold text-faint">步骤</Text>
        <Each of={steps().slice(-6)} key={(s) => s.id}>
          {(step) => (
            <View class="h-7 flex-row items-center gap-2.5">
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
      class="gap-2.5 rounded-[20px] border border-approval/25 bg-card p-3.5"
      style={{ ...riseIn({ delay: waveDelay(props.index, 25), distance: 8, duration: 360 }).style, boxShadow: SHADOW_CARD }}
    >
      <View
        testID={`phone-task-${task().id}`}
        onPress={() => selectTask(task().id)}
        class="flex-row items-center gap-2.5"
      >
        <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} size="md" />
        <View class="flex-1">
          <View class="flex-row items-center gap-1.5">
            <Text class="text-small font-bold text-foreground">{bot()?.name ?? "专员"}</Text>
            <Text class="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">{bot()?.role ?? ""}</Text>
          </View>
          <Text class="mt-0.5 text-[11px] font-medium text-approval">需要你批准</Text>
        </View>
        <Text class="font-mono text-[10px] text-faint">{taskCode(task().id)}</Text>
      </View>

      <Text onPress={() => selectTask(task().id)} class="text-subhead font-semibold leading-snug text-foreground">
        {task().title}
      </Text>
      <If when={(task().collab?.assigneeName ?? "") !== ""}>
        <Text testID={`phone-assignee-${task().id}`} class="text-caption font-medium text-primary">{`负责人：${task().collab?.assigneeName ?? ""}`}</Text>
      </If>

      <If when={pending()?.command !== undefined && (pending()?.command ?? "").length > 0} else={
        <If when={(pending()?.detail ?? "").length > 0}>
          <View class="rounded-xl border border-border/60 bg-secondary/40 px-3 py-2">
            <Text class="text-xs leading-relaxed text-muted-foreground">{`${pending()?.action ?? ""}${(pending()?.detail ?? "").length > 0 ? ` · ${pending()?.detail ?? ""}` : ""}`}</Text>
          </View>
        </If>
      }>
        <View class="gap-1 rounded-xl border border-border/70 bg-secondary/50 px-3 py-2.5">
          <Text class="font-mono text-xs leading-5 text-foreground" style={{ numberOfLines: 3 }}>
            {`$ ${pending()?.command ?? ""}`}
          </Text>
          <If when={(pending()?.cwd ?? "").length > 0}>
            <Text class="font-mono text-[10px] text-faint">{pending()?.cwd}</Text>
          </If>
        </View>
      </If>

      <If when={pending()?.externalContentSeen === true}>
        <Text class="text-caption text-approval">安全提示：本轮读取过外部网页，请核对命令后放行</Text>
      </If>

      <If when={canApproveTask(task())} else={<Text class="text-xs text-muted-foreground">{approvalBlockReason(task())}</Text>}>
        <View class="flex-row items-center gap-2 pt-0.5">
          <Button label="拒绝" variant="secondary" size="sm" class="w-16 rounded-xl" onPress={() => reject(task().id)} />
          <View
            onPress={() => reasonOpen.set(!reasonOpen())}
            class="h-9 flex-row items-center justify-center rounded-xl bg-secondary/60 px-2.5"
          >
            <Text class="text-xs font-medium text-muted-foreground">{reasonOpen() ? "收起" : "退回意见"}</Text>
          </View>
          <View class="flex-1">
            <Button label="批准" size="sm" icon="check" class="h-9 w-full rounded-xl" onPress={() => approve(task().id)} />
          </View>
        </View>
        <If when={reasonOpen()}>
          <View class="mt-1 gap-2 rounded-xl bg-secondary/40 p-2">
            <Input
              testID={`phone-reason-input-${task().id}`}
              value={reasonText()}
              onChange={({ value }) => reasonText.set(value)}
              placeholder="哪里不对？退回时模型会读到这句意见"
              class="h-8 bg-card px-2.5 text-xs text-foreground"
            />
            <View class="flex-row justify-end">
              <Button
                label="按意见退回"
                variant="secondary"
                size="xs"
                disabled={reasonText().trim().length === 0}
                onPress={() => {
                  rejectWithReason(task().id, reasonText());
                  reasonText.set("");
                  reasonOpen.set(false);
                }}
              />
            </View>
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
  return (
    <View class="rounded-2xl border border-border/60 bg-card px-3.5 py-2.5" style={{ boxShadow: SHADOW_CARD }}>
      <View class="flex-row items-center gap-2.5">
        <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} size="sm" />
        <View class="flex-1" onPress={expand}>
          <View class="flex-row items-center gap-1.5">
            <View class="size-1.5 rounded-full bg-approval" />
            <Text class="flex-1 text-small font-semibold text-foreground" style={{ numberOfLines: 1 }}>{task().title}</Text>
          </View>
          <Text class="mt-0.5 text-caption text-muted-foreground">{`${bot()?.name ?? "专员"} · 点按展开命令预览`}</Text>
        </View>
        <BaseButton
          testID={`phone-expand-${task().id}`}
          onPress={expand}
          class="flex-row h-7 items-center justify-center rounded-lg bg-approval/10 px-2.5"
        >
          <Text class="text-[11px] font-semibold text-approval">{phoneExpandedApprovalId() === task().id ? "收起" : "待批"}</Text>
        </BaseButton>
      </View>
    </View>
  );
}

function RunningCard(props: { task: () => Task; index: number }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const percent = () => progressOf(task());
  return (
    <View class="gap-2.5 rounded-[20px] border border-border/60 bg-card p-3.5" style={{ ...riseIn({ delay: waveDelay(props.index, 22), distance: 8, duration: 360 }).style, boxShadow: SHADOW_CARD }}>
      <View class="flex-row items-center gap-2.5">
        <View testID={`phone-task-${task().id}`} onPress={() => selectTask(task().id)} class="flex-row flex-1 items-center gap-2.5">
          <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} size="md" />
          <View class="flex-1">
            <View class="flex-row items-center gap-1.5">
              <Text class="text-small font-semibold text-foreground">{bot()?.name ?? "专员"}</Text>
              <Text class="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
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
        <Text
          testID={`phone-interject-${task().id}`}
          onPress={() => selectTask(task().id)}
          class="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary"
        >插话</Text>
      </View>
      <ProgressLine percent={percent} live={() => task().state === "running"} />
    </View>
  );
}

function DoneRow(props: { task: () => Task }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  return (
    <View
      testID={`phone-task-${task().id}`}
      onPress={() => selectTask(task().id)}
      class="flex-row items-center gap-2.5 rounded-2xl border border-border/50 bg-card px-3.5 py-2.5"
    >
      <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} size="sm" />
      <View class="flex-1">
        <Text class="text-small text-muted-foreground" style={{ numberOfLines: 1 }}>{task().title}</Text>
        <Text class="mt-0.5 text-caption text-faint">{`${bot()?.name ?? ""} · ${metaLine(task())}`}</Text>
        <If when={(task().collab?.assigneeName ?? "") !== ""}>
          <Text testID={`phone-assignee-${task().id}`} class="text-caption text-primary">{`负责人：${task().collab?.assigneeName ?? ""}`}</Text>
        </If>
      </View>
      <StatusBadge state={task().state} />
    </View>
  );
}

export function PhoneWorkbench(props?: { compactHeader?: boolean }) {
  const all = () => {
    const q = phoneSearchQuery().trim().toLowerCase();
    const list = tasks().filter((t) => !t.archived);
    const base = q ? list.filter((t) => `${t.title} ${t.resultText ?? ""}`.toLowerCase().includes(q)) : list;
    if (phoneTodayOnly()) {
      const d = new Date();
      const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      return base.filter((t) => (t.finishedAt ?? t.createdAt) >= start);
    }
    return base;
  };
  const approvals = () => all().filter((t) => t.state === "needs_approval").sort((a, b) => a.createdAt - b.createdAt);
  const running = () => all().filter((t) => t.state === "running" || t.state === "queued").sort((a, b) => b.createdAt - a.createdAt);
  const done = () => all().filter((t) => t.state === "done" || t.state === "failed").sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt));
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
    const d = new Date();
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return tasks().filter((t) => !t.archived && (t.state === "done" || t.state === "failed") && (t.finishedAt ?? t.createdAt) >= start).length;
  };
  const expandedId = (first: Task) => {
    const cur = phoneExpandedApprovalId();
    if (cur && approvals().some((t) => t.id === cur)) return cur;
    return first.id;
  };

  const filterPill = (id: "all" | "approval" | "running" | "done", label: string, count: number) => {
    return (
      <BaseButton
        testID={`phone-tab-${id}`}
        onPress={() => {
          hapticSelection();
          phoneFilter.set(id);
        }}
        class={`flex-row h-8 items-center justify-center gap-1 rounded-full px-3 ${phoneFilter() === id ? "bg-foreground" : "bg-card border border-border/60"}`}
      >
        <Text class={`text-xs font-medium ${phoneFilter() === id ? "text-background" : "text-muted-foreground"}`}>{label}</Text>
        <If when={count > 0}>
          <Text class={`text-[11px] font-semibold ${phoneFilter() === id ? "text-background" : id === "approval" ? "text-approval" : "text-faint"}`}>{count}</Text>
        </If>
      </BaseButton>
    );
  };

  return (
    <View class="flex-1 bg-background" style={{ backgroundImage: surfaceAtmosphere() }}>
      <Scroll class="flex-1" fadingEdgeLength={16}>
        <View class="pb-3">
        {/* 品牌与连接行 */}
        <View class="flex-row items-center gap-2 px-4 pt-1">
          <BrandMark tone="adaptive" size={28} />
          <Text class="text-subhead font-bold tracking-tight text-foreground">SuperBot</Text>
          <View class="flex-1" />
          <View
            onPress={() => openPhoneManageSubpage("conn")}
            class="h-7 flex-row items-center gap-1.5 rounded-full border border-primary/15 bg-card/80 px-2.5"
          >
            <View class={`size-1.5 rounded-full ${connection() === "online" ? "bg-done" : connection() === "connecting" ? "bg-approval animate-pulse" : "bg-destructive"}`} />
            <Text class="text-[11px] font-medium text-primary">
              {connection() === "online" ? "Mac 已连接" : connection() === "connecting" ? "连接中" : "未连接"}
            </Text>
          </View>
          <BaseButton
            testID="phone-connection-open"
            accessibilityLabel="连接 Mac 服务"
            onPress={() => openPhoneManageSubpage("conn")}
            class="flex-row size-8 items-center justify-center rounded-full bg-card"
          >
            <Icon name="breeze-settings" class="size-4 tint-foreground" />
          </BaseButton>
        </View>

        {/* 大标题与快捷入口（紧凑头部模式收起装饰大标题，保留全部快捷入口可用） */}
        <View class={props?.compactHeader ? "flex-row items-center justify-end px-4 pt-2 pb-2" : "flex-row items-end justify-between px-5 pt-3.5 pb-3"}>
          <If when={!props?.compactHeader}>
            <View>
              <Text class="text-[30px] font-bold leading-tight tracking-tight text-foreground">工作台</Text>
              <Text class="mt-1 text-xs text-muted-foreground">
                {connection() === "online" ? `下午好 · ${counts().approval} 单待拍板 · ${counts().running} 单进行中` : "等待连接本地 Mac 服务"}
              </Text>
            </View>
          </If>
          <View class="flex-row items-center gap-2">
            <BaseButton
              testID="phone-quick"
              accessibilityLabel="快捷派活浮层"
              onPress={() => openQuick()}
              class="flex-row size-9 items-center justify-center rounded-full bg-card"
            >
              <Icon name="zap" class="size-4 tint-primary" />
            </BaseButton>
            <BaseButton
              testID="phone-search-toggle"
              accessibilityLabel="搜索任务"
              onPress={() => {
                phoneSearchOpen.set(!phoneSearchOpen());
                if (!phoneSearchOpen()) phoneSearchQuery.set("");
              }}
              class="flex-row size-9 items-center justify-center rounded-full bg-card"
            >
              <Icon name="search" class="size-4 tint-foreground" />
            </BaseButton>
          </View>
        </View>

        <If when={phoneSearchOpen()}>
          <View class="px-4 pb-2.5">
            <Input
              testID="phone-search-input"
              value={phoneSearchQuery()}
              onChange={({ value }) => phoneSearchQuery.set(value)}
              placeholder="搜索当前看板任务标题或结果…"
              class="h-9 rounded-xl border border-border/60 bg-card px-3 text-small text-foreground placeholder:text-faint"
            />
          </View>
        </If>

        <If when={connection() === "offline"}>
          <View class="mx-4 mb-2.5 rounded-xl bg-destructive/10 px-3 py-2">
            <Text class="text-xs text-destructive">{`未连接本地服务（${API_BASE}）`}</Text>
          </View>
        </If>

        {/* 双环感今日概览轻卡（无渐变、纯瓷白；紧凑头部模式隐藏） */}
        <If when={!props?.compactHeader}>
        <View class="mx-4 mb-3.5 flex-row items-center gap-3 rounded-[20px] border border-border/50 bg-card px-3.5 py-2.5" style={{ boxShadow: SHADOW_CARD }}>
          <View class="size-11 items-center justify-center rounded-full border-[3.5px] border-primary/80">
            <Text class="text-small font-bold text-foreground">{doneToday()}</Text>
          </View>
          <View class="flex-1 min-w-0">
            <Text class="text-small font-bold text-foreground">{`今日已交付 ${doneToday()} 单`}</Text>
            <Text class="mt-0.5 line-clamp-1 text-caption text-muted-foreground">
              {`${counts().running} 进行中 · ${counts().approval} 待拍板`}
            </Text>
          </View>
          <BaseButton
            testID="phone-today-toggle"
            onPress={() => phoneTodayOnly.set(!phoneTodayOnly())}
            class={`shrink-0 flex-row h-7 items-center justify-center rounded-full px-3 ${phoneTodayOnly() ? "bg-primary" : "bg-primary/10"}`}
          >
            <Text class={`text-[11px] font-semibold ${phoneTodayOnly() ? "text-primary-foreground" : "text-primary"}`}>
              {phoneTodayOnly() ? "看全部" : "看今日"}
            </Text>
          </BaseButton>
        </View>
        </If>

        {/* 胶囊筛选 */}
        <View class="flex-row items-center gap-2 px-4 pb-3">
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
              <Text class="text-xs font-bold text-approval">{`待你拍板 · ${approvals().length}`}</Text>
              <Text class="text-caption text-faint">首张展开 · 其余点按</Text>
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

        {/* 进行中分组 */}
        <If when={showGroup("running") && running().length > 0}>
          <View class="gap-2.5 px-4 pb-3">
            <View class="flex-row items-center justify-between px-1">
              <Text class="text-xs font-semibold text-muted-foreground">{`进行中 · ${running().length}`}</Text>
              <Text class="text-caption text-primary">实时</Text>
            </View>
            <Each of={running().slice(0, 5)} key={(t) => t.id}>
              {(t, index) => <RunningCard task={t} index={index()} />}
            </Each>
          </View>
        </If>

        {/* 已结束分组 */}
        <If when={showGroup("done") && done().length > 0}>
          <View class="gap-2 px-4 pb-3">
            <View class="flex-row items-center justify-between px-1">
              <Text class="text-xs font-semibold text-muted-foreground">{phoneTodayOnly() ? "今日完成" : `最近已结束 · ${Math.min(done().length, 6)}`}</Text>
            </View>
            <Each of={done().slice(0, 6)} key={(t) => t.id}>
              {(t) => <DoneRow task={t} />}
            </Each>
          </View>
        </If>
        </View>
      </Scroll>
    </View>
  );
}
