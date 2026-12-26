import { Scroll, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { HiveBotDto } from "../core/api";
import { BotAvatar } from "../../ui/avatar";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { CSS_SPRING, slideIn, springRise } from "../../ui/foundation/motion.ts";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere.ts";
import {
  botById,
  elapsed,
  formatTokens,
  hiveBotList,
  hiveFocus,
  focusHiveBot,
  hiveSummary,
  openBotForm,
  openQuick,
  openTaskFromHive,
  removeBotRule,
  tasks,
  type BotMood,
  type Task,
} from "../state/store";

/**
 * 专员团队（v32「清风」）：从生硬的表格名册改为莫兰迪角色卡画廊。
 * 左：圆角角色卡（定制角色图标 + 名字/角色 + 职责 + 状态与经手数），右侧默认是此刻的动态；
 * 点任意一张卡，右栏用弹簧滑入这位专员的档案（本事、工具、权限、设置、长期规矩）。
 */

const AGENT_LABEL: Record<string, string> = {
  agentia: "Agentia",
  "claude-code": "Claude Code",
  local: "本机工具",
  default: "跟随空间",
};
const EFFORT_LABEL: Record<string, string> = { low: "低", medium: "中", high: "高", xhigh: "极高" };

const STATUS_DOT: Record<HiveBotDto["status"], string> = {
  working: "bg-signal animate-pulse",
  waiting: "bg-approval animate-pulse",
  idle: "bg-faint/40",
};

const STATUS_LABEL: Record<HiveBotDto["status"], string> = {
  working: "在忙",
  waiting: "等你批准",
  idle: "空闲",
};

const STATUS_TEXT: Record<HiveBotDto["status"], string> = {
  working: "text-signal-ink font-medium",
  waiting: "text-approval font-medium",
  idle: "text-faint",
};

function moodOf(b: HiveBotDto): BotMood {
  if (b.status === "working") return "working";
  if (b.status === "waiting") return "waiting";
  return "idle";
}

function BotCard(props: { bot: () => HiveBotDto; index: number }) {
  const bot = () => props.bot();
  const selected = () => hiveFocus() === bot().id;
  const isRouter = () => bot().kind === "router";
  const statusLabel = () =>
    isRouter()
      ? bot().status === "idle" ? "待命" : bot().status === "working" ? "调度中" : "待拍板"
      : STATUS_LABEL[bot().status];
  const enter = springRise({ delay: Math.min(props.index, 8) * 28, distance: 12, scale: 0.97 });

  return (
    <View style={enter.style}>
      <BaseButton
        testID={`hive-cell-${bot().id}`}
        accessibilityLabel={`${bot().name} ${bot().role}`}
        onPress={() => focusHiveBot(selected() ? null : bot().id)}
        class={`items-center w-[218px] flex-col items-stretch gap-2.5 rounded-[18px] border p-4 text-left transition-all ${
          selected()
            ? "border-foreground/20 bg-card"
            : "border-border/70 bg-card hover:border-border"
        }`}
        style={{
          transitionTimingFunction: CSS_SPRING.hover,
          boxShadow: selected()
            ? "0 8px 22px -8px rgba(22, 28, 25, 0.14)"
            : SHADOW_CARD,
        }}
      >
        <View class="flex-row items-start justify-between">
          <BotAvatar hue={bot().hue} mood={moodOf(bot())} name={bot().name} botId={bot().id} size="lg" />
          <View class="flex-row items-center gap-1 pt-1">
            <View class={`size-1.5 rounded-full ${bot().status === "idle" ? "bg-faint/50" : STATUS_DOT[bot().status]}`} />
            <Text class={`text-caption ${bot().status === "idle" ? "text-faint" : STATUS_TEXT[bot().status]}`}>{statusLabel()}</Text>
          </View>
        </View>

        <View class="gap-0.5">
          <View class="flex-row items-baseline gap-1.5">
            <Text class="text-body font-semibold leading-5 text-foreground">{bot().name}</Text>
            <Text class="min-w-0 truncate text-caption leading-4 text-muted-foreground" style={{ numberOfLines: 1 }}>
              {bot().role}
            </Text>
          </View>
          <Text class="h-[34px] text-small leading-[17px] text-muted-foreground" style={{ numberOfLines: 2 }}>
            {bot().brief || bot().role}
          </Text>
        </View>

        <View class="flex-row items-center justify-between border-t border-border/60 pt-2">
          <Text class="text-caption text-faint">独立上下文</Text>
          <Text class={`text-caption tabular-nums ${bot().stats.failed > 0 ? "text-muted-foreground" : "text-faint"}`}>
            {bot().stats.total > 0 ? `完成 ${bot().stats.done}/${bot().stats.total}` : "还没接过活"}
          </Text>
        </View>
      </BaseButton>
    </View>
  );
}

function HiveHeader() {
  const s = () => hiveSummary();
  return (
    <View class="shrink-0 px-6 pb-4 pt-4">
      <View class="flex-row items-center gap-4">
        <View class="min-w-0 flex-1 gap-1">
          <Text class="text-caption text-faint">TEAM · 团队协作</Text>
          <View class="flex-row items-baseline gap-3">
            <Text class="text-[26px] font-semibold leading-8 tracking-[-0.025em] text-foreground">专员名册</Text>
            <Text class="text-small text-muted-foreground">
              {`${s().working + s().waiting} 位在忙 · ${s().idle} 位空闲`}
            </Text>
          </View>
        </View>

        <BaseButton
          testID="hive-new-bot"
          onPress={() => openBotForm()}
          class="justify-center h-8 flex-row items-center gap-1 rounded-lg border border-border bg-card px-3 transition-colors hover:bg-secondary/60"
          style={{ transitionTimingFunction: CSS_SPRING.press }}
        >
          <Icon name="breeze-plus" class="size-3.5 tint-muted-foreground" />
          <Text class="text-small font-medium text-foreground">新建专员</Text>
        </BaseButton>

        <BaseButton
          testID="quick-open-hive"
          onPress={() => openQuick()}
          class="justify-center h-8 flex-row items-center rounded-lg bg-primary px-3.5 transition-transform"
          style={{ transitionTimingFunction: CSS_SPRING.press }}
        >
          <Text class="text-small font-medium text-primary-foreground">快捷派活</Text>
        </BaseButton>
      </View>
    </View>
  );
}

function TaskLine(props: { task: () => Task; showBot?: boolean }) {
  const t = () => props.task();
  const bot = () => botById(t().botId);
  const waiting = () => t().state === "needs_approval";
  return (
    <BaseButton
      testID={`hive-task-${t().id}`}
      onPress={() => openTaskFromHive(t().id)}
      class="w-full flex-row items-center gap-2.5 rounded-xl border border-border/50 bg-background/50 px-3 py-2 transition-colors duration-150 hover:bg-secondary/60 active:bg-selected"
    >
      <If when={props.showBot !== false}>
        <BotAvatar hue={bot()?.hue ?? 1} mood={waiting() ? "waiting" : "idle"} name={bot()?.name} botId={bot()?.id} size="sm" />
      </If>
      <View class="min-w-0 flex-1 gap-1">
        <Text class="truncate text-small font-medium leading-[1.45] text-foreground" style={{ numberOfLines: 1 }}>
          {t().title}
        </Text>
        <View class="flex-row items-center gap-1.5">
          <View class={`size-1.5 rounded-full ${waiting() ? "bg-approval" : t().state === "failed" ? "bg-failed" : t().state === "done" ? "bg-done" : "bg-signal"}`} />
          <Text class={`text-caption ${waiting() ? "text-approval font-medium" : "text-faint"}`}>
            {waiting() ? "等你批准" : t().state === "failed" ? "失败" : t().state === "done" ? "已完成" : "进行中"}
          </Text>
          <Text class="text-caption text-faint">·</Text>
          <Text class="truncate text-caption tabular-nums text-faint">{`${bot()?.name ?? "中枢"} · ${elapsed(t())}`}</Text>
        </View>
      </View>
    </BaseButton>
  );
}

function BotProfile(props: { bot: () => HiveBotDto }) {
  const bot = () => props.bot();
  const recent = () => tasks().filter((t) => t.botId === bot().id).slice(0, 4);
  const trustText = () => {
    if (bot().trust === "approval") return "动手前要你批准（写操作先挂起）";
    if (bot().trust === "router") return "只调度不亲自动手，不直接改任何东西";
    return "在独立上下文直接产出成品，不改本机";
  };
  const enter = slideIn({ distance: 20 });
  return (
    <View testID="hive-detail" class="gap-4 pb-4" style={enter.style}>
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-small font-semibold text-muted-foreground">专员档案</Text>
        <If when={bot().kind !== "router"}>
          <BaseButton
            testID="bot-edit"
            onPress={() => {
              const b = botById(bot().id);
              if (b) openBotForm(b);
            }}
            class="justify-center shrink-0 h-7 flex-row items-center rounded-full bg-secondary/70 px-3 transition-colors duration-150 hover:bg-secondary"
          >
            <Text class="text-small text-foreground">编辑设置</Text>
          </BaseButton>
        </If>
        <BaseButton
          testID="hive-detail-close"
          accessibilityLabel="关闭专员详情"
          onPress={() => focusHiveBot(null)}
          class="flex-row size-7 items-center justify-center rounded-full bg-secondary/60 transition-colors duration-150 hover:bg-secondary"
        >
          <Icon name="breeze-x" class="size-3.5 tint-muted-foreground" />
        </BaseButton>
      </View>

      <View class="flex-row items-center gap-3 py-1">
        <BotAvatar hue={bot().hue} mood={moodOf(bot())} name={bot().name} botId={bot().id} size="lg" />
        <View class="min-w-0 flex-1 gap-1">
          <Text class="truncate text-title font-semibold leading-7 tracking-[-0.02em] text-foreground">
            {bot().name}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <Text class="text-small text-muted-foreground">{bot().role}</Text>
            <Text class="text-caption text-faint">·</Text>
            <View class={`size-1.5 rounded-full ${bot().kind === "router" ? "bg-signal" : STATUS_DOT[bot().status]}`} />
            <Text class={`text-small ${STATUS_TEXT[bot().status]}`}>
              {STATUS_LABEL[bot().status]}
            </Text>
          </View>
        </View>
      </View>

      <Text class="text-small leading-[1.75] text-muted-foreground">{bot().brief}</Text>

      <View class="gap-2">
        <Text class="text-small font-semibold text-muted-foreground">会的本事</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={bot().skills.length > 0 ? bot().skills : ["通用文本"]} key={(s) => s}>
            {(skill) => (
              <Text class="rounded-md border border-border/70 bg-card px-2 py-0.5 text-caption font-medium text-foreground">
                {skill()}
              </Text>
            )}
          </Each>
        </View>
      </View>

      <View class="gap-2">
        <Text class="text-small font-semibold text-muted-foreground">带的工具</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={bot().tools} key={(t) => t}>
            {(tool) => (
              <Text
                class="rounded-lg bg-secondary/70 px-2 py-0.5 text-caption text-muted-foreground"
                style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}
              >
                {tool()}
              </Text>
            )}
          </Each>
        </View>
      </View>

      <View class="flex-row items-center gap-2 py-0.5">
        <View class={`size-1.5 shrink-0 rounded-full ${bot().trust === "approval" ? "bg-approval" : "bg-done"}`} />
        <Text class="min-w-0 flex-1 text-small leading-relaxed text-muted-foreground">{trustText()}</Text>
      </View>

      <View class="gap-2 border-t border-border/60 pt-4">
        <Text class="text-small font-semibold text-muted-foreground">助手设置</Text>
        <View class="gap-2.5">
          <View class="flex-row items-center gap-2">
            <Text class="w-[52px] shrink-0 text-caption text-faint">运行</Text>
            <Text class="min-w-0 flex-1 text-small leading-snug text-foreground">
              {bot().kind === "code"
                ? `多引擎编程（Claude / Codex / Kimi / DeepSeek） · 推理${EFFORT_LABEL[bot().effort] ?? bot().effort}`
                : `${AGENT_LABEL[bot().agent] ?? "Agentia"} · 推理${EFFORT_LABEL[bot().effort] ?? bot().effort} · 独立上下文`}
            </Text>
          </View>
          <If when={bot().canCall.length > 0}>
            <View class="gap-1.5">
              <View class="flex-row items-center gap-2">
                <Text class="w-[52px] shrink-0 text-caption text-faint">协作搭档</Text>
                <View class="min-w-0 flex-1 flex-row flex-wrap gap-1">
                  <Each of={bot().canCall} key={(id) => id}>
                    {(id) => (
                      <BaseButton
                        testID={`can-call-${id()}`}
                        onPress={() => focusHiveBot(id())}
                        class="justify-center shrink-0 h-6 flex-row items-center rounded-full bg-card px-2 transition-colors duration-150 hover:bg-accent"
                      >
                        <Text class="text-caption font-medium text-foreground">{botById(id())?.name ?? id()}</Text>
                      </BaseButton>
                    )}
                  </Each>
                </View>
              </View>
              <Text class="text-caption leading-snug text-faint">日常任务由中枢统一调度分派，点名字可查看搭档档案。</Text>
            </View>
          </If>
        </View>
      </View>

      <View class="gap-2">
        <View class="flex-row items-center gap-1.5">
          <Text class="text-small font-semibold text-muted-foreground">长期规矩</Text>
          <Text class="text-caption text-faint">{`${bot().rules.length} 条`}</Text>
        </View>
        <If
          when={bot().rules.length > 0}
          else={
            <Text testID="rules-empty" class="rounded-2xl border border-dashed border-border bg-secondary/25 px-3.5 py-2.5 text-small leading-relaxed text-faint">
              还没有规矩。在派活或快捷派活里说一句「以后……」，就会记成{bot().name}的长期规矩，每次开工都带上。
            </Text>
          }
        >
          <View class="gap-1.5">
            <Each of={bot().rules} key={(r) => r.id}>
              {(rule) => (
                <View
                  testID={`rule-${rule().id}`}
                  class="flex-row items-start gap-2 rounded-xl bg-secondary/40 px-3 py-2"
                >
                  <Text class="min-w-0 flex-1 text-small leading-relaxed text-foreground">{rule().text}</Text>
                  <BaseButton
                    testID={`rule-del-${rule().id}`}
                    accessibilityLabel="删掉这条规矩"
                    onPress={() => void removeBotRule(bot().id, rule().id)}
                    class="flex-row size-5 shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-foreground/10"
                  >
                    <Icon name="breeze-x" class="size-3 tint-faint" />
                  </BaseButton>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>

      <View class="flex-row gap-6 border-y border-border/60 py-3">
        <View class="min-w-0 flex-1 flex-row items-baseline gap-1.5">
          <Text class="text-caption text-faint">经手</Text>
          <Text class="text-small font-semibold tabular-nums text-foreground">{bot().stats.total}</Text>
        </View>
        <View class="min-w-0 flex-1 flex-row items-baseline gap-1.5">
          <Text class="text-caption text-faint">完成</Text>
          <Text class="text-small font-semibold tabular-nums text-foreground">{bot().stats.done}</Text>
        </View>
        <View class="min-w-0 flex-1 flex-row items-baseline gap-1.5">
          <Text class="text-caption text-faint">tokens</Text>
          <Text class="text-small font-semibold tabular-nums text-foreground">{formatTokens(bot().stats.tokens)}</Text>
        </View>
      </View>

      <Button
        testID="hive-dispatch"
        label={bot().kind === "router" ? "快捷派活，让中枢分" : `派活给 ${bot().name}`}
        size="md"
        class="rounded-xl"
        onPress={() => openQuick(bot().kind === "router" ? null : bot().id)}
      />

      <View class="gap-1.5">
        <Text class="pb-0.5 text-small font-semibold text-muted-foreground">最近经手</Text>
        <If
          when={recent().length > 0}
          else={<Text class="px-1 py-1 text-small text-faint">{`${bot().name} 还没接过活`}</Text>}
        >
          <Each of={recent()} key={(t) => t.id}>
            {(t) => <TaskLine task={t} showBot={false} />}
          </Each>
        </If>
      </View>
    </View>
  );
}

function HiveAside() {
  const active = () => {
    const rank: Record<string, number> = { needs_approval: 0, running: 1, queued: 1 };
    return tasks()
      .filter((t) => t.state === "needs_approval" || t.state === "running" || t.state === "queued")
      .sort((a, b) => (rank[a.state] ?? 2) - (rank[b.state] ?? 2) || b.createdAt - a.createdAt);
  };
  const done = () => tasks().filter((t) => t.state === "done").slice(0, 3);
  const list = () => hiveBotList();
  const focusBot = (): HiveBotDto =>
    list().find((b) => b.id === hiveFocus()) ?? (list()[0] as HiveBotDto);

  return (
    <View class="w-[328px] shrink-0 border-s border-border/70 bg-card">
      <Scroll class="min-h-0 flex-1" fadingEdgeLength={14}>
        <View class="px-5 pb-10 pt-4">
          <If when={hiveFocus() !== null} else={
            <View testID="hive-live" class="gap-5">
              <View class="gap-1">
                <Text class="text-title font-semibold tracking-[-0.02em] text-foreground">此刻的动态</Text>
              </View>

              <View class="gap-2">
                <Text class="text-small font-semibold text-muted-foreground">在飞与待批</Text>
                <If
                  when={active().length > 0}
                  else={<Text class="text-small leading-relaxed text-faint">眼下没有正在跑的活。点左侧任意一位专员，可以直接派活给它。</Text>}
                >
                  <View class="gap-1.5">
                    <Each of={active()} key={(t) => t.id}>
                      {(t) => <TaskLine task={t} />}
                    </Each>
                  </View>
                </If>
              </View>

              <If when={done().length > 0}>
                <View class="gap-2">
                  <Text class="text-small font-semibold text-muted-foreground">最近完成</Text>
                  <View class="gap-1.5">
                    <Each of={done()} key={(t) => t.id}>
                      {(t) => <TaskLine task={t} />}
                    </Each>
                  </View>
                </View>
              </If>
            </View>
          }>
            <BotProfile bot={focusBot} />
          </If>
        </View>
      </Scroll>
    </View>
  );
}

export function HiveView() {
  const list = () => hiveBotList();
  return (
    <View class="min-h-0 flex-1 flex-row bg-transparent">
      <View class="min-w-0 flex-1 flex-col">
        <HiveHeader />
        <Scroll class="min-h-0 flex-1" fadingEdgeLength={10}>
          <View class="flex-row flex-wrap gap-3 px-6 pb-10">
            <Each of={list()} key={(b) => b.id}>
              {(b, i) => <BotCard bot={b} index={i()} />}
            </Each>
          </View>
        </Scroll>
      </View>
      <HiveAside />
    </View>
  );
}
