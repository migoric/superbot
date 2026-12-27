/** 详情底部常驻「接着交代」坞：跨分段/会话模式不卸载，引用落点始终在线，草稿按任务独立保留 */

import { Button } from "../../../ui/controls/button";
import { Icon } from "../../../ui/icon";
import { HintTooltip } from "../../../ui/overlays/tooltip";
import { showToast } from "../../../ui/overlays/toast";
import { fetchTaskQueue, type SteerQueueItemDto } from "../../core/api/client";
import { cancelQueueItem, steerActiveTask } from "../../state/governance/rsi";
import {
  appendInlineQuote,
  continueTask,
  followUpError,
  followUpSending,
  isTaskActive,
  openTaskInWorkspace,
  registerFollowupQuoteSink,
  type Task,
} from "../../state/store";
import { cleanup, effect, signal, Text, View, type InputRef, type Signal } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";

const DRAFTS = new Map<string, Signal<string>>();
function draftSignalFor(taskId: string): Signal<string> {
  let s = DRAFTS.get(taskId);
  if (!s) {
    s = signal("");
    if (DRAFTS.size >= 60) {
      const firstKey = DRAFTS.keys().next().value;
      if (firstKey) DRAFTS.delete(firstKey);
    }
    DRAFTS.set(taskId, s);
  }
  return s;
}

export function FollowUpBar(props: { task: () => Task }) {
  const draftSig = () => draftSignalFor(props.task().id);
  const text = () => draftSig()();
  const setText = (v: string) => draftSig().set(v);
  let inputEl: InputRef | undefined;

  // 常驻挂载保证 sink 始终在线；回调内按当前 task 取草稿，切任务也不串框
  effect(() => {
    const off = registerFollowupQuoteSink((quote) => {
      const sig = draftSignalFor(props.task().id);
      sig.set(appendInlineQuote(sig(), quote));
      setTimeout(() => {
        inputEl?.focus();
        inputEl?.reveal();
        inputEl?.setSelection(sig().length, sig().length);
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
      setText("");
      void continueTask(t, q);
      return;
    }
    steerBusy.set(true);
    steerError.set(null);
    steerNotice.set(null);
    void steerActiveTask(t.id, q, steerMode(), t.botId && t.botId !== "assistant" ? t.botId : undefined)
      .then((res) => {
        setText("");
        if (steerMode() === "queue") {
          steerNotice.set(res.dispatched ? "当前链已空闲，已直接派出" : "已排队，这单跑完自动接着交代");
          refreshQueue(t.id);
        } else {
          if (res.taskId && res.taskId !== t.id) {
            showToast({ kind: "info", title: "已带已抓材料重开新任务，已为你切过去", duration: 3600 });
            openTaskInWorkspace(res.taskId);
          } else {
            steerNotice.set("已中止原执行并带已抓材料重开");
          }
          refreshQueue(t.id);
        }
      })
      .catch((e) => steerError.set(e instanceof Error && e.message ? e.message : "插话提交失败，请检查本机服务连接"))
      .finally(() => steerBusy.set(false));
  };
  const active = () => isTaskActive(props.task());
  const approvalWaiting = () => props.task().state === "needs_approval";

  return (
    <View class="shrink-0 border-t border-border/50 bg-card px-5 pb-3 pt-2.5">
      <View class="mx-auto w-full max-w-[760px] gap-2">
        <If when={active()}>
          <View class="flex-row items-center gap-2.5">
            {/* 原生分段：默认跑完接着交代；选「中止重开」给出明确提示 */}
            <View class="flex-row items-center rounded-lg bg-secondary p-0.5">
              <BaseButton
                testID="followup-mode-queue"
                onPress={() => { steerMode.set("queue"); steerError.set(null); }}
                class={`h-6 flex-row items-center justify-center rounded-md px-2.5 transition-colors ${steerMode() === "queue" ? "bg-card" : ""}`}
              >
                <Text class={`text-caption leading-4 ${steerMode() === "queue" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>跑完接着交代</Text>
              </BaseButton>
              <BaseButton
                testID="followup-mode-steer"
                onPress={() => { steerMode.set("steer"); steerError.set(null); }}
                class={`h-6 flex-row items-center justify-center rounded-md px-2.5 transition-colors ${steerMode() === "steer" ? "bg-card" : ""}`}
              >
                <Text class={`text-caption leading-4 ${steerMode() === "steer" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>中止重开</Text>
              </BaseButton>
            </View>
            <If when={steerMode() === "steer"}>
              <Text class="min-w-0 flex-1 truncate text-caption text-approval">会中止当前执行，带已抓材料重开新单</Text>
            </If>
            <View class="flex-1" />
            <If when={queueItems().length > 0}>
              <Text testID="followup-queue-count" class="shrink-0 text-caption text-muted-foreground">{`已排队 ${queueItems().length} 条`}</Text>
            </If>
          </View>
        </If>

        <If when={active() && queueItems().length > 0}>
          <View class="gap-1 rounded-lg bg-secondary/45 px-2.5 py-1.5">
            <Each of={queueItems()} key={(i) => i.id}>
              {(item) => (
                <View class="flex-row items-center gap-2">
                  <Icon name="clock" class="size-3 shrink-0 tint-faint" />
                  <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">{item().text}</Text>
                  <BaseButton
                    testID={`followup-queue-cancel-${item().id}`}
                    accessibilityLabel="取消这条排队交代"
                    tooltip={<HintTooltip text="取消这条排队" placement="top" />}
                    onPress={() => { void cancelQueueItem(props.task().id, item().id).then(() => refreshQueue(props.task().id)); }}
                    class="flex-row size-5 shrink-0 items-center justify-center rounded-md hover:bg-secondary"
                  >
                    <Icon name="breeze-x" class="size-3 tint-muted-foreground" />
                  </BaseButton>
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={approvalWaiting()}>
          <Text testID="followup-approval-guide" class="text-caption text-faint">拍板前也可先写补充：选「跑完接着交代」会在批准后接着跑，或直接在上方附意见退回。</Text>
        </If>

        <View class="flex-row items-center gap-2 rounded-[12px] border border-border/80 bg-card px-3 py-1 focus-within:border-primary/45">
          <Icon name="breeze-spark" class="size-3.5 shrink-0 tint-primary" />
          <Input
            ref={(r) => {
              inputEl = r;
            }}
            testID="followup-input"
            value={text()}
            onChange={({ value }) => {
              setText(value);
              if (followUpError() !== null) followUpError.set(null);
              if (steerError() !== null) steerError.set(null);
            }}
            onSubmit={send}
            submitBehavior="submit"
            returnKeyType="send"
            placeholder={active()
              ? (steerMode() === "queue" ? "补充一句，当前这单跑完自动接着干…" : "说哪里要改/换方向，带已抓材料重开…")
              : "追问一句接着改，或划选正文引用段落…"}
            class="h-9 min-w-0 flex-1 bg-transparent px-0 text-small text-foreground placeholder:text-faint"
          />
          <Button
            testID="followup-send"
            label={followUpSending() || steerBusy() ? "派出中…" : active() ? (steerMode() === "queue" ? "加入队列" : "中止重开") : "接着交代"}
            size="sm"
            disabled={followUpSending() || steerBusy() || text().trim().length === 0}
            onPress={send}
            class="h-7 rounded-lg px-3 text-caption"
          />
        </View>

        <If when={steerNotice() !== null}>
          <Text testID="followup-steer-notice" class="text-caption leading-snug text-primary">{steerNotice() ?? ""}</Text>
        </If>
        <If when={followUpError() !== null || steerError() !== null}>
          <Text testID="followup-error" class="text-caption text-destructive">{steerError() ?? followUpError() ?? ""}</Text>
        </If>
      </View>
    </View>
  );
}
