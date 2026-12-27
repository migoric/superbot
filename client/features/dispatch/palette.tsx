import { Clipboard, createMotion, effect, signal, Text, View, cleanup } from "nsh";
import { Command, Dialog, type CommandEntry, type CommandItem, type CommandRef } from "nsh/base";
import { revealPath } from "nsh/desktop";
import { Icon, type IconName } from "../../ui/icon";
import { Kbd } from "../../ui/controls/kbd";
import { SHADOW_FLOAT } from "../../ui/foundation/atmosphere";
import { SPRING } from "../../ui/foundation/motion";
import { HintTooltip } from "../../ui/overlays/tooltip";
import { showToast } from "../../ui/overlays/toast";
import { fetchBoard, searchFilesForPalette, type PaletteFileItem } from "../core/api/client";
import { toTask, type Task } from "../core/protocol/task-model";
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
  openTaskInWorkspace,
  paletteOpen,
  paletteQuery,
  redispatch,
  selectedTask,
  sending,
  setFilter,
  setTargetBot,
  tasks,
  type FilterId,
} from "../state/store";

/**
 * ⌘K 命令面板（NSH 原生 `Command` 驱动）：
 * - 命令/视图/助手本地过滤交给我们的 label/group/keywords 匹配（filterable=false 以便统一混入后端结果）；
 * - 键盘 ↑↓ 高亮、⏎ 执行高亮项、Esc 先清空查询再按 onCancel 关闭面板，全部由 `Command` 原生处理；
 * - 输入 ≥2 个字时防抖 200ms 调后端 `/board?q=`（搜全部历史任务标题/结果/输入，不限于当前已加载的 30 条）
 *   与 `/search/files`（围绕项目目录的限时限量文件联想，仅负责人可用）；
 * - 所有动作仍调 store 里同一套函数，不另起逻辑。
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

const EXTRA_KEYWORDS: Record<string, string> = {
  quick: "kuaijie quick dispatch send",
  dispatch: "paihuo dispatch send",
  search: "sousuo search filter find",
  "new-bot": "xinjian new agent zhuanyuan",
  settings: "shezhi settings preferences",
  "check-update": "gengxin update ota",
  market: "shichang market bots",
  "view-hive": "mingce hive team",
  "view-automations": "ding shi automation cron timer",
  "view-all": "quanbu all",
  "view-approval": "pizhun approval pending",
  "view-running": "jinhang running active",
  "view-done": "jieshu done finished",
};

const VIEWS: { id: FilterId; label: string; icon: IconName; hint: string }[] = [
  { id: "all", label: "全部任务", icon: "breeze-grid", hint: "⌘1" },
  { id: "approval", label: "待批准", icon: "breeze-alert", hint: "⌘2" },
  { id: "running", label: "进行中", icon: "breeze-orbit", hint: "⌘3" },
  { id: "done", label: "已结束", icon: "breeze-check-circle", hint: "⌘4" },
];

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

function matchesLocal(c: Cmd, q: string): boolean {
  if (!q) return true;
  const hay = `${c.label} ${c.group} ${c.id} ${EXTRA_KEYWORDS[c.id] ?? ""}`.toLowerCase();
  return hay.includes(q);
}

export function Palette() {
  let cmdRef: CommandRef | undefined;
  const remoteTasks = signal<Task[]>([]);
  const remoteFiles = signal<PaletteFileItem[]>([]);
  const remoteLoading = signal(false);
  let searchSeq = 0;

  // 后端搜索：≥2 字时防抖 200ms 查 /board?q= 与 /search/files；查询清空或关闭即清掉远端组
  effect(() => {
    const q = paletteQuery().trim();
    const seq = ++searchSeq;
    if (q.length < 2) {
      remoteTasks.set([]);
      remoteFiles.set([]);
      remoteLoading.set(false);
      return;
    }
    const timer = setTimeout(() => {
      remoteLoading.set(true);
      Promise.all([
        fetchBoard({ q, limit: 8 })
          .then((b) => (b.recent ?? []).map((r) => toTask(r, bots())))
          .catch(() => [] as Task[]),
        searchFilesForPalette(q),
      ])
        .then(([foundTasks, foundFiles]) => {
          if (seq !== searchSeq) return;
          remoteTasks.set(foundTasks);
          remoteFiles.set(foundFiles);
          remoteLoading.set(false);
        })
        .catch(() => {
          if (seq === searchSeq) remoteLoading.set(false);
        });
    }, 200);
    cleanup(() => clearTimeout(timer));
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

  const localFiltered = () => {
    const q = paletteQuery().trim().toLowerCase();
    return buildCommands().filter((c) => matchesLocal(c, q));
  };

  // Command 需要同一 group 相邻才只画一个分组头，这里按固定顺序拼组
  const commandItems = (): CommandItem[] => {
    const locals = localFiltered();
    const items: CommandItem[] = [];
    const pushLocal = (c: Cmd) =>
      items.push({
        id: c.id,
        label: c.label,
        group: c.group,
        disabled: c.id === "redispatch" && sending(),
      });
    for (const g of ["动作", "视图", "助手"] as const) {
      for (const c of locals) if (c.group === g) pushLocal(c);
    }
    if (paletteQuery().trim().length >= 2) {
      for (const t of remoteTasks()) {
        items.push({ id: `rt-${t.id}`, label: t.title, group: "历史任务" });
      }
      remoteFiles().forEach((f, i) => {
        items.push({ id: `rf-${i}`, label: f.name, group: "文件" });
      });
    }
    return items;
  };

  const runById = (id: string) => {
    if (id.startsWith("rt-")) {
      const taskId = id.slice(3);
      closePalette();
      openTaskInWorkspace(taskId);
      return;
    }
    if (id.startsWith("rf-")) {
      const f = remoteFiles()[Number(id.slice(3))];
      if (!f) return;
      closePalette();
      void revealPath(f.path)
        .then(() => {
          showToast({ kind: "success", title: `已在 Finder 中显示：${f.name}` });
        })
        .catch(() => {
          void Clipboard.writeText(f.path);
          showToast({ kind: "info", title: "已复制文件路径", description: f.path });
        });
      return;
    }
    const target = buildCommands().find((c) => c.id === id);
    if (!target || (target.id === "redispatch" && sending())) return;
    target.run();
  };

  const renderRow = (entry: CommandEntry) => {
    if (entry.id.startsWith("rt-")) {
      const t = remoteTasks().find((item) => item.id === entry.id.slice(3));
      if (!t) return <View />;
      return (
        <View testID={`palette-${entry.id}`} class="min-w-0 flex-1 flex-row items-center gap-2.5">
          <View class="w-4 shrink-0 items-center"><Icon name="breeze-clock" class="size-4 tint-muted-foreground" /></View>
          <Text class="min-w-0 flex-1 truncate text-small text-foreground">{t.title}</Text>
          <Text class="shrink-0 text-caption text-faint">{t.state === "done" ? "已完成" : t.state === "failed" ? "失败" : t.state === "running" ? "进行中" : "查看详情"}</Text>
        </View>
      );
    }
    if (entry.id.startsWith("rf-")) {
      const f = remoteFiles()[Number(entry.id.slice(3))];
      if (!f) return <View />;
      return (
        <View testID={`palette-${entry.id}`} class="min-w-0 flex-1 flex-row items-center gap-2.5" tooltip={<HintTooltip text={f.path} placement="right" />}>
          <View class="w-4 shrink-0 items-center"><Icon name="breeze-grid" class="size-4 tint-signal-ink" /></View>
          <Text class="min-w-0 flex-1 truncate text-small text-foreground">{f.name}</Text>
          <Text class="w-44 shrink-0 truncate text-caption text-faint">{f.path}</Text>
        </View>
      );
    }
    const c = localFiltered().find((item) => item.id === entry.id);
    if (!c) return <View />;
    return (
      <View testID={`palette-${c.id}`} class="min-w-0 flex-1 flex-row items-center gap-2.5">
        <If
          when={c.dot !== undefined}
          else={<View class="w-4 shrink-0 items-center"><Icon name={c.icon ?? "breeze-chevron-right"} class="size-4 tint-muted-foreground" /></View>}
        >
          <View class="w-4 shrink-0 items-center"><View class={`size-2 rounded-full ${c.dot ?? ""}`} /></View>
        </If>
        <Text class="min-w-0 flex-1 truncate text-small text-foreground">{c.label}</Text>
        <If when={c.count !== undefined}>
          <Text class="shrink-0 text-small tabular-nums text-faint">{c.count ?? 0}</Text>
        </If>
        <If when={c.hint !== undefined}>
          <Kbd label={c.hint ?? ""} />
        </If>
      </View>
    );
  };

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
        <Command
          ref={(r) => {
            cmdRef = r;
          }}
          testID="palette-input"
          autoFocus
          query={paletteQuery()}
          onQueryChange={({ query }) => paletteQuery.set(query)}
          onSelect={({ id }) => runById(id)}
          onCancel={() => closePalette()}
          items={commandItems()}
          filterable={false}
          loading={remoteLoading()}
          placeholder="搜命令、历史任务或项目文件…"
          accessibilityLabel="命令面板"
          searchAccessibilityLabel="搜索命令、历史任务或项目文件"
          searchPrefix={<Icon name="breeze-command" class="size-4 tint-signal-ink" />}
          searchSuffix={<Kbd label="esc" />}
          searchBarClass="h-14 flex-row items-center gap-3 border-b border-border/60 px-4"
          searchClass="h-11 flex-1 bg-transparent px-0 text-body text-foreground placeholder:text-faint"
          listClass="h-[352px] p-1.5"
          itemClass="group h-10 flex-row items-center rounded-xl px-2.5 transition-colors duration-100 hover:bg-secondary focus:bg-secondary active:bg-selected"
          groupClass="px-2.5 pt-2 pb-1 text-caption font-semibold text-faint"
          separator={false}
          renderItem={renderRow}
          empty={
            <View class="h-[300px] items-center justify-center gap-1.5">
              <Text class="text-small font-medium text-foreground">没有匹配的命令</Text>
              <Text class="text-small text-muted-foreground">换个词试试：派活、待批准，或输入至少 2 个字搜历史任务与文件</Text>
            </View>
          }
          footer={
            <View class="h-9 flex-row items-center gap-3 border-t border-border/50 bg-secondary/40 px-4">
              <Text class="min-w-0 flex-1 truncate text-caption text-faint">
                {remoteLoading()
                  ? "正在搜索历史任务与项目文件…"
                  : "↑↓ 选择 · ⏎ 执行 · esc 关闭 · 输入 ≥2 字搜历史任务与文件"}
              </Text>
              <If when={filter() !== "all" || botFilter() !== null}>
                <Text class="shrink-0 text-caption text-faint">当前视图有筛选</Text>
              </If>
            </View>
          }
        />
      </View>
    </Dialog>
  );
}
