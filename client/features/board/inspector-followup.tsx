/** 详情页「接着交代」：引用追问回填、排队续派与立即插话 */

import { Button } from "../../ui/button";
import { fetchTaskQueue, type SteerQueueItemDto } from "../core/api";
import { cancelQueueItem, steerActiveTask } from "../state/rsi";
import { appendInlineQuote, continueTask, followUpError, followUpSending, isTaskActive, registerFollowupQuoteSink, type Task } from "../state/store";
import { cleanup, effect, signal, Text, View, type InputRef } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";

export function FollowUpBar(props: { task: () => Task }) {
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
          steerNotice.set("已中止原执行并重开新任务 ✓ 已把之前抓到的材料带过去，不用从零重搜");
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
          {active() ? "这单还在跑：可排队等跑完自动接，或中止当前执行、带已抓材料重开新任务" : "带着当前任务的前因与结果继续，不用重说背景"}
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
            <Text class={`text-caption font-medium ${steerMode() === "steer" ? "text-primary-foreground" : "text-muted-foreground"}`}>中止重开（带材料）</Text>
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
