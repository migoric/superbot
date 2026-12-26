import { taskFromRecord } from "./board-store";
/**
 * 任务动作：审批/拒绝、取消、置顶、归档与撤销、重命名、重派与接着交代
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
import {  HOST_PHONE, actionError, applyLocalMeta, archivedCache, botFilter, connection, filter, isHttpClientError, isTaskActive, loadTaskDetail, messageOf, query, refresh, selectedId, selectedTask, syncError, taskDetails, tasks, visibleTasks  } from "./board-store";
import { detailMode, detailOpen, selectTask, view } from "./navigation-store";
import { draft, focusComposer, sending, setTargetBot } from "./dispatch-store";
import { bots } from "./bots-store";

export const followUpSending = signal(false);

export const followUpError = signal<string | null>(null);
/** 准则页操作（如撤销记忆）失败时的行内提示 */


export const archivingFailed = signal(false);
/** 批量归档当前已加载列表里所有未归档的失败任务（每批并发 8 条，完成后统一刷新） */

export async function archiveFailedTasks(): Promise<number> {
  if (isViewer()) {
    actionError.set("当前是只读角色，不能归档任务");
    return 0;
  }
  if (archivingFailed()) return 0;
  const targets = tasks().filter((t) => t.state === "failed" && !t.archived);
  if (targets.length === 0) return 0;
  archivingFailed.set(true);
  try {
    for (let i = 0; i < targets.length; i += 8) {
      await Promise.all(
        targets.slice(i, i + 8).map((t) => postTaskMeta(t.id, { archived: true }).catch(() => null)),
      );
    }
    await refresh();
    const ids = targets.map((t) => t.id);
    showToast({
      kind: "success",
      title: `已归档 ${targets.length} 条失败任务`,
      description: "可在「归档」筛选里查看，误归档可一键撤销",
      duration: 9000,
      actionLabel: "撤销",
      onAction: () => {
        void restoreArchivedTasks(ids);
      },
    });
    return targets.length;
  } finally {
    archivingFailed.set(false);
  }
}

/** 批量取消归档（供归档通知的「撤销」按钮调用；每批并发 8 条，完成后统一刷新） */

export async function restoreArchivedTasks(ids: string[]): Promise<number> {
  if (isViewer() || ids.length === 0) return 0;
  for (let i = 0; i < ids.length; i += 8) {
    await Promise.all(
      ids.slice(i, i + 8).map((id) => postTaskMeta(id, { archived: false }).catch(() => null)),
    );
  }
  await refresh();
  showToast({ kind: "info", title: `已恢复 ${ids.length} 条任务`, duration: 3500 });
  return ids.length;
}

/** 把选段整理成单行内联引用，追加到已有草稿末尾（追问输入框是单行输入，内联引用不会撑破行内编辑）。 */

export function approveSelected() {
  const t = selectedTask();
  if (t && t.state === "needs_approval") approve(t.id);
}


export function rejectSelected() {
  const t = selectedTask();
  if (t && t.state === "needs_approval") reject(t.id);
}

export async function continueTask(
  source: Task,
  text: string,
  opts?: { deliberate?: boolean; botIds?: string[] },
): Promise<void> {
  const q = text.trim();
  if (!q || followUpSending()) return;
  if (isViewer()) {
    followUpError.set("当前是只读角色，不能派活或续派；可添加协作备注");
    return;
  }
  followUpSending.set(true);
  followUpError.set(null);
  try {
    const res = await postDispatch(q, {
      contextId: source.contextId ?? source.id,
      source: opts?.deliberate ? "roundtable-more" : "followup",
      ...(opts?.deliberate ? { deliberate: true, ...(opts.botIds ? { botIds: opts.botIds } : {}) } : {}),
      ...(!opts?.deliberate && source.codeOpts ? { codeOpts: source.codeOpts } : {}),
    });
    if (view() !== "tasks" && !HOST_PHONE) view.set("tasks");
    filter.set("all");
    botFilter.set(null);
    query.set("");
    detailMode.set("doc");
    selectedId.set(res.taskId);
    detailOpen.set(true);
    await refresh();
    await loadTaskDetail(res.taskId);
  } catch (e) {
    followUpError.set(messageOf(e));
    if (!isHttpClientError(e)) {
      connection.set("offline");
      syncError.set(messageOf(e));
    }
  } finally {
    followUpSending.set(false);
  }
}

/** 失败任务的「再派一次」：按原始 taskText（而非可能被重命名/截断的 title）+ 原 codeOpts/附件/点名专员重发。
 * superdesk 没有原地重试的端点，所以不假装原地重试——新任务会被选中，旧记录留在列表里。
 */

export async function redispatch(id: string): Promise<void> {
  const t = tasks().find((x) => x.id === id);
  if (!t || sending()) return;
  if (isViewer()) {
    actionError.set("当前是只读角色，不能再派一次");
    return;
  }
  sending.set(true);
  try {
    const rec = await fetchTask(id).catch(() => taskDetails()[id]);
    const bb = rec?.spec?.options?.blackboard;
    const originalText = (rec?.taskText ?? bb?.taskText ?? t.taskText ?? "").trim() || t.title;
    const codeOpts = rec?.codeOpts ?? t.codeOpts;
    const attachments = bb?.attachmentInputs?.filter((a) => a && typeof a.name === "string" && typeof a.text === "string");
    const res = await postDispatch(originalText, {
      ...(t.contextId ? { contextId: t.contextId } : {}),
      ...(codeOpts && Object.keys(codeOpts).length > 0 ? { codeOpts } : {}),
      ...(bb?.botId ? { botId: bb.botId } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    });
    if (filter() === "done" || filter() === "approval" || filter() === "archived") {
      filter.set("all");
      botFilter.set(null);
    }
    selectedId.set(res.taskId);
    await refresh();
  } catch (e) {
    connection.set("offline");
    syncError.set(messageOf(e));
  } finally {
    sending.set(false);
  }
}

/** 「按此计划执行」：plan 结果一键切 edit 模式，带同 contextId（自动带 HANDOFF 交接）与锁定 codeOpts 重新派给鲁班 */

export async function executePlan(id: string): Promise<void> {
  const t = tasks().find((x) => x.id === id);
  if (!t || sending() || !canExecutePlan(t)) return;
  if (isViewer()) {
    actionError.set("当前是只读角色，不能执行计划");
    return;
  }
  sending.set(true);
  actionError.set(null);
  try {
    const rec = await fetchTask(id).catch(() => taskDetails()[id]);
    const bb = rec?.spec?.options?.blackboard;
    const originalText = (rec?.taskText ?? bb?.taskText ?? t.taskText ?? "").trim() || t.title;
    const baseOpts = rec?.codeOpts ?? bb?.codeOpts ?? t.codeOpts ?? {};
    const codeOpts = { ...baseOpts, mode: "edit" };
    const res = await postDispatch(`按上一轮给出的实施方案落地执行（原始需求：${originalText.slice(0, 600)}）`, {
      ...(t.contextId ? { contextId: t.contextId } : {}),
      codeOpts,
      botId: t.botId && t.botId !== "assistant" ? t.botId : "coder",
    });
    if (filter() === "done" || filter() === "approval" || filter() === "archived") {
      filter.set("all");
      botFilter.set(null);
    }
    selectedId.set(res.taskId);
    detailOpen.set(true);
    await refresh();
  } catch (e) {
    actionError.set(messageOf(e));
    if (!isHttpClientError(e)) {
      connection.set("offline");
      syncError.set(messageOf(e));
    }
  } finally {
    sending.set(false);
  }
}

/** 「编辑后重派」：把原任务的原文、点名专员与附件填回输入框，交给用户改完再手动发出（不自动派单） */

export async function prepareRedispatchEdit(id: string): Promise<void> {
  const t = tasks().find((x) => x.id === id);
  if (!t || isViewer()) return;
  const rec = await fetchTask(id).catch(() => taskDetails()[id]);
  const bb = rec?.spec?.options?.blackboard;
  const originalText = (rec?.taskText ?? bb?.taskText ?? t.taskText ?? "").trim() || t.title;
  draft.set(originalText);
  const botId = bb?.botId;
  setTargetBot(botId && bots().some((b) => b.id === botId) ? botId : null);
  view.set("tasks");
  filter.set("all");
  botFilter.set(null);
  query.set("");
  selectTask(id);
  focusComposer();
}


async function decide(id: string, allow: boolean, reason?: string): Promise<boolean> {
  const task = tasks().find((t) => t.id === id);
  if (!task || task.pending.length === 0) return false;
  if (isViewer()) {
    const msg = "只读成员不能审批任务，可在任务详情里添加协作备注";
    syncError.set(msg);
    actionError.set(msg);
    return false;
  }
  if (!canApproveTask(task)) {
    const msg = approvalBlockReason(task);
    syncError.set(msg);
    actionError.set(msg);
    return false;
  }
  actionError.set(null);
  const decisions: Record<string, boolean> = {};
  for (const p of task.pending) decisions[p.id] = allow;
  try {
    await postDecision(id, decisions, HOST_PHONE ? "phone" : "mac", reason);
    hapticNotify(allow ? "success" : "warning");
    taskDetails.update((m) => {
      const next = { ...m };
      delete next[id];
      return next;
    });
    await refresh();
    await loadTaskDetail(id);
    return true;
  } catch (e) {
    hapticNotify("error");
    if (!isHttpClientError(e)) connection.set("offline");
    syncError.set(messageOf(e));
    actionError.set(messageOf(e));
    return false;
  }
}

/** 右缘悬浮工作台里的批准 / 拒绝：不跳主窗口，直接返回成败供卡片原地反馈 */

export async function decideEdgeApproval(id: string, allow: boolean): Promise<boolean> {
  return decide(id, allow);
}


export function approve(id: string) {
  void decide(id, true);
}


export function reject(id: string) {
  void decide(id, false);
}

/** 拒绝并把修改意见作为 reason 传给 agentia 审批恢复链路（模型续跑时收到「审批被拒绝：原因」） */

export function rejectWithReason(id: string, reason: string) {
  if (!reason.trim()) return;
  void decide(id, false, reason.trim());
}


export async function cancelTask(id: string): Promise<void> {
  if (taskCancelling()) return;
  const t = tasks().find((x) => x.id === id);
  if (!t || !isTaskActive(t)) return;
  if (isViewer()) {
    actionError.set("当前是只读角色，不能取消任务");
    return;
  }
  taskCancelling.set(id);
  actionError.set(null);
  try {
    await postCancelTask(id);
    taskDetails.update((m) => {
      const next = { ...m };
      delete next[id];
      return next;
    });
    await refresh();
    await loadTaskDetail(id);
  } catch (e) {
    if (isHttpClientError(e)) actionError.set(messageOf(e));
    else {
      connection.set("offline");
      syncError.set(messageOf(e));
    }
  } finally {
    taskCancelling.set(null);
  }
}

export const taskCancelling = signal<string | null>(null);


export async function togglePinTask(id: string): Promise<void> {
  if (isViewer()) {
    actionError.set("当前是只读角色，不能置顶或取消置顶任务");
    return;
  }
  const t = tasks().find((x) => x.id === id);
  if (!t) return;
  const next = !t.pinned;
  applyLocalMeta(id, { pinned: next });
  actionError.set(null);
  try {
    await postTaskMeta(id, { pinned: next });
  } catch (e) {
    applyLocalMeta(id, { pinned: !next });
    actionError.set(messageOf(e));
  }
}


export async function toggleArchiveTask(id: string): Promise<void> {
  if (isViewer()) {
    actionError.set("当前是只读角色，不能归档或取消归档任务");
    return;
  }
  const t = tasks().find((x) => x.id === id);
  if (!t) return;
  const next = !t.archived;
  applyLocalMeta(id, { archived: next });
  archivedCache.update((list) => {
    const rest = list.filter((x) => x.id !== id);
    return next ? [{ ...t, archived: true }, ...rest] : rest;
  });
  actionError.set(null);
  try {
    await postTaskMeta(id, { archived: next });
    if (next && selectedId() === id) {
      const rest = visibleTasks().filter((x) => x.id !== id);
      selectedId.set(rest[0]?.id ?? null);
    }
  } catch (e) {
    applyLocalMeta(id, { archived: !next });
    actionError.set(messageOf(e));
  }
}


export function openRenameTask(id: string): void {
  if (isViewer()) {
    actionError.set("当前是只读角色，不能重命名任务");
    return;
  }
  const t = tasks().find((x) => x.id === id) ?? (taskDetails()[id] ? taskFromRecord(taskDetails()[id]) : undefined);
  if (!t) return;
  taskRenameDraft.set(t.customTitle?.trim() || t.title);
  taskRenamingId.set(id);
  actionError.set(null);
}


export function closeRenameTask(): void {
  if (taskRenameSaving()) return;
  taskRenamingId.set(null);
}


export async function submitRenameTask(): Promise<void> {
  if (isViewer()) {
    actionError.set("当前是只读角色，不能重命名任务");
    return;
  }
  const id = taskRenamingId();
  const title = taskRenameDraft().trim();
  if (!id || taskRenameSaving()) return;
  if (!title) {
    actionError.set("任务名字不能为空");
    return;
  }
  taskRenameSaving.set(true);
  actionError.set(null);
  try {
    await postTaskMeta(id, { title });
    applyLocalMeta(id, { customTitle: title, title });
    taskDetails.update((m) => (m[id] ? { ...m, [id]: { ...m[id], customTitle: title } } : m));
    taskRenamingId.set(null);
  } catch (e) {
    actionError.set(messageOf(e));
  } finally {
    taskRenameSaving.set(false);
  }
}

export const taskRenamingId = signal<string | null>(null);

export const taskRenameDraft = signal("");

export const taskRenameSaving = signal(false);
