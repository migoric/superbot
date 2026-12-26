import { Clipboard, colorScheme, effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Input, MenuButton } from "nsh/base";
import { BotAvatar } from "../../ui/avatar";
import { StatusBadge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { MONO } from "../../ui/foundation/type";
import { ProgressLine } from "../../ui/progress";
import { surfaceAtmosphere } from "../../ui/foundation/atmosphere";
import { glassStyle } from "../../ui/foundation/native";
import { MarkdownBody } from "../board/markdown-body";
import { TaskSession } from "../board/session";
import { RoundtablePanel } from "../board/deliberation";
import { postTaskExport } from "../core/api";
import { taskCode } from "../core/task-model";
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
  elapsed,
  followUpError,
  followUpSending,
  formatTokens,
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
import { PhoneSteps } from "./phone-list";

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
        <Text class="text-caption text-faint">批准后继续挂起步骤</Text>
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
              <Text class="text-caption text-muted-foreground">{`模型说明（仅供参考）：${approval().why ?? ""}`}</Text>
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
        <View class="flex-row items-center gap-2">
          <Button label="拒绝" variant="secondary" size="sm" class="w-20 rounded-xl" onPress={() => reject(task().id)} />
          <View class="flex-1">
            <Button label="批准" size="sm" icon="check" class="h-9 w-full rounded-xl" onPress={() => approve(task().id)} />
          </View>
        </View>
        <BaseButton
          testID="phone-reject-reason-toggle"
          onPress={() => reasonOpen.set(!reasonOpen())}
          class="flex-row h-7 items-center justify-center rounded-lg"
        >
          <Text class="text-xs text-muted-foreground">{reasonOpen() ? "收起修改意见" : "附修改意见退回 · 查看详情上下文"}</Text>
        </BaseButton>
        <If when={reasonOpen()}>
          <View class="gap-2 rounded-xl border border-border/60 bg-card p-2.5">
            <Input
              testID="phone-detail-reason-input"
              value={reasonText()}
              onChange={({ value }) => reasonText.set(value)}
              placeholder="哪里不对、希望怎么改？模型续跑会读到这句意见"
              class="h-8 bg-transparent text-xs text-foreground placeholder:text-faint"
            />
            <View class="flex-row justify-end">
              <Button
                label="按意见退回"
                size="xs"
                variant="secondary"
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
            size="xs"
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
                size="xs"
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
          class="h-9 min-w-0 flex-1 bg-transparent px-1.5 text-small text-foreground placeholder:text-faint"
        />
        <Button testID="followup-send" label="交代" size="sm" class="h-9 w-16 rounded-full" disabled={text().trim().length === 0 || followUpSending()} onPress={send} />
      </View>
    </View>
  );
}

export function PhoneDetail(props: { task: () => Task; embedded?: boolean }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const percent = () => progressOf(task());

  return (
    <View class="flex-1 bg-background" style={{ backgroundImage: surfaceAtmosphere() }}>
      {/* 顶栏：返回（双栏内嵌时隐藏）+ 详情/会话切换 + 更多 */}
      <View class="h-11 flex-row items-center gap-2 border-b border-border/50 px-3">
        <If when={!props.embedded}>
          <View
            testID="phone-back"
            onPress={() => detailOpen.set(false)}
            class="h-9 flex-row items-center gap-0.5 rounded-xl pe-2.5 active:bg-secondary/60"
          >
            <Icon name="chevron-left" class="size-5 tint-foreground" />
            <Text class="text-small font-medium text-foreground">返回</Text>
          </View>
        </If>
        <View class="flex-1 flex-row items-center justify-center gap-1.5">
          <BaseButton
            testID="detail-mode-doc"
            onPress={() => detailMode.set("doc")}
            class={`flex-row h-7 items-center justify-center rounded-lg px-3 ${detailMode() === "doc" ? "bg-primary/15" : "bg-transparent"}`}
          >
            <Text class={`text-xs font-semibold ${detailMode() === "doc" ? "text-primary" : "text-muted-foreground"}`}>详情</Text>
          </BaseButton>
          <BaseButton
            testID="detail-mode-session"
            onPress={() => detailMode.set("session")}
            class={`flex-row h-7 items-center justify-center rounded-lg px-3 ${detailMode() === "session" ? "bg-primary/15" : "bg-transparent"}`}
          >
            <Text class={`text-xs font-semibold ${detailMode() === "session" ? "text-primary" : "text-muted-foreground"}`}>会话</Text>
          </BaseButton>
        </View>
        <MenuButton
          testID="phone-task-more"
          accessibilityLabel="更多任务操作"
          items={[
            ...(task().state === "failed" && !isViewer() ? [{ id: "redispatch", label: "再派一次" }] : []),
            { id: "export", label: "导出 Markdown" },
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
          class="flex-row h-8 w-8 items-center justify-center rounded-lg"
        >
          <Icon name="breeze-more" class="size-5 tint-foreground" />
        </MenuButton>
        <StatusBadge state={task().state} pulse={task().state === "running"} />
      </View>

      <Scroll testID="phone-detail-scroll" class="min-h-0 flex-1" fadingEdgeLength={14}>
        <If when={detailMode() === "session"} else={
          <View class={props.embedded ? "gap-3 px-3.5 pt-3 pb-6" : "gap-3.5 p-4 pb-6"}>
            {/* 归属与标题：内嵌双栏/半折用紧凑头部，把首屏留给审批与结果 */}
            <If when={props.embedded} else={
              <>
                <View class="flex-row items-center gap-2.5">
                  <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} size="lg" />
                  <View class="flex-1">
                    <Text class="text-small font-semibold text-foreground">
                      {bot()?.name ?? "专员"} <Text class="text-xs font-normal text-muted-foreground">{bot()?.role ?? ""}</Text>
                    </Text>
                    <Text class="mt-0.5 text-xs text-faint">{metaStatus(task())}</Text>
                  </View>
                  <Text class="font-mono text-xs text-faint">{taskCode(task().id)}</Text>
                </View>
                <Text class="text-title font-bold leading-snug tracking-tight text-foreground">{task().title}</Text>
                <View class="flex-row flex-wrap items-center gap-2">
                  <View class="rounded-lg border border-border/50 bg-secondary/40 px-2 py-1">
                    <Text class="text-caption text-muted-foreground">{elapsed(task())}</Text>
                  </View>
                  <View class="rounded-lg border border-border/50 bg-secondary/40 px-2 py-1">
                    <Text class="text-caption text-muted-foreground">{`${formatTokens(task().tokens)} tokens`}</Text>
                  </View>
                  <View class="rounded-lg border border-border/50 bg-secondary/40 px-2 py-1">
                    <Text class="text-caption text-muted-foreground">{`进度 ${percent()}%`}</Text>
                  </View>
                </View>
              </>
            }>
              <View class="gap-1.5">
                <View class="flex-row items-center gap-2">
                  <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} botId={bot()?.id} size="sm" />
                  <Text class="text-caption font-semibold text-foreground">
                    {bot()?.name ?? "专员"} <Text class="font-normal text-muted-foreground">{metaStatus(task())}</Text>
                  </Text>
                  <View class="flex-1" />
                  <Text class="font-mono text-[10px] text-faint">{taskCode(task().id)}</Text>
                </View>
                <Text class="line-clamp-2 text-body font-bold leading-snug text-foreground">{task().title}</Text>
                <Text class="text-[11px] text-faint">
                  {`${elapsed(task())} · ${formatTokens(task().tokens)} tok · 进度 ${percent()}%`}
                </Text>
              </View>
            </If>
            <ProgressLine percent={percent} live={() => task().state === "running" || task().state === "queued"} />

            <If when={task().state === "needs_approval"}>
              <DetailApprovalCard task={task} />
            </If>

            <If when={task().deliberation !== undefined}>
              <RoundtablePanel task={task} />
            </If>

            <If when={task().deliberation === undefined && task().steps.length > 0}>
              <View class="rounded-[20px] border border-border/60 bg-card p-3.5">
                <PhoneSteps task={task} />
              </View>
            </If>

            <If when={task().resultText !== null && task().resultText !== "" && task().deliberation === undefined}>
              <View class="gap-2.5 rounded-[20px] border border-border/60 bg-card p-3.5">
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs font-semibold text-muted-foreground">结果交付</Text>
                  <Button
                    testID="phone-export-markdown"
                    label="导出 .md"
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
