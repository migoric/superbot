import { cleanup, effect, keymap } from "nsh";
import { Menu } from "nsh/desktop";
import {
  approve,
  botFilter,
  botFormOpen,
  bots,
  canApproveTask,
  closeDetail,
  filter,
  focusComposer,
  focusSearch,
  marketOpen,
  nowFocusApprovalTaskId,
  openAutomations,
  openBotForm,
  openGovernance,
  openHive,
  openMarket,
  openNow,
  openQuick,
  openSettings,
  openTaskView,
  originStack,
  paletteOpen,
  popOriginBack,
  quickOpen,
  reject,
  selectTask,
  selectedId,
  selectedTask,
  settingsOpen,
  setFilter,
  setTargetBot,
  tasks,
  togglePalette,
  view,
  visibleTasks,
  type ViewId,
} from "../state/store";

let lastShortcutDecisionAt = 0;

function anyModalOpen(): boolean {
  return paletteOpen() || quickOpen() || settingsOpen() || marketOpen() || botFormOpen();
}

/** 当前页键盘批准 / 拒绝作用域：任务工作区批详情选中的任务；此刻批右栏聚焦的待批卡 */
export function approvalShortcutTarget() {
  if (view() === "now") {
    const fid = nowFocusApprovalTaskId();
    return tasks().find((t) => t.id === fid && t.state === "needs_approval");
  }
  return selectedTask();
}

/** 全局批准/拒绝快捷键只在任务工作区或「此刻」、且没有任何弹窗抢焦点时生效 */
export function taskApprovalShortcutAllowed(): boolean {
  return (view() === "tasks" || view() === "now") && !anyModalOpen();
}

function decideByShortcut(allow: boolean) {
  if (!taskApprovalShortcutAllowed()) return;
  // 快捷键 400ms 冷却，防止按住或双击连批多张卡；不自动聚焦下一张
  const now = Date.now();
  if (now - lastShortcutDecisionAt < 400) return;
  const t = approvalShortcutTarget();
  if (!t || t.state !== "needs_approval" || !canApproveTask(t)) return;
  lastShortcutDecisionAt = now;
  if (allow) approve(t.id);
  else reject(t.id);
}

function stepSelection(delta: number) {
  if (view() !== "tasks" || anyModalOpen()) return;
  const list = visibleTasks();
  if (list.length === 0) return;
  const cur = selectedId();
  const idx = list.findIndex((t) => t.id === cur);
  const next = idx < 0 ? 0 : Math.max(0, Math.min(list.length - 1, idx + delta));
  const target = list[next];
  if (target && target.id !== cur) selectTask(target.id);
}

const NAV_TABS: ViewId[] = ["tasks", "now", "hive", "automations", "governance"];

function goTab(id: ViewId) {
  if (id === "tasks") openTaskView();
  else if (id === "now") openNow();
  else if (id === "hive") openHive();
  else if (id === "automations") openAutomations();
  else openGovernance();
}

/**
 * 命令只定义一次：键盘快捷键、菜单栏、右键菜单都调用 store 里同一个动作。
 * 只在桌面端调用——手机上没有菜单栏。
 */
export function installCommands() {
  effect(() => {
    const unbind = keymap.bind({
      "mod+k": togglePalette,
      "shift+mod+space": () => openQuick(),
      "mod+shift+k": focusComposer,
      "mod+f": focusSearch,
      "mod+,": () => openSettings(),
      "mod+1": () => setFilter("all"),
      "mod+2": () => setFilter("approval"),
      "mod+3": () => setFilter("running"),
      "mod+4": () => setFilter("done"),
    });
    const unbindNav = keymap.bind(
      {
        "alt+1": () => goTab(NAV_TABS[0]!),
        "alt+2": () => goTab(NAV_TABS[1]!),
        "alt+3": () => goTab(NAV_TABS[2]!),
        "alt+4": () => goTab(NAV_TABS[3]!),
        "alt+5": () => goTab(NAV_TABS[4]!),
        "alt+up": () => stepSelection(-1),
        "alt+down": () => stepSelection(1),
        "mod+[": () => {
          if (anyModalOpen()) return;
          if (view() === "tasks" && originStack().length > 0) popOriginBack();
          else if (view() === "tasks") closeDetail();
        },
      },
      { when: "notEditing" },
    );
    const unbindApproval = keymap.bind(
      {
        "mod+enter": () => decideByShortcut(true),
        "mod+backspace": () => decideByShortcut(false),
      },
      { when: "notEditing" },
    );
    cleanup(unbind);
    cleanup(unbindNav);
    cleanup(unbindApproval);
  });

  effect(() => {
    const current = approvalShortcutTarget();
    const canApprove = current?.state === "needs_approval" && taskApprovalShortcutAllowed();
    const noBot = botFilter() === null;

    Menu.setApplicationMenu([
      {
        label: "任务",
        submenu: [
          { label: "快捷派活…", symbol: "sparkles", shortcut: "shift+mod+space", onSelect: () => openQuick() },
          { label: "命令面板…", symbol: "command", shortcut: "mod+k", onSelect: togglePalette },
          { label: "派活…", symbol: "square.and.pencil", shortcut: "mod+shift+k", onSelect: focusComposer },
          { label: "搜索任务…", symbol: "magnifyingglass", shortcut: "mod+f", onSelect: focusSearch },
          { type: "separator" },
          { label: "批准当前任务", symbol: "checkmark.circle", shortcut: "mod+enter", disabled: !canApprove, onSelect: () => decideByShortcut(true) },
          { label: "拒绝当前任务", symbol: "xmark.circle", shortcut: "mod+backspace", disabled: !canApprove, onSelect: () => decideByShortcut(false) },
          { type: "separator" },
          { label: "返回上一处", symbol: "arrow.left", shortcut: "mod+[", onSelect: () => { if (originStack().length > 0) popOriginBack(); else closeDetail(); } },
          { label: "新建专员…", symbol: "person.badge.plus", onSelect: () => openBotForm() },
          { type: "separator" },
          { label: "设置…", symbol: "gearshape", shortcut: "mod+,", onSelect: () => openSettings() },
        ],
      },
      {
        label: "前往",
        submenu: [
          { label: "任务工作区", symbol: "square.grid.2x2", shortcut: "alt+1", checked: view() === "tasks", onSelect: openTaskView },
          { label: "此刻", symbol: "sparkles", shortcut: "alt+2", checked: view() === "now", onSelect: openNow },
          { label: "专员团队", symbol: "person.3", shortcut: "alt+3", checked: view() === "hive", onSelect: openHive },
          { label: "自动化", symbol: "clock", shortcut: "alt+4", checked: view() === "automations", onSelect: openAutomations },
          { label: "治理", symbol: "shield", shortcut: "alt+5", checked: view() === "governance", onSelect: openGovernance },
        ],
      },
      {
        label: "助手团队",
        submenu: [
          { label: "打开此刻", symbol: "sparkles", onSelect: openNow },
          { label: "打开助手团队", symbol: "person.3", checked: view() === "hive", onSelect: openHive },
          { label: "打开自动化", symbol: "clock", checked: view() === "automations", onSelect: openAutomations },
          { label: "回到任务工作区", symbol: "square.grid.2x2", checked: view() === "tasks", onSelect: openTaskView },
          { type: "separator" },
          { label: "新建专员…", symbol: "person.badge.plus", onSelect: () => openBotForm() },
          { label: "助手市场…", symbol: "bag", onSelect: openMarket },
          { type: "separator" },
          ...bots().map((b) =>
            b.id === "assistant"
              ? { label: "派活给中枢（自动分工）…", onSelect: () => { openTaskView(); setTargetBot(null); focusComposer(); } }
              : { label: `派活给 ${b.name}…`, onSelect: () => { openTaskView(); setTargetBot(b.id); focusComposer(); } },
          ),
        ],
      },
      {
        label: "视图",
        submenu: [
          { label: "全部任务", shortcut: "mod+1", checked: filter() === "all" && noBot, onSelect: () => setFilter("all") },
          { label: "待批准", shortcut: "mod+2", checked: filter() === "approval" && noBot, onSelect: () => setFilter("approval") },
          { label: "进行中", shortcut: "mod+3", checked: filter() === "running" && noBot, onSelect: () => setFilter("running") },
          { label: "已结束", shortcut: "mod+4", checked: filter() === "done" && noBot, onSelect: () => setFilter("done") },
          { type: "separator" },
          { label: "上一项任务", shortcut: "alt+up", onSelect: () => stepSelection(-1) },
          { label: "下一项任务", shortcut: "alt+down", onSelect: () => stepSelection(1) },
          { type: "separator" },
          {
            label: "按专员筛选",
            submenu: bots().map((b) => ({
              label: b.name,
              checked: view() === "tasks" && botFilter() === b.id,
              onSelect: () => {
                openTaskView();
                botFilter.set(botFilter() === b.id ? null : b.id);
              },
            })),
          },
        ],
      },
    ]);
    cleanup(() => Menu.setApplicationMenu(null));
  });
}
