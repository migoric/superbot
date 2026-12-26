/**
 * 视图导航与面板开合：顶层视图、详情抽屉/双栏状态与 ⌘K 面板开合
 * 拆分自原 store.ts（按领域内聚，跨模块依赖显式 import；对外统一门面见 ./store.ts）。
 */
import { computed, effect, signal, Notifications, type InputRef } from "nsh";
import { platform } from "nsh";
import { hapticNotify } from "../../ui/foundation/native.ts";
import { dismissToast, showToast } from "../../ui/toast";
import { edgeEnabled, edgeFocusTaskId, edgePresentNonce, edgeWorkbenchOpen } from "../edge/edge-state";
import { attachmentsPayload, clearAttachments } from "../core/attachments";
import { applyRemoteNotify } from "./remote-push";
import {
  postMemoryFact,
  deleteAutomation,
  deleteBotRule,
  deleteCoderCredential,
  fetchAutomations,
  fetchBoard,
  fetchBots,
  fetchAppSettings,
  fetchCodeDefaults,
  fetchCoders,
  fetchHive,
  fetchProjects,
  fetchAudit,
  fetchGatewayPolicy,
  fetchMemory,
  fetchMarket,
  fetchSuggestions,
  fetchTask,
  revokeMemory,
  patchAutomation,
  patchBot,
  patchAppSettings,
  patchCodeDefaults,
  postAutomation,
  postAutomationRun,
  postAutomationStructured,
  postAutomationToggle,
  postBot,
  postCancelTask,
  postCoderCredential,
  postDecision,
  postDispatch,
  postGatewayTrust,
  postMarketInstall,
  postRoute,
  postTaskMeta,
  type AuditDto,
  type AutomationDto, type AutomationPrecheckDto,
  type AutomationScheduleDto,
  type CodeDefaultsDto,
  type NotificationPrefsDto,
  type NotificationScope,
  type CodeOptsDto,
  type ProjectDto,
  type BotDto,
  type CoderDto,
  type CoderCredentialsDto,
  type CodersPayload,
  type GatewayPolicyDto,
  type MemoryDto,
  type MemoryKind,
  type ContentBlock,
  type DeliberationViewDto,
  type HiveBotDto,
  type HiveResponse,
  type MarketDto,
  type RecentDto,
  type RoutePlanDto,
  type RuleDto,
  type TaskRecord,
  type TemplateDto,
  type TraceEvent,
  type TraceSpan,
} from "../core/api";
import {
  fromDto,
  canExecutePlan,
  ROUTER_BOT,
  projectName,
  toTask as toTaskModel,
  type TaskState,
  type Connection,
  type Task,
  type Bot,
  type FilterId,
  type BotMood
} from "../core/task-model";
import {
  applyCodersPayload,
  coders,
  closeCoderKeyDialog,
  refreshCodersNow,
} from "./coder-keys";
import { approvalBlockReason, authError, canApproveTask, collabState, isCollabOwner, isViewer, refreshCollabState } from "./collab";
import { botFilter, filter, loadTaskDetail, query, refresh, refreshAutomationsNow, refreshGovernance, selectedId } from "./board-store";

export type ViewId = "now" | "tasks" | "hive" | "automations" | "governance";

export const view = signal<ViewId>("tasks");

export function openHive() {
  view.set("hive");
  botFilter.set(null);
  void refresh();
}

export function openNow() {
  view.set("now");
}


export function openTaskView() {
  view.set("tasks");
}

export function openGovernance() {
  view.set("governance");
  botFilter.set(null);
  void refreshGovernance();
}

export function openAutomations() {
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

export function setDetailMode(mode: "doc" | "session") {
  detailMode.set(mode);
}
/** 每秒加一，用来重算「跑了多久」 */

export function closeDetail() {
  detailOpen.set(false);
  detailDismissed.set(true);
}

/** 从「此刻」或其它页面打开一条任务：切到任务工作区、清掉可能把它藏掉的筛选并打开详情 */

export function openTaskInWorkspace(id: string) {
  view.set("tasks");
  filter.set("all");
  botFilter.set(null);
  query.set("");
  detailDismissed.set(false);
  selectedId.set(id);
  detailOpen.set(true);
  void loadTaskDetail(id);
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
  selectedId.set(id);
  detailOpen.set(true);
  void loadTaskDetail(id);
}

/** 从任务详情返回上级（此刻 / 任务列表）：收起详情并暂停自动兜底选中第一条 */

export const phoneManageOpen = signal(false);
/** 是否还能从服务端翻更早的任务 */
