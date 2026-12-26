import { Scroll, Text, View, createMotion, signal } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import type { HiveBotDto } from "../core/api";
import { BotAvatar } from "../../ui/avatar";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { MONO } from "../../ui/foundation/type";
import { CSS_SPRING, slideIn, springRise } from "../../ui/foundation/motion";
import { HintTooltip } from "../../ui/tooltip";
import {
  botById,
  elapsed,
  focusHiveBot,
  formatTokens,
  hiveBotList,
  hiveFocus,
  openBotForm,
  openMarket,
  openQuick,
  openTaskFromHive,
  removeBotRule,
  tasks,
  type BotMood,
  type Task,
} from "../state/store";

/**
 * 专员团队（v3）：左侧 304px 专员名册（搜索 + 内置/我的分组 + 裸玩偶行 + 底部助手市场），
 * 右侧开放档案头（64px 裸玩偶 + 拍一拍互动 + 真实 stats 与设置分组卡），未选中时展示团队当前动态。
 */

const AGENT_LABEL: Record<string, string> = {
  agentia: "Agentia",
  "claude-code": "Claude Code",
  local: "本机工具",
  default: "跟随空间",
};
const EFFORT_LABEL: Record<string, string> = { low: "低", medium: "中", high: "高", xhigh: "极高" };

function moodOf(b: HiveBotDto): BotMood {
  if (b.status === "working") return "working";
  if (b.status === "waiting") return "waiting";
  return "idle";
}

function RosterRow(props: { bot: () => HiveBotDto }) {
  const b = () => props.bot();
  const selected = () => hiveFocus() === b().id;
  return (
    <View class="px-2 py-0.5">
      <BaseButton
        testID={`hive-cell-${b().id}`}
        accessibilityLabel={`${b().name} ${b().role}`}
        onPress={() => focusHiveBot(selected() ? null : b().id)}
        class={`w-full flex-row items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left transition-colors duration-150 ${
          selected() ? "bg-selected" : "hover:bg-secondary/60"
        }`}
      >
        <BotAvatar hue={b().hue} mood={moodOf(b())} name={b().name} botId={b().id} pixelSize={36} />
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={`truncate text-[13px] leading-[18px] ${selected() ? "font-semibold" : "font-medium"} text-foreground`}>
            {b().name}
          </Text>
          <Text class="truncate text-[11px] leading-4 text-faint" style={{ numberOfLines: 1 }}>{b().role}</Text>
        </View>
        <If when={b().activeCount > 0}>
          <Text class="shrink-0 text-[11px] tabular-nums text-muted-foreground">{b().activeCount}</Text>
        </If>
      </BaseButton>
    </View>
  );
}

function GroupLabel(props: { title: string; count: number }) {
  return (
    <View class="mt-2 flex-row items-center justify-between px-4 pb-1 pt-2">
      <Text class="text-[11px] font-semibold text-muted-foreground">{props.title}</Text>
      <Text class="text-[11px] tabular-nums text-faint">{props.count}</Text>
    </View>
  );
}

function RosterPane() {
  const q = signal("");
  const list = () => {
    const query = q().trim().toLowerCase();
    const all = hiveBotList();
    if (!query) return all;
    return all.filter((b) => `${b.name} ${b.role} ${b.brief}`.toLowerCase().includes(query));
  };
  const builtin = () => list().filter((b) => b.builtin);
  const custom = () => list().filter((b) => !b.builtin);

  return (
    <View class="w-[304px] shrink-0 flex-col border-r border-border/60 bg-card">
      <View class="flex-row items-center gap-2 px-3 pb-1.5 pt-3">
        <View class="h-8 min-w-0 flex-1 flex-row items-center gap-1.5 rounded-[8px] bg-secondary/80 px-2.5">
          <Icon name="breeze-search" class="size-3.5 shrink-0 tint-faint" />
          <Input
            testID="hive-search"
            value={q()}
            onChange={({ value }) => q.set(value)}
            placeholder="搜索专员"
            class="h-8 min-w-0 flex-1 bg-transparent px-0 text-[12px] text-foreground placeholder:text-faint"
          />
        </View>
        <BaseButton
          testID="hive-new-bot"
          accessibilityLabel="新建专员"
          tooltip={<HintTooltip text="新建专员" placement="bottom" />}
          onPress={() => openBotForm()}
          class="size-8 shrink-0 flex-row items-center justify-center rounded-[8px] border border-border/70 bg-card transition-colors hover:bg-secondary"
        >
          <Icon name="breeze-plus" class="size-4 tint-foreground" />
        </BaseButton>
      </View>
      <Text class="px-4 pb-0.5 pt-0.5 text-[10px] text-faint">TEAM · 团队协作</Text>

      <Scroll class="min-h-0 flex-1">
        <View class="pb-4 pt-0.5">
          <GroupLabel title="内置专员" count={builtin().length} />
          <Each of={builtin()} key={(b) => b.id}>
            {(b) => <RosterRow bot={b} />}
          </Each>
          <If when={custom().length > 0}>
            <GroupLabel title="我的专员" count={custom().length} />
            <Each of={custom()} key={(b) => b.id}>
              {(b) => <RosterRow bot={b} />}
            </Each>
          </If>
          <If when={list().length === 0}>
            <Text class="px-4 py-6 text-center text-caption text-faint">没有找到叫这个名字的专员</Text>
          </If>
        </View>
      </Scroll>

      <BaseButton
        onPress={() => openMarket()}
        class="h-12 w-full shrink-0 flex-row items-center gap-2 border-t border-border/50 px-4 text-left transition-colors hover:bg-secondary/50"
      >
        <Icon name="store" class="size-4 tint-muted-foreground" />
        <Text class="flex-1 text-small font-medium text-foreground">助手市场</Text>
        <Text class="text-caption text-primary">发现更多 ›</Text>
      </BaseButton>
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
      class="w-full flex-row items-center gap-2.5 border-t border-border/40 px-3.5 py-2.5 text-left transition-colors first:border-t-0 hover:bg-secondary/45"
    >
      <If when={props.showBot !== false}>
        <BotAvatar hue={bot()?.hue ?? 1} mood={moodOfTask(t())} name={bot()?.name} botId={bot()?.id} pixelSize={26} />
      </If>
      <View class="min-w-0 flex-1">
        <Text class="truncate text-[12.5px] text-foreground" style={{ numberOfLines: 1 }}>{t().title}</Text>
        <Text class="mt-0.5 truncate text-[11px] text-faint">
          {`${bot()?.name ?? "中枢"} · ${waiting() ? "等你批准" : t().state === "failed" ? "失败" : t().state === "done" ? "已完成" : "进行中"}`}
        </Text>
      </View>
      <Text class="shrink-0 text-[11px] tabular-nums text-faint">{elapsed(t())}</Text>
    </BaseButton>
  );
}

function moodOfTask(t: Task): BotMood {
  if (t.state === "needs_approval") return "waiting";
  if (t.state === "running") return "working";
  if (t.state === "failed") return "failed";
  return "idle";
}

function GroupCard(props: { title: string; meta?: string; children?: ReturnType<typeof View> }) {
  return (
    <View class="gap-2">
      <View class="flex-row items-center justify-between px-1">
        <Text class="text-[12px] font-semibold text-muted-foreground">{props.title}</Text>
        <If when={props.meta !== undefined}>
          <Text class="text-caption text-faint">{props.meta ?? ""}</Text>
        </If>
      </View>
      <View class="overflow-hidden rounded-[10px] border border-border/60 bg-card">
        {props.children}
      </View>
    </View>
  );
}

function KRow(props: { label: string; value: string; valueMono?: boolean; first?: boolean }) {
  return (
    <View class={`min-h-10 flex-row items-center justify-between gap-4 px-3.5 py-2 ${props.first ? "" : "border-t border-border/40"}`}>
      <Text class="shrink-0 text-[12.5px] text-muted-foreground">{props.label}</Text>
      <Text
        class={`min-w-0 flex-1 text-right text-[12.5px] text-foreground ${props.valueMono ? "tabular-nums" : ""}`}
        style={props.valueMono ? { fontFamily: MONO } : undefined}
      >
        {props.value}
      </Text>
    </View>
  );
}

const PAT_QUIPS = ["在忙呢，材料马上好", "拍我一下，思路更顺了", "收到，这单我盯着"];

function BotProfile(props: { bot: () => HiveBotDto; panelW: () => number }) {
  const bot = () => props.bot();
  const twoCol = () => props.panelW() >= 920;
  const recent = () => tasks().filter((t) => t.botId === bot().id).slice(0, 5);
  const trustText = () => {
    if (bot().trust === "approval") return "动手前要你批准（写操作先挂起）";
    if (bot().trust === "router") return "只调度不亲自动手，不直接改任何东西";
    return "在独立上下文直接产出成品，不改本机";
  };
  const enter = slideIn({ distance: 16 });
  const pat = createMotion({});
  const quip = signal<string | null>(null);
  let quipTimer: ReturnType<typeof setTimeout> | null = null;
  const patDoll = () => {
    void pat.play({
      spring: { stiffness: 320, damping: 16, mass: 0.7 },
      keyframes: [
        { rotate: 0, scale: 1 },
        { rotate: -9, scale: 1.08 },
        { rotate: 5, scale: 1.02 },
        { rotate: 0, scale: 1 },
      ],
    });
    const idx = Math.floor(Date.now() / 1000) % PAT_QUIPS.length;
    quip.set(PAT_QUIPS[idx]!);
    if (quipTimer) clearTimeout(quipTimer);
    quipTimer = setTimeout(() => quip.set(null), 1800);
  };

  const engineLine = () =>
    bot().kind === "code"
      ? `多引擎编程（Claude / Codex / Kimi / DeepSeek） · 推理${EFFORT_LABEL[bot().effort] ?? bot().effort}`
      : `${AGENT_LABEL[bot().agent] ?? "Agentia"} · 推理${EFFORT_LABEL[bot().effort] ?? bot().effort} · 独立上下文`;

  const settingsCard = (
    <GroupCard title="助手设置">
      <KRow first label="运行" value={engineLine()} />
      <KRow label="经手与完成" value={`经手 ${bot().stats.total} 单 · 完成 ${bot().stats.done} 单`} valueMono />
      <KRow label="累计 tokens" value={formatTokens(bot().stats.tokens)} valueMono />
    </GroupCard>
  );

  const permCard = (
    <GroupCard title="权限与协作">
      <KRow first label="执行权限" value={trustText()} />
      <If when={bot().canCall.length > 0}>
        <View class="flex-row items-start justify-between gap-4 border-t border-border/40 px-3.5 py-2.5">
          <Text class="shrink-0 text-[12.5px] text-muted-foreground">协作搭档</Text>
          <View class="min-w-0 flex-1 flex-row flex-wrap justify-end gap-1.5">
            <Each of={bot().canCall} key={(id) => id}>
              {(id) => (
                <BaseButton
                  testID={`can-call-${id()}`}
                  onPress={() => focusHiveBot(id())}
                  class="flex-row items-center gap-1.5 rounded-md bg-secondary/60 px-2 py-1 transition-transform hover:bg-secondary active:scale-95"
                >
                  <Text class="text-caption font-medium text-foreground">{botById(id())?.name ?? id()}</Text>
                </BaseButton>
              )}
            </Each>
          </View>
        </View>
      </If>
    </GroupCard>
  );

  const skillsCard = (
    <GroupCard title="会的本事与工具">
      <View class="gap-2 px-3.5 py-2.5">
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={bot().skills.length > 0 ? bot().skills : ["通用文本"]} key={(s) => s}>
            {(skill) => (
              <View class="rounded-md bg-secondary/70 px-2 py-0.5">
                <Text class="text-caption font-medium text-foreground">{skill()}</Text>
              </View>
            )}
          </Each>
        </View>
        <If when={bot().tools.length > 0}>
          <View class="flex-row flex-wrap items-center gap-1.5 border-t border-border/40 pt-2">
            <Each of={bot().tools} key={(t) => t}>
              {(tool) => (
                <View class="rounded bg-secondary/55 px-1.5 py-0.5">
                  <Text class="text-[10.5px] leading-3.5 text-muted-foreground" style={{ fontFamily: MONO }}>{tool()}</Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </GroupCard>
  );

  const rulesCard = (
    <View class="gap-2">
      <View class="flex-row items-center justify-between px-1">
        <Text class="text-[12px] font-semibold text-muted-foreground">长期规矩</Text>
        <Text class="text-caption tabular-nums text-faint">{`${bot().rules.length} 条`}</Text>
      </View>
      <View class="overflow-hidden rounded-[10px] border border-border/60 bg-card">
        <If when={bot().rules.length > 0} else={
          <View class="px-3.5 py-3">
            <Text testID="rules-empty" class="text-small leading-relaxed text-faint">
              还没有规矩。派活或快捷派活里说一句「以后……」，就会记成{bot().name}的长期规矩。
            </Text>
          </View>
        }>
          <Each of={bot().rules} key={(r) => r.id}>
            {(rule, i) => (
              <View testID={`rule-${rule().id}`} class={`flex-row items-center gap-2.5 px-3.5 py-2.5 ${i() > 0 ? "border-t border-border/40" : ""}`}>
                <Text class="min-w-0 flex-1 text-small leading-relaxed text-foreground">{rule().text}</Text>
                <BaseButton
                  testID={`rule-del-${rule().id}`}
                  accessibilityLabel="删掉这条规矩"
                  onPress={() => void removeBotRule(bot().id, rule().id)}
                  class="size-6 shrink-0 flex-row items-center justify-center rounded-md hover:bg-secondary"
                >
                  <Icon name="breeze-x" class="size-3 tint-muted-foreground" />
                </BaseButton>
              </View>
            )}
          </Each>
        </If>
      </View>
    </View>
  );

  const recentCard = (
    <GroupCard title="最近经手">
      <If when={recent().length > 0} else={
        <View class="px-3.5 py-3"><Text class="text-caption text-faint">{`${bot().name} 还没接过活`}</Text></View>
      }>
        <Each of={recent()} key={(t) => t.id}>
          {(t) => <TaskLine task={t} showBot={false} />}
        </Each>
      </If>
    </GroupCard>
  );

  return (
    <View testID="hive-detail" class="min-h-full bg-background" style={enter.style}>
      {/* 开放档案头 */}
      <View class="flex-row items-center gap-4 border-b border-border/50 bg-card px-6 py-5">
        <BaseButton onPress={patDoll} class="shrink-0 flex-row items-center justify-center rounded-xl">
          <View style={pat.style}>
            <BotAvatar hue={bot().hue} mood={moodOf(bot())} name={bot().name} botId={bot().id} pixelSize={64} />
          </View>
        </BaseButton>
        <View class="min-w-0 flex-1 gap-1.5">
          <View class="flex-row flex-wrap items-baseline gap-2">
            <Text class="text-[22px] font-semibold leading-7 tracking-[-0.02em] text-foreground">{bot().name}</Text>
            <Text class="text-small text-muted-foreground">{bot().role}</Text>
            <If when={quip() !== null}>
              <Text class="text-caption text-primary">{quip() ?? ""}</Text>
            </If>
          </View>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Text class="text-caption text-faint" style={{ fontFamily: MONO }}>{bot().id}</Text>
            <Text class="text-caption text-faint">·</Text>
            <Text class="text-caption text-muted-foreground">
              {bot().status === "working" ? `正在忙${bot().currentTitle ? `：${bot().currentTitle}` : ""}` : bot().status === "waiting" ? "有活等你拍板" : "空闲待命"}
            </Text>
          </View>
          <If when={bot().brief}>
            <Text class="text-small leading-relaxed text-muted-foreground">{bot().brief}</Text>
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-2">
          <If when={bot().kind !== "router"}>
            <Button
              testID="bot-edit"
              label="编辑"
              variant="secondary"
              size="sm"
              onPress={() => {
                const b = botById(bot().id);
                if (b) openBotForm(b);
              }}
            />
          </If>
          <Button
            testID="hive-dispatch"
            label={bot().kind === "router" ? "快捷派活，让中枢分" : `派活给${bot().name}`}
            size="sm"
            onPress={() => openQuickForBot(bot())}
          />
        </View>
      </View>

      <View class="gap-4 p-5">
        <If when={twoCol()} else={
          <View class="gap-4">
            {settingsCard}
            {permCard}
            {skillsCard}
            {rulesCard}
            {recentCard}
          </View>
        }>
          <View class="flex-row items-start gap-5">
            <View class="min-w-0 flex-1 gap-4">
              {settingsCard}
              {permCard}
              {skillsCard}
            </View>
            <View class="min-w-0 flex-1 gap-4">
              {rulesCard}
              {recentCard}
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}

function openQuickForBot(b: HiveBotDto) {
  openQuick(b.kind === "router" ? null : b.id);
}

function HiveLiveOverview() {
  const active = () =>
    tasks()
      .filter((t) => t.state === "needs_approval" || t.state === "running" || t.state === "queued")
      .sort((a, b) => (a.state === "needs_approval" ? -1 : 1) - (b.state === "needs_approval" ? -1 : 1) || b.createdAt - a.createdAt);
  const done = () => tasks().filter((t) => t.state === "done").slice(0, 4);
  return (
    <Scroll testID="hive-live" class="min-h-0 flex-1 bg-background">
      <View class="mx-auto w-full max-w-[720px] gap-4 px-7 py-6">
        <View class="flex-row items-end justify-between">
          <View>
            <Text class="text-[22px] font-semibold tracking-[-0.02em] text-foreground">团队协作现场</Text>
            <Text class="mt-1 text-small text-muted-foreground">点左侧任意专员查看档案；这里摊开此刻大家手里的活。</Text>
          </View>
          <Text class="text-caption text-faint">点头像可「拍一拍」</Text>
        </View>

        <GroupCard title="在飞与待批">
          <If when={active().length > 0} else={
            <View class="px-3.5 py-4"><Text class="text-small text-faint">眼下没有正在跑的活。点左侧专员可直接派活给它。</Text></View>
          }>
            <Each of={active()} key={(t) => t.id}>
              {(t) => <TaskLine task={t} />}
            </Each>
          </If>
        </GroupCard>

        <If when={done().length > 0}>
          <GroupCard title="最近完成">
            <Each of={done()} key={(t) => t.id}>
              {(t) => <TaskLine task={t} />}
            </Each>
          </GroupCard>
        </If>
      </View>
    </Scroll>
  );
}

export function HiveView() {
  const list = () => hiveBotList();
  const panelW = signal(900);
  const focusBot = (): HiveBotDto =>
    list().find((b) => b.id === hiveFocus()) ?? (list()[0] as HiveBotDto);
  return (
    <View class="min-h-0 flex-1 flex-row bg-background">
      <RosterPane />
      <View
        class="min-w-0 flex-1 bg-background"
        onLayout={(e) => {
          const w = e.bounds.size.width;
          if (w > 0 && Math.abs(panelW() - w) > 0.5) panelW.set(w);
        }}
      >
        <If when={hiveFocus() !== null} else={<HiveLiveOverview />}>
          <Scroll class="min-h-0 flex-1" fadingEdgeLength={12}>
            <BotProfile bot={focusBot} panelW={panelW} />
          </Scroll>
        </If>
      </View>
    </View>
  );
}
