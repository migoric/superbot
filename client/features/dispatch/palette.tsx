import { cleanup, createMotion, effect, Scroll, Text, View } from "nsh";
import { Button as BaseButton, Dialog, Input } from "nsh/base";
import { Icon, type IconName } from "../../ui/icon";
import { Kbd } from "../../ui/kbd";
import { SHADOW_FLOAT } from "../../ui/atmosphere";
import { SPRING } from "../../ui/motion";
import {
  botFilter,
  bots,
  closePalette,
  counts,
  filter,
  automations,
  focusComposer,
  focusSearch,
  openAutomations,
  openBotForm,
  openHive,
  openMarket,
  openQuick,
  openSettings,
  paletteOpen,
  paletteQuery,
  paletteRef,
  redispatch,
  selectedTask,
  sending,
  setFilter,
  setTargetBot,
  tasks,
  type FilterId,
} from "../state/store";

/**
 * ⌘K 命令面板（Linear / Raycast 的那一块）：一个入口，键盘敲几下就到任何动作。
 * 三组：动作（派活、搜索、新建 bot、再派一次当前任务）、视图（四个过滤，带 ⌘1–4 键帽）、
 * 助手（只看某位 bot，带它手上的任务数）。
 * 输入即过滤；⏎ 执行第一项；esc / 点背景关闭（Dialog 原生行为）。
 * 遮罩是模糊的墨色（backdrop blur），面板本身再淡入下滑 6pt、98.5% 放大到 100%（280ms），
 * 打开时比 Dialog 的原生淡入更有「从上面落下来」的实体感。
 * 所有动作都调 store 里真实的同一套函数，不另起一套逻辑。
 */

interface Cmd {
  id: string;
  group: "动作" | "视图" | "助手";
  label: string;
  icon?: IconName;
  dot?: string;
  count?: number;
  hint?: string;
  run: () => void;
}

const HUE_DOT: Record<number, string> = {
  1: "bg-chart-1",
  2: "bg-chart-2",
  3: "bg-chart-3",
  4: "bg-chart-4",
  5: "bg-chart-5",
};

const VIEWS: { id: FilterId; label: string; icon: IconName; hint: string }[] = [
  { id: "all", label: "全部任务", icon: "breeze-grid", hint: "⌘1" },
  { id: "approval", label: "待批准", icon: "breeze-alert", hint: "⌘2" },
  { id: "running", label: "进行中", icon: "breeze-orbit", hint: "⌘3" },
  { id: "done", label: "已结束", icon: "breeze-check-circle", hint: "⌘4" },
];

const GROUP_ORDER: Cmd["group"][] = ["动作", "视图", "助手"];

function buildCommands(): Cmd[] {
  const list: Cmd[] = [];

  list.push({
    id: "quick",
    group: "动作",
    label: "快捷派活…",
    icon: "breeze-send",
    hint: "Shift ⌘ Space",
    run: () => {
      closePalette();
      openQuick();
    },
  });
  list.push({
    id: "dispatch",
    group: "动作",
    label: "派活…",
    icon: "breeze-spark",
    hint: "Shift ⌘ K",
    run: () => {
      closePalette();
      focusComposer();
    },
  });
  list.push({
    id: "search",
    group: "动作",
    label: "搜索任务…",
    icon: "breeze-search",
    hint: "⌘F",
    run: () => {
      closePalette();
      focusSearch();
    },
  });
  list.push({
    id: "new-bot",
    group: "动作",
    label: "新建 bot…",
    icon: "breeze-plus",
    run: () => {
      closePalette();
      openBotForm();
    },
  });
  list.push({
    id: "settings",
    group: "动作",
    label: "设置…",
    icon: "breeze-settings",
    hint: "⌘,",
    run: () => {
      closePalette();
      openSettings();
    },
  });
  list.push({
    id: "check-update",
    group: "动作",
    label: "检查应用更新…",
    icon: "breeze-spark",
    hint: "OTA",
    run: () => {
      closePalette();
      void import("../update/update-controller").then((m) => m.checkManualUpdate());
    },
  });
  list.push({
    id: "market",
    group: "动作",
    label: "助手市场…",
    icon: "breeze-store",
    hint: "助手团",
    run: () => {
      closePalette();
      openMarket();
    },
  });

  // 只对已收尾的任务给「再派一次」：挂起/进行中的任务正在跑或等拍板，不该另起一条
  const cur = selectedTask();
  if (cur && (cur.state === "failed" || cur.state === "done")) {
    list.push({
      id: "redispatch",
      group: "动作",
      label: `再派一次「${cur.title}」`,
      icon: "breeze-refresh",
      run: () => {
        closePalette();
        void redispatch(cur.id);
      },
    });
  }

  list.push({
    id: "view-hive",
    group: "视图",
    label: "专员名册",
    icon: "breeze-orbit",
    hint: "专员名册",
    run: () => {
      closePalette();
      openHive();
    },
  });
  list.push({
    id: "view-automations",
    group: "视图",
    label: "自动化",
    icon: "breeze-clock",
    count: automations().length,
    hint: "定时任务",
    run: () => {
      closePalette();
      openAutomations();
    },
  });

  const c = counts();
  for (const v of VIEWS) {
    list.push({
      id: `view-${v.id}`,
      group: "视图",
      label: v.label,
      icon: v.icon,
      count: c[v.id],
      hint: v.hint,
      run: () => {
        closePalette();
        setFilter(v.id);
      },
    });
  }

  for (const b of bots()) {
    const n = tasks().filter((t) => t.botId === b.id).length;
    list.push({
      id: `bot-${b.id}`,
      group: "助手",
      label: `只看 ${b.name}`,
      dot: HUE_DOT[b.hue] ?? HUE_DOT[1],
      count: n,
      run: () => {
        closePalette();
        setFilter("all");
        botFilter.set(b.id);
      },
    });
    list.push({
      id: `ask-${b.id}`,
      group: "助手",
      label: b.id === "assistant" ? "派活给中枢（自动分工）…" : `点名派活给 ${b.name}…`,
      dot: HUE_DOT[b.hue] ?? HUE_DOT[1],
      run: () => {
        closePalette();
        if (b.id === "assistant") setTargetBot(null);
        else setTargetBot(b.id);
        focusComposer();
      },
    });
  }

  return list;
}

function filteredGroups(): { group: Cmd["group"]; items: Cmd[] }[] {
  const q = paletteQuery().trim().toLowerCase();
  const all = buildCommands();
  const hit = (c: Cmd) => !q || `${c.label} ${c.group}`.toLowerCase().includes(q);
  return GROUP_ORDER.map((g) => ({ group: g, items: all.filter((c) => c.group === g && hit(c)) })).filter(
    (g) => g.items.length > 0,
  );
}

function runFirst() {
  const first = filteredGroups()[0]?.items[0];
  if (first && !(first.id === "redispatch" && sending())) first.run();
}

function PaletteRow(props: { cmd: () => Cmd }) {
  const cmd = () => props.cmd();
  return (
    <BaseButton
      testID={`palette-${cmd().id}`}
      onPress={() => cmd().run()}
      class="h-10 w-full flex-row items-center gap-2.5 rounded-xl px-2.5 transition-colors duration-100 hover:bg-secondary active:bg-selected"
    >
      <If
        when={cmd().dot !== undefined}
        else={<View class="w-4 shrink-0 items-center"><Icon name={cmd().icon ?? "breeze-chevron-right"} class="size-4 tint-muted-foreground" /></View>}
      >
        <View class="w-4 shrink-0 items-center"><View class={`size-2 rounded-full ${cmd().dot ?? ""}`} /></View>
      </If>
      <Text class="min-w-0 flex-1 truncate text-small text-foreground">{cmd().label}</Text>
      <If when={cmd().count !== undefined}>
        <Text class="shrink-0 text-small tabular-nums text-faint">{cmd().count ?? 0}</Text>
      </If>
      <If when={cmd().hint !== undefined}>
        <Kbd label={cmd().hint ?? ""} />
      </If>
    </BaseButton>
  );
}

export function Palette() {
  // 打开后把焦点交给输入框（Dialog 挂载后 ref 才就位）
  effect(() => {
    if (!paletteOpen()) return;
    const t = setTimeout(() => paletteRef()?.focus(), 40);
    cleanup(() => clearTimeout(t));
  });

  const pop = createMotion({
    enter: {
      spring: SPRING.breeze,
      keyframes: [
        { opacity: 0, translateY: -14 },
        { opacity: 1, translateY: 0 },
      ],
    },
  });

  return (
    <Dialog
      open={paletteOpen()}
      animation="fade"
      onOpenChange={(e) => {
        if (!e.open) closePalette();
      }}
      backdropClass="bg-black/30"
      accessibilityLabel="命令面板"
      class="relative mx-auto mt-[92px] w-[540px] overflow-hidden rounded-[26px] border border-border/60 bg-popover"
    >
      <View class="w-full flex-col" style={{ ...pop.style, boxShadow: SHADOW_FLOAT }}>

        <View class="h-14 flex-row items-center gap-3 border-b border-border/60 px-4">
          <Icon name="breeze-command" class="size-4 tint-signal-ink" />
          <Input
            ref={paletteRef}
            testID="palette-input"
            value={paletteQuery()}
            onChange={({ value }) => paletteQuery.set(value)}
            onSubmit={runFirst}
            submitBehavior="submit"
            placeholder="输入命令、视图或助手…"
            class="h-11 min-w-0 flex-1 bg-transparent px-0 text-body text-foreground placeholder:text-faint"
          />
          <Kbd label="esc" />
        </View>

        <Scroll class="h-[352px]" fadingEdgeLength={12}>
          <View class="p-1.5">
            <Each of={filteredGroups()} key={(g) => g.group}>
              {(group) => (
                <View class="gap-0.5 pb-1.5">
                  <View class="h-7 flex-row items-center px-2.5 pt-1">
                    <Text class="text-caption font-semibold text-faint">{group().group}</Text>
                  </View>
                  <Each of={group().items} key={(c) => c.id}>
                    {(cmd) => <PaletteRow cmd={cmd} />}
                  </Each>
                </View>
              )}
            </Each>

            <If when={filteredGroups().length === 0}>
              <View class="h-[300px] items-center justify-center gap-1.5">
                <Text class="text-small font-medium text-foreground">没有匹配的命令</Text>
                <Text class="text-small text-muted-foreground">换个词试试：派活、待批准、搜索、助手的名字</Text>
              </View>
            </If>
          </View>
        </Scroll>

        <View class="h-9 flex-row items-center gap-3 border-t border-border/50 bg-secondary/40 px-4">
          <Text class="min-w-0 flex-1 truncate text-caption text-faint">输入筛选 · ⏎ 执行第一项 · esc 关闭</Text>
          <If when={filter() !== "all" || botFilter() !== null}>
            <Text class="shrink-0 text-caption text-faint">当前视图有筛选</Text>
          </If>
        </View>
      </View>
    </Dialog>
  );
}
