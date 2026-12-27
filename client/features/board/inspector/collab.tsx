/** 详情页协作卡：负责人认领/指派与实名备注 */

import { Button } from "../../../ui/controls/button";
import { MentionRichEditor } from "../../dispatch/composer/mention-editor";
import { assignTaskTo, bots, claimTaskByMe, collabState, formatClock, isViewer, submitTaskNote, taskCollabBusy, taskCollabError, taskDetails, type Task } from "../../state/store";
import { effect, signal, Text, View } from "nsh";

export function CollabSection(props: { task: () => Task }) {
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
