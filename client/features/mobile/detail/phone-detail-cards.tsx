import { effect, signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Icon, ToggleIcon } from "../../../ui/icon";
import { Button } from "../../../ui/controls/button";
import { fetchTaskQueue, type TaskChangesDto } from "../../core/api/client";
import { rateTaskDelivery, taskRatingBusy, taskRatingFeedback, taskRatingMap, steerActiveTask } from "../../state/governance/rsi";
import {
  approvalBlockReason,
  approve,
  assignTaskTo,
  canApproveTask,
  claimTaskByMe,
  collabState,
  continueTask,
  followUpError,
  followUpSending,
  isCollabOwner,
  isTaskActive,
  isViewer,
  loadTaskDetail,
  reject,
  rejectWithReason,
  submitTaskNote,
  taskCollabBusy,
  taskCollabError,
  taskDetails, type Task,
} from "../../state/store";
import { QuickTrustRow } from "../../board/quick-trust";
import { SHADOW_CARD_SOFT } from "../../../ui/foundation/atmosphere";

export function DetailApprovalCard(props: { task: () => Task }) {
  const task = () => props.task();
  const reasonOpen = signal(false);
  const reasonText = signal("");
  let lastId = "";
  effect(() => {
    const id = task().id;
    if (id === lastId) return;
    lastId = id;
    reasonText.set("");
    reasonOpen.set(false);
  });
  return (
    <View class="gap-3 rounded-lg border border-approval/35 bg-approval/[0.06] p-3.5">
      <View class="flex-row items-center gap-2">
        <View class="size-2 rounded-full bg-approval animate-pulse" />
        <Text class="text-small font-bold text-approval">{canApproveTask(task()) ? "需要你批准" : "等待有权限的成员批准"}</Text>
        <View class="flex-1" />
        <Text class="text-caption text-faint">批准后继续</Text>
      </View>

      <Each of={task().pending} key={(a) => a.id}>
        {(approval) => (
          <View class="gap-2">
            <Text class="text-body font-semibold text-foreground">{approval().action}</Text>
            <If when={(approval().command ?? "") !== ""} else={
              <If when={approval().rawText !== undefined} else={
                <If when={(approval().detail ?? "").length > 0}>
                  <Text class="text-small leading-relaxed text-muted-foreground">{approval().detail}</Text>
                </If>
              }>
                <View class="rounded-md border border-border/60 bg-card px-3 py-2.5">
                  <Text testID="approval-raw-text" class="font-mono text-xs leading-relaxed text-foreground">{approval().rawText ?? ""}</Text>
                </View>
              </If>
            }>
              <View class="gap-1.5 rounded-md border border-border/60 bg-card px-3 py-2.5">
                <Text testID="approval-raw-command" class="font-mono text-xs leading-5 text-foreground">
                  <Text class="text-primary">{"$ "}</Text>{approval().command ?? ""}
                </Text>
                <If when={(approval().cwd ?? "") !== ""}>
                  <Text class="font-mono text-caption text-faint">{approval().cwd}</Text>
                </If>
              </View>
            </If>
            <If when={approval().why !== undefined}>
              <Text class="text-caption text-muted-foreground">{`模型判断：${approval().why ?? ""}`}</Text>
            </If>
            <If when={approval().externalContentSeen === true}>
              <View testID="approval-external-risk-hint" class="rounded-lg border border-approval/25 bg-approval/10 px-2.5 py-1.5">
                <Text class="text-caption leading-snug text-approval">安全提示：本轮曾读取外部网页，请核对命令后再放行</Text>
              </View>
            </If>
          </View>
        )}
      </Each>

      <If when={canApproveTask(task())} else={<Text class="text-xs text-muted-foreground">{approvalBlockReason(task())}</Text>}>
        <View class="flex-row items-center gap-2.5 pt-1">
          <BaseButton onPress={() => reject(task().id)} class="h-11 w-20 flex-row items-center justify-center rounded-md bg-secondary">
            <Text class="text-small font-semibold text-foreground">拒绝</Text>
          </BaseButton>
          <BaseButton onPress={() => approve(task().id)} class="h-11 flex-1 flex-row items-center justify-center gap-1.5 rounded-md bg-primary">
            <Icon name="check" class="size-4 tint-primary-foreground" />
            <Text class="text-body font-semibold text-primary-foreground">批准</Text>
          </BaseButton>
        </View>
        <If when={isCollabOwner()}>
          <QuickTrustRow task={task} testID="phone-approval-quick-trust" touchFriendly />
        </If>
        <BaseButton
          testID="phone-reject-reason-toggle"
          onPress={() => reasonOpen.set(!reasonOpen())}
          class="h-11 flex-row items-center justify-center rounded-md border border-border/50 bg-card"
        >
          <Text class="text-small font-medium text-muted-foreground">{reasonOpen() ? "收起修改意见" : "附修改意见退回"}</Text>
        </BaseButton>
        <If when={reasonOpen()}>
          <View class="gap-2 rounded-md border border-border/60 bg-card p-2.5">
            <Input
              testID="phone-detail-reason-input"
              value={reasonText()}
              onChange={({ value }) => reasonText.set(value)}
              placeholder="哪里不对、希望怎么改？"
              class="h-10 bg-transparent text-small text-foreground placeholder:text-faint"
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

export function PhoneCollabSection(props: { task: () => Task }) {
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
    <View testID="phone-collab-card" class="gap-2.5 rounded-lg border border-border/60 bg-card p-3.5">
      <View class="flex-row items-center gap-2">
        <Text class="text-small font-semibold text-foreground">协作与跟进</Text>
        <View class="flex-1" />
        <If when={isViewer()}>
          <Text class="text-caption text-faint">只读 · 可评论</Text>
        </If>
      </View>
      <Text class="text-xs text-muted-foreground">
        {`发起人：${summary()?.requesterName ?? (task().source === "automation" ? "定时调度" : "未记录")} · 负责人：${summary()?.assigneeName ?? "未指派"}`}
      </Text>
      <If when={!isViewer()}>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Button
            testID="phone-task-claim-btn"
            size="sm"
            class="h-9 rounded-lg px-2.5"
            variant={assignedToMe() ? "primary" : "secondary"}
            disabled={taskCollabBusy() !== null || assignedToMe()}
            label={assignedToMe() ? "已由我负责" : claimArmed() ? "确认接手" : summary()?.assigneeId ? "接手负责" : "我来跟进"}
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
                size="sm"
                class="h-9 rounded-lg px-2.5"
                variant={summary()?.assigneeId === m().id ? "primary" : "ghost"}
                disabled={taskCollabBusy() !== null}
                onPress={() => void assignTaskTo(task().id, m().id)}
              />
            )}
          </Each>
        </View>
      </If>
      <View testID="phone-task-notes-list" class="gap-1.5">
        <Each of={notes()} key={(n) => n.id}>
          {(n) => (
            <View class="gap-0.5 rounded-md bg-secondary/40 px-3 py-2">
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
          class="h-10 min-w-0 flex-1 rounded-md bg-secondary/60 px-3 text-small text-foreground placeholder:text-faint"
        />
        <BaseButton
          testID="phone-task-note-submit"
          disabled={noteText().trim().length === 0 || taskCollabBusy() !== null}
          onPress={() => void sendNote()}
          class={`h-10 items-center justify-center rounded-md px-4 ${noteText().trim().length > 0 && taskCollabBusy() === null ? "bg-primary" : "bg-secondary"}`}
        >
          <Text class={`text-small font-semibold ${noteText().trim().length > 0 && taskCollabBusy() === null ? "text-primary-foreground" : "text-muted-foreground"}`}>发送</Text>
        </BaseButton>
      </View>
      <If when={taskCollabError() !== null}>
        <Text testID="phone-task-collab-error" class="text-xs text-destructive">{taskCollabError()}</Text>
      </If>
    </View>
  );
}

/** 接着交代：已完结任务续派；进行中任务对齐桌面支持「排队等跑完自动接」与「立即插话带料接管」 */
export function PhoneFollowUp(props: { task: () => Task }) {
  const text = signal("");
  const mode = signal<"queue" | "steer">("queue");
  const busy = signal(false);
  const notice = signal("");
  const error = signal("");
  const queueCount = signal(0);
  let lastId = "";
  effect(() => {
    const id = props.task().id;
    if (id === lastId) return;
    lastId = id;
    text.set("");
    notice.set("");
    error.set("");
    queueCount.set(0);
    followUpError.set(null);
    if (isTaskActive(props.task())) {
      void fetchTaskQueue(id).then((r) => queueCount.set(r.pendingCount)).catch(() => undefined);
    }
  });
  const active = () => props.task().state === "running" || props.task().state === "queued";
  const send = () => {
    const q = text().trim();
    if (!q || followUpSending() || busy()) return;
    const t = props.task();
    if (!active()) {
      void continueTask(t, q);
      return;
    }
    busy.set(true);
    notice.set("");
    error.set("");
    void steerActiveTask(t.id, q, mode(), t.botId && t.botId !== "assistant" ? t.botId : undefined)
      .then((res) => {
        text.set("");
        if (mode() === "steer") {
          notice.set("已中止原执行并重开新任务，已把已抓材料带过去继续干");
        } else {
          notice.set(res.dispatched ? "当前已空闲，已直接派出" : "已排队，这单跑完后自动接着交代");
          void fetchTaskQueue(t.id).then((r) => queueCount.set(r.pendingCount)).catch(() => undefined);
        }
      })
      .catch((e) => error.set(e instanceof Error ? e.message : "插话提交失败"))
      .finally(() => busy.set(false));
  };

  return (
    <View class="gap-1.5 px-3 pb-3 pt-1.5">
      <If when={active() && !isViewer()}>
        <View class="flex-row items-center gap-1.5 px-1">
          <BaseButton
            testID="phone-followup-mode-queue"
            onPress={() => mode.set("queue")}
            class={`h-8 flex-row items-center justify-center rounded-full px-3 ${mode() === "queue" ? "bg-primary/12 border border-primary/30" : "bg-secondary/60"}`}
          >
            <Text class={`text-caption font-medium ${mode() === "queue" ? "text-primary" : "text-muted-foreground"}`}>排队接着说</Text>
          </BaseButton>
          <BaseButton
            testID="phone-followup-mode-steer"
            onPress={() => mode.set("steer")}
            class={`h-8 flex-row items-center justify-center rounded-full px-3 ${mode() === "steer" ? "bg-primary/12 border border-primary/30" : "bg-secondary/60"}`}
          >
            <Text class={`text-caption font-medium ${mode() === "steer" ? "text-primary" : "text-muted-foreground"}`}>中止重开</Text>
          </BaseButton>
          <If when={queueCount() > 0}>
            <Text testID="phone-followup-queue-count" class="text-caption text-muted-foreground">{`${queueCount()} 条排队中`}</Text>
          </If>
        </View>
      </If>
      <If when={notice().length > 0}>
        <Text testID="phone-followup-notice" class="px-1 text-caption text-done">{notice()}</Text>
      </If>
      <If when={error().length > 0 || followUpError() !== null}>
        <Text testID="phone-followup-error" class="px-1 text-caption text-destructive">{error() || followUpError() || ""}</Text>
      </If>
      <View
        class="flex-row items-center gap-2 rounded-sheet border border-border/60 px-2.5 py-1.5"
        style={{ boxShadow: SHADOW_CARD_SOFT }}
      >
        <Input
          testID="followup-input"
          value={text()}
          onChange={({ value }) => text.set(value)}
          onSubmit={send}
          submitBehavior="submit"
          returnKeyType="send"
          placeholder={active() ? (mode() === "steer" ? "中止当前执行，带材料重开新任务…" : "排队交代，跑完自动接…") : "接着交代，或补充下一步…"}
          class="h-10 min-w-0 flex-1 bg-transparent px-1.5 text-small text-foreground placeholder:text-faint"
        />
        <BaseButton
          testID="followup-send"
          disabled={text().trim().length === 0 || followUpSending() || busy()}
          onPress={send}
          class={`h-10 w-16 items-center justify-center rounded-full ${text().trim().length > 0 && !followUpSending() && !busy() ? "bg-primary" : "bg-secondary"}`}
        >
          <Text class={`text-small font-semibold ${text().trim().length > 0 && !followUpSending() && !busy() ? "text-primary-foreground" : "text-muted-foreground"}`}>
            {active() ? (mode() === "steer" ? "插话" : "排队") : "交代"}
          </Text>
        </BaseButton>
      </View>
    </View>
  );
}

/** 交付判据与自检结果卡：只展示真实 acceptanceCriteria / verification，附赞踩回流信号 */
export function PhoneVerificationCard(props: { task: () => Task }) {
  const t = () => props.task();
  const criteria = () => t().acceptanceCriteria ?? [];
  const v = () => t().verification;
  const issues = () => v()?.issues ?? [];
  const noteOpen = signal(false);
  const noteText = signal("");
  const submitNote = async () => {
    const ok = await rateTaskDelivery(t().id, "down", noteText());
    if (ok) {
      noteText.set("");
      noteOpen.set(false);
    }
  };
  return (
    <View testID="phone-verification-card" class="gap-2 rounded-lg border border-border/50 bg-card p-3.5">
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="text-body font-semibold text-foreground">交付核对</Text>
        <Text
          testID="phone-verification-status"
          class={`text-caption font-medium ${v()?.status === "passed" ? "text-done" : v()?.status === "issues_found" ? "text-approval" : "text-muted-foreground"}`}
        >
          {v()?.status === "passed" ? (v()?.revised ? "自检通过 · 已自动修订" : "自检通过") : v()?.status === "issues_found" ? "自检发现疑点，请确认" : "待自检"}
        </Text>
      </View>
      <Each of={criteria()} key="index">
        {(c) => (
          <View class="flex-row items-start gap-1.5">
            <Text class={`text-caption ${v()?.status === "passed" ? "text-done" : "text-faint"}`}>{v()?.status === "passed" ? "✓" : "·"}</Text>
            <Text class="min-w-0 flex-1 text-caption leading-relaxed text-muted-foreground">{c()}</Text>
          </View>
        )}
      </Each>
      <Each of={issues()} key="index">
        {(issue) => (
          <Text testID="phone-verification-issue" class="text-caption leading-relaxed text-approval">{`注意：${issue()}`}</Text>
        )}
      </Each>
      <If when={Boolean(v()?.notes)}>
        <Text class="text-caption text-faint">{v()?.notes ?? ""}</Text>
      </If>
      <View class="flex-row items-center gap-2 border-t border-border/40 pt-2">
        <Text class="flex-1 text-caption text-faint">这次交付满意吗？（用于专员复盘改进）</Text>
        <BaseButton
          testID="phone-task-praise"
          onPress={() => void rateTaskDelivery(t().id, "up")}
          class={`h-9 flex-row items-center gap-1 rounded-full px-3 ${taskRatingMap()[t().id] === "up" ? "bg-primary/15" : "bg-secondary/70"}`}
        >
          <ToggleIcon name="thumbs-up" on={() => taskRatingMap()[t().id] === "up"} size="size-3.5" />
          <Text class="text-caption text-foreground">{taskRatingMap()[t().id] === "up" ? "已赞" : "满意"}</Text>
        </BaseButton>
        <BaseButton
          testID="phone-task-criticize"
          onPress={() => {
            if (taskRatingMap()[t().id] === "down") {
              noteOpen.set(!noteOpen());
              return;
            }
            noteOpen.set(true);
            void rateTaskDelivery(t().id, "down");
          }}
          class={`h-9 flex-row items-center gap-1 rounded-full px-3 ${taskRatingMap()[t().id] === "down" ? "bg-approval/15" : "bg-secondary/70"}`}
        >
          <ToggleIcon name="thumbs-down" on={() => taskRatingMap()[t().id] === "down"} size="size-3.5" activeTint="tint-approval" />
          <Text class="text-caption text-foreground">{taskRatingMap()[t().id] === "down" ? "已记 · 补充" : "改进"}</Text>
        </BaseButton>
      </View>
      <If when={noteOpen()}>
        <View class="gap-1.5 rounded-md bg-secondary/40 px-3 py-2">
          <View class="flex-row items-center gap-2">
            <Input
              testID="phone-task-feedback-note"
              value={noteText()}
              onChange={({ value }) => noteText.set(value)}
              placeholder="可选：补一句哪里不对，自动沉淀为避坑记忆…"
              class="h-9 min-w-0 flex-1 bg-transparent text-caption text-foreground"
            />
            <BaseButton testID="phone-task-feedback-submit" disabled={taskRatingBusy() !== null} onPress={() => void submitNote()} class="h-8 items-center justify-center rounded-lg bg-primary px-3">
              <Text class="text-caption font-semibold text-primary-foreground">提交</Text>
            </BaseButton>
          </View>
          <Text testID="phone-task-feedback-hint" class="text-caption leading-snug text-faint">
            改进说明只影响下次偏好与记忆，不改本单结果；要改当前交付请用下方「接着交代」。
          </Text>
        </View>
      </If>
      <If when={taskRatingBusy() !== null}>
        <Text class="text-caption text-faint">正在记录反馈…</Text>
      </If>
      <If when={taskRatingFeedback()?.taskId === t().id && taskRatingBusy() === null}>
        <Text testID="phone-task-rating-feedback" class={`text-caption leading-snug ${taskRatingFeedback()?.ok ? "text-muted-foreground" : "text-destructive"}`}>
          {taskRatingFeedback()?.text ?? ""}
        </Text>
      </If>
    </View>
  );
}

/** 代码改动视图：列出变更文件与增删行数，点选文件查看行级 diff */
export function PhoneChangesPanel(props: {
  data: () => TaskChangesDto | null;
  selectedFile: () => string | null;
  diff: () => string;
  loadingDiff: () => boolean;
  onSelectFile: (file: string) => void;
}) {
  const lines = () => (props.diff() ? props.diff().split("\n").slice(0, 260) : []);
  const lineClass = (line: string): string => {
    if (line.startsWith("+") && !line.startsWith("+++")) return "text-done";
    if (line.startsWith("-") && !line.startsWith("---")) return "text-destructive";
    if (line.startsWith("@@")) return "text-primary";
    return "text-muted-foreground";
  };
  return (
    <View testID="phone-changes-panel" class="gap-3 px-3.5 pt-3 pb-6">
      <If when={(props.data()?.files.length ?? 0) === 0}>
        <View class="rounded-lg border border-border/50 bg-card p-5">
          <Text class="text-center text-small text-muted-foreground">
            {props.data() === null ? "正在读取代码改动…" : "这条任务没有代码文件改动快照"}
          </Text>
        </View>
      </If>
      <View class="gap-1.5 rounded-lg border border-border/50 bg-card p-2.5">
        <Each of={props.data()?.files ?? []} key={(f) => f.path}>
          {(f) => {
            const on = () => props.selectedFile() === f().path;
            return (
              <BaseButton
                testID={`phone-change-file-${encodeURIComponent(f().path)}`}
                onPress={() => props.onSelectFile(f().path)}
                class={`min-h-[48px] w-full flex-row items-center gap-2 rounded-md px-2.5 ${on() ? "bg-primary/10" : "bg-transparent"}`}
              >
                <Text class={`rounded px-1.5 py-0.5 text-caption font-semibold ${f().status === "added" ? "bg-done/15 text-done" : f().status === "deleted" ? "bg-destructive/10 text-destructive" : "bg-secondary text-muted-foreground"}`}>
                  {f().status === "added" ? "新增" : f().status === "deleted" ? "删除" : "修改"}
                </Text>
                <Text class={`min-w-0 flex-1 truncate text-left font-mono text-xs ${on() ? "text-primary font-semibold" : "text-foreground"}`}>{f().path}</Text>
                <Text class="text-caption font-medium text-done">{`+${f().added}`}</Text>
                <Text class="text-caption font-medium text-destructive">{`-${f().removed}`}</Text>
              </BaseButton>
            );
          }}
        </Each>
      </View>
      <If when={props.selectedFile() !== null}>
        <View class="gap-2 rounded-lg border border-border/50 bg-card p-3">
          <Text class="font-mono text-xs font-semibold text-foreground">{props.selectedFile() ?? ""}</Text>
          <If when={props.loadingDiff()} else={
            <If when={props.diff().length > 0} else={<Text class="text-caption text-faint">没有可展示的文本 diff</Text>}>
              <View class="gap-0.5 rounded-md bg-secondary/50 p-2.5">
                <Each of={lines()} key="index">
                  {(line) => (
                    <Text class={`font-mono text-caption leading-4 ${lineClass(line())}`}>{line() || " "}</Text>
                  )}
                </Each>
                <If when={props.diff().split("\n").length > 260}>
                  <Text class="pt-1 text-caption text-faint">diff 较长，仅展示前 260 行；完整文件请在 Mac 上查看</Text>
                </If>
              </View>
            </If>
          }>
            <Text class="text-caption text-muted-foreground">正在加载 diff…</Text>
          </If>
        </View>
      </If>
    </View>
  );
}
