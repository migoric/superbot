import { Image, Scroll, Text, View, effect, signal } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { copyText } from "./session";
import nowEmptyImg from "../../assets/illustrations/now-empty.jpg";
import { Composer } from "../dispatch/composer";
import { QuickTrustRow } from "./quick-trust";
import { BotAvatar } from "../../ui/avatar";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { MONO } from "../../ui/foundation/type";
import { CSS_SPRING, springRise } from "../../ui/foundation/motion";
import { fetchTaskQueue, type SteerQueueItemDto } from "../core/api";
import { cancelQueueItem, steerActiveTask } from "../state/rsi";
import {
  approvalBlockReason,
  approve,
  botById,
  bots,
  canApproveTask,
  decisionBusyId,
  draft,
  elapsed,
  formatClock,
  focusComposer,
  nowFocusApprovalTaskId,
  openQuick,
  openTaskInWorkspace,
  reject,
  rejectWithReason,
  setFilter,
  summaryOf,
  tasks,
  taskMood,
  type Task,
} from "../state/store";

/**
 * 此刻（v3 实时现场）：同轴裸头像团队状态行 + 左栏正在发生（行内展开流式与补充交代）
 * + 右栏待批卡与队列（与 ⌘⏎ 快捷键共用 nowFocusApprovalTaskId 作用域）+ 底部常驻派活坞。
 */

function approvalsList(): Task[] {
  return tasks()
    .filter((t) => t.state === "needs_approval" && !t.archived)
    .sort((a, b) => a.createdAt - b.createdAt);
}

function runningList(): Task[] {
  return tasks()
    .filter((t) => (t.state === "running" || t.state === "queued") && !t.archived)
    .sort((a, b) => b.createdAt - a.createdAt);
}

function recentDone(): Task[] {
  return tasks()
    .filter((t) => (t.state === "done" || t.state === "failed") && !t.archived)
    .sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))
    .slice(0, 8);
}

function todaySummary(): { done: number; quiet: number } {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  const start = d.getTime();
  const list = tasks().filter((t) => t.state === "done" && (t.finishedAt ?? t.createdAt) >= start);
  return { done: list.length, quiet: list.filter((t) => t.quiet === true || t.deliveryLevel === "L0").length };
}

function moodFor(botId: string): "idle" | "working" | "waiting" {
  if (tasks().some((x) => x.botId === botId && x.state === "needs_approval")) return "waiting";
  if (tasks().some((x) => x.botId === botId && (x.state === "running" || x.state === "queued"))) return "working";
  return "idle";
}

function SquadRow() {
  const squad = () => bots().filter((b) => b.kind !== "router").slice(0, 5);
  const routerBot = () => bots().find((b) => b.kind === "router");
  const runningN = () => runningList().length;
  const approvalN = () => approvalsList().length;
  return (
    <View class="mb-4 flex-row items-center justify-between">
      <View class="flex-row flex-wrap items-center gap-x-5 gap-y-2">
        <If when={routerBot()}>
          {(b) => (
            <BaseButton
              onPress={() => openQuick(null)}
              tooltip={undefined}
              class="flex-row items-center gap-1.5 rounded-md py-0.5 hover:bg-secondary/60"
            >
              <BotAvatar hue={b().hue} mood={moodFor(b().id)} name={b().name} botId={b().id} pixelSize={28} />
              <Text class="text-[12px] font-medium text-foreground">{b().name}</Text>
            </BaseButton>
          )}
        </If>
        <Each of={squad()} key={(b) => b.id}>
          {(b) => {
            const m = () => moodFor(b().id);
            return (
              <BaseButton
                onPress={() => openQuick(b().id)}
                class="flex-row items-center gap-1.5 rounded-md py-0.5 transition-transform hover:bg-secondary/60 active:scale-95"
                style={{ transitionTimingFunction: CSS_SPRING.press }}
              >
                <BotAvatar hue={b().hue} mood={m()} name={b().name} botId={b().id} pixelSize={28} />
                <Text class="text-[12px] font-medium text-foreground">{b().name}</Text>
              </BaseButton>
            );
          }}
        </Each>
      </View>
      <Text class="shrink-0 text-caption tabular-nums text-faint">
        {runningN() > 0 || approvalN() > 0 ? `${runningN()} 单在跑 · ${approvalN()} 单待批` : "团队待命"}
      </Text>
    </View>
  );
}

function InlineSupplement(props: { task: () => Task; onClose: () => void }) {
  const task = () => props.task();
  const text = signal("");
  const mode = signal<"queue" | "steer">("queue");
  const busy = signal(false);
  const notice = signal<string | null>(null);
  const queueItems = signal<SteerQueueItemDto[]>([]);
  const refreshQueue = () => {
    void fetchTaskQueue(task().id).then((r) => queueItems.set(r.items.filter((i) => i.status === "pending"))).catch(() => undefined);
  };
  effect(() => {
    task().id;
    refreshQueue();
  });
  const send = () => {
    const q = text().trim();
    if (!q || busy()) return;
    busy.set(true);
    void steerActiveTask(task().id, q, mode(), task().botId && task().botId !== "assistant" ? task().botId : undefined)
      .then((res) => {
        text.set("");
        if (mode() === "steer" && res.taskId && res.taskId !== task().id) {
          openTaskInWorkspace(res.taskId);
        } else {
          notice.set(mode() === "queue" ? "已加入队列，跑完自动接着交代" : "已中止原执行并带材料重开");
          refreshQueue();
        }
      })
      .catch(() => notice.set("补充交代失败，请检查服务连接"))
      .finally(() => busy.set(false));
  };
  return (
    <View class="mt-2.5 gap-2 rounded-[10px] bg-secondary/45 p-2.5">
      <View class="flex-row items-center justify-between">
        <View class="flex-row items-center rounded-md bg-secondary p-0.5">
          <BaseButton
            testID={`now-sup-mode-queue-${task().id}`}
            onPress={() => mode.set("queue")}
            class={`h-5 flex-row items-center rounded px-2 ${mode() === "queue" ? "bg-card" : ""}`}
          >
            <Text class={`text-caption ${mode() === "queue" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>跑完接着交代</Text>
          </BaseButton>
          <BaseButton
            testID={`now-sup-mode-steer-${task().id}`}
            onPress={() => mode.set("steer")}
            class={`h-5 flex-row items-center rounded px-2 ${mode() === "steer" ? "bg-card" : ""}`}
          >
            <Text class={`text-caption ${mode() === "steer" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>中止重开</Text>
          </BaseButton>
        </View>
        <BaseButton onPress={props.onClose} class="h-5 px-1.5">
          <Text class="text-caption text-muted-foreground">收起</Text>
        </BaseButton>
      </View>
      <If when={queueItems().length > 0}>
        <View class="gap-1">
          <Each of={queueItems()} key={(q) => q.id}>
            {(item) => (
              <View class="flex-row items-center gap-2">
                <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">{`已排队：${item().text}`}</Text>
                <BaseButton
                  onPress={() => void cancelQueueItem(task().id, item().id).then(() => refreshQueue())}
                  class="px-1 text-caption text-faint hover:text-destructive"
                >
                  <Text class="text-caption text-muted-foreground">×</Text>
                </BaseButton>
              </View>
            )}
          </Each>
        </View>
      </If>
      <View class="flex-row items-center gap-2">
        <Input
          testID={`now-supplement-input-${task().id}`}
          value={text()}
          onChange={({ value }) => text.set(value)}
          onSubmit={send}
          submitBehavior="submit"
          placeholder="补充一句要求或修正方向…"
          class="h-8 min-w-0 flex-1 rounded-md border border-border/70 bg-card px-2.5 text-small text-foreground placeholder:text-faint"
        />
        <Button
          label={busy() ? "提交中…" : mode() === "queue" ? "加入队列" : "中止重开"}
          size="sm"
          disabled={busy() || text().trim().length === 0}
          onPress={send}
        />
      </View>
      <If when={notice() !== null}>
        <Text class="text-caption text-primary">{notice() ?? ""}</Text>
      </If>
    </View>
  );
}

function LiveRow(props: { task: () => Task; index: number }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const openState = signal(false);
  const supOpen = signal(false);
  const expanded = () => openState();
  const doneSteps = () => task().steps.filter((s) => s.state === "done").length;
  const subText = () =>
    task().steps.length > 0 ? `${bot()?.name ?? "中枢"} · 已完成 ${doneSteps()}/${task().steps.length} 步` : `${bot()?.name ?? "中枢"} · ${summaryOf(task())}`;

  return (
    <View
      class={`px-3.5 py-2.5 ${props.index > 0 ? "border-t border-border/45" : ""}`}
      style={springRise({ delay: Math.min(props.index, 5) * 30, distance: 6 }).style}
    >
      <View class="flex-row items-center gap-2.5">
        <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} pixelSize={34} />
        <BaseButton
          testID={`now-task-${task().id}`}
          onPress={() => openTaskInWorkspace(task().id)}
          class="min-w-0 flex-1 flex-col items-start text-left"
        >
          <Text class="w-full truncate text-[12.8px] font-medium leading-[18px] text-foreground" style={{ numberOfLines: 1 }}>
            {task().title}
          </Text>
          <Text class="mt-0.5 w-full truncate text-[11px] leading-4 text-faint" style={{ numberOfLines: 1 }}>{subText()}</Text>
        </BaseButton>
        <Text class="shrink-0 text-[11px] tabular-nums text-faint">{elapsed(task())}</Text>
        <BaseButton
          testID={`now-expand-${task().id}`}
          onPress={() => openState.set(!openState())}
          class={`size-7 flex-row items-center justify-center rounded-md transition-colors ${expanded() ? "bg-secondary" : "hover:bg-secondary"}`}
        >
          <Icon name={expanded() ? "chevron-down" : "chevron-right"} class="size-3.5 tint-muted-foreground" />
        </BaseButton>
      </View>

      <If when={expanded()}>
        <View class="mt-2 gap-2 border-t border-border/40 pt-2.5">
          <View class="flex-row items-center gap-2">
            <View class="size-1.5 rounded-full bg-primary" />
            <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground" style={{ fontFamily: MONO }}>{summaryOf(task())}</Text>
          </View>
          <View class="gap-2 rounded-[10px] bg-card">
            <LiveStreamPreview task={task} />
          </View>
          <View class="flex-row items-center justify-between">
            <BaseButton testID={`now-sup-toggle-${task().id}`} onPress={() => supOpen.set(!supOpen())} class="rounded-md px-1.5 py-0.5 hover:bg-secondary">
              <Text class="text-caption font-medium text-primary">补充交代</Text>
            </BaseButton>
            <BaseButton onPress={() => openTaskInWorkspace(task().id)} class="rounded-md px-1.5 py-0.5 hover:bg-secondary">
              <Text class="text-caption text-muted-foreground">打开详情 ›</Text>
            </BaseButton>
          </View>
          <If when={supOpen()}>
            <InlineSupplement task={task} onClose={() => supOpen.set(false)} />
          </If>
        </View>
      </If>
    </View>
  );
}

function LiveStreamPreview(props: { task: () => Task }) {
  // 轻量流式预览：展示当前已生成的流式正文/步骤摘要，完整流式在「打开详情」查看
  const text = () => {
    const t = props.task();
    const live = (t as Task & { liveText?: string; streamText?: string }).liveText ?? (t as Task & { streamText?: string }).streamText;
    if (live && live.trim()) return live.slice(-420);
    return summaryOf(t);
  };
  return (
    <View class="rounded-[8px] bg-secondary/35 px-3 py-2.5">
      <Text class="text-[12px] leading-5 text-foreground">{text()}</Text>
    </View>
  );
}

function ApprovalFocusCard(props: { task: () => Task }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const reasonOpen = signal(false);
  const reason = signal("");
  const pendingCount = () => task().pending.length;
  const busy = () => decisionBusyId() === task().id;
  const externalSeen = () => task().pending.some((p) => p.externalContentSeen === true);
  const copyCommands = () => {
    const cmds = task().pending.map((p) => p.command ?? p.rawText ?? p.action).join("\n");
    copyText(cmds);
  };
  return (
    <View
      testID={`now-approval-${task().id}`}
      class="overflow-hidden rounded-[12px] border border-approval/30 bg-card"
      style={springRise({ distance: 8 }).style}
    >
      <View class="p-3.5">
        <View class="flex-row items-center gap-2.5">
          <BotAvatar hue={bot()?.hue ?? 1} mood="waiting" name={bot()?.name} botId={bot()?.id} pixelSize={36} />
          <View class="min-w-0 flex-1">
            <Text class="truncate text-[13px] font-semibold text-foreground">{`${bot()?.name ?? "专员"} · ${task().pending[0]?.action ?? "请求确认操作"}`}</Text>
            <Text class="mt-0.5 text-[11px] text-faint">{pendingCount() > 1 ? `本任务含 ${pendingCount()} 条操作 · 批准从挂起点继续` : "批准后从挂起点继续执行"}</Text>
          </View>
          <Text class="shrink-0 text-caption tabular-nums text-faint">{`已等 ${elapsed(task())}`}</Text>
        </View>

        {/* 深色终端命令块：全量列出每条命令 */}
        <View class="mt-2.5 rounded-[8px] bg-[#1c2723] px-3 py-2.5">
          <View class="mb-1.5 flex-row items-center justify-between">
            <Text class="text-[10px] text-[#8aa398]" style={{ fontFamily: MONO }}>{`${pendingCount()} 条操作 · bash`}</Text>
            <BaseButton onPress={copyCommands} class="rounded p-0.5 hover:bg-white/10">
              <Icon name="copy" class="size-3 tint-[#a7bdb4]" />
            </BaseButton>
          </View>
          <Each of={task().pending} key={(p) => p.id}>
            {(p, idx) => (
              <View class="flex-row items-start gap-2 py-0.5">
                <Text class="w-4 shrink-0 text-[11px] text-[#7dd3b0]" style={{ fontFamily: MONO }}>{`${idx() + 1}`}</Text>
                <Text class="min-w-0 flex-1 text-[11.5px] leading-[1.6] text-[#eef3f0]" style={{ fontFamily: MONO }}>
                  {p().command ?? p().rawText ?? p().action}
                </Text>
              </View>
            )}
          </Each>
          <If when={(task().pending[0]?.cwd ?? "") !== ""}>
            <Text class="mt-1 truncate text-[10px] text-[#8aa398]" style={{ fontFamily: MONO }}>{`cwd: ${task().pending[0]?.cwd ?? ""}`}</Text>
          </If>
        </View>

        <If when={externalSeen()}>
          <Text testID="now-approval-external-hint" class="mt-2 text-caption leading-snug text-approval">
            本轮读取过外部网页内容，批准前请核对命令与目录。
          </Text>
        </If>
      </View>

      <If when={canApproveTask(task())} else={
        <View class="px-3.5 pb-3"><Text class="text-caption text-muted-foreground">{approvalBlockReason(task())}</Text></View>
      }>
        <View class="px-3.5"><QuickTrustRow task={task} testID="now-quick-trust" /></View>
        <View class="flex-row items-center justify-between gap-2 px-3.5 pb-3 pt-1.5">
          <View class="flex-row items-center gap-1">
            <BaseButton onPress={() => reasonOpen.set(!reasonOpen())} class="h-7 flex-row items-center rounded-md px-1.5 hover:bg-secondary">
              <Text class="text-caption font-medium text-muted-foreground">附意见退回</Text>
            </BaseButton>
            <BaseButton testID={`now-task-${task().id}`} onPress={() => openTaskInWorkspace(task().id)} class="h-7 flex-row items-center rounded-md px-1.5 hover:bg-secondary">
              <Text class="text-caption text-muted-foreground">查看详情 ›</Text>
            </BaseButton>
          </View>
          <View class="flex-row items-center gap-2">
            <Button label="拒绝" variant="secondary" size="sm" disabled={busy()} onPress={() => reject(task().id)} />
            <Button
              label={busy() ? "处理中…" : pendingCount() > 1 ? `批准这 ${pendingCount()} 条` : "批准"}
              size="sm"
              disabled={busy()}
              onPress={() => approve(task().id)}
            />
          </View>
        </View>
        <If when={reasonOpen()}>
          <View class="gap-2 border-t border-border/50 px-3.5 pb-3 pt-2.5">
            <View class="flex-row items-center gap-2">
              <Input
                testID="now-reject-reason-input"
                value={reason()}
                onChange={({ value }) => reason.set(value)}
                placeholder="写一句修改意见，退回后按意见重规划…"
                class="h-8 min-w-0 flex-1 rounded-md border border-border/70 bg-card px-2.5 text-small text-foreground placeholder:text-faint"
              />
              <Button
                label="退回"
                size="sm"
                variant="secondary"
                disabled={reason().trim().length === 0 || busy()}
                onPress={() => {
                  rejectWithReason(task().id, reason());
                  reason.set("");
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

function ApprovalColumn() {
  const list = approvalsList;
  const focused = () => list().find((t) => t.id === nowFocusApprovalTaskId()) ?? list()[0];
  const others = () => list().filter((t) => t.id !== focused()?.id);
  const showAll = signal(false);

  effect(() => {
    const l = list();
    const fid = nowFocusApprovalTaskId();
    if (l.length === 0) {
      if (fid !== null) nowFocusApprovalTaskId.set(null);
      return;
    }
    if (!l.some((t) => t.id === fid)) nowFocusApprovalTaskId.set(l[0]!.id);
  });

  return (
    <View class="gap-2.5">
      <View class="flex-row items-center justify-between">
        <View class="flex-row items-center gap-1.5">
          <View class="size-1.5 rounded-full bg-approval" />
          <Text class="text-[12px] font-semibold text-foreground">等你拍板</Text>
        </View>
        <Text class="text-caption tabular-nums text-faint">{`${list().length} 单`}</Text>
      </View>

      <If when={focused()} else={
        <View class="rounded-[12px] border border-border/60 bg-card px-3.5 py-4">
          <Text class="text-small font-medium text-foreground">没有等你拍板的事</Text>
          <Text class="mt-1 text-caption text-faint">专员遇到写操作或敏感动作时会先挂起，到这里请你决定。</Text>
        </View>
      }>
        {(t) => <ApprovalFocusCard task={t} />}
      </If>

      <If when={others().length > 0}>
        <View class="overflow-hidden rounded-[10px] border border-border/60 bg-card">
          <Each of={showAll() ? others() : others().slice(0, 3)} key={(t) => t.id}>
            {(t, i) => {
              const b = () => botById(t().botId);
              return (
                <BaseButton
                  testID={`now-queue-item-${t().id}`}
                  onPress={() => nowFocusApprovalTaskId.set(t().id)}
                  class={`w-full flex-row items-center gap-2.5 px-3 py-2 text-left hover:bg-secondary/50 ${i() > 0 ? "border-t border-border/40" : ""}`}
                >
                  <BotAvatar hue={b()?.hue ?? 1} mood="waiting" name={b()?.name} botId={b()?.id} pixelSize={22} />
                  <Text class="min-w-0 flex-1 truncate text-[12px] text-foreground">
                    {`${b()?.name ?? ""} · ${t().pending[0]?.action ?? t().title}`}
                  </Text>
                  <Text class="shrink-0 text-[10.5px] tabular-nums text-faint">{`等 ${elapsed(t())}`}</Text>
                </BaseButton>
              );
            }}
          </Each>
          <If when={others().length > 3}>
            <BaseButton
              onPress={() => showAll.set(!showAll())}
              class="w-full flex-row items-center justify-between border-t border-border/50 bg-secondary/30 px-3 py-1.5"
            >
              <Text class="text-caption text-muted-foreground">{`共 ${list().length} 件待批`}</Text>
              <Text class="text-caption text-foreground">{showAll() ? "收起 ›" : "展开全部 ›"}</Text>
            </BaseButton>
          </If>
        </View>
      </If>
    </View>
  );
}

const STARTERS = [
  "帮我整理本周未读邮件，挑出需要今天回复的",
  "看看今天杭州的新闻和适合下午出门的活动",
];

function EmptyNowWithArt() {
  return (
    <View class="mx-auto w-full max-w-[560px] items-center pt-1">
      <Image src={nowEmptyImg} style={{ width: "100%", height: 224, borderRadius: 12, objectFit: "cover" }} class="w-full rounded-[12px]" />
      <Text class="mt-3.5 text-[15px] font-semibold text-foreground">此刻很安静</Text>
      <Text class="mt-1 text-caption text-muted-foreground">没有待拍板的事，也没有正在跑的任务</Text>
      <View class="mt-3 flex-row flex-wrap items-center justify-center gap-x-5 gap-y-2">
        <Each of={STARTERS} key={(s) => s}>
          {(s) => (
            <BaseButton
              onPress={() => {
                draft.set(s());
                focusComposer();
              }}
              class="rounded-md px-1.5 py-1 hover:bg-secondary/70"
            >
              <Text class="text-caption font-medium text-primary">{s()}</Text>
            </BaseButton>
          )}
        </Each>
      </View>
    </View>
  );
}

function DoneRow(props: { task: Task }) {
  const t = () => props.task;
  const failed = () => t().state === "failed";
  const bot = () => botById(t().botId);
  const tag = () => {
    if (failed()) return "失败";
    if (t().quiet || t().deliveryLevel === "L0") return "静默";
    return null;
  };
  return (
    <BaseButton
      onPress={() => openTaskInWorkspace(t().id)}
      class="w-full flex-row items-center gap-2.5 rounded-md py-2 text-left hover:bg-secondary/50"
    >
      <Text class="w-9 shrink-0 text-[11px] tabular-nums text-faint" style={{ fontFamily: MONO }}>
        {formatClock(t().finishedAt ?? t().createdAt)}
      </Text>
      <BotAvatar hue={bot()?.hue ?? 1} mood={failed() ? "failed" : "idle"} name={bot()?.name} botId={bot()?.id} pixelSize={22} />
      <Text class="min-w-0 flex-1 truncate text-[12.5px] text-foreground" style={{ numberOfLines: 1 }}>{t().title}</Text>
      <If when={tag() !== null}>
        <Text class={`shrink-0 text-[11px] ${failed() ? "text-failed" : "text-faint"}`}>{tag() ?? ""}</Text>
      </If>
      <Text class="shrink-0 text-[11px] tabular-nums text-muted-foreground">{elapsed(t())}</Text>
    </BaseButton>
  );
}

/** 此刻整页唯一横向网格：滚动区与底部派活坞共用同一 maxWidth 与 px-6，左右边缘严格齐平 */
const NOW_COL_MAX_W = 960;

function ComposerDock() {
  return (
    <View class="shrink-0 px-6 pb-3 pt-1.5">
      <View class="mx-auto w-full rounded-[14px] border border-border/60 bg-card px-1.5 shadow-sm" style={{ maxWidth: NOW_COL_MAX_W }}>
        <Composer />
      </View>
    </View>
  );
}

export function NowView() {
  const running = runningList;
  const approvals = approvalsList;
  const done = recentDone;
  const isEmpty = () => running().length === 0 && approvals().length === 0;
  const w = signal(1200);

  return (
    <View
      class="min-h-0 flex-1 flex-col bg-background"
      onLayout={(e) => {
        const width = e.bounds.size.width;
        if (width > 0 && Math.abs(w() - width) > 0.5) w.set(width);
      }}
    >
      <Scroll class="min-h-0 flex-1">
        <View class="mx-auto w-full px-6 pb-6 pt-3.5" style={{ maxWidth: NOW_COL_MAX_W }}>
          <SquadRow />

          <If when={isEmpty()}>
            <EmptyNowWithArt />
          </If>

          <If when={!isEmpty()}>
            <If
              when={w() >= 1000}
              else={
                <View class="gap-5">
                  <If when={approvals().length > 0}><ApprovalColumn /></If>
                  <LiveSection running={running} done={done} />
                </View>
              }
            >
              <View class="flex-row items-start gap-5">
                <View class="min-w-0 flex-1"><LiveSection running={running} done={done} /></View>
                <View class="w-[336px] shrink-0"><ApprovalColumn /></View>
              </View>
            </If>
          </If>

          <If when={isEmpty()}>
            <View class="mx-auto mt-6 w-full max-w-[560px]">
              <DoneSection done={done} />
            </View>
          </If>
        </View>
      </Scroll>

      <ComposerDock />
    </View>
  );
}

function LiveSection(props: { running: () => Task[]; done: () => Task[] }) {
  return (
    <View class="gap-1">
      <View class="mb-2 flex-row items-center justify-between">
        <View class="flex-row items-center gap-1.5">
          <View class="size-1.5 rounded-full bg-primary" />
          <Text class="text-[12px] font-semibold text-foreground">正在发生</Text>
        </View>
        <Text class="text-caption tabular-nums text-faint">{`${props.running().length} 单在跑`}</Text>
      </View>
      <If when={props.running().length > 0} else={
        <View class="rounded-[10px] border border-border/60 bg-card px-3.5 py-3">
          <Text class="text-caption text-faint">当前没有在跑的任务{approvalsList().length > 0 ? "，拍板后会接着执行" : ""}</Text>
        </View>
      }>
        <View class="rounded-[10px] border border-border/60 bg-card">
          <Each of={props.running()} key={(t) => t.id}>
            {(t, i) => <LiveRow task={t} index={i()} />}
          </Each>
        </View>
      </If>

      <View class="mt-3">
        <DoneSection done={props.done} />
      </View>
    </View>
  );
}

function DoneSection(props: { done: () => Task[] }) {
  return (
    <View>
      <View class="mb-1.5 flex-row items-center justify-between gap-2">
        <Text class="shrink-0 text-[12px] font-semibold text-foreground">最近动态</Text>
        <Text class="min-w-0 flex-1 truncate text-right text-[11px] text-faint">
          {`今日已完成 ${todaySummary().done} 件 · 其中静默产出 ${todaySummary().quiet} 件`}
        </Text>
      </View>
      <View class="flex-row items-center justify-end gap-3 pb-1">
        <BaseButton testID="now-view-done-tasks" onPress={() => setFilter("done")} class="h-6 rounded px-0 hover:bg-secondary">
          <Text class="text-caption text-muted-foreground">只看已完成</Text>
        </BaseButton>
        <BaseButton testID="now-open-all-tasks" onPress={() => setFilter("all")} class="h-6 rounded px-0 hover:bg-secondary">
          <Text class="text-caption text-primary">全部任务 ›</Text>
        </BaseButton>
      </View>
      <If when={props.done().length > 0}>
        <View>
          <Each of={props.done().slice(0, 6)} key={(t) => t.id}>
            {(t) => <DoneRow task={t()} />}
          </Each>
        </View>
      </If>
    </View>
  );
}
