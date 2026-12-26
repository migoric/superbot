/** 手机任务详情页：审批、步骤/圆桌、协作备注、结果导出与续派框 */

import { BotAvatar } from "../../ui/avatar";
import { StatusBadge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { springRise } from "../../ui/foundation/motion";
import { Icon } from "../../ui/icon";
import { ProgressLine } from "../../ui/progress";
import { RoundtablePanel } from "../board/deliberation";
import { MarkdownBody } from "../board/markdown-body";
import { ModeSwitch, TaskSession } from "../board/session";
import { postTaskExport } from "../core/api";
import { approvalBlockReason, approve, assignTaskTo, botById, canApproveTask, claimTaskByMe, cleanErrorText, collabState, continueTask, detailMode, detailOpen, followUpError, followUpSending, isViewer, loadTaskDetail, progressOf, redispatch, reject, submitTaskNote, taskCollabBusy, taskCollabError, taskDetails, taskMood, type Task } from "../state/store";
import { metaLine, PhoneSteps } from "./phone-list";
import { Clipboard, colorScheme, effect, Scroll, signal, Text, View } from "nsh";
import { Input, MenuButton } from "nsh/base";

const phoneExportFeedback = signal("");

export function PhoneDetail(props: { task: () => Task }) {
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
