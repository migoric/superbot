import { Clipboard, cleanup, createAnimatedValue, effect, Scroll, signal, Text, View } from "nsh";
import type { InputRef, ScrollRef } from "nsh";
import { revealPath } from "nsh/desktop";
import { DiffView, Collapsible, Input, Menu, MenuItem, MenuSeparator, Button as BaseButton } from "nsh/base";
import { BotAvatar } from "../../ui/avatar";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { StatusBadge } from "../../ui/badge";
import { Kbd } from "../../ui/kbd";
import { MarkdownBody } from "./markdown-body";
import { MentionRichEditor } from "../dispatch/mention-editor";
import { DelegationTopology } from "./delegation-topology";
import { AgentActionCards } from "./agent-action-cards";
import { showToast } from "../../ui/toast";
import { PaperGrain } from "../../ui/paper-grain";
import { MONO } from "../../ui/foundation/type.ts";
import { ProgressLine } from "../../ui/progress";
import { springRise, waveDelay } from "../../ui/foundation/motion.ts";
import { hapticSelection } from "../../ui/foundation/native.ts";
import { TaskSession, FailureBlock, ModeSwitch, copied, copyText } from "./session";
import { LiveStreamPanel } from "./live-stream";
import { RoundtablePanel } from "./deliberation";
import { QuickTrustRow } from "./quick-trust";
import { fetchTaskChanges, fetchTaskDiff, postTaskExport, fetchTaskQueue, type TaskChangesDto, type SteerQueueItemDto } from "../core/api";
import { steerActiveTask, cancelQueueItem, rateTaskDelivery, taskRatingMap, taskRatingBusy } from "../state/rsi";
import { fetchContextStats, postContextCompact, type ContextStatsDto } from "../core/api";
import {
  appendInlineQuote,
  approve,
  botById,
  bots,
  cancelTask,
  continueTask,
  registerFollowupQuoteSink,
  followUpError,
  followUpSending,
  isTaskActive,
  openRenameTask,
  rejectWithReason,
  botFilter,
  taskMood,
  closeDetail,
  setDetailMode,
  prepareRedispatchEdit,
  query,
  detailMode,
  elapsed,
  formatClock,
  formatTokens,
  progressOf,
  redispatch,
  executePlan,
  canExecutePlan,
  sending,
  reject,
  selectedTask,
  taskCancelling,
  taskCode,
  toggleArchiveTask,
  togglePinTask,
  view,
  approvalBlockReason,
  canApproveTask,
  claimTaskByMe,
  assignTaskTo,
  collabState,
  isViewer,
  submitTaskNote,
  taskCollabBusy,
  taskCollabError,
  taskDetails,
  type StepState,
  type Task,
} from "../state/store";

/**
 * 详情画布（v32「清风」）：白瓷浮板上的阅读与决策页。
 * 动线：任务归属与标题 → 四枚软色指标胶囊 + 青碧进度条 → 待你拍板（审批前置，最先看见）→ 步骤时间线 → 结果。
 */

type RailStep = { id: string; label: string; state: StepState; at: number | null; note: string | null; last: boolean };

const detailScroll = signal<ScrollRef>();

const STEP_LABEL: Record<StepState, string> = {
  pending: "待执行",
  running: "执行中",
  done: "完成",
  blocked: "等你批准",
  skipped: "已跳过",
  failed: "失败",
};

const STEP_TEXT: Record<StepState, string> = {
  pending: "text-faint",
  running: "text-signal-ink font-medium",
  done: "text-muted-foreground",
  blocked: "text-approval font-medium",
  skipped: "text-faint",
  failed: "text-failed",
};

function StepNode(props: { state: StepState }) {
  const s = props.state;
  return (
    <View class="w-5 shrink-0 items-center">
      <If
        when={s === "done"}
        else={
          <If
            when={s === "running"}
            else={
              <If
                when={s === "blocked"}
                else={
                  <If
                    when={s === "failed"}
                    else={<View class="mt-1.5 size-2.5 rounded-full border border-faint/60 bg-transparent" />}
                  >
                    <View class="mt-1.5 size-2.5 rounded-full bg-destructive" />
                  </If>
                }
              >
                <View class="mt-1.5 size-2.5 rounded-full bg-approval" />
              </If>
            }
          >
            <View class="mt-1.5 size-2.5 rounded-full bg-signal animate-pulse" />
          </If>
        }
      >
        <Icon name="breeze-check" class="mt-1 size-3.5 tint-muted-foreground" />
      </If>
    </View>
  );
}

function TimelineRow(props: { step: () => RailStep; index: number }) {
  const step = () => props.step();
  const state = () => step().state;
  const dim = () => state() === "pending" || state() === "skipped";
  const enter = springRise({ delay: waveDelay(props.index, 24), distance: 8 });
  return (
    <View class="flex-row items-start gap-2.5 py-1.5" style={enter.style}>
      <StepNode state={state()} />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`text-small leading-5 ${dim() ? "text-muted-foreground" : state() === "running" ? "font-medium text-foreground" : "text-muted-foreground"}`}>
          {step().label}
        </Text>
        <If when={step().note !== null}>
          <Text class="text-caption leading-4 text-muted-foreground" style={{ fontFamily: MONO, numberOfLines: 2 }}>
            {step().note ?? ""}
          </Text>
        </If>
      </View>
      <View class="shrink-0 flex-row items-center gap-2.5 pt-1">
        <If when={step().at !== null}>
          <Text class="text-caption leading-4 tabular-nums text-faint" style={{ fontFamily: MONO }}>
            {formatClock(step().at ?? 0)}
          </Text>
        </If>
        <Text class={`w-12 text-end text-caption leading-4 ${STEP_TEXT[state()]}`}>{STEP_LABEL[state()]}</Text>
      </View>
    </View>
  );
}

function ApprovalCard(props: { task: () => Task }) {
  const task = () => props.task();
  const reasonOpen = signal(false);
  const reasonText = signal("");
  const enter = springRise({ distance: 10 });
  return (
    <View
      class="gap-4 rounded-2xl border border-approval/25 bg-approval/[0.05] p-5"
      style={enter.style}
    >
      <View class="flex-row items-center gap-2">
        <View class="size-2 rounded-full bg-approval" />
        <Text class="text-body font-semibold text-approval">{canApproveTask(task()) ? "需要你批准" : isViewer() ? "等待有权限的成员批准" : "等待他人拍板"}</Text>
        <View class="flex-1" />
        <If when={canApproveTask(task())}>
          <Kbd label="⌘⏎" />
        </If>
      </View>

      <Each of={task().pending} key={(a) => a.id}>
        {(approval) => (
          <View class="gap-2.5">
            <Text class="text-subhead font-semibold leading-snug text-foreground">{approval().action}</Text>
            <If when={approval().command !== undefined}>
              <View class="gap-1.5 rounded-2xl bg-card/90 px-3.5 py-3 border border-border/50">
                <Text class="text-caption font-medium text-muted-foreground">{approval().rawTextLabel ?? "将执行的命令原文"}</Text>
                <View class="flex-row items-start gap-2">
                  <Text class="shrink-0 text-small leading-5 text-signal-ink" style={{ fontFamily: MONO }}>
                    $
                  </Text>
                  <Text
                    testID="approval-raw-command"
                    class="min-w-0 flex-1 text-small leading-5 text-foreground"
                    style={{ fontFamily: MONO }}
                  >
                    {approval().command ?? ""}
                  </Text>
                </View>
                <If when={(approval().cwd ?? "").length > 0}>
                  <View class="flex-row items-start gap-2">
                    <Text class="shrink-0 text-caption text-faint">cwd</Text>
                    <Text class="min-w-0 flex-1 text-caption text-muted-foreground" style={{ fontFamily: MONO }}>
                      {approval().cwd ?? ""}
                    </Text>
                  </View>
                </If>
              </View>
            </If>
            <If when={approval().command === undefined && approval().rawText !== undefined}>
              <View class="gap-1 rounded-2xl bg-card/90 px-3.5 py-3 border border-border/50">
                <Text class="text-caption font-medium text-muted-foreground">{approval().rawTextLabel ?? "原始参数"}</Text>
                <Text testID="approval-raw-text" class="text-small leading-relaxed text-foreground" style={{ fontFamily: MONO }}>
                  {approval().rawText ?? ""}
                </Text>
              </View>
            </If>
            <If when={approval().command === undefined && approval().rawText === undefined && approval().detail.length > 0}>
              <Text class="text-small leading-relaxed text-muted-foreground">{approval().detail}</Text>
            </If>
            <If when={approval().why !== undefined}>
              <Text testID="approval-model-why" class="text-caption leading-relaxed text-muted-foreground">
                {`模型说明（仅供参考）：${approval().why ?? ""}`}
              </Text>
            </If>
            <If when={approval().externalContentSeen === true}>
              <View testID="approval-external-risk-hint" class="rounded-xl border border-approval/35 bg-approval/10 px-3 py-2">
                <Text class="text-caption leading-relaxed text-approval">
                  安全提示：本轮执行链读取过外部网页内容。请核对上方原始命令或写入内容是否与你的本意一致，不要只看模型说明；若有网页夹带指令的迹象请拒绝。
                </Text>
              </View>
            </If>
          </View>
        )}
      </Each>

      <If
        when={canApproveTask(task())}
        else={
          <Text testID="approval-readonly-hint" class="text-caption leading-relaxed text-muted-foreground">
            {approvalBlockReason(task())}
          </Text>
        }
      >
        <View class="flex-row items-center gap-2 pt-0.5">
          <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">批准后继续执行挂起的那一步</Text>
          <Button label="拒绝" variant="secondary" size="sm" onPress={() => reject(task().id)} />
          <Button label="批准" size="sm" onPress={() => approve(task().id)} />
        </View>

        <QuickTrustRow task={task} />

        <If when={reasonOpen()} else={
          <View class="flex-row justify-end">
            <BaseButton testID="reject-reason-toggle" onPress={() => reasonOpen.set(true)} class="flex-row items-center justify-center rounded-md px-1.5 py-0.5 hover:bg-secondary/60">
              <Text class="text-caption text-muted-foreground">不想这么办？附修改意见退回</Text>
            </BaseButton>
          </View>
        }>
          <View class="gap-2 rounded-xl bg-card/80 p-3 border border-border/50">
            <Input
              testID="reject-reason-input"
              value={reasonText()}
              onChange={({ value }) => reasonText.set(value)}
              placeholder="哪里不对、希望怎么改？模型续跑会读到这句意见"
              class="h-9 bg-transparent text-small text-foreground placeholder:text-faint"
            />
            <View class="flex-row items-center justify-between">
              <Text class="text-caption text-faint">退回后会以「拒绝原因」回传给模型重新规划，不是原地重试</Text>
              <Button
                testID="reject-with-reason"
                label="按意见退回"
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

function CollabSection(props: { task: () => Task }) {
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
    <View testID="task-collab-card" class="gap-3 rounded-2xl border border-border/50 bg-secondary/10 p-4">
      <View class="flex-row items-center gap-2">
        <Text class="text-body font-semibold text-foreground">协作与跟进</Text>
        <View class="flex-1" />
        <If when={isViewer()}>
          <Text class="text-caption text-muted-foreground">只读模式 · 可评论</Text>
        </If>
      </View>

      <View class="flex-row flex-wrap items-center gap-x-5 gap-y-1.5" testID="task-collab-people">
        <Text testID="task-requester-name" class="text-small text-muted-foreground">{`发起人：${summary()?.requesterName ?? (task().source === "automation" ? "定时调度" : "未记录")}`}</Text>
        <Text testID="task-assignee-name" class="text-small text-muted-foreground">{`负责人：${summary()?.assigneeName ?? "未指派"}`}</Text>
      </View>

      <If when={!isViewer()}>
        <View class="gap-2">
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Button
              testID="task-claim-btn"
              label={assignedToMe() ? "已由我负责" : claimArmed() ? `确认从 ${summary()?.assigneeName ?? "他人"} 接手` : summary()?.assigneeId ? "接手负责" : "我来跟进"}
              size="xs"
              variant={assignedToMe() ? "primary" : claimArmed() ? "primary" : "secondary"}
              disabled={taskCollabBusy() !== null || assignedToMe()}
              onPress={() => {
                if (summary()?.assigneeId && !assignedToMe() && !claimArmed()) {
                  claimArmed.set(true);
                  return;
                }
                claimArmed.set(false);
                void claimTaskByMe(task().id);
              }}
            />
            <Text class="px-1 text-caption text-muted-foreground">指派给</Text>
            <Each of={assignable()} key={(m) => m.id}>
              {(m) => (
                <Button
                  testID={`task-assign-${m().id}`}
                  label={`${m().name}${m().role === "viewer" ? "（只读）" : ""}`}
                  size="xs"
                  variant={summary()?.assigneeId === m().id ? "primary" : "ghost"}
                  disabled={taskCollabBusy() !== null}
                  onPress={() => void assignTaskTo(task().id, m().id)}
                />
              )}
            </Each>
            <If when={summary()?.assigneeId}>
              <Button
                testID="task-assign-clear"
                label="取消指派"
                size="xs"
                variant="ghost"
                disabled={taskCollabBusy() !== null}
                onPress={() => void assignTaskTo(task().id, null)}
              />
            </If>
          </View>
        </View>
      </If>

      <View testID="task-notes-list" class="gap-2">
        <If when={notes().length === 0}>
          <Text class="text-caption text-faint">还没有协作备注，补充背景、排查线索或交接说明都会实名留在这里。</Text>
        </If>
        <Each of={notes()} key={(n) => n.id}>
          {(n) => (
            <View class="gap-1 rounded-xl bg-card/80 px-3 py-2.5 border border-border/40">
              <View class="flex-row items-center gap-2">
                <Text class="text-small font-semibold text-foreground">{n().authorName}</Text>
                <Text class="text-caption text-faint">{formatClock(n().createdAt)}</Text>
              </View>
              <Text class="text-small leading-relaxed text-foreground">{n().text}</Text>
            </View>
          )}
        </Each>
      </View>

      <View class="flex-row items-center gap-2">
        <View class="min-w-0 flex-1">
          <MentionRichEditor
            testID="task-note-input"
            bots={() => bots().filter((b) => b.kind !== "router" && b.id !== "router")}
            value={noteText}
            onChange={(text) => noteText.set(text)}
            placeholder="写一条协作备注（输入 @ 点名专员，成员都能看见）…"
          />
        </View>
        <Button
          testID="task-note-submit"
          label="添加备注"
          size="sm"
          variant="secondary"
          disabled={noteText().trim().length === 0 || taskCollabBusy() !== null}
          onPress={() => void sendNote()}
        />
      </View>
      <If when={taskCollabError() !== null}>
        <Text testID="task-collab-error" class="text-caption text-destructive">{taskCollabError()}</Text>
      </If>
    </View>
  );
}


const MORE_MENU_POPUP =
  "min-w-[200px] origin-top-right rounded-2xl border border-border/60 bg-popover/85 p-1.5 shadow-xl transition-[opacity,transform] duration-150 ease-out";
const MORE_MENU_START = "opacity-0 -translate-y-1 scale-[0.98]";
const MORE_MENU_END = "opacity-0 scale-[0.98]";
const MORE_MENU_ITEM =
  "h-8 flex-row items-center gap-2 rounded-xl px-2.5 text-small text-foreground transition-colors duration-100 hover:bg-accent focus:bg-accent active:bg-selected";

function ContextBudgetCard(props: { task: () => Task }) {
  const stats = signal<ContextStatsDto | null>(null);
  const busy = signal(false);
  const msg = signal<string | null>(null);
  let lastKey = "";
  effect(() => {
    const t = props.task();
    const k = `${t.id}:${t.state}:${t.tokens}`;
    if (k !== lastKey) {
      lastKey = k;
      msg.set(null);
      void fetchContextStats(t.id).then((s) => stats.set(s)).catch(() => undefined);
    }
  });
  const pct = () => Math.round((stats()?.contextUsageRatio ?? 0) * 100);
  const doCompact = () => {
    if (busy()) return;
    busy.set(true);
    msg.set(null);
    void postContextCompact(props.task().id)
      .then(async (r) => {
        msg.set(`已压缩本链历史：${r.beforeChars} → ${r.afterChars} 字（省 ${r.savedPct}%）。后续「接着交代」将优先使用压缩备忘，不再重复背旧原文。`);
        const fresh = await fetchContextStats(props.task().id).catch(() => null);
        if (fresh) stats.set(fresh);
      })
      .catch((e) => msg.set(e instanceof Error && e.message ? e.message : "压缩失败或暂无可压缩历史"))
      .finally(() => busy.set(false));
  };
  return (
    <View testID="context-budget-card" class="gap-2 rounded-2xl border border-border/60 bg-secondary/20 p-3.5">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-small font-semibold text-foreground">上下文与 token 预算</Text>
        <Button
          testID="compact-context-btn"
          label={busy() ? "压缩中…" : "压缩本链上下文"}
          variant="ghost"
          size="xs"
          disabled={busy() || stats() === null}
          onPress={doCompact}
        />
      </View>
      <View class="flex-row items-center justify-between text-caption text-muted-foreground">
        <Text class="text-caption text-muted-foreground">
          {`上下文占用约 ${pct()}%（估算 ${Math.round((stats()?.estimatedContextTokens ?? 0) / 100) / 10}k / 预算 ${Math.round((stats()?.contextBudgetTokens ?? 80_000) / 1000)}k tok）`}
        </Text>
        <Text class="text-caption text-faint">{`本链累计 ${Math.round((stats()?.chainTotalTokens ?? 0) / 100) / 10}k tok`}</Text>
      </View>
      <View class="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
        <View class={`h-full w-full origin-left rounded-full ${pct() > 80 ? "bg-destructive" : pct() > 55 ? "bg-approval" : "bg-primary"}`} style={{ scale: [Math.max(0.02, Math.min(1, pct() / 100)), 1] }} />
      </View>
      <If when={stats()?.compacted}>
        <Text testID="context-compacted-badge" class="text-caption text-signal-ink">✓ 本链已启用压缩备忘，后续续派自动省 token</Text>
      </If>
      <If when={msg() !== null}>
        <Text testID="context-compact-msg" class="text-caption leading-snug text-muted-foreground">{msg() ?? ""}</Text>
      </If>
    </View>
  );
}

function FollowUpBar(props: { task: () => Task }) {
  const text = signal("");
  let inputEl: InputRef | undefined;
  effect(() => {
    const off = registerFollowupQuoteSink((quote) => {
      text.set(appendInlineQuote(text(), quote));
      setTimeout(() => {
        inputEl?.focus();
        inputEl?.reveal();
        inputEl?.setSelection(text().length, text().length);
      }, 20);
    });
    cleanup(off);
  });
  const steerMode = signal<"queue" | "steer">("queue");
  const steerBusy = signal(false);
  const steerNotice = signal<string | null>(null);
  const steerError = signal<string | null>(null);
  const queueItems = signal<SteerQueueItemDto[]>([]);
  let lastId = "";
  effect(() => {
    const t = props.task();
    if (t.id !== lastId) {
      lastId = t.id;
      text.set("");
      followUpError.set(null);
      steerNotice.set(null);
      steerError.set(null);
      queueItems.set([]);
      if (isTaskActive(t)) {
        void fetchTaskQueue(t.id).then((r) => queueItems.set(r.items.filter((i) => i.status === "pending"))).catch(() => undefined);
      }
    }
  });
  const refreshQueue = (id: string): void => {
    void fetchTaskQueue(id).then((r) => queueItems.set(r.items.filter((i) => i.status === "pending"))).catch(() => undefined);
  };
  const send = () => {
    const q = text().trim();
    if (!q || followUpSending() || steerBusy()) return;
    const t = props.task();
    if (!isTaskActive(t)) {
      void continueTask(t, q);
      return;
    }
    steerBusy.set(true);
    steerError.set(null);
    steerNotice.set(null);
    void steerActiveTask(t.id, q, steerMode(), t.botId && t.botId !== "assistant" ? t.botId : undefined)
      .then((res) => {
        text.set("");
        if (steerMode() === "queue") {
          steerNotice.set(res.dispatched ? "当前链已空闲，已直接为你派出 ✓" : "已排队 ✓ 当前这单跑完后自动接着交代，不用守着");
          refreshQueue(t.id);
        } else {
          steerNotice.set("已立即插话接管 ✓ 已中止原执行并带着已抓材料继续，新任务已在后台跑起来");
          refreshQueue(t.id);
        }
      })
      .catch((e) => steerError.set(e instanceof Error && e.message ? e.message : "插话提交失败，请检查本机服务连接"))
      .finally(() => steerBusy.set(false));
  };
  const active = () => isTaskActive(props.task());
  return (
    <View testID="followup-bar" class="gap-2 rounded-2xl border border-border/70 bg-secondary/25 p-4">
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="text-small font-semibold text-foreground">接着交代</Text>
        <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">
          {active() ? "这单还在跑：可排队等它跑完自动接，或立即插话带料接管" : "带着当前任务的前因与结果继续，不用重说背景"}
        </Text>
      </View>
      <If when={active()}>
        <View class="flex-row items-center gap-2">
          <BaseButton
            testID="followup-mode-queue"
            onPress={() => { steerMode.set("queue"); steerError.set(null); }}
            class={`justify-center flex-row items-center rounded-full border px-3 py-1 ${steerMode() === "queue" ? "border-primary bg-primary" : "border-border/70 bg-card"}`}
          >
            <Text class={`text-caption font-medium ${steerMode() === "queue" ? "text-primary-foreground" : "text-muted-foreground"}`}>排队接着说</Text>
          </BaseButton>
          <BaseButton
            testID="followup-mode-steer"
            onPress={() => { steerMode.set("steer"); steerError.set(null); }}
            class={`justify-center flex-row items-center rounded-full border px-3 py-1 ${steerMode() === "steer" ? "border-primary bg-primary" : "border-border/70 bg-card"}`}
          >
            <Text class={`text-caption font-medium ${steerMode() === "steer" ? "text-primary-foreground" : "text-muted-foreground"}`}>立即插话接管</Text>
          </BaseButton>
          <If when={queueItems().length > 0}>
            <Text testID="followup-queue-count" class="ml-auto text-caption text-approval">{`${queueItems().length} 条排队中`}</Text>
          </If>
        </View>
        <If when={queueItems().length > 0}>
          <View class="gap-1 rounded-xl bg-background/70 p-2">
            <Each of={queueItems()} key={(i) => i.id}>
              {(item) => (
                <View class="flex-row items-center gap-2">
                  <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">{`⏳ ${item().text}`}</Text>
                  <BaseButton
                    testID={`followup-queue-cancel-${item().id}`}
                    accessibilityLabel="取消这条排队交代"
                    onPress={() => { void cancelQueueItem(props.task().id, item().id).then(() => refreshQueue(props.task().id)); }}
                    class="flex-row items-center justify-center px-2 py-0.5"
                  >
                    <Text class="text-caption text-destructive">取消</Text>
                  </BaseButton>
                </View>
              )}
            </Each>
          </View>
        </If>
      </If>
      <View class="flex-row items-center gap-2">
        <Input
          ref={(r) => {
            inputEl = r;
          }}
          testID="followup-input"
          value={text()}
          onChange={({ value }) => {
            text.set(value);
            if (followUpError() !== null) followUpError.set(null);
            if (steerError() !== null) steerError.set(null);
          }}
          onSubmit={send}
          submitBehavior="submit"
          returnKeyType="send"
          placeholder={active() ? (steerMode() === "queue" ? "写一句补充，当前这单跑完自动接着干…" : "说哪里要改/换方向，立即带已抓材料接管…") : "比如：把第二点再展开，改成给客户看的口吻…"}
          class="h-10 min-w-0 flex-1 rounded-xl border border-border/70 bg-card px-3 text-small text-foreground placeholder:text-faint"
        />
        <Button
          testID="followup-send"
          label={followUpSending() || steerBusy() ? "派出中…" : active() ? (steerMode() === "queue" ? "加入排队" : "立即插话") : "接着交代"}
          size="sm"
          disabled={followUpSending() || steerBusy() || text().trim().length === 0}
          onPress={send}
        />
      </View>
      <If when={steerNotice() !== null}>
        <Text testID="followup-steer-notice" class="text-caption leading-snug text-signal-ink">{steerNotice() ?? ""}</Text>
      </If>
      <If when={followUpError() !== null || steerError() !== null}>
        <Text testID="followup-error" class="text-caption text-destructive">{steerError() ?? followUpError() ?? ""}</Text>
      </If>
    </View>
  );
}

const exportBusy = signal(false);

async function exportMarkdownFile(taskId: string): Promise<void> {
  if (exportBusy()) return;
  exportBusy.set(true);
  try {
    const saved = await postTaskExport(taskId);
    showToast({ kind: "success", title: `已导出 ${saved.filename}` });
    await revealPath(saved.path).catch(() => undefined);
  } catch (error) {
    showToast({ kind: "error", title: error instanceof Error ? `导出失败：${error.message}` : "导出失败" });
  } finally {
    exportBusy.set(false);
  }
}

function ResultSection(props: { task: () => Task; copied: () => boolean; onCopy: () => void }) {
  const task = () => props.task();
  const criteria = () => task().acceptanceCriteria ?? [];
  const verification = () => task().verification;
  const issues = () => task().verification?.issues ?? [];
  const bot = () => botById(task().botId);
  const enter = springRise({ distance: 10 });
  const share = async () => {
    const text = `# ${task().title}\n\n${task().resultText ?? ""}\n\n—— 来自 SuperBot`;
    await Clipboard.writeText(text).then(
      () => showToast({ kind: "success", title: "分享文本已复制，可直接粘贴到微信、邮件或文档。" }),
      () => showToast({ kind: "error", title: "复制分享文本失败，请重试。" }),
    );
  };
  return (
    <View
      testID="result-section"
      class="gap-3 rounded-2xl border border-border/60 bg-background/50 px-5 py-4"
      style={enter.style}
    >
      <View class="flex-row items-center gap-1.5">
        <Text class="min-w-0 flex-1 text-small font-semibold tracking-wide text-foreground">结果</Text>
        <Button
          testID="task-praise-btn"
          icon="thumbs-up"
          iconClass={taskRatingMap()[task().id] === "up" ? "tint-signal-ink" : "tint-muted-foreground"}
          label={taskRatingMap()[task().id] === "up" ? "已赞" : "干得不错"}
          variant="ghost"
          size="xs"
          disabled={taskRatingBusy() !== null}
          onPress={() => void rateTaskDelivery(task().id, "up")}
        />
        <Button
          testID="task-criticize-btn"
          icon="thumbs-down"
          iconClass={taskRatingMap()[task().id] === "down" ? "tint-signal-ink" : "tint-muted-foreground"}
          label={taskRatingMap()[task().id] === "down" ? "已记" : "要改进"}
          variant="ghost"
          size="xs"
          disabled={taskRatingBusy() !== null}
          onPress={() => void rateTaskDelivery(task().id, "down")}
        />
        <Button
          testID="export-task-markdown"
          label={exportBusy() ? "导出中…" : "导出 .md"}
          variant="ghost"
          size="xs"
          disabled={exportBusy()}
          onPress={() => void exportMarkdownFile(task().id)}
        />
        <Button testID="share-task-text" label="分享文本" variant="ghost" size="xs" onPress={() => void share()} />
        <Button
          testID="copy-result"
          label={props.copied() ? "已复制" : "复制"}
          variant="ghost"
          size="xs"
          onPress={props.onCopy}
        />
      </View>
      <If when={canExecutePlan(task()) && !isViewer()}>
        <View testID="execute-plan-banner" class="flex-row flex-wrap items-center gap-2.5 rounded-xl border border-border bg-muted/20 px-3 py-2.5">
          <Button
            testID="execute-plan-button"
            label={sending() ? "派活中…" : "按此计划执行"}
            size="sm"
            disabled={sending()}
            onPress={() => void executePlan(task().id)}
          />
          <Text class="min-w-0 flex-1 text-caption leading-relaxed text-muted-foreground">
            切为修改模式（edit），沿用当前目录与上下文继续落地
          </Text>
        </View>
      </If>
      <If when={task().verification || criteria().length > 0}>
        <View testID="task-verification-card" class="gap-2 rounded-xl border border-border bg-muted/20 px-3 py-2.5">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-small font-semibold text-foreground">交付验收</Text>
            <Text
              testID="task-verification-status"
              class={`text-caption font-medium ${verification()?.status === "passed" ? "text-signal-ink" : verification()?.status === "issues_found" ? "text-approval" : "text-muted-foreground"}`}
            >
              {verification()?.status === "passed"
                ? verification()?.revised
                  ? "✅ 已复核并自动修订"
                  : "✅ 自检通过"
                : verification()?.status === "issues_found"
                  ? "⚠️ 有疑点待你确认"
                  : "待交付自检"}
            </Text>
            <If when={task().deliveryLevel}>
              <Text testID="task-delivery-level" class="text-caption text-faint">
                {task().deliveryLevel === "L0" ? "· L0 静默归档" : task().deliveryLevel === "L2" ? "· L2 主动提醒" : "· L1 看板更新"}
              </Text>
            </If>
          </View>
          <If when={criteria().length > 0}>
            <View class="gap-1">
              {criteria().map((c) => (
                <Text class="text-caption leading-snug text-muted-foreground">
                  {`${verification()?.status === "passed" ? "✓" : "·"} ${c}`}
                </Text>
              ))}
            </View>
          </If>
          <If when={issues().length > 0}>
            <View class="gap-1">
              {issues().map((issue) => (
                <Text testID="task-verification-issue" class="text-caption leading-snug text-approval">
                  {`⚠️ ${issue}`}
                </Text>
              ))}
            </View>
          </If>
          <If when={Boolean(verification()?.notes)}>
            <Text class="text-caption leading-snug text-faint">{verification()!.notes!}</Text>
          </If>
        </View>
      </If>
      <MarkdownBody testID="result-markdown" text={task().resultText} quote highlight={query()} taskCheckKey={task().id} />
      <AgentActionCards task={task} markdown={task().resultText} />
      <View class="flex-row items-center gap-2 pt-1">
        <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">
          {`由 ${bot()?.name ?? "助手"} 生成 · ${formatClock(task().finishedAt ?? task().createdAt)}`}
        </Text>
        <Text class="shrink-0 text-caption tabular-nums text-faint">{`${formatTokens(task().tokens)} tokens`}</Text>
      </View>
    </View>
  );
}

const changesByTask = signal<Record<string, TaskChangesDto>>({});
const diffTextByKey = signal<Record<string, string>>({});
const diffOpenFile = signal<string | null>(null);
const diffLoadingFile = signal<string | null>(null);

const fetchedChangeKeys = new Set<string>();
let changesLastTaskId = "";

/** 判断是否为 unified diff 的 hunk 正文（区别于「超出容量」「未跟踪文本」等纯文本提示）。 */
export function isUnifiedDiffText(text: string): boolean {
  return /(^|\n)@@\s/.test(text) || text.startsWith("diff --git ");
}

function DiffFileBody(props: { text: string; fileIndex: number }) {
  // 原生 DiffView：词级改动高亮、语法着色、未变行折叠展开、行号与选行；非 patch 提示退回纯文本
  if (isUnifiedDiffText(props.text)) {
    return (
      <DiffView
        testID={`diff-view-${props.fileIndex}`}
        patch={props.text}
        layout="unified"
        fontSize={11.5}
        lineHeight={17}
        softWrap
        class="max-h-[260px] w-full"
      />
    );
  }
  return (
    <Scroll class="max-h-[260px]">
      <Text class="px-3 py-2 text-caption leading-5 text-muted-foreground" style={{ fontFamily: MONO }}>
        {props.text}
      </Text>
    </Scroll>
  );
}

function ChangesCard(props: { task: () => Task }) {
  const task = () => props.task();
  const snapshot = () => changesByTask()[task().id];
  const visible = () => {
    const s = snapshot();
    return s !== undefined && s.available && s.files.length > 0;
  };
  effect(() => {
    const t = task();
    const id = t.id;
    if (id !== changesLastTaskId) {
      changesLastTaskId = id;
      diffOpenFile.set(null);
    }
    const key = `${id}:${t.state}:${t.finishedAt ?? ""}`;
    if (fetchedChangeKeys.has(key)) return;
    fetchedChangeKeys.add(key);
    void fetchTaskChanges(id)
      .then((res) => {
        if (res && res.available && res.files && res.files.length > 0) {
          changesByTask.update((m) => ({ ...m, [id]: res }));
        }
      })
      .catch(() => {});
  });

  const toggleFile = (path: string) => {
    const id = task().id;
    if (diffOpenFile() === path) {
      diffOpenFile.set(null);
      return;
    }
    diffOpenFile.set(path);
    const key = `${id}:${path}`;
    if (diffTextByKey()[key] !== undefined) return;
    diffLoadingFile.set(path);
    void fetchTaskDiff(id, path)
      .then((r) => diffTextByKey.update((m) => ({ ...m, [key]: r.diff || "（没有可显示的文本 diff）" })))
      .catch(() => diffTextByKey.update((m) => ({ ...m, [key]: "（diff 快照不存在或已被清理）" })))
      .finally(() => {
        if (diffLoadingFile() === path) diffLoadingFile.set(null);
      });
  };

  const reveal = (file: string) => {
    const s = snapshot();
    const cwd = s?.cwd ?? "";
    const abs = file.startsWith("/") || !cwd ? file : `${cwd.replace(/\/+$/, "")}/${file}`;
    void revealPath(abs).catch(() => {
      void Clipboard.writeText(abs)
        .then(() => showToast({ kind: "info", title: "已复制文件路径", description: `未授予 Finder 权限，已复制绝对路径：${abs}` }))
        .catch(() => showToast({ kind: "info", title: "文件路径", description: abs }));
    });
  };

  return (
    <If when={visible()}>
      <View testID="changes-card" class="gap-3 rounded-2xl border border-border/70 bg-secondary/20 p-4">
        <View class="flex-row items-baseline gap-2">
          <Text class="text-body font-semibold text-foreground">工作区改动</Text>
          <Text class="text-caption tabular-nums text-faint">{`${snapshot()?.files.length ?? 0} 个文件`}</Text>
          <View class="flex-1" />
          <Text class="text-caption text-muted-foreground">git 实测</Text>
        </View>
        <Text class="text-caption leading-snug text-faint">
          {`相对 HEAD 统计，可能包含本次任务之前的未提交改动${snapshot()?.cwd ? ` · ${snapshot()?.cwd}` : ""}`}
        </Text>
        <View class="gap-1">
          <Each of={snapshot()?.files ?? []} key={(f) => f.path}>
            {(f, i) => {
              const open = () => diffOpenFile() === f().path;
              const statusText = () => (f().status === "added" ? "新增" : f().status === "deleted" ? "删除" : "修改");
              return (
                <Collapsible
                  open={open()}
                  reveal
                  class="w-full"
                  content={
                    <View class="pt-1.5">
                      <View class="overflow-hidden rounded-xl border border-border/60 bg-background/80">
                        <If when={diffLoadingFile() === f().path}>
                          <Text class="p-3 text-caption text-muted-foreground">读取 diff…</Text>
                        </If>
                        <If when={diffTextByKey()[`${task().id}:${f().path}`] !== undefined}>
                          <DiffFileBody text={diffTextByKey()[`${task().id}:${f().path}`] ?? ""} fileIndex={i()} />
                        </If>
                      </View>
                    </View>
                  }
                >
                  <View class="flex-row items-center gap-1">
                    <BaseButton
                      testID={`diff-file-${i()}`}
                      onPress={() => toggleFile(f().path)}
                      class={`h-9 min-w-0 flex-1 flex-row items-center gap-2 rounded-lg px-2.5 text-left transition-colors ${
                        open() ? "bg-secondary" : "hover:bg-secondary/70"
                      }`}
                    >
                      <Text class="w-7 shrink-0 text-caption font-medium text-signal-ink">{statusText()}</Text>
                      <Text class="min-w-0 flex-1 truncate text-small text-foreground" style={{ fontFamily: MONO, numberOfLines: 1 }}>
                        {f().path}
                      </Text>
                      <Text class="shrink-0 text-caption tabular-nums text-muted-foreground" style={{ fontFamily: MONO }}>
                        {`+${f().added} -${f().removed}`}
                      </Text>
                    </BaseButton>
                    <BaseButton
                      testID={`diff-reveal-${i()}`}
                      accessibilityLabel="在 Finder 中显示"
                      onPress={() => reveal(f().path)}
                      class="flex-row h-9 shrink-0 items-center justify-center rounded-lg px-2 hover:bg-secondary"
                    >
                      <Text class="text-caption text-muted-foreground">Finder</Text>
                    </BaseButton>
                  </View>
                </Collapsible>
              );
            }}
          </Each>
        </View>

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
                    class="mt-3 text-[24px] font-semibold leading-[1.32] tracking-[-0.02em] text-foreground"
                    style={{ numberOfLines: 3 }}
                  >
                    {task().title}
                  </Text>

                  <View class="mt-3.5 flex-row flex-wrap items-center gap-x-4 gap-y-1">
                    <Text class="text-caption tabular-nums text-muted-foreground" style={{ fontFamily: MONO }}>
                      {`${elapsed(task())} 用时`}
                    </Text>
                    <Text class="text-caption tabular-nums text-faint">
                      {`· 进度 ${task().steps.length > 0 ? `${percent()}%` : "—"}`}
                    </Text>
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
