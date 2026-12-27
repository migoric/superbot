/**
 * 视图导航与面板开合：顶层视图、详情抽屉/双栏状态与 ⌘K 面板开合
 * 拆分自原 store.ts（按领域内聚，跨模块依赖显式 import；对外统一门面见 ./store.ts）。
 */
import {
  signal,
} from "nsh";


import { lazyBoard } from "./store-bus";
import { matchesTaskSearch } from "../core/protocol/board-filter";
import { botById } from "./bots-store";
import { collabState } from "./collab";
import type { FilterId } from "../core/protocol/task-model";
const botFilter = lazyBoard("botFilter");
const filter = lazyBoard("filter");
const loadTaskDetail = lazyBoard("loadTaskDetail");
const onlyMine = lazyBoard("onlyMine");
const query = lazyBoard("query");
const refresh = lazyBoard("refresh");
const refreshAutomationsNow = lazyBoard("refreshAutomationsNow");
const refreshGovernance = lazyBoard("refreshGovernance");
const selectedId = lazyBoard("selectedId");
const tasks = lazyBoard("tasks");
const archivedCache = lazyBoard("archivedCache");
export type ViewId = "now" | "tasks" | "hive" | "automations" | "governance";

export const view = signal<ViewId>("tasks");

const VIEW_LABEL: Record<ViewId, string> = {
  tasks: "任务",
  now: "此刻",
  hive: "专员",
  automations: "自动化",
  governance: "治理",
};

/** 非任务页跳入任务详情前的来源快照，供「‹ 返回此刻 / 专员」原路恢复 */
export interface NavOrigin {
  view: ViewId;
  filter: FilterId;
  botFilter: string | null;
  query: string;
  onlyMine: boolean;
  label: string;
}

export const originStack = signal<NavOrigin[]>([]);

/** 「此刻」右栏当前聚焦展示的待批任务 id，供 ⌘⏎ / 上下键切卡统一作用域 */
export const nowFocusApprovalTaskId = signal<string | null>(null);

function clearOrigin() {
  if (originStack().length > 0) originStack.set([]);
}

export function openHive() {
  clearOrigin();
  view.set("hive");
  botFilter.set(null);
  void refresh();
}

export function openNow() {
  clearOrigin();
  view.set("now");
}


export function openTaskView() {
  clearOrigin();
  view.set("tasks");
}

export function openGovernance() {
  clearOrigin();
  view.set("governance");
  botFilter.set(null);
  void refreshGovernance();
}

export function openAutomations() {
  clearOrigin();
  view.set("automations");
  botFilter.set(null);
  void refreshAutomationsNow();
}

// ---------------------------------------------------------------- 蜂巢

export const paletteOpen = signal(false);

export const paletteQuery = signal("");

// ---------------------------------------------------------------- 视图：任务 / 蜂巢

/** 桌面端主区：任务工作区（列表 + 详情）/ 蜂巢（专员的蜂窝地图）/ 自动化（定时任务）/ 治理（六图策略层） */


export function openPalette() {
  paletteQuery.set("");
  paletteOpen.set(true);
}


export function closePalette() {
  paletteOpen.set(false);
  paletteQuery.set("");
}


export function togglePalette() {
  if (paletteOpen()) closePalette();
  else openPalette();
}

// ---------------------------------------------------------------- 新建 bot

export const detailOpen = signal(false);
/** 桌面端点了「返回」后不再自动兜底选中列表第一条；用户主动点任务时重置 */

export const detailDismissed = signal(false);
/** 详情页的两种读法：文档（规格带 / 步骤 / 结果）/ 会话（多 agent 会话流） */

export const detailMode = signal<"doc" | "session">("doc");

export type DetailTabId = "result" | "process" | "changes" | "collab";
export const detailTab = signal<DetailTabId>("result");

export function setDetailMode(mode: "doc" | "session") {
  detailMode.set(mode);
}
/** 每秒加一，用来重算「跑了多久」 */

export function closeDetail() {
  detailOpen.set(false);
  detailDismissed.set(true);
}

function taskVisibleUnder(id: string, f: FilterId, bot: string | null, qRaw: string, mine: boolean): boolean {
  const all = [...tasks(), ...archivedCache()];
  const t = all.find((x) => x.id === id);
  // 不在本地已加载页里（可能是更早未分页任务）：不贸然保留筛选，交给打开后按无筛选呈现
  if (!t) return false;
  if (bot && t.botId !== bot) return false;
  if (f === "archived") {
    if (!t.archived) return false;
  } else {
    if (t.archived) return false;
    if (f === "approval" && t.state !== "needs_approval") return false;
    if (f === "running" && t.state !== "running" && t.state !== "queued") return false;
    if (f === "done" && t.state !== "done" && t.state !== "failed") return false;
  }
  const q = qRaw.trim().toLowerCase();
  if (q && !matchesTaskSearch(t, q, botById(t.botId))) return false;
  if (mine) {
    const myId = collabState()?.me.id ?? "host-owner";
    if ((t.collab?.assigneeId ?? null) !== myId) return false;
  }
  return true;
}

/**
 * 从「此刻 / 专员 / 自动化」或搜索弹窗打开一条任务：
 * - 非任务页跳入时记录来源到 originStack，详情顶栏可「‹ 返回此刻」原路恢复；
 * - 当前筛选没有挡住目标任务时保留筛选，挡住时才临时放开并把旧筛选一并放进 originStack 供恢复。
 */
export function openTaskInWorkspace(id: string) {
  const prevView = view();
  const prevFilter = filter();
  const prevBot = botFilter();
  const prevQuery = query();
  const prevOnlyMine = onlyMine();
  const visible = taskVisibleUnder(id, prevFilter, prevBot, prevQuery, prevOnlyMine);
  const viewChanged = prevView !== "tasks";

  if (viewChanged || !visible) {
    const label = prevView === "tasks" ? "之前的筛选" : VIEW_LABEL[prevView];
    originStack.update((s) => [...s.slice(-7), {
      view: prevView,
      filter: prevFilter,
      botFilter: prevBot,
      query: prevQuery,
      onlyMine: prevOnlyMine,
      label,
    }]);
  }
  if (!visible) {
    filter.set("all");
    botFilter.set(null);
    query.set("");
    onlyMine.set(false);
  }
  view.set("tasks");
  detailDismissed.set(false);
  detailTab.set("result");
  selectedId.set(id);
  detailOpen.set(true);
  void loadTaskDetail(id);
}

/** 恢复最近一次跨页跳入或临时放开筛选前的现场 */
export function popOriginBack() {
  const stack = originStack();
  const last = stack[stack.length - 1];
  if (!last) return;
  originStack.set(stack.slice(0, -1));
  filter.set(last.filter);
  botFilter.set(last.botFilter);
  query.set(last.query);
  onlyMine.set(last.onlyMine);
  view.set(last.view);
  detailOpen.set(true);
}


export function openTaskInDesktop(id: string) {
  openTaskInWorkspace(id);
}

/** 从蜂巢跳到某条任务：回到任务工作区、清掉筛选并打开它的详情 */

export function openTaskFromHive(id: string) {
  openTaskInWorkspace(id);
}


// ---------------------------------------------------------------- 助手市场（对照 Mira）


export function selectTask(id: string) {
  detailDismissed.set(false);
  detailTab.set("result");
  selectedId.set(id);
  detailOpen.set(true);
  void loadTaskDetail(id);
}

/** 从任务详情返回上级（此刻 / 任务列表）：收起详情并暂停自动兜底选中第一条 */

export const phoneManageOpen = signal(false);
/** 是否还能从服务端翻更早的任务 */
