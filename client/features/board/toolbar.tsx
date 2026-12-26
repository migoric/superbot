import { createMotion, Text, View, signal } from "nsh";
import { Button as BaseButton, Input, Tab, Tabs } from "nsh/base";
import { Icon } from "../../ui/icon";
import { CSS_SPRING } from "../../ui/foundation/motion.ts";
import { hapticSelection } from "../../ui/foundation/native.ts";
import { archivingFailed, archiveFailedTasks, botById, botFilter, collabState, filter, isViewer, query, refresh, searchRef, setFilter, tasks, visibleTasks, type FilterId } from "../state/store";
import { onlyMine } from "./task-list";

/**
 * 筛选与搜索（v32「清风」）：原生 Tabs 弹簧滑动的白瓷分段胶囊 + 柔雾圆角搜索框。
 */

const FILTERS: { id: FilterId; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "approval", label: "待批" },
  { id: "running", label: "进行" },
  { id: "done", label: "结束" },
  { id: "archived", label: "归档" },
];

export function Toolbar() {
  const listMineCount = () => {
    const myId = collabState()?.me.id ?? "host-owner";
    return visibleTasks().filter((t) => (t.collab?.assigneeId ?? null) === myId).length;
  };
  const spin = createMotion({});
  const confirmArchive = signal(false);
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  const failedCount = () => tasks().filter((t) => t.state === "failed" && !t.archived).length;
  const count = () => {
    const n = onlyMine() ? listMineCount() : visibleTasks().length;
    return query().trim() ? `${n} 个结果` : `${n} 个任务`;
  };

  return (
    <View class="shrink-0 px-4 pb-2.5">
      <View class="flex-row items-center gap-2">
        <Tabs
          orientation="horizontal"
          accessibilityLabel="任务筛选"
          class="h-8 min-w-0 flex-1 flex-row items-center rounded-lg bg-secondary p-0.5"
          indicatorClass="inset-y-0.5 rounded-md bg-card"
          indicatorStyle={{ boxShadow: "0 1px 2px rgba(22, 28, 25, 0.08)" }}
        >
          <Each of={FILTERS} key={(f) => f.id}>
            {(f) => {
              const on = () => filter() === f().id && botFilter() === null;
              return (
                <Tab
                  testID={`filter-${f().id}`}
                  selected={on()}
                  onPress={() => {
                    hapticSelection();
                    botFilter.set(null);
                    setFilter(f().id);
                  }}
                  class="h-7 flex-1 flex-row items-center justify-center rounded-md"
                  style={{ transitionTimingFunction: CSS_SPRING.press }}
                >
                  <Text class={`text-small leading-4 ${on() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>
                    {f().label}
                  </Text>
                </Tab>
              );
            }}
          </Each>
        </Tabs>

        <BaseButton
          testID="refresh"
          accessibilityLabel="刷新看板"
          onPress={() => {
            void spin.play({ duration: 420, keyframes: { rotate: [0, 360] } });
            void refresh();
          }}
          class="flex-row size-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-secondary"
        >
          <View style={spin.style}>
            <Icon name="breeze-refresh" class="size-4 tint-muted-foreground" />
          </View>
        </BaseButton>
      </View>

      <View class="mt-2 flex-row items-center justify-between gap-2 px-0.5">
        <View class="flex-row items-center gap-2">
          <Text class="text-caption tabular-nums text-faint">{count()}</Text>
          <BaseButton
            testID="filter-only-mine"
            onPress={() => onlyMine.set(!onlyMine())}
            class={`justify-center h-5 flex-row items-center rounded-md px-2 transition-colors ${onlyMine() ? "bg-primary/15" : "hover:bg-secondary"}`}
          >
            <Text class={`text-caption leading-4 ${onlyMine() ? "font-semibold text-primary" : "text-muted-foreground"}`}>我负责</Text>
          </BaseButton>
          <If when={filter() !== "all" || botFilter() !== null || onlyMine()}>
            <Text class="text-caption text-muted-foreground">· 筛选中</Text>
          </If>
        </View>
        <If when={failedCount() > 0 && !isViewer()}>
          <View class="flex-row items-center gap-1.5">
            <If when={confirmArchive()}>
              <BaseButton
                testID="archive-failed-cancel"
                onPress={() => confirmArchive.set(false)}
                class="flex-row justify-center h-5 items-center rounded px-1"
              >
                <Text class="text-caption text-muted-foreground">取消</Text>
              </BaseButton>
            </If>
            <BaseButton
              testID="archive-failed-btn"
              disabled={archivingFailed()}
              onPress={() => {
                if (!confirmArchive()) {
                  confirmArchive.set(true);
                  if (confirmTimer) clearTimeout(confirmTimer);
                  confirmTimer = setTimeout(() => confirmArchive.set(false), 5000);
                  return;
                }
                confirmArchive.set(false);
                void archiveFailedTasks();
              }}
              class="justify-center h-5 flex-row items-center rounded px-1.5 transition-colors hover:bg-secondary"
            >
              <Text class={`text-caption ${confirmArchive() ? "font-medium text-destructive" : "text-faint"}`}>
                {archivingFailed() ? "归档中…" : confirmArchive() ? `确认归档 ${failedCount()} 条失败？` : `归档 ${failedCount()} 条失败`}
              </Text>
            </BaseButton>
          </View>
        </If>
      </View>

      <View class="mt-1.5 h-8 w-full flex-row items-center gap-2 rounded-lg border border-border/60 bg-transparent px-2.5 transition-colors duration-150 focus-within:border-signal/40 focus-within:bg-background/50">
        <Icon name="breeze-search" class="size-3.5 shrink-0 tint-muted-foreground" />
        <Input
          ref={searchRef}
          testID="search"
          value={query()}
          onChange={({ value }) => query.set(value)}
          placeholder="搜索"
          class="h-8 min-w-0 flex-1 bg-transparent px-0 text-small text-foreground placeholder:text-faint"
        />
        <If when={query().length > 0}>
          <BaseButton
            testID="search-clear"
            accessibilityLabel="清空搜索"
            onPress={() => query.set("")}
            class="flex-row size-5 shrink-0 items-center justify-center rounded-full hover:bg-foreground/10"
          >
            <Icon name="breeze-x" class="size-3 tint-muted-foreground" />
          </BaseButton>
        </If>
      </View>

      <If when={botFilter() !== null}>
        <View class="flex-row items-center gap-2 pt-2">
          <Text class="text-caption text-muted-foreground">只看专员</Text>
          <Text class="text-caption font-semibold text-signal-ink">{botById(botFilter() ?? "")?.name ?? ""}</Text>
          <BaseButton
            testID="clear-bot-filter"
            accessibilityLabel="清除助手筛选"
            onPress={() => botFilter.set(null)}
            class="flex-row size-5 items-center justify-center rounded-full hover:bg-foreground/10"
          >
            <Icon name="breeze-x" class="size-3 tint-muted-foreground" />
          </BaseButton>
        </View>
      </If>
    </View>
  );
}
