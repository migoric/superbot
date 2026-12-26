/**
 * 设置与通知：设置弹窗、编程默认参数、通知偏好与系统/Toast 提醒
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
import { tasks } from "./board-store";
import { openTaskInDesktop, openTaskInWorkspace } from "./navigation-store";
import { redispatch } from "./task-actions";


export const settingsOpen = signal(false);

export const settingsTab = signal<"model" | "code" | "general" | "collab">("model");

export const codeEngine = signal("auto");

export const codeMode = signal("edit");

export const codeCwd = signal("");

export const codeDefaultsSaving = signal(false);

export const codeDefaultsError = signal<string | null>(null);

export const projectOptions = signal<ProjectDto[]>([]);

let projectsLoaded = false;


export async function loadProjectsOnce(): Promise<void> {
  if (projectsLoaded) return;
  projectsLoaded = true;
  const list = await fetchProjects().catch(() => [] as ProjectDto[]);
  projectOptions.set(list);
}


export function openSettings(tab?: "model" | "code" | "general" | "collab"): void {
  const target = tab ?? (isCollabOwner() ? "code" : "collab");
  settingsTab.set(target === "code" && !isCollabOwner() ? "collab" : target);
  settingsOpen.set(true);
  void refreshCollabState();
  void loadProjectsOnce();
  void refreshCodersNow();
}


export function closeSettings(): void {
  settingsOpen.set(false);
  closeCoderKeyDialog();
}


function applyCodeDefaults(d: CodeDefaultsDto): void {
  if (["auto", "claude", "codex", "kimi", "deepseek"].includes(d.engine)) codeEngine.set(d.engine);
  if (d.mode === "edit" || d.mode === "plan") codeMode.set(d.mode);
  if (typeof d.cwd === "string") codeCwd.set(d.cwd);
}

// 系统通知偏好：存 superdesk settings.json 的 notifications 字段，跨重启沿用

export const notificationPrefs = signal<NotificationPrefsDto>({ enabled: true, scope: "all" });

export const notificationPrefsSaving = signal(false);

export const notificationPrefsError = signal<string | null>(null);
/** 启动时是否已从 superdesk 成功拉到落盘设置（未拉到前不冒充「已自动保存」） */

export const settingsHydrated = signal(false);


function applyNotificationPrefs(p: NotificationPrefsDto): void {
  if (typeof p.enabled === "boolean") notificationPrefs.set({ enabled: p.enabled, scope: notificationPrefs().scope });
  if (p.scope === "all" || p.scope === "approval" || p.scope === "attention") {
    notificationPrefs.set({ enabled: notificationPrefs().enabled, scope: p.scope });
  }
}

/** App 挂载时从 superdesk 拉一次落盘偏好；只在挂载 effect 里调用一次，不随轮询覆盖用户点击 */

export async function hydrateCodeDefaults(): Promise<void> {
  const { ensureApiBaseHydrated } = await import("../core/api");
  await ensureApiBaseHydrated();
  const all = await fetchAppSettings().catch(() => null);
  if (all) {
    applyCodeDefaults(all.codeDefaults);
    applyNotificationPrefs(all.notifications);
    applyRemoteNotify(all.remoteNotify);
    settingsHydrated.set(true);
    return;
  }
  // 兼容尚未提供 /settings 的旧后端
  const d = await fetchCodeDefaults().catch(() => null);
  if (d) {
    applyCodeDefaults(d);
    settingsHydrated.set(true);
  }
}


let notifSaveChain: Promise<void> = Promise.resolve();

let notifSavePending = 0;


function persistNotificationPrefsNow(): void {
  const snapshot: NotificationPrefsDto = { ...notificationPrefs() };
  notifSavePending += 1;
  notificationPrefsSaving.set(true);
  notificationPrefsError.set(null);
  notifSaveChain = notifSaveChain.then(async () => {
    try {
      const saved = await patchAppSettings({ notifications: snapshot });
      if (notifSavePending === 1) applyNotificationPrefs(saved.notifications);
    } catch (e) {
      notificationPrefsError.set(e instanceof Error ? e.message : String(e));
    } finally {
      notifSavePending -= 1;
      if (notifSavePending === 0) notificationPrefsSaving.set(false);
    }
  });
}


export function setNotificationEnabled(enabled: boolean): void {
  notificationPrefs.set({ ...notificationPrefs(), enabled });
  persistNotificationPrefsNow();
}


export function setNotificationScope(scope: NotificationScope): void {
  if (!notificationPrefs().enabled) return;
  notificationPrefs.set({ ...notificationPrefs(), scope });
  persistNotificationPrefsNow();
}


export type BannerKind = "approval" | "done" | "failed" | "cancelled";

/** 按应用内通知偏好过滤横幅（纯函数便于单测）：总开关优先，scope 决定提醒范围 */

export function bannerAllowedByPrefs(kind: BannerKind, prefs: NotificationPrefsDto = notificationPrefs()): boolean {
  if (!prefs.enabled) return false;
  if (prefs.scope === "approval") return kind === "approval";
  if (prefs.scope === "attention") return kind === "approval" || kind === "failed";
  return true;
}


let codeSaveChain: Promise<void> = Promise.resolve();

let codeSavePending = 0;

/** 串行队列发送 PATCH：连点几个 chip 时保证最后落盘的总是最后一次点击 */

function persistCodeDefaultsNow(): void {
  const snapshot: CodeDefaultsDto = { engine: codeEngine(), mode: codeMode(), cwd: codeCwd() };
  codeSavePending += 1;
  codeDefaultsSaving.set(true);
  codeDefaultsError.set(null);
  codeSaveChain = codeSaveChain.then(async () => {
    try {
      const saved = await patchCodeDefaults(snapshot);
      if (codeSavePending === 1) applyCodeDefaults(saved);
    } catch (e) {
      codeDefaultsError.set(e instanceof Error ? e.message : String(e));
    } finally {
      codeSavePending -= 1;
      if (codeSavePending === 0) codeDefaultsSaving.set(false);
    }
  });
}


export function setCodeEngine(id: string): void {
  codeEngine.set(id);
  persistCodeDefaultsNow();
}


export function setCodeMode(mode: string): void {
  codeMode.set(mode);
  persistCodeDefaultsNow();
}


export function setCodeCwd(cwd: string): void {
  codeCwd.set(cwd);
  persistCodeDefaultsNow();
}


export function resetCodeDefaults(): void {
  codeEngine.set("auto");
  codeMode.set("edit");
  codeCwd.set("");
  persistCodeDefaultsNow();
}


export function codeSummaryLabel(): string | null {
  if (codeEngine() === "auto" && codeMode() === "edit" && !codeCwd()) return null;
  const eng = codeEngine() === "auto" ? "自动选引擎" : codeEngine() === "claude" ? "Claude Code" : codeEngine() === "codex" ? "Codex" : codeEngine() === "kimi" ? "Kimi Code" : "DeepSeek";
  const mode = codeMode() === "plan" ? "只读方案" : "直接改";
  const cwd = codeCwd() ? projectName(codeCwd()) : "自动目录";
  return `${eng} · ${mode} · ${cwd}`;
}


export function activeCodeOpts(): CodeOptsDto | undefined {
  const out: CodeOptsDto = {
    ...(codeEngine() !== "auto" ? { engine: codeEngine() } : {}),
    ...(codeMode() !== "edit" ? { mode: codeMode() } : {}),
    ...(codeCwd() ? { cwd: codeCwd() } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

// ---------------------------------------------------------------- 任务管理：取消 / 置顶 / 归档 / 重命名 / 全文搜索


const lastNotifStatus = new Map<string, TaskState>();

const lastNotifAssignee = new Map<string, string | null>();

let notifBooted = false;

let notifListenerBound = false;


function notifyBanner(key: string, title: string, body: string, kind: BannerKind): void {
  if (!bannerAllowedByPrefs(kind)) return;
  try {
    void Notifications.permission()
      .then((p) => {
        if (p !== "granted") return false;
        return Notifications.show({ id: key, title, body: body.slice(0, 140) });
      })
      .catch(() => false);
  } catch {
    // 未签名包或平台不支持系统通知时静默跳过
  }
}


export function trackTaskNotifications(list: Task[]): void {
  const cur = new Map<string, TaskState>();
  for (const t of list) cur.set(t.id, t.state);
  const meId = collabState()?.me.id ?? "host-owner";
  if (!notifBooted) {
    for (const [id, st] of cur) lastNotifStatus.set(id, st);
    for (const t of list) lastNotifAssignee.set(t.id, t.collab?.assigneeId ?? null);
    notifBooted = true;
    return;
  }
  for (const t of list) {
    const prev = lastNotifStatus.get(t.id);
    if (t.deliveryLevel === "L0") {
      // L0 静默归档：更新基线防后续补弹，但不发任何横幅
      lastNotifStatus.set(t.id, t.state);
      lastNotifAssignee.set(t.id, t.collab?.assigneeId ?? null);
      continue;
    }
    if (t.state === "needs_approval" && prev !== "needs_approval" && canApproveTask(t)) {
      notifyBanner(`task-${t.id}`, "SuperBot · 等你拍板", t.title, "approval");
      if (bannerAllowedByPrefs("approval")) {
        showToast({
          kind: "info",
          title: "等你拍板",
          description: t.title,
          duration: 9000,
          actionLabel: "去处理",
          onAction: () => openTaskInWorkspace(t.id),
        });
      }
    } else if ((prev === "running" || prev === "queued" || prev === "needs_approval") && (t.state === "done" || t.state === "failed")) {
      const title = t.cancelled ? "SuperBot · 任务已取消" : t.state === "done" ? "SuperBot · 任务已完成" : "SuperBot · 任务执行失败";
      const kind: BannerKind = t.cancelled ? "cancelled" : t.state === "done" ? "done" : "failed";
      notifyBanner(`task-${t.id}`, title, t.title, kind);
      if (bannerAllowedByPrefs(kind)) {
        if (t.state === "done" && !t.cancelled) {
          showToast({
            kind: "success",
            title: "任务已完成",
            description: t.title,
            duration: 8000,
            actionLabel: "查看结果",
            onAction: () => openTaskInWorkspace(t.id),
          });
        } else if (t.state === "failed" && !t.cancelled) {
          showToast({
            kind: "error",
            title: "任务执行失败",
            description: t.title,
            duration: 11000,
            actionLabel: "重试",
            onAction: () => {
              void redispatch(t.id);
            },
            secondaryActionLabel: "查看",
            onSecondaryAction: () => openTaskInWorkspace(t.id),
          });
        }
      }
    }
    const prevAssignee = lastNotifAssignee.get(t.id);
    const nextAssignee = t.collab?.assigneeId ?? null;
    if (prevAssignee !== undefined && prevAssignee !== nextAssignee && nextAssignee === meId) {
      notifyBanner(`assign-${t.id}-${t.collab?.version ?? 0}`, "SuperBot · 有任务指派给你", t.title, "approval");
    }
    lastNotifAssignee.set(t.id, nextAssignee);
    lastNotifStatus.set(t.id, t.state);
  }
  if (lastNotifStatus.size > 600) {
    const keep = new Set(cur.keys());
    for (const k of lastNotifStatus.keys()) if (!keep.has(k)) lastNotifStatus.delete(k);
  }
}

/** 点系统通知横幅 → 聚焦窗口并跳到对应任务详情；返回解绑函数 */

export function bindNotificationPress(onFocusWindow?: () => void): () => void {
  if (notifListenerBound) return () => {};
  notifListenerBound = true;
  try {
    const unsub = Notifications.on("press", ({ id }) => {
      if (id.startsWith("task-")) {
        const taskId = id.slice(5);
        const target = tasks().find((t) => t.id === taskId);
        // 待批任务点横幅：不弹主窗口打断手头工作，直接弹出右缘工作台并定位这条审批
        if (edgeEnabled() && target?.state === "needs_approval") {
          edgeFocusTaskId.set(taskId);
          edgeWorkbenchOpen.set(true);
          edgePresentNonce.update((n) => n + 1);
          return;
        }
        onFocusWindow?.();
        openTaskInDesktop(taskId);
        return;
      }
      // 测试横幅等非任务通知：点击只把主窗口带到前台，不乱跳详情
      onFocusWindow?.();
    });
    return () => {
      notifListenerBound = false;
      try {
        unsub();
      } catch {}
    };
  } catch {
    notifListenerBound = false;
    return () => {};
  }
}


export type TestNotificationResult = "sent" | "denied" | "unsupported" | "failed";

/** 发送一条测试横幅：绕过应用内范围过滤（专为验证系统链路）；权限未决时先请求授权 */

export async function sendTestNotification(): Promise<TestNotificationResult> {
  try {
    let p: string = await Notifications.permission();
    if (p === "default") {
      p = await Notifications.requestPermission().catch(() => "default");
    }
    if (p === "unsupported") return "unsupported";
    if (p !== "granted") return "denied";
    await Notifications.show({
      id: "superbot-test",
      title: "SuperBot · 通知已就绪",
      body: "之后任务等你拍板或有结果时，会这样提醒你。点横幅可回到主窗口。",
    });
    return "sent";
  } catch {
    return "failed";
  }
}


export async function ensureNotificationPermission(): Promise<void> {
  try {
    const p = await Notifications.permission();
    if (p === "default") await Notifications.requestPermission().catch(() => "default" as const);
  } catch {}
}
