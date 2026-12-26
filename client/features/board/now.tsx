import { Scroll, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Composer } from "../dispatch/composer";
import { QuickTrustRow } from "./quick-trust";
import { BotAvatar } from "../../ui/avatar";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { MONO } from "../../ui/foundation/type.ts";
import { CSS_SPRING, springRise } from "../../ui/foundation/motion.ts";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere.ts";
import {
  approve,
  botById,
  taskMood,
  connection,
  draft,
  elapsed,
  reject,
  openTaskInWorkspace,
  summaryOf,
  taskCode,
  setFilter,
  tasks,
  type Task,
} from "../state/store";

/**
 * 此刻（v32「清风」）：团队指挥台 —— 正在推进的事摊成白瓷卡，
 * 需要拍板的事就地展开奶油杏审批区；空的时候给三张起手式卡；底部常驻柔雾输入条。
 */

function activeTasks(): Task[] {
  const order: Record<Task["state"], number> = { needs_approval: 0, running: 1, queued: 2, failed: 3, done: 4 };
  return tasks()
    .filter((t) => t.state === "needs_approval" || t.state === "running" || t.state === "queued")
    .sort((a, b) => order[a.state] - order[b.state] || b.createdAt - a.createdAt);
}

function recentDone(): Task[] {
  return tasks()
    .filter((t) => t.state === "done" || t.state === "failed")
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 8);
}

function todaySummary(): { done: number; quiet: number } {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  const start = d.getTime();
  const list = tasks().filter((t) => t.state === "done" && (t.finishedAt ?? t.createdAt) >= start);
  return { done: list.length, quiet: list.filter((t) => t.quiet === true || t.deliveryLevel === "L0").length };
}

const STATE_TEXT: Record<Task["state"], string> = {
  queued: "排队中",
  running: "正在执行",
  needs_approval: "等你拍板",
  done: "已完成",
  failed: "失败",
};

const STATE_COLOR: Record<Task["state"], string> = {
  queued: "text-muted-foreground",
  running: "text-signal-ink",
  needs_approval: "text-approval font-medium",
  done: "text-muted-foreground",
  failed: "text-failed font-medium",
};

function InlineApproval(props: { task: () => Task }) {
  const task = () => props.task();
  const first = () => task().pending[0];
  return (
    <If when={task().state === "needs_approval" && first() !== undefined}>
      <View
        testID={`now-approval-${task().id}`}
        class="mt-3 gap-2.5 rounded-2xl border border-approval/25 bg-approval/[0.07] p-4"
      >
        <View class="flex-row items-center gap-2">
          <Icon name="breeze-alert" class="size-4 tint-approval" />
          <Text class="text-small font-semibold text-approval">需要你批准</Text>
          <View class="flex-1" />
          <Text class="text-caption text-faint" style={{ fontFamily: MONO }}>{taskCode(task().id)}</Text>
        </View>
        <Text class="text-body font-medium leading-5 text-foreground">{first()?.action ?? ""}</Text>
        <If when={first()?.command !== undefined}>
          <View class="gap-1 rounded-xl border border-border/50 bg-card/90 px-3 py-2">
            <Text class="text-caption text-faint">命令原文</Text>
            <Text class="text-small leading-5 text-foreground" style={{ fontFamily: MONO }}>
              {first()?.command ?? ""}
            </Text>
          </View>
        </If>
        <If when={first()?.command === undefined && first()?.rawText !== undefined}>
          <View class="gap-1 rounded-xl border border-border/50 bg-card/90 px-3 py-2">
            <Text class="text-caption text-faint">{first()?.rawTextLabel ?? "原始内容"}</Text>
            <Text class="text-small leading-relaxed text-foreground" style={{ fontFamily: MONO }}>
              {first()?.rawText ?? ""}
            </Text>
          </View>
        </If>
        <If when={first()?.command === undefined && first()?.rawText === undefined && first()?.detail !== undefined && (first()?.detail ?? "").length > 0}>
          <Text class="text-small leading-relaxed text-muted-foreground">{first()?.detail ?? ""}</Text>
        </If>
        <If when={first()?.why !== undefined}>
          <Text class="text-caption leading-relaxed text-muted-foreground">{`模型说明：${first()?.why ?? ""}`}</Text>
        </If>
        <If when={first()?.externalContentSeen === true}>
          <Text testID="now-approval-external-hint" class="text-caption leading-relaxed text-approval">
            本轮读取过外部网页：请核对上方原始命令/内容后再批准。
          </Text>
        </If>
        <QuickTrustRow task={task} testID="now-quick-trust" />
        <View class="flex-row items-center justify-end gap-2 pt-0.5">
          <Button label="拒绝" variant="secondary" size="sm" onPress={() => reject(task().id)} />
          <Button label="批准" variant="primary" size="sm" onPress={() => approve(task().id)} />
        </View>
      </View>
    </If>
  );
}

function ActiveCard(props: { task: () => Task; index: number }) {
  const task = () => props.task();
  const bot = () => botById(task().botId);
  const enter = springRise({ delay: Math.min(props.index, 6) * 36, distance: 12 });
  return (
    <View
      class="rounded-[20px] border border-border/50 bg-card p-4"
      style={{ ...enter.style, boxShadow: SHADOW_CARD }}
    >
      <View class="flex-row items-center gap-3">
        <BotAvatar hue={bot()?.hue ?? 1} mood={taskMood(task())} name={bot()?.name} size="md" />
        <View class="min-w-0 flex-1 gap-1">
          <View
            testID={`now-task-${task().id}`}
            onPress={() => openTaskInWorkspace(task().id)}
            class="flex-row items-center gap-3"
          >
            <Text class="min-w-0 flex-1 truncate text-subhead font-semibold tracking-[-0.01em] text-foreground" style={{ numberOfLines: 1 }}>
              {task().title}
            </Text>
          </View>
          <View class="flex-row items-center gap-2">
            <Text class={`text-caption font-medium ${STATE_COLOR[task().state]}`}>{STATE_TEXT[task().state]}</Text>
            <Text class="text-caption text-faint">·</Text>
            <Text class="shrink-0 text-caption text-muted-foreground">{bot()?.name ?? "中枢"}</Text>
            <Text class="min-w-0 flex-1 truncate text-caption text-faint">{summaryOf(task())}</Text>
            <Text class="shrink-0 text-caption tabular-nums text-faint">{elapsed(task())}</Text>
          </View>
        </View>
        <Icon name="breeze-chevron-right" class="size-4 tint-faint" />
      </View>
      <InlineApproval task={task} />
    </View>
  );
}

const STARTERS: { text: string }[] = [
  { text: "帮我找一下桌面和下载目录里最近的合同 PDF，列个清单" },
  { text: "把这周的工作区改动整理成一份简洁周报" },
  { text: "把这段话翻译成地道英文，保留专业术语" },
];

function EmptyNow() {
  return (
    <View class="py-6">
      <Text class="text-title font-semibold tracking-[-0.02em] text-foreground">现在很安静。</Text>
      <Text class="mt-1.5 text-body leading-relaxed text-muted-foreground">
        派一句话下去，团队开工后这里会实时展开；需要你拍板的地方会自己浮上来。
      </Text>
      <View class="mt-5 flex-row flex-wrap gap-3">
        <Each of={STARTERS} key={(s) => s.text}>
          {(s, i) => (
            <View style={springRise({ delay: i() * 50, distance: 10 }).style}>
              <BaseButton
                onPress={() => draft.set(s().text)}
                class="min-w-[230px] flex-1 flex-col items-start justify-between gap-4 rounded-2xl border border-border/70 bg-card p-4 text-left transition-all hover:border-border"
                style={{ transitionTimingFunction: CSS_SPRING.hover, boxShadow: SHADOW_CARD }}
              >
                <Text class="text-small font-medium leading-relaxed text-foreground">{s().text}</Text>
                <View class="w-full flex-row items-center justify-between">
                  <Text class="text-caption text-faint">点一下填进输入框</Text>
                  <Text class="text-small text-muted-foreground">↗</Text>
                </View>
              </BaseButton>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

function DoneRow(props: { task: Task }) {
  const t = () => props.task;
  const failed = () => t().state === "failed";
  const botName = () => botById(t().botId)?.name ?? "中枢";
  const tag = () => {
    if (failed()) return "失败";
    if (t().quiet || t().deliveryLevel === "L0") return "静默";
    if (t().taskSource === "automation") return "定时";
    return null;
  };
  return (
    <View
      onPress={() => openTaskInWorkspace(t().id)}
      class="flex-row items-center gap-3 rounded-xl px-3 py-2.5 transition-colors duration-150 hover:bg-secondary/50"
    >
      <View class={`size-1.5 shrink-0 rounded-full ${failed() ? "bg-failed" : "bg-done"}`} />
      <Text class="min-w-0 flex-1 truncate text-small text-foreground" style={{ numberOfLines: 1 }}>{t().title}</Text>
      <If when={tag() !== null}>
        <View class="shrink-0 rounded-md bg-secondary px-1.5 py-0.5">
          <Text class={`text-caption ${failed() ? "text-failed" : "text-muted-foreground"}`}>{tag() ?? ""}</Text>
        </View>
      </If>
      <Text class="shrink-0 text-caption text-faint">{botName()}</Text>
      <Text class="w-8 shrink-0 text-end text-caption tabular-nums text-faint">{elapsed(t())}</Text>
    </View>
  );
}

function ComposerBar() {
  return (
    <View class="shrink-0 px-8 pb-2 pt-1">
      <View
        class="mx-auto w-full max-w-[860px] rounded-[22px] border border-border/50 bg-card"
        style={{ boxShadow: SHADOW_CARD }}
      >
        <Composer />
      </View>
    </View>
  );
}

export function NowView() {
  const active = () => activeTasks();
  const done = () => recentDone();
  const online = () => connection() === "online";
  return (
    <View class="min-h-0 flex-1 flex-col bg-transparent">
      <Scroll class="min-h-0 flex-1">
        <View class="mx-auto w-full max-w-[920px] px-8 pb-6 pt-4">
          <View class="flex-row items-end justify-between pb-3">
            <View class="gap-0.5">
              <Text class="text-[30px] font-semibold leading-9 tracking-[-0.03em] text-foreground">此刻</Text>
              <Text class="text-caption text-faint">正在推进与等你拍板的事 · 历史检索去「任务」</Text>
            </View>
            <View class="flex-row items-center gap-1.5 pb-1">
              <View class={`size-1.5 rounded-full ${online() ? "bg-done" : "bg-failed"}`} />
              <Text class="text-small text-muted-foreground">
                {online() ? (active().length > 0 ? `${active().length} 件事在推进` : "团队待命") : "未连接"}
              </Text>
            </View>
          </View>

          <If when={active().length === 0}>
            <EmptyNow />
          </If>
          <If when={active().length > 0}>
            <View class="mt-3 gap-3">
              <Each of={active()} key={(t) => t.id}>
                {(t, i) => <ActiveCard task={t} index={i()} />}
              </Each>
            </View>
          </If>

          <If when={done().length > 0}>
            <View class="mt-8 border-t border-border/70 pt-4">
              <View class="flex-row items-center gap-2 px-3 pb-1.5">
                <View class="min-w-0 flex-1 flex-col gap-0.5">
                  <Text class="text-small font-semibold text-muted-foreground">最近结果</Text>
                  <Text class="text-caption text-faint">
                    {`今日已完成 ${todaySummary().done} 件 · 其中静默产出 ${todaySummary().quiet} 件`}
                  </Text>
                </View>
                <BaseButton
                  testID="now-view-done-tasks"
                  onPress={() => {
                    setFilter("done");
                  }}
                  class="justify-center h-7 flex-row items-center rounded-md px-2 transition-colors hover:bg-secondary"
                >
                  <Text class="text-caption text-signal-ink">只看已完成</Text>
                </BaseButton>
                <BaseButton
                  testID="now-open-all-tasks"
                  onPress={() => setFilter("all")}
                  class="justify-center h-7 flex-row items-center rounded-md px-2 transition-colors hover:bg-secondary"
                >
                  <Text class="text-caption text-signal-ink">全部任务与筛选 →</Text>
                </BaseButton>
              </View>
              <Each of={done()} key={(t) => t.id}>
                {(t) => <DoneRow task={t()} />}
              </Each>
            </View>
          </If>
        </View>
      </Scroll>

      <ComposerBar />
    </View>
  );
}
