import { createMotion, Text, View, signal } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Icon } from "../../../ui/icon";
import { CSS_SPRING } from "../../../ui/foundation/motion";
import { hapticSelection } from "../../../ui/foundation/native";
import { HintTooltip } from "../../../ui/overlays/tooltip";
import { archivingFailed, archiveFailedTasks, botFilter, collabState, filter, isViewer, query, refresh, searchRef, setFilter, tasks, visibleTasks, type FilterId } from "../../state/store";
import { onlyMine } from "./task-list";

/**
 * 筛选与搜索（v3）：纸感纯文字标签 + 细墨下划线，下方浅灰搜索槽与安静计数行。
 * 保留 filter-* / search / filter-only-mine / archive-failed-btn / refresh 全部测试契约。
 */

const FILTERS: { id: FilterId; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "approval", label: "待批" },
  { id: "running", label: "进行" },
  { id: "done", label: "已结束" },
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
  const approvalCount = () => tasks().filter((t) => !t.archived && t.state === "needs_approval").length;

  return (
    <View class="shrink-0">
      {/* 下划线文字筛选条 */}
      <View class="h-[34px] flex-row items-center justify-between border-b border-border/50 px-3.5">
        <View class="h-full flex-row items-center gap-4">
          <Each of={FILTERS} key={(f) => f.id}>
            {(f) => {
              const on = () => filter() === f().id && botFilter() === null;
              return (
                <BaseButton
                  testID={`filter-${f().id}`}
                  onPress={() => {
                    hapticSelection();
                    botFilter.set(null);
                    setFilter(f().id);
                  }}
                  class="relative h-full flex-row items-center justify-center gap-1 transition-opacity hover:opacity-80"
                >
                  <Text class={`text-[12.5px] leading-4 ${on() ? "font-semibold text-foreground" : "font-medium text-muted-foreground"}`}>
                    {f().label}
                  </Text>
                  <If when={f().id === "approval" && approvalCount() > 0}>
                    <Text class="text-[11px] font-semibold tabular-nums leading-4 text-approval">{approvalCount()}</Text>
                  </If>
                  <If when={on()}>
                    <View class="absolute bottom-0 left-1/2 h-[2.5px] w-4 -translate-x-1/2 rounded-[2px] bg-primary" />
                  </If>
                </BaseButton>
              );
            }}
          </Each>
        </View>
        <BaseButton
          testID="refresh"
          accessibilityLabel="刷新看板"
          tooltip={<HintTooltip text="刷新看板" placement="bottom" />}
          onPress={() => {
            void spin.play({ duration: 420, keyframes: { rotate: [0, 360] } });
            void refresh();
          }}
          class="size-7 shrink-0 flex-row items-center justify-center rounded-md hover:bg-secondary"
          style={{ transitionTimingFunction: CSS_SPRING.press }}
        >
          <View style={spin.style}>
            <Icon name="breeze-refresh" class="size-3.5 tint-muted-foreground" />
          </View>
        </BaseButton>
      </View>

      {/* 搜索槽 + 我负责 */}
      <View class="flex-row items-center gap-2 px-3 pb-2 pt-2">
        <View class="h-8 min-w-0 flex-1 flex-row items-center gap-2 rounded-[8px] bg-secondary/80 px-2.5">
          <Icon name="breeze-search" class="size-3.5 shrink-0 tint-faint" />
          <Input
            ref={searchRef}
            testID="search"
            value={query()}
            onChange={({ value }) => query.set(value)}
            placeholder="搜索任务、正文或专员"
            class="h-8 min-w-0 flex-1 bg-transparent px-0 text-[12px] text-foreground placeholder:text-faint"
          />
          <If when={query().length > 0}>
            <BaseButton
              testID="search-clear"
              accessibilityLabel="清空搜索"
              onPress={() => query.set("")}
              class="size-5 shrink-0 flex-row items-center justify-center rounded-full hover:bg-foreground/10"
            >
              <Icon name="breeze-x" class="size-3 tint-muted-foreground" />
            </BaseButton>
          </If>
        </View>
        <BaseButton
          testID="filter-only-mine"
          onPress={() => onlyMine.set(!onlyMine())}
          class={`h-8 shrink-0 flex-row items-center justify-center rounded-[8px] px-2 transition-colors ${onlyMine() ? "bg-selected" : "hover:bg-secondary"}`}
        >
          <Text class={`text-caption leading-4 ${onlyMine() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>我负责</Text>
        </BaseButton>
      </View>

      {/* 计数与批量归档小字行：满足计数与失败归档断言，视觉收敛为一行弱字 */}
      <View class="min-h-5 flex-row items-center justify-between gap-2 px-4 pb-1">
        <View class="flex-row items-center gap-2">
          <Text class="text-[11px] tabular-nums text-faint">{count()}</Text>
          <If when={botFilter() !== null}>
            <BaseButton testID="clear-bot-filter" onPress={() => botFilter.set(null)} class="flex-row items-center gap-1 rounded px-1 hover:bg-secondary">
              <Text class="text-[11px] text-muted-foreground">{`只看专员（点清除）`}</Text>
            </BaseButton>
          </If>
        </View>
        <If when={failedCount() > 0 && !isViewer()}>
          <View class="flex-row items-center gap-1.5">
            <If when={confirmArchive()}>
              <BaseButton
                testID="archive-failed-cancel"
                onPress={() => confirmArchive.set(false)}
                class="h-5 flex-row items-center rounded px-1"
              >
                <Text class="text-[11px] text-muted-foreground">取消</Text>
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
              class="h-5 flex-row items-center rounded px-1 hover:bg-secondary"
            >
              <Text class={`text-[11px] ${confirmArchive() ? "font-medium text-destructive" : "text-faint"}`}>
                {archivingFailed() ? "归档中…" : confirmArchive() ? `确认归档 ${failedCount()} 条失败？` : `归档 ${failedCount()} 条失败`}
              </Text>
            </BaseButton>
          </View>
        </If>
      </View>
    </View>
  );
}
