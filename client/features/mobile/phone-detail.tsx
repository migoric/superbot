import { Clipboard, effect, Scroll, signal, Text, View } from "nsh";
import type { ViewStyle } from "nsh";
import { Button as BaseButton, Input, MenuButton } from "nsh/base";
import { BotAvatar } from "../../ui/avatar";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { ProgressLine } from "../../ui/progress";
import { glassStyle } from "../../ui/foundation/native";
import { MarkdownBody } from "../board/markdown-body";
import { TaskSession } from "../board/session";
import { RoundtablePanel } from "../board/deliberation";
import { postTaskExport } from "../core/api";
import {
  approvalBlockReason,
  approve,
  assignTaskTo,
  botById,
  canApproveTask,
  claimTaskByMe,
  cleanErrorText,
  collabState,
  continueTask,
  detailMode,
  detailOpen,
  followUpError,
  followUpSending,
  isViewer,
  loadTaskDetail,
  progressOf,
  redispatch,
  reject,
  rejectWithReason,
  submitTaskNote,
  taskCollabBusy,
  taskCollabError,
  taskDetails,
  taskMood,
  type Task,
} from "../state/store";
import { PhoneSteps, durationLabel } from "./phone-list";

const phoneExportFeedback = signal("");

function DetailApprovalCard(props: { task: () => Task }) {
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
    <View class="gap-3 rounded-[20px] border border-approval/35 bg-approval/[0.06] p-3.5">
      <View class="flex-row items-center gap-2">
        <View class="size-2 rounded-full bg-approval animate-pulse" />
        <Text class="text-small font-bold text-approval">
          {canApproveTask(task()) ? "需要你批准" : "等待有权限的成员批准"}
        </Text>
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
                <View class="rounded-xl border border-border/60 bg-card px-3 py-2.5">
                  <Text testID="approval-raw-text" class="font-mono text-xs leading-relaxed text-foreground">{approval().rawText ?? ""}</Text>
                </View>
              </If>
            }>
              <View class="gap-1.5 rounded-xl border border-border/60 bg-card px-3 py-2.5">
                <Text testID="approval-raw-command" class="font-mono text-xs leading-5 text-foreground">
                  <Text class="text-primary">{"$ "}</Text>{approval().command ?? ""}
                </Text>
                <If when={(approval().cwd ?? "") !== ""}>
                  <Text class="font-mono text-[10px] text-faint">{approval().cwd}</Text>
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
          <BaseButton
            onPress={() => reject(task().id)}
            class="h-11 w-20 flex-row items-center justify-center rounded-xl bg-secondary"
          >
            <Text class="text-small font-semibold text-foreground">拒绝</Text>
          </BaseButton>
          <BaseButton
            onPress={() => approve(task().id)}
            class="h-11 flex-1 flex-row items-center justify-center gap-1.5 rounded-xl bg-primary"
          >
            <Icon name="check" class="size-4 tint-primary-foreground" />
            <Text class="text-body font-semibold text-primary-foreground">批准</Text>
          </BaseButton>
        </View>
        <BaseButton
          testID="phone-reject-reason-toggle"
          onPress={() => reasonOpen.set(!reasonOpen())}
          class="h-11 flex-row items-center justify-center rounded-xl border border-border/50 bg-card"
        >
          <Text class="text-small font-medium text-muted-foreground">{reasonOpen() ? "收起修改意见" : "附修改意见退回"}</Text>
        </BaseButton>
        <If when={reasonOpen()}>
          <View class="gap-2 rounded-xl border border-border/60 bg-card p-2.5">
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
              class={`h-10 flex-row items-center justify-center self-end rounded-xl px-4 ${reasonText().trim().length > 0 ? "bg-primary" : "bg-secondary"}`}
            >
              <Text class={`text-small font-semibold ${reasonText().trim().length > 0 ? "text-primary-foreground" : "text-muted-foreground"}`}>按意见退回</Text>
            </BaseButton>
          </View>
        </If>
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
    <View testID="phone-collab-card" class="gap-2.5 rounded-[20px] border border-border/60 bg-card p-3.5">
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
            label={assignedToMe() ? "已由我负责" : claimArmed() ? `确认接手` : summary()?.assigneeId ? "接手负责" : "我来跟进"}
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
            <View class="gap-0.5 rounded-xl bg-secondary/40 px-3 py-2">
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
          class="h-10 min-w-0 flex-1 rounded-xl bg-secondary/60 px-3 text-small text-foreground placeholder:text-faint"
        />
        <BaseButton
          testID="phone-task-note-submit"
          disabled={noteText().trim().length === 0 || taskCollabBusy() !== null}
          onPress={() => void sendNote()}
          class={`h-10 items-center justify-center rounded-xl px-4 ${noteText().trim().length > 0 && taskCollabBusy() === null ? "bg-primary" : "bg-secondary"}`}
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
    <View class="px-3 pb-3 pt-1.5">
      <If when={followUpError() !== null}>
        <Text class="pb-1 text-caption text-destructive">{followUpError() ?? ""}</Text>
      </If>
      <View
        class="flex-row items-center gap-2 rounded-[24px] border border-border/60 px-2.5 py-1.5"
        style={{ ...glassStyle({ kind: "regular", blur: 22 }), boxShadow: "0 6px 20px -8px rgba(0,0,0,0.2)" }}
      >
        <Input
          testID="followup-input"
          value={text()}
          onChange={({ value }) => text.set(value)}
          onSubmit={send}
          submitBehavior="submit"
          returnKeyType="send"
          placeholder="接着交代，或补充下一步…"
          class="h-10 min-w-0 flex-1 bg-transparent px-1.5 text-small text-foreground placeholder:text-faint"
        />
        <BaseButton
          testID="followup-send"
          disabled={text().trim().length === 0 || followUpSending()}
          onPress={send}
          class={`h-10 w-16 items-center justify-center rounded-full ${text().trim().length > 0 && !followUpSending() ? "bg-primary" : "bg-secondary"}`}
        >
          <Text class={`text-small font-semibold ${text().trim().length > 0 && !followUpSending() ? "text-primary-foreground" : "text-muted-foreground"}`}>交代</Text>
        </BaseButton>
      </View>
    </View>
  );
}

export function PhoneDetail(props: { task: () => Task; embedded?: boolean; topBarStyle?: ViewStyle }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const percent = () => progressOf(task());

  return (
    <View class="flex-1 bg-transparent">
      {/* 顶栏：返回（双栏内嵌时隐藏）+ iOS 分段选择器（详情/会话）+ 44pt 更多菜单 */}
      <View testID="phone-detail-topbar" class={`flex-row items-center justify-between border-b border-border/40 ${props.topBarStyle?.position === "absolute" ? "border-b-0" : "px-3"}`} style={props.topBarStyle}>
        <If when={!props.embedded} else={<If when={props.topBarStyle?.position !== "absolute"} else={<View />}><View class="w-2" /></If>}>
          <View
            testID="phone-back"
            onPress={() => detailOpen.set(false)}
            class="min-h-[44px] flex-row items-center gap-0.5 rounded-xl pe-2 active:bg-secondary/60"
          >
            <Icon name="chevron-left" class="size-5 tint-primary" />
            <Text class="text-small font-medium text-primary">返回</Text>
          </View>
        </If>
        <View class="flex-row rounded-[10px] bg-secondary/90 p-0.5">
          <BaseButton
            testID="detail-mode-doc"
            onPress={() => detailMode.set("doc")}
            class={`h-8 min-w-[64px] flex-row items-center justify-center rounded-[8px] px-3 ${detailMode() === "doc" ? "bg-card" : "bg-transparent"}`}
            style={detailMode() === "doc" ? { boxShadow: "0 1px 3px rgba(0,0,0,0.1)" } : undefined}
          >
            <Text class={`text-xs ${detailMode() === "doc" ? "font-semibold text-foreground" : "font-medium text-muted-foreground"}`}>详情</Text>
          </BaseButton>
          <BaseButton
            testID="detail-mode-session"
            onPress={() => detailMode.set("session")}
            class={`h-8 min-w-[64px] flex-row items-center justify-center rounded-[8px] px-3 ${detailMode() === "session" ? "bg-card" : "bg-transparent"}`}
            style={detailMode() === "session" ? { boxShadow: "0 1px 3px rgba(0,0,0,0.1)" } : undefined}
          >
            <Text class={`text-xs ${detailMode() === "session" ? "font-semibold text-foreground" : "font-medium text-muted-foreground"}`}>会话</Text>
          </BaseButton>
        </View>
        <MenuButton
          testID="phone-task-more"
          accessibilityLabel="更多任务操作"
          items={[
            ...(task().state === "failed" && !isViewer() ? [{ id: "redispatch", label: "再派一次", icon: "arrow.clockwise" }] : []),
            { id: "export", label: "导出 Markdown", icon: "square.and.arrow.up" },
          ]}
          onSelect={({ id }) => {
            if (id === "redispatch") void redispatch(task().id);
            if (id === "export") {
              void postTaskExport(task().id).then(async (saved) => {
                await Clipboard.writeText(saved.path).catch(() => undefined);
                phoneExportFeedback.set(`已导出 ${saved.filename}，路径已复制。`);
              }).catch(() => undefined);
            }
          }}
          class="size-11 flex-row items-center justify-center rounded-full"
        >
          <Icon name="breeze-more" class="size-5 tint-foreground" />
        </MenuButton>
      </View>

      <Scroll testID="phone-detail-scroll" class="min-h-0 flex-1" fadingEdgeLength={14}>
        <If when={detailMode() === "session"} else={
          <View class={props.embedded ? "gap-3 px-3.5 pt-3 pb-6" : "gap-3.5 p-4 pb-6"}>
            {/* 归属与标题：去掉内部编号 SB-XXXX 与百万 token 胶囊，压成一行轻量人话元信息 */}
            <If when={props.embedded} else={
              <View class="gap-2.5">
                <View class="flex-row items-center gap-3">
                  <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} size="md" />
                  <View class="min-w-0 flex-1">
                    <Text class="text-body font-semibold text-foreground">
                      {bot()?.name ?? "专员"} <Text class="text-caption font-normal text-muted-foreground">{bot()?.role ?? ""}</Text>
                    </Text>
                    <Text class="mt-0.5 text-caption text-muted-foreground">{metaStatus(task())}</Text>
                  </View>
                </View>
                <Text class="text-[22px] font-bold leading-snug tracking-tight text-foreground">{task().title}</Text>
                <Text class="text-caption text-faint">
                  {task().state === "running" || task().state === "queued" ? `已执行 ${durationLabel(task())} · 进度 ${percent()}%` : `用时 ${durationLabel(task())}`}
                </Text>
              </View>
            }>
              <View class="gap-1.5">
                <View class="flex-row items-center gap-2">
                  <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} size="sm" />
                  <Text class="min-w-0 flex-1 truncate text-caption font-semibold text-foreground">
                    {bot()?.name ?? "专员"} <Text class="font-normal text-muted-foreground">{metaStatus(task())}</Text>
                  </Text>
                </View>
                <Text class="line-clamp-2 text-body font-bold leading-snug text-foreground">{task().title}</Text>
                <Text class="text-caption text-faint">{`用时 ${durationLabel(task())}`}</Text>
              </View>
            </If>
            {/* 进度条只在未完结时显示：已交付任务不再挂 100% 满格绿条 */}
            <If when={task().state === "running" || task().state === "queued"}>
              <ProgressLine percent={percent} live={() => task().state === "running"} />
            </If>

            <If when={task().state === "needs_approval"}>
              <DetailApprovalCard task={task} />
            </If>

            <If when={task().deliberation !== undefined}>
              <RoundtablePanel task={task} />
            </If>

            {/* 结果优先：已交付结果排在步骤轨迹上方；步骤卡在手机端默认收起（进行/待批任务内部保持展开） */}
            <If when={task().resultText !== null && task().resultText !== "" && task().deliberation === undefined}>
              <View class="gap-2.5 rounded-[20px] border border-border/50 bg-card p-3.5">
                <View class="flex-row items-center justify-between">
                  <Text class="text-body font-semibold text-foreground">结果交付</Text>
                  <BaseButton
                    testID="phone-export-markdown"
                    onPress={() => {
                      void postTaskExport(task().id)
                        .then(async (saved) => {
                          await Clipboard.writeText(saved.path).catch(() => undefined);
                          phoneExportFeedback.set(`已导出 ${saved.filename}，路径已复制。`);
                        })
                        .catch((error) => phoneExportFeedback.set(error instanceof Error ? error.message : "导出失败"));
                    }}
                    class="h-9 flex-row items-center justify-center gap-1 rounded-full bg-secondary/80 px-3"
                  >
                    <Icon name="download" class="size-3.5 tint-foreground" />
                    <Text class="text-caption font-medium text-foreground">导出</Text>
                  </BaseButton>
                </View>
                <MarkdownBody text={task().resultText} class="w-full text-body text-foreground" />
                <If when={phoneExportFeedback().length > 0}>
                  <Text testID="phone-export-feedback" class="text-caption text-done">{phoneExportFeedback()}</Text>
                </If>
              </View>
            </If>

            <If when={task().deliberation === undefined && task().steps.length > 0}>
              <View class="rounded-[20px] border border-border/50 bg-card px-3.5 py-2">
                <PhoneSteps task={task} />
              </View>
            </If>

            <If when={task().state === "failed"}>
              <View class="gap-2 rounded-[20px] border border-destructive/20 bg-destructive/5 p-3.5">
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
      </Scroll>

      <If when={!isViewer()}>
        <PhoneFollowUp task={task} />
      </If>
    </View>
  );
}

function metaStatus(t: Task): string {
  if (t.state === "needs_approval") return "挂起待批 · 等你在手机上拍板";
  if (t.state === "running") return "专员执行中 · 实时同步";
  if (t.state === "failed") return "执行未完成 · 可重派或交代补充";
  return "已交付 · 可接着交代";
}
