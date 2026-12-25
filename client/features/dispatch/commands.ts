import { cleanup, effect, keymap } from "nsh";
import { Menu } from "nsh/desktop";
import {
  approveSelected,
  botFilter,
  botFormOpen,
  bots,
  filter,
  focusComposer,
  focusSearch,
  marketOpen,
  openAutomations,
  openHive,
  openMarket,
  openQuick,
  openSettings,
  openTaskView,
  paletteOpen,
  quickOpen,
  rejectSelected,
  selectedTask,
  settingsOpen,
  setFilter,
  setTargetBot,
  togglePalette,
  view,
} from "../state/store";

/** 全局批准/拒绝快捷键只在任务工作区、且没有任何弹窗抢焦点时生效（输入框打字也绝不触发） */
export function taskApprovalShortcutAllowed(): boolean {
  return (
    view() === "tasks" &&
    !paletteOpen() &&
    !quickOpen() &&
    !settingsOpen() &&
    !marketOpen() &&
    !botFormOpen()
  );
}

/**
 * 命令只定义一次：键盘快捷键、菜单栏、右键菜单都调用 store 里同一个动作。
 * 菜单栏是原生 NSMenu（Window / Edit / 应用菜单由 NSH 补齐），快捷键在菜单里看得见。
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
    const unbindApproval = keymap.bind(
      {
        "mod+enter": () => {
          if (taskApprovalShortcutAllowed()) approveSelected();
        },
        "mod+backspace": () => {
          if (taskApprovalShortcutAllowed()) rejectSelected();
        },
      },
      { when: "notEditing" },
    );
    cleanup(unbind);
    cleanup(unbindApproval);
  });

  effect(() => {
    const current = selectedTask();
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
          { label: "设置…", symbol: "gearshape", shortcut: "mod+,", onSelect: () => openSettings() },
          { type: "separator" },
          { label: "批准当前任务", symbol: "checkmark.circle", shortcut: "mod+enter", disabled: !canApprove, onSelect: approveSelected },
          { label: "拒绝当前任务", symbol: "xmark.circle", shortcut: "mod+backspace", disabled: !canApprove, onSelect: rejectSelected },
        ],
      },
      {
        label: "助手团队",
        submenu: [
          { label: "打开助手团队", symbol: "person.3", checked: view() === "hive", onSelect: openHive },
          { label: "打开自动化", symbol: "clock", checked: view() === "automations", onSelect: openAutomations },
          { label: "回到任务工作区", symbol: "square.grid.2x2", checked: view() === "tasks", onSelect: openTaskView },
          { type: "separator" },
          { label: "助手市场…", symbol: "bag", onSelect: openMarket },
          { type: "separator" },
          ...bots().map((b) =>
            b.id === "assistant"
              ? { label: "派活给小助（自动分工）…", onSelect: () => { openTaskView(); setTargetBot(null); focusComposer(); } }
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
