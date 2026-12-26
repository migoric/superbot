import { Clipboard, Text, View, effect, signal } from "nsh";
import { Input } from "nsh/base";
import { Button } from "../../ui/button";
import type { TaskInsightsDto } from "../core/api";
import { fetchTaskInsights, harvestTasksApi, postTaskEvent, postTaskFork } from "../core/api";
import { isCollabOwner, isViewer, type Task } from "../state/store";
import { openTaskInWorkspace } from "../state/navigation-store";
import { FIELD } from "../settings/shared";

function hmOf(ms: number): string {
  return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
}

export function TaskAgentOpsPanel(props: { task: () => Task }) {
  const insights = signal<TaskInsightsDto | null>(null);
  const mainTurns = signal(0);
  const eventText = signal("");
  const eventBusy = signal(false);
  const eventMsg = signal<string | null>(null);
  const eventError = signal<string | null>(null);

  const forkOpen = signal(false);
  const atTurnText = signal("");
  const forkInstruction = signal("");
  const forkBusy = signal(false);
  const forkError = signal<string | null>(null);
  const harvestBusy = signal(false);
  const harvestMsg = signal<string | null>(null);

  let lastKey = "";
  effect(() => {
    const id = props.task().id;
    const st = props.task().state;
    const key = `${id}:${st}`;
    if (key === lastKey) return;
    lastKey = key;
    insights.set(null);
    forkOpen.set(false);
    eventMsg.set(null);
    void fetchTaskInsights(id)
      .then((r) => {
        insights.set(r.insights);
        mainTurns.set(r.mainTurns);
      })
      .catch(() => undefined);
  });

  const sendEvent = (wakeup: boolean) => {
    if (eventBusy()) return;
    const text = eventText().trim();
    if (!text) { eventError.set("请先输入要投递的消息内容"); return; }
    eventBusy.set(true);
    eventError.set(null);
    eventMsg.set(null);
    void postTaskEvent(props.task().id, { payload: text, type: wakeup ? "user.wakeup" : "user.note" })
      .then((r) => {
        eventText.set("");
        eventMsg.set(r.deduplicated ? "这条消息已经投递过了（幂等去重）" : wakeup ? "已投递 ✓ 任务会带着这条消息醒来继续执行" : "已投递 ✓ 会在任务继续推进时注入这条消息");
      })
      .catch((e) => eventError.set(e instanceof Error ? e.message : String(e)))
      .finally(() => eventBusy.set(false));
  };

  const submitFork = () => {
    if (forkBusy()) return;
    const inst = forkInstruction().trim();
    if (!inst) { forkError.set("请填写分叉后的新指令"); return; }
    const n = atTurnText().trim() ? Number(atTurnText().trim()) : mainTurns();
    if (!Number.isInteger(n) || n < 1 || n > mainTurns()) {
      forkError.set(`轮次需填 1 到 ${mainTurns()} 之间的整数`);
      return;
    }
    forkBusy.set(true);
    forkError.set(null);
    void postTaskFork(props.task().id, { atTurn: n - 1, instruction: inst })
      .then((r) => {
        forkBusy.set(false);
        openTaskInWorkspace(r.taskId);
      })
      .catch((e) => {
        forkBusy.set(false);
        forkError.set(e instanceof Error ? e.message : String(e));
      });
  };

  const copyHarvest = () => {
    if (harvestBusy()) return;
    harvestBusy.set(true);
    harvestMsg.set(null);
    void harvestTasksApi({ taskIds: [props.task().id] })
      .then((r) => Clipboard.writeText(r.combinedSource))
      .then(() => harvestMsg.set("已复制该任务的回归用例骨架（请人工核对断言后再放进测试目录）"))
      .catch((e) => harvestMsg.set(e instanceof Error ? e.message : String(e)))
      .finally(() => harvestBusy.set(false));
  };

  const t = props.task;
  const isTimerSleep = () => t().suspendedReason === "timer";
  const isApprovalSleep = () => t().state === "needs_approval";
  const isTerminal = () => t().state === "done" || t().state === "failed";

  return (
    <View class="gap-4">
      <If when={isTimerSleep() || isApprovalSleep()}>
        <View
          testID="task-sleep-card"
          class="gap-3 rounded-2xl border border-border/70 bg-secondary/30 p-4"
        >
          <View class="gap-1">
            <Text class="text-small font-semibold text-foreground">
              {isTimerSleep() ? `定时睡眠中${t().wakeAt ? ` · 预计 ${hmOf(t().wakeAt!)} 自动唤醒` : ""}` : "任务挂起等待输入"}
            </Text>
            <Text class="text-caption leading-relaxed text-muted-foreground">
              {isTimerSleep()
                ? "睡眠期间不占并发槽、不消耗模型 token，到点会自动醒来继续；如果你已经拿到外部结果（如 CI 跑完、对方已回复），可以直接发消息提前叫醒它。"
                : "除了点审批按钮，你也可以投递一条外部回调或补充说明，任务下次继续时会一并收到。"}
            </Text>
          </View>
          <View class="flex-row items-center gap-2">
            <Input
              testID="task-event-input"
              value={eventText()}
              onChange={({ value }) => eventText.set(value)}
              placeholder={isTimerSleep() ? "例如：构建已经通过了，请继续检查部署结果" : "例如：补充一下，收件人改成张经理"}
              class={FIELD}
            />
            <Button
              testID="task-event-send"
              label={eventBusy() ? "投递中…" : isTimerSleep() ? "发送并提前叫醒" : "投递事件"}
              size="sm"
              variant="secondary"
              disabled={eventBusy()}
              onPress={() => sendEvent(isTimerSleep())}
            />
          </View>
          <If when={eventMsg()}>
            <Text testID="task-event-msg" class="text-caption text-done">{eventMsg()}</Text>
          </If>
          <If when={eventError()}>
            <Text class="text-caption text-destructive">{eventError()}</Text>
          </If>
        </View>
      </If>

      <If when={isTerminal() && (insights() !== null || mainTurns() > 0)}>
        <View testID="task-insights-card" class="gap-3 rounded-2xl border border-border/60 bg-secondary/15 p-4">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-small font-semibold text-foreground">运行归因与实验</Text>
            <Text class="text-caption text-faint">基于真实调用树计算</Text>
          </View>
          <If when={insights()}>
            <Text class="text-caption leading-relaxed text-muted-foreground">
              {`主循环 ${insights()!.summary.iterations} 轮 · 工具调用 ${insights()!.summary.toolCalls} 次`}
              {insights()!.summary.peakContextTokens != null ? ` · 峰值上下文 ${(insights()!.summary.peakContextTokens! / 1000).toFixed(1)}k tokens` : ""}
              {insights()!.summary.compactions > 0 ? ` · 上下文压缩 ${insights()!.summary.compactions} 次` : ""}
            </Text>
            <If when={insights()!.capabilityCosts.filter((c) => c.costPerCall != null || (c.tokensTotal ?? 0) > 0).length > 0}>
              <View class="gap-1">
                <Each of={insights()!.capabilityCosts.filter((c) => c.costPerCall != null || (c.tokensTotal ?? 0) > 0).slice(0, 3)} key={(c) => c.capability}>
                  {(c) => {
                    const item = c();
                    const detail = item.costPerCall != null
                      ? ` · 单次约 $${item.costPerCall.toFixed(4)}`
                      : item.tokensTotal != null
                        ? ` · 共 ${Math.round(item.tokensTotal / 1000)}k tokens`
                        : "";
                    return (
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-caption text-foreground">{item.capability.replace(/^(subagent|skill|tool):/, "")}</Text>
                        <Text class="text-caption text-muted-foreground">{`${item.calls} 次${detail}`}</Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>
          </If>

          <If when={!isViewer() && mainTurns() > 0}>
            <View class="flex-row items-center justify-between gap-2 border-t border-border/40 pt-2.5">
              <Text class="text-caption text-muted-foreground">某一步方向跑偏了？保留前面的工具成果，从中间换指令重跑</Text>
              <Button
                testID="task-fork-toggle"
                label={forkOpen() ? "收起" : "从中间轮分叉重跑"}
                variant="ghost"
                size="sm"
                onPress={() => { forkOpen.set(!forkOpen()); if (!atTurnText()) atTurnText.set(String(mainTurns())); }}
              />
            </View>
            <If when={forkOpen()}>
              <View class="gap-2.5">
                <View class="flex-row items-center gap-3">
                  <Text class="shrink-0 text-caption text-muted-foreground">{`从第几轮前开始（1–${mainTurns()}）`}</Text>
                  <Input testID="task-fork-turn-input" value={atTurnText()} onChange={({ value }) => atTurnText.set(value)} placeholder={String(mainTurns())} class={`${FIELD} w-24`} />
                </View>
                <Input
                  testID="task-fork-instruction-input"
                  multiline
                  value={forkInstruction()}
                  onChange={({ value }) => forkInstruction.set(value)}
                  placeholder="填写分叉后的新指令（例如：不用刚才那个库，改用原生 fetch 实现）"
                  class={`${FIELD} h-20 py-2`}
                />
                <View class="flex-row items-center justify-end gap-2">
                  <Button testID="task-fork-submit" label={forkBusy() ? "正在分叉…" : "分叉并打开新任务"} variant="secondary" size="sm" disabled={forkBusy()} onPress={submitFork} />
                </View>
                <If when={forkError()}>
                  <Text testID="task-fork-error" class="text-caption text-destructive">{forkError()}</Text>
                </If>
              </View>
            </If>
          </If>

          <If when={isCollabOwner() && t().state === "failed"}>
            <View class="flex-row items-center justify-between gap-2">
              <If when={harvestMsg()}>
                <Text testID="task-harvest-msg" class="min-w-0 flex-1 text-caption text-muted-foreground">{harvestMsg()}</Text>
              </If>
              <Button testID="task-harvest-btn" label={harvestBusy() ? "生成中…" : "复制回归测试骨架"} variant="ghost" size="sm" disabled={harvestBusy()} onPress={copyHarvest} />
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
