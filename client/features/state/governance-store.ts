/**
 * 治理与权限记忆：网关/审计/记忆策略信号、记忆增删与工具/目录信任开关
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
import { messageOf, refreshBotsNow, refreshGovernance } from "./board-store";

export const governanceError = signal<string | null>(null);
/** 手机端底部主 Tab 是否停在「管理」页（管理页打开时轮询也拉 automations） */

export const gatewayPolicy = signal<GatewayPolicyDto | null>(null);

export const auditData = signal<AuditDto | null>(null);

export const memoryData = signal<MemoryDto | null>(null);
/** 蜂巢里点选的专员；null = 右侧显示「此刻的蜂巢」 */


export const memoryAdding = signal(false);

/** 准则页显式记一条偏好/事实：POST /memory → 刷新记忆列表（后端自动过滤敏感凭据，相关任务自动召回） */

export async function addMemoryFact(text: string, kind?: MemoryKind): Promise<boolean> {
  const q = text.trim();
  if (!q || memoryAdding()) return false;
  memoryAdding.set(true);
  governanceError.set(null);
  try {
    await postMemoryFact(q, undefined, kind);
    await refreshGovernance();
    return true;
  } catch (e) {
    governanceError.set(messageOf(e));
    return false;
  } finally {
    memoryAdding.set(false);
  }
}


export const memoryRevoking = signal<string | null>(null);
/** 准则页撤销一条记忆：POST /memory/revoke → 刷新记忆/规矩名单/行为记录 */

export async function revokeMemoryEntry(key: string): Promise<void> {
  if (memoryRevoking() !== null) return;
  memoryRevoking.set(key);
  governanceError.set(null);
  try {
    await revokeMemory(key);
    await Promise.all([refreshGovernance(), refreshBotsNow()]);
  } catch (e) {
    governanceError.set(messageOf(e));
  } finally {
    memoryRevoking.set(null);
  }
}

// 按工具逐项显式放权：开启必须先展开二次确认面板，收回立即生效

export const trustSaving = signal<string | null>(null);

export const trustConfirmTool = signal<string | null>(null);
/** 编程任务正在二次确认的项目目录（与工具级确认互斥，一次只展开一张确认卡） */

export const trustConfirmCwd = signal<string | null>(null);


export function cancelTrustConfirm(): void {
  trustConfirmTool.set(null);
  trustConfirmCwd.set(null);
}


async function applyTrustChange(tool: string, enabled: boolean, cwd?: string): Promise<void> {
  if (trustSaving() !== null) return;
  trustSaving.set(tool === "code_agent" && cwd ? `code_agent:${cwd}` : tool);
  governanceError.set(null);
  try {
    await postGatewayTrust(tool, enabled, cwd);
    cancelTrustConfirm();
    await refreshGovernance();
  } catch (e) {
    governanceError.set(messageOf(e));
  } finally {
    trustSaving.set(null);
  }
}


export function requestTrustToggle(tool: string, currentlyEnabled: boolean): void {
  if (tool === "code_agent" || trustSaving() !== null) return;
  if (currentlyEnabled) {
    cancelTrustConfirm();
    void applyTrustChange(tool, false);
    return;
  }
  // 开启前必须由本人显式确认；再次拨动同一开关取消确认
  trustConfirmCwd.set(null);
  trustConfirmTool.set(trustConfirmTool() === tool ? null : tool);
}


export async function confirmTrustEnable(tool: string): Promise<void> {
  await applyTrustChange(tool, true);
}


export function requestCodeCwdToggle(cwd: string, currentlyEnabled: boolean): void {
  if (trustSaving() !== null) return;
  if (currentlyEnabled) {
    cancelTrustConfirm();
    void applyTrustChange("code_agent", false, cwd);
    return;
  }
  trustConfirmTool.set(null);
  trustConfirmCwd.set(trustConfirmCwd() === cwd ? null : cwd);
}


export async function confirmCodeCwdEnable(cwd: string): Promise<void> {
  await applyTrustChange("code_agent", true, cwd);
}

// ---------------------------------------------------------------- 自动化（定时任务，对照 Mira）
