/** 右缘快捷工作台的下方分区与下拉视图（纯展示 + 回调，零窗口 API） */

import { Scroll, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { BotAvatar } from "../../ui/brand/avatar";
import { Button } from "../../ui/controls/button";
import { SHADOW_FLOAT } from "../../ui/foundation/atmosphere";
import { type Task } from "../core/protocol/task-model";
import { botById } from "../state/store";
import { approvalSummary, doneSummaryText, edgeDeciding, edgeFocusTaskId, edgeTarget, runningStepText, taskProgressRatio } from "./edge-state";
import { MiniRing } from "./edge-visuals";

export function ApprovalList(props: {
  items: () => Task[];
  onDecide: (taskId: string, allow: boolean) => void;
  onOpenDetail: (taskId: string) => void;
}) {
  return (
    <If when={props.items().length > 0}>
      <View class="mt-2">
        <Each of={props.items()} key={(t) => t.id}>
          {(task) => {
            const info = () => approvalSummary(task());
            const busy = () => edgeDeciding()[task().id] !== undefined;
            const highlighted = () => edgeFocusTaskId() === task().id;
            return (
              <View
                testID={`edge-approval-${task().id}`}
                class={`mb-2 flex-col rounded-md border bg-card px-3 py-2.5 ${highlighted() ? "border-approval" : "border-border"}`}
              >
                <View class="flex-row items-center gap-2">
                  <View class="size-1.5 shrink-0 rounded-full bg-approval" />
                  <Text class="min-w-0 flex-1 truncate text-small font-semibold text-foreground">{info().title}</Text>
                </View>
                <Text class="mt-0.5 pl-3.5 truncate text-caption text-muted-foreground">{`${botById(task().botId)?.name ?? "专员"} · ${info().sub}`}</Text>
                <View class="mt-2 flex-row items-center gap-2">
                  <Button testID={`edge-reject-${task().id}`} label={busy() && edgeDeciding()[task().id] === false ? "提交中…" : "拒绝"} variant="secondary" size="sm" disabled={busy()} onPress={() => props.onDecide(task().id, false)} />
                  <Button testID={`edge-approve-${task().id}`} label={busy() && edgeDeciding()[task().id] === true ? "批准中…" : "批准"} variant="primary" size="sm" disabled={busy()} onPress={() => props.onDecide(task().id, true)} />
                  <BaseButton testID={`edge-detail-${task().id}`} accessibilityLabel="查看完整详情" onPress={() => props.onOpenDetail(task().id)} class="ml-auto flex-row items-center justify-center rounded-md px-1.5 py-1 hover:bg-secondary">
                    <Text class="text-caption text-muted-foreground">详情</Text>
                  </BaseButton>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

export function RunningList(props: {
  items: () => Task[];
  onOpenDetail: (taskId: string) => void;
  onSteer: (task: Task, mode: "steer" | "queue") => void;
}) {
  return (
    <If when={props.items().length > 0}>
      <View class="mt-2">
        <Each of={props.items()} key={(t) => t.id}>
          {(task) => {
            const ratio = () => taskProgressRatio(task());
            const bot = () => botById(task().botId);
            return (
              <View class="mb-2 flex-col rounded-md border border-border bg-card px-3 py-2">
                <BaseButton
                  testID={`edge-running-${task().id}`}
                  accessibilityLabel={`查看正在运行的任务 ${task().customTitle || task().title}`}
                  onPress={() => props.onOpenDetail(task().id)}
                  class="w-full flex-row items-center gap-2.5 text-left"
                >
                  <BotAvatar botId={task().botId} name={bot()?.name} hue={bot()?.hue ?? 0} mood={task().state === "queued" ? "idle" : "working"} pixelSize={24} />
                  <View class="min-w-0 flex-1 flex-col">
                    <View class="w-full flex-row items-center justify-between gap-2">
                      <Text class="min-w-0 flex-1 truncate text-small font-medium text-foreground">{task().customTitle || task().title}</Text>
                      <View class="shrink-0 flex-row items-center gap-1.5">
                        <If when={task().state === "running"} else={<View class="size-2 rounded-full border border-border" />}><MiniRing /></If>
                        <Text class="text-caption text-muted-foreground">{task().state === "queued" ? "排队中" : "执行中"}</Text>
                      </View>
                    </View>
                    <Text class="mt-0.5 w-full truncate text-caption text-faint">{`${bot()?.name ?? "专员"} · ${runningStepText(task())}`}</Text>
                  </View>
                </BaseButton>
                <If when={ratio() !== null}>
                  <View class="mt-1.5 h-[2px] w-full origin-left overflow-hidden rounded-full bg-secondary">
                    <View class="h-full w-full origin-left rounded-full bg-primary transition-transform duration-500" style={{ scale: [ratio() ?? 0, 1] }} />
                  </View>
                </If>
                <View class="mt-1.5 flex-row items-center justify-end gap-1">
                  <BaseButton testID={`edge-queue-btn-${task().id}`} accessibilityLabel="给这个任务排队补充要求" onPress={() => props.onSteer(task(), "queue")} class="h-6 flex-row items-center rounded-md px-2 hover:bg-secondary">
                    <Text class="text-caption text-muted-foreground">排队交代</Text>
                  </BaseButton>
                  <BaseButton testID={`edge-steer-btn-${task().id}`} accessibilityLabel="立即插话接管这个任务" onPress={() => props.onSteer(task(), "steer")} class="h-6 flex-row items-center rounded-md bg-secondary px-2 hover:bg-accent">
                    <Text class="text-caption font-medium text-foreground">插话接管</Text>
                  </BaseButton>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

export function DoneList(props: {
  items: () => Task[];
  onOpenDetail: (taskId: string) => void;
  onFollowUp: (task: Task) => void;
  onOpenMain: () => void;
}) {
  return (
    <If when={props.items().length > 0}>
      <View class="mt-2.5">
        <View class="mb-1 flex-row items-center justify-between px-0.5">
          <Text class="text-caption font-medium text-muted-foreground">最近完成</Text>
          <BaseButton testID="edge-done-more" onPress={() => props.onOpenMain()} class="h-6 flex-row items-center rounded-md px-1 hover:bg-secondary">
            <Text class="text-caption text-muted-foreground">全部 ›</Text>
          </BaseButton>
        </View>
        <Each of={props.items()} key={(t) => t.id}>
          {(task) => (
            <View testID={`edge-done-${task().id}`} class="flex-row items-center justify-between gap-2 border-t border-border/40 py-2">
              <BaseButton onPress={() => props.onOpenDetail(task().id)} class="min-w-0 flex-1 flex-col items-start">
                <Text class="w-full truncate text-small font-medium text-foreground">{task().customTitle || task().title}</Text>
                <Text class="mt-0.5 w-full truncate text-caption text-faint">{doneSummaryText(task())}</Text>
              </BaseButton>
              <BaseButton testID={`edge-followup-${task().id}`} accessibilityLabel="针对这个结果追问" onPress={() => props.onFollowUp(task())} class="h-6 shrink-0 flex-row items-center rounded-md px-2 hover:bg-secondary">
                <Text class="text-caption text-muted-foreground">追问</Text>
              </BaseButton>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

export function BotTargetMenu(props: {
  open: () => boolean;
  targets: () => Array<{ id: string; name: string; role?: string | null }>;
  onClose: () => void;
}) {
  return (
    <If when={props.open()}>
      <View testID="edge-bot-menu" class="rounded-md border border-border bg-popover p-1.5" style={{ position: "absolute", left: 16, top: 196, width: 264, zIndex: 50, boxShadow: SHADOW_FLOAT }}>
        <Scroll class="max-h-[280px]">
          <BaseButton testID="edge-target-auto" onPress={() => { edgeTarget.set(null); props.onClose(); }} class="w-full flex-row items-center justify-between rounded-md px-3 py-2 hover:bg-secondary">
            <Text class="text-small font-medium text-foreground">自动路由</Text>
            <Text class="text-caption text-muted-foreground">自动分配</Text>
          </BaseButton>
          <Each of={props.targets()} key={(b) => b.id}>
            {(b) => (
              <BaseButton testID={`edge-target-${b().id}`} onPress={() => { edgeTarget.set(b().id); props.onClose(); }} class="w-full flex-row items-center justify-between rounded-md px-3 py-2 hover:bg-secondary">
                <Text class={`text-small ${edgeTarget() === b().id ? "font-semibold" : ""} text-foreground`}>{b().name}</Text>
                <Text class="text-caption text-muted-foreground">{b().role ?? ""}</Text>
              </BaseButton>
            )}
          </Each>
        </Scroll>
      </View>
    </If>
  );
}
