/**
 * 自动化任务：定时规则预览、创建/启停/运行与结构化排期编辑器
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
import { botFilter, filter, messageOf, query, refresh, refreshAutomationsNow, selectedId } from "./board-store";
import { view } from "./navigation-store";


export const automations = signal<AutomationDto[]>([]);

export const automationDraft = signal("");

export const automationError = signal<string | null>(null);

export const automationSaving = signal(false);
/** 建前预览：一句话被 /route 听出来的自动化（human / task），对照 Mira「一句话说清楚 → 自动填好再核对」 */

export const automationPreview = signal<{ human: string; task: string } | null>(null);

let autoPreviewSeq = 0;

let autoPreviewTimer: ReturnType<typeof setTimeout> | null = null;

/** 输入变了就向 /route 要一次自动化预判（200ms 防抖 + 防旧结果回写） */

export function previewAutomationSoon(text: string): void {
  if (autoPreviewTimer) clearTimeout(autoPreviewTimer);
  const q = text.trim();
  if (!q) {
    autoPreviewSeq++;
    automationPreview.set(null);
    return;
  }
  autoPreviewTimer = setTimeout(() => {
    const seq = ++autoPreviewSeq;
    void postRoute(q)
      .then((plan) => {
        if (seq !== autoPreviewSeq) return;
        if (automationDraft().trim() !== q) return;
        automationPreview.set(plan.automation ? { human: plan.automation.human, task: plan.automation.task } : null);
      })
      .catch(() => {
        if (seq === autoPreviewSeq) automationPreview.set(null);
      });
  }, 200);
}

/** 用一句话建自动化：POST /automations { text }（「每天早上 9 点，……」）；听不出时间就把服务端的说明显示出来 */

export async function createAutomation(): Promise<void> {
  const text = automationDraft().trim();
  if (!text || automationSaving()) return;
  automationSaving.set(true);
  automationError.set(null);
  try {
    await postAutomation(text);
    automationDraft.set("");
    automationPreview.set(null);
    await Promise.all([refresh(), refreshAutomationsNow()]);
  } catch (e) {
    automationError.set(messageOf(e));
  } finally {
    automationSaving.set(false);
  }
}

/** 立即跑一次：POST /automations/:id/run → 选中新任务、回到任务工作区看它展开 */

export async function runAutomationNow(id: string): Promise<void> {
  try {
    const res = await postAutomationRun(id);
    view.set("tasks");
    filter.set("all");
    botFilter.set(null);
    query.set("");
    selectedId.set(res.taskId);
    await Promise.all([refresh(), refreshAutomationsNow()]);
  } catch (e) {
    automationError.set(messageOf(e));
  }
}


export async function toggleAutomation(id: string, enabled: boolean): Promise<void> {
  try {
    await postAutomationToggle(id, enabled);
    await refreshAutomationsNow();
  } catch (e) {
    automationError.set(messageOf(e));
  }
}


export async function removeAutomation(id: string): Promise<void> {
  try {
    await deleteAutomation(id);
    await refreshAutomationsNow();
  } catch (e) {
    automationError.set(messageOf(e));
  }
}

// ---------------------------------------------------------------- 设置弹窗与默认编程参数（引擎 / 模式 / 项目目录）


export type AutoPreset = "daily" | "workdays" | "weekly" | "hourly" | "every30" | "once";


export const autoFormOpen = signal(false);

export const autoEditingId = signal<string | null>(null);

export const autoStructTitle = signal("");

export const autoStructBotId = signal<string | null>(null);

export const autoStructPreset = signal<AutoPreset>("daily");

export const autoStructTime = signal("09:00");

export const autoStructWeekday = signal(1);

export const autoStructRunAtText = signal("");

export const autoPrecheckType = signal<"none" | "command" | "url_change">("none");

export const autoPrecheckValue = signal("");

export const autoRunsOpenId = signal<string | null>(null);


function pad2(n: number): string {
  return String(n).padStart(2, "0");
}


function localInputValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}


export function openAutomationEditor(a?: AutomationDto): void {
  automationError.set(null);
  if (!a) {
    autoEditingId.set(null);
    autoStructTitle.set("");
    autoStructBotId.set(null);
    autoStructPreset.set("daily");
    autoStructTime.set("09:00");
    autoStructWeekday.set(1);
    autoStructRunAtText.set(localInputValue(Date.now() + 3600_000));
    autoPrecheckType.set("none");
    autoPrecheckValue.set("");
  } else {
    autoPrecheckType.set(a.precheck?.type ?? "none");
    autoPrecheckValue.set(a.precheck ? (a.precheck.type === "command" ? a.precheck.command : a.precheck.url) : "");
    autoEditingId.set(a.id);
    autoStructTitle.set(a.title);
    autoStructBotId.set(a.botId ?? null);
    autoStructTime.set(`${pad2(a.schedule.hour ?? 9)}:${pad2(a.schedule.minute ?? 0)}`);
    autoStructWeekday.set(a.schedule.weekday ?? a.schedule.days?.[0] ?? 1);
    const s = a.schedule;
    if (s.freq === "interval") autoStructPreset.set((s.intervalMinutes ?? 60) <= 30 ? "every30" : "hourly");
    else if (s.freq === "once") {
      autoStructPreset.set("once");
      autoStructRunAtText.set(localInputValue(s.runAt ?? Date.now() + 3600_000));
    } else if (s.freq === "weekly" && s.days && s.days.length === 5 && [1, 2, 3, 4, 5].every((d, i) => s.days![i] === d)) {
      autoStructPreset.set("workdays");
    } else if (s.freq === "weekly") autoStructPreset.set("weekly");
    else autoStructPreset.set("daily");
  }
  autoFormOpen.set(true);
}


function parseHm(text: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}


function buildStructuredSchedule(): AutomationScheduleDto | null {
  const preset = autoStructPreset();
  if (preset === "hourly") return { freq: "interval", hour: 0, minute: 0, intervalMinutes: 60 };
  if (preset === "every30") return { freq: "interval", hour: 0, minute: 0, intervalMinutes: 30 };
  if (preset === "once") {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[\sT]+(\d{1,2}):(\d{2})$/.exec(autoStructRunAtText().trim());
    if (!m) {
      automationError.set("单次时间请写成「2026-12-24 09:30」这样的格式");
      return null;
    }
    const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime();
    if (Number.isNaN(ts) || ts < Date.now() - 60_000) {
      automationError.set("单次时间已经过去，请换一个将来的时间");
      return null;
    }
    return { freq: "once", runAt: ts, hour: 0, minute: 0 };
  }
  const hm = parseHm(autoStructTime());
  if (!hm) {
    automationError.set("时间格式请写成 HH:mm，比如 09:00");
    return null;
  }
  if (preset === "workdays") return { freq: "weekly", ...hm, days: [1, 2, 3, 4, 5] };
  if (preset === "weekly") return { freq: "weekly", ...hm, weekday: autoStructWeekday() };
  return { freq: "daily", ...hm };
}


export async function saveAutomationStructured(): Promise<void> {
  const title = autoStructTitle().trim();
  if (title.length < 2) {
    automationError.set("指令标题至少两个字");
    return;
  }
  if (automationSaving()) return;
  const schedule = buildStructuredSchedule();
  if (!schedule) return;
  let precheck: AutomationPrecheckDto | null = null;
  const pv = autoPrecheckValue().trim();
  if (autoPrecheckType() === "command") {
    if (!pv) {
      automationError.set("预检命令不能为空；不需要预检请把类型切回「无预检」");
      return;
    }
    precheck = { type: "command", command: pv };
  } else if (autoPrecheckType() === "url_change") {
    if (!/^https?:\/\//i.test(pv)) {
      automationError.set("网页变化预检需要填写 http:// 或 https:// 开头的地址");
      return;
    }
    precheck = { type: "url_change", url: pv };
  }
  automationSaving.set(true);
  automationError.set(null);
  try {
    const editing = autoEditingId();
    const botId = autoStructBotId();
    if (editing) await patchAutomation(editing, { title, botId, schedule, precheck });
    else await postAutomationStructured({ title, botId, schedule, ...(precheck ? { precheck } : {}) });
    autoFormOpen.set(false);
    autoEditingId.set(null);
    await refreshAutomationsNow();
  } catch (e) {
    automationError.set(messageOf(e));
  } finally {
    automationSaving.set(false);
  }
}


export function toggleAutomationRuns(id: string): void {
  const next = autoRunsOpenId() === id ? null : id;
  autoRunsOpenId.set(next);
  if (next) void refreshAutomationsNow();
}

// ---------------------------------------------------------------- 系统通知：待拍板与跑完横幅（首轮只记状态不轰炸）
