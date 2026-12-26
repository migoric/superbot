import { computed, effect, signal, Notifications, type InputRef } from "nsh";
import { platform } from "nsh";
import { hapticNotify } from "../../ui/native";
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
export * from "../core/task-model";

/**
 * SuperBot 的领域模型 —— 数据全部来自 superdesk 这个真实的统一入口。
 *
 * 三件事：
 * 1. 把 superdesk 的 TaskRecord（状态机 + trace）翻译成界面要的 Task（谁在干、走到哪步、等谁批准）。
 * 2. 轮询 GET /board，让界面跟着服务走；连不上时如实说连不上，不假装有数据。
 * 3. dispatch / approve / reject 都打真实端点，成功后立刻重新拉一次看板。
 */

import {
  applyCodersPayload,
  coders,
  closeCoderKeyDialog,
  refreshCodersNow,
} from "./coder-keys";
export * from "./coder-keys";
export * from "./router-config";
import { approvalBlockReason, authError, canApproveTask, collabState, isCollabOwner, isViewer, refreshCollabState } from "./collab";
export * from "./collab";

export const bots = signal<Bot[]>([ROUTER_BOT]);
function toTask(rec: TaskRecord): Task {
  return toTaskModel(rec, bots());
}



const HOST_PHONE = platform.os === "ios" || platform.os === "android";

// ---------------------------------------------------------------- 状态

export const tasks = signal<Task[]>([]);
export const connection = signal<Connection>("connecting");
export const syncError = signal<string | null>(null);
export const sending = signal(false);
/** 派活被服务端 4xx 拒绝时的业务原因（显示在输入框下方，不把连接误标成 offline） */
export const dispatchError = signal<string | null>(null);
/** 单条任务完整详情缓存（/board 列表已剥离 result.trace，详情步骤/会话靠它补齐） */
export const taskDetails = signal<Record<string, TaskRecord>>({});
/** 详情页「接着交代」与圆桌定稿「一键派行动 / 再辩一轮」的发送状态与错误 */
export const followUpSending = signal(false);
export const followUpError = signal<string | null>(null);
/** 准则页操作（如撤销记忆）失败时的行内提示 */
export const governanceError = signal<string | null>(null);
/** 手机端底部主 Tab 是否停在「管理」页（管理页打开时轮询也拉 automations） */
export const phoneManageOpen = signal(false);
/** 是否还能从服务端翻更早的任务 */
export const hasMoreOlder = signal(false);
export const filter = signal<FilterId>("all");
export const botFilter = signal<string | null>(null);
export const selectedId = signal<string | null>(null);
export const draft = signal("");
/** 工具栏搜索框：按标题、结果、步骤、bot 名字过滤当前列表 */
export const query = signal("");
/** 手机端：列表 / 详情两个页面 */
export const detailOpen = signal(false);
/** 桌面端点了「返回」后不再自动兜底选中列表第一条；用户主动点任务时重置 */
export const detailDismissed = signal(false);
/** 详情页的两种读法：文档（规格带 / 步骤 / 结果）/ 会话（多 agent 会话流） */
export const detailMode = signal<"doc" | "session">("doc");
export function setDetailMode(mode: "doc" | "session") {
  detailMode.set(mode);
}
/** 每秒加一，用来重算「跑了多久」 */
export const tick = signal(0);
/** 派活输入框的 ref：⌘K 和菜单的「派活…」都聚焦到这里 */
export const composerRef = signal<InputRef>();
/** 搜索框的 ref：⌘F 和菜单的「搜索任务…」聚焦到这里 */
export const searchRef = signal<InputRef>();
/** ⌘K 命令面板：开关、过滤词、输入框 ref */
export const paletteOpen = signal(false);
export const paletteQuery = signal("");

// ---------------------------------------------------------------- 视图：任务 / 蜂巢

/** 桌面端主区：任务工作区（列表 + 详情）/ 蜂巢（专员的蜂窝地图）/ 自动化（定时任务）/ 治理（六图策略层） */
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

export const hiveData = signal<HiveResponse | null>(null);

// ---------------------------------------------------------------- 治理（六图策略层：网关 / 记忆 / 审计）
export const gatewayPolicy = signal<GatewayPolicyDto | null>(null);
export const auditData = signal<AuditDto | null>(null);
export const memoryData = signal<MemoryDto | null>(null);
/** 蜂巢里点选的专员；null = 右侧显示「此刻的蜂巢」 */
export const hiveFocus = signal<string | null>(null);
export function focusHiveBot(id: string | null) {
  hiveFocus.set(id);
}

const SKILLS_FALLBACK: Record<string, string[]> = {
  assistant: ["听懂意图", "分工调度", "汇总成稿"],
  research: ["检索", "对比", "分析"],
  writer: ["起草", "润色", "摘要"],
  ops: ["读界面", "点击", "填表"],
  coder: ["改代码", "修 bug", "跑测试"],
  translator: ["中英互译", "保留术语"],
};

function toolsFallback(id: string, kind?: string): string[] {
  if (id === "assistant") return ["researcher", "writer", "translator", "delegate", "screen_*", "code_agent"];
  if (kind === "ops" || id === "ops") return ["screen_snapshot", "screen_click", "screen_set_text"];
  if (kind === "code" || id === "coder") return ["code_agent"];
  if (id === "research") return ["researcher"];
  if (id === "writer") return ["writer"];
  if (id === "translator") return ["translator"];
  return ["delegate"];
}

/**
 * 蜂巢里的专员：优先用 superdesk /hive 的投影（技能、工具、此刻在忙什么、统计都算好了）；
 * 老服务或 /hive 暂时拿不到时，用本地的 bots + tasks 现拼一份同形的兜底——不显示空屏。
 */
export function hiveBotList(): HiveBotDto[] {
  const data = hiveData();
  if (data) return data.bots;
  const list = bots();
  const router = list.find((b) => b.id === "assistant");
  const out: HiveBotDto[] = [];
  const build = (id: string, name: string, role: string, brief: string, hue: number, kind: HiveBotDto["kind"], builtin: boolean, skills: string[]) => {
    const mine = tasks().filter((t) => t.botId === id);
    const waiting = mine.filter((t) => t.state === "needs_approval");
    const working = mine.filter((t) => t.state === "running" || t.state === "queued");
    const current = waiting[0] ?? working[0];
    const active = id === "assistant" ? tasks().filter((t) => t.state === "needs_approval" || t.state === "running" || t.state === "queued") : [...waiting, ...working];
    const status: HiveBotDto["status"] = waiting.length > 0 ? "waiting" : working.length > 0 ? "working" : "idle";
    out.push({
      id,
      name,
      role,
      brief,
      hue,
      kind,
      builtin,
      skills,
      tools: toolsFallback(id, kind === "router" ? undefined : kind),
      trust: kind === "router" ? "router" : kind === "ops" || kind === "code" ? "approval" : "auto",
      agent: "agentia",
      effort: "medium",
      quota: "space",
      workspace: "",
      canCall: [],
      rules: [],
      status,
      currentTaskId: (id === "assistant" ? active[0]?.id : current?.id) ?? null,
      currentTitle: (id === "assistant" ? active[0]?.title : current?.title) ?? null,
      activeCount: active.length,
      stats: {
        total: mine.length,
        done: mine.filter((t) => t.state === "done").length,
        failed: mine.filter((t) => t.state === "failed").length,
        tokens: mine.reduce((n, t) => n + t.tokens, 0),
        cost: mine.reduce((n, t) => n + t.cost, 0),
      },
    });
  };
  build(
    "assistant",
    router?.name ?? "中枢",
    router?.role ?? "统一入口",
    "听一句话派活，拆给最合适的专员，再把结果汇总成一段回复。",
    router?.hue ?? 5,
    "router",
    true,
    SKILLS_FALLBACK.assistant,
  );
  for (const b of list) {
    if (b.id === "assistant") continue;
    build(
      b.id,
      b.name,
      b.role,
      b.brief ?? "",
      b.hue,
      b.id === "ops" ? "ops" : b.id === "coder" ? "code" : "text",
      b.builtin === true,
      b.skills && b.skills.length > 0 ? b.skills : (SKILLS_FALLBACK[b.id] ?? (b.role ? [b.role] : [])),
    );
  }
  return out;
}

export function hiveSummary(): HiveResponse["summary"] {
  const data = hiveData();
  if (data) return data.summary;
  const list = hiveBotList();
  const cells = list.filter((b) => b.kind !== "router");
  return {
    total: tasks().length,
    inFlight: tasks().filter((t) => t.state === "running" || t.state === "queued").length,
    needsAction: tasks().filter((t) => t.state === "needs_approval").length,
    tokensTotal: tasks().reduce((n, t) => n + t.tokens, 0),
    costTotal: tasks().reduce((n, t) => n + t.cost, 0),
    working: cells.filter((b) => b.status === "working").length,
    waiting: cells.filter((b) => b.status === "waiting").length,
    idle: cells.filter((b) => b.status === "idle").length,
  };
}

// ---------------------------------------------------------------- 派活预判（/route）

export const routePlan = signal<RoutePlanDto | null>(null);
/** 点名交给某位专员（null = 让中枢自己判断） */
export const targetBotId = signal<string | null>(null);
let routeSeq = 0;
let routeTimer: ReturnType<typeof setTimeout> | null = null;

/** 圆桌模式开关：打开后下一句话交给多位专员互相交锋，再由中枢定稿（派完自动复位） */
export const deliberateMode = signal(false);
/** 自选上桌席位（null = 默认三席或点名的专员优先；数组 = 用户显式勾选的 2–5 位，会话内保留） */
export const deliberateBotIds = signal<string[] | null>(null);

/** 当前选中的席位 botId：未自选时回落到默认三席（若名单未就绪则用现有纯文本专员补齐） */
export function currentDeliberateSeatIds(): string[] {
  const custom = deliberateBotIds();
  if (custom) return custom;
  const textBots = bots().filter((b) => b.id !== "assistant" && b.kind !== "ops" && b.kind !== "code");
  const def = ["research", "writer", "translator"]
    .map((id) => textBots.find((b) => b.id === id)?.id)
    .filter((id): id is string => Boolean(id));
  for (const b of textBots) {
    if (def.length >= 3) break;
    if (!def.includes(b.id)) def.push(b.id);
  }
  return def;
}

/** 切换一位专员的上桌状态；返回提示语（空串 = 已切换成功，非空 = 触及 2–5 位边界未改动） */
export function toggleDeliberateSeat(botId: string): string {
  const cur = currentDeliberateSeatIds();
  if (cur.includes(botId)) {
    if (cur.length <= 2) return "圆桌至少留 2 位专员上桌";
    deliberateBotIds.set(cur.filter((id) => id !== botId));
  } else {
    if (cur.length >= 5) return "最多 5 位专员同时上桌";
    deliberateBotIds.set([...cur, botId]);
  }
  deliberateMode.set(true);
  previewRouteSoon(draft(), targetBotId());
  return "";
}

export function resetDeliberateSeats(): void {
  deliberateBotIds.set(null);
  previewRouteSoon(draft(), targetBotId());
}

/** 与后端 /dispatch 顺序一致的本地让位：规矩 / 定时优先于手动打开的「圆桌」开关 */
function localSpecialIntent(q: string): "rule" | "automate" | null {
  const bare = q.replace(/^@[^\s，,：:]+[\s，,：:]*/, "").trim();
  if (/^(?:以后|今后|往后|记住|请记住)[，,：:\s]*\S/.test(bare)) return "rule";
  if (/^(?:每天|每日|每个工作日|工作日|每周[一二三四五六日天]?|每星期[一二三四五六日天]?|周一至周五)/.test(bare)) return "automate";
  return null;
}

function effectiveDeliberate(q: string): boolean {
  return deliberateMode() && localSpecialIntent(q) === null;
}

/** 调 superdesk 的 /route 预判分工；本地 routePreview 立即先给结果，远端结果回来再替换 */
export function previewRouteSoon(text: string, botId: string | null): void {
  if (routeTimer) clearTimeout(routeTimer);
  if (isViewer()) return;
  const q = text.trim();
  if (!q) {
    routeSeq++;
    routePlan.set(null);
    return;
  }
  const forced = effectiveDeliberate(q);
  const customSeats = forced ? deliberateBotIds() : null;
  routeTimer = setTimeout(() => {
    const seq = ++routeSeq;
    void postRoute(q, botId ?? undefined, {
      ...(forced ? { deliberate: true } : {}),
      ...(customSeats ? { botIds: customSeats } : {}),
    })
      .then((plan) => {
        if (seq !== routeSeq) return;
        // 文本、圆桌开关或自选席位已经变了就不落旧结果
        if (draft().trim() !== q || effectiveDeliberate(draft()) !== forced || deliberateBotIds() !== customSeats) return;
        routePlan.set(plan);
      })
      .catch(() => {
        if (seq === routeSeq) routePlan.set(null);
      });
  }, 180);
}

export function setTargetBot(id: string | null) {
  targetBotId.set(id);
  previewRouteSoon(draft(), id);
}

// ---------------------------------------------------------------- 快捷派活（⇧⌘Space）

export const quickOpen = signal(false);
export const quickDraft = signal("");
export const quickTarget = signal<string | null>(null);
export const quickPlan = signal<RoutePlanDto | null>(null);
export const quickSending = signal(false);
export const quickError = signal<string | null>(null);
export const quickRef = signal<InputRef>();
let quickSeq = 0;
let quickTimer: ReturnType<typeof setTimeout> | null = null;

/** 快捷派活里远端 /route 还没回来时的即时预判（和派活卡同一套规则） */
export function quickFallbackBot(): Bot | null {
  const q = quickDraft().trim();
  if (!q) return null;
  const t = quickTarget();
  if (t) {
    const picked = bots().find((b) => b.id === t);
    if (picked) return picked;
  }
  return pickBot(q);
}

export function openQuick(botId?: string | null) {
  // 已经开着（例如快捷键与菜单同时触发）：不重置草稿，只把焦点交回输入框
  if (quickOpen()) {
    if (botId !== undefined && botId !== quickTarget()) {
      quickTarget.set(botId);
      setTimeout(() => quickRef()?.focus(), 40);
    } else {
      quickRef()?.focus();
    }
    return;
  }
  quickError.set(null);
  quickDraft.set("");
  quickPlan.set(null);
  quickSeq++;
  if (botId !== undefined) quickTarget.set(botId);
  else quickTarget.set(null);
  quickOpen.set(true);
  setTimeout(() => quickRef()?.focus(), 70);
}

export function closeQuick() {
  if (quickSending()) return;
  quickOpen.set(false);
  quickError.set(null);
}

/**
 * 右缘悬浮工作台派活：复用 /dispatch 与编程默认参数，但绝不改主窗口的 view / selectedId / 详情开合，
 * 也不弹主窗口——派出去的任务直接出现在右缘「正在跑」列表里。
 */
export async function submitEdgeDispatch(
  text: string,
  botId: string | null,
  clipboardText?: string,
  followUpContextId?: string | null,
): Promise<{ taskId: string }> {
  const q = text.trim();
  if (!q) throw new Error("先说一句话再派出");
  const codeOpts = activeCodeOpts();
  const clip = clipboardText?.trim() ?? "";
  const attachments = clip ? [{ name: "剪贴板文本.txt", text: clip.slice(0, 200_000) }] : undefined;
  const res = await postDispatch(q, {
    // 追问续派：带 contextId 与 source=followup，沿用后端「接着交代」契约，由后端找回原会话专员
    botId: followUpContextId ? undefined : (botId ?? undefined),
    source: followUpContextId ? "followup" : "edge-companion",
    ...(followUpContextId ? { contextId: followUpContextId } : {}),
    ...(codeOpts ? { codeOpts } : {}),
    ...(attachments ? { attachments } : {}),
  });
  await refresh();
  return res;
}

/** 快捷派活里的实时分工预览（防抖 160ms）；点名了专员就按点名的算 */
export function previewQuickSoon(text: string, botId: string | null): void {
  if (quickTimer) clearTimeout(quickTimer);
  const q = text.trim();
  if (!q) {
    quickSeq++;
    quickPlan.set(null);
    return;
  }
  const forced = effectiveDeliberate(q);
  const customSeats = forced ? deliberateBotIds() : null;
  quickTimer = setTimeout(() => {
    const seq = ++quickSeq;
    void postRoute(q, botId ?? undefined, {
      ...(forced ? { deliberate: true } : {}),
      ...(customSeats ? { botIds: customSeats } : {}),
    })
      .then((plan) => {
        if (seq === quickSeq && quickDraft().trim() === q && effectiveDeliberate(quickDraft()) === forced && deliberateBotIds() === customSeats)
          quickPlan.set(plan);
      })
      .catch(() => {
        if (seq === quickSeq) quickPlan.set(null);
      });
  }, 160);
}

/** 采纳「建议先开圆桌」：设置建议席位并打开圆桌开关，立即重新预判 */
export function acceptDeliberateSuggestion(source: "composer" | "quick"): void {
  const s = (source === "composer" ? routePlan() : quickPlan())?.deliberateSuggestion;
  if (!s || s.botIds.length < 2) return;
  deliberateBotIds.set(s.botIds.slice(0, 5));
  deliberateMode.set(true);
  if (source === "composer") previewRouteSoon(draft(), targetBotId());
  else previewQuickSoon(quickDraft(), quickTarget());
}

/** 提交快捷派活：真打 POST /dispatch（带 source=botfloor-quick），成功关窗并选中新任务 */
export async function submitQuick(): Promise<void> {
  const text = quickDraft().trim();
  if (!text || quickSending()) return;
  quickSending.set(true);
  quickError.set(null);
  try {
    const forced = effectiveDeliberate(text);
    const codeOpts = activeCodeOpts();
    const attachments = draftAttachmentSnapshot();
    const res = await postDispatch(text, {
      botId: quickTarget() ?? undefined,
      source: "botfloor-quick",
      ...(forced ? { deliberate: true } : {}),
      ...(forced && deliberateBotIds() ? { botIds: deliberateBotIds()! } : {}),
      ...(codeOpts ? { codeOpts } : {}),
      ...(attachments ? { attachments } : {}),
    });
    clearAttachments();
    deliberateMode.set(false);
    quickDraft.set("");
    quickOpen.set(false);
    if (view() !== "tasks") view.set("tasks");
    if (filter() === "done" || filter() === "approval") {
      filter.set("all");
      botFilter.set(null);
    }
    query.set("");
    selectedId.set(res.taskId);
    await refresh();
  } catch (e) {
    quickError.set(messageOf(e));
    if (!isHttpClientError(e)) {
      connection.set("offline");
      syncError.set(messageOf(e));
    }
  } finally {
    quickSending.set(false);
  }
}

/** 快捷起手式（模板）+ 最近派过的活：来自 /suggestions，拿不到就用本地这份兜底 */
export const DEFAULT_TEMPLATES: TemplateDto[] = [
  { id: "research", label: "调研对比", prompt: "帮我对比整理一下桌面和下载目录里的资料文件，按类型给出清单和归档建议", botIds: ["research"] },
  { id: "multi", label: "调研成稿", prompt: "帮我查一下本周工作区里的改动记录，再整理成一份给团队看的周报", botIds: ["research", "writer"] },
  { id: "swarm", label: "并行调研", prompt: "同时帮我查一下本月报销和合同两类文件分别放在哪，并行核对后给我结论", botIds: ["research"] },
  { id: "translate", label: "翻译润色", prompt: "把“今天天气不错，适合出去走走。”翻译成地道的英文", botIds: ["translator"] },
  { id: "bug", label: "代码排雷", prompt: "只读分析 SuperBot 前端项目最近的改动，找出最值得修的一处潜在问题并说明理由（先不改代码）", botIds: ["coder"] },
  { id: "ops", label: "本机操作", prompt: "帮我打开邮件写一封测试邮件", botIds: ["ops"] },
  { id: "rule", label: "记一条规矩", prompt: "以后翻译都保留术语，不要意译", botIds: ["translator"] },
  { id: "automate", label: "定时自动化", prompt: "每天早上 9 点，把昨天的工作区改动汇总成几句话发给我", botIds: ["assistant"] },
];
export const templates = signal<TemplateDto[]>(DEFAULT_TEMPLATES);
export const recentAsks = signal<RecentDto[]>([]);

function messageOf(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  const s = String(e ?? "");
  return s || "请求失败";
}

let inflight = false;
let again = false;
let loadedExtraRecords = new Map<string, TaskRecord>();
let loadedRecentCount = 0;
let didInitialExtras = false;
let lastSlowFetchAt = 0;
let lastBotsRaw = "";
let lastAutosRaw = "";
let lastHiveRaw = "";
let lastTemplatesRaw = "";
let lastAsksRaw = "";
const taskRawCache = new Map<string, string>();
const taskObjCache = new Map<string, Task>();

/** 切换后端接口地址时调用：清空按内容指纹复用的渲染缓存，确保新服务的数据一定刷进界面 */
export function resetRefreshCaches(): void {
  lastBotsRaw = "";
  lastAutosRaw = "";
  lastHiveRaw = "";
  lastTemplatesRaw = "";
  lastAsksRaw = "";
  taskRawCache.clear();
  taskObjCache.clear();
}

/** 切换协作空间时调用：清空当前看板、详情、个人归档与分页缓存，防止 A 空间数据残留在 B 空间视图里 */
export function resetSpaceViewCaches(): void {
  // 切空间时清掉上一空间弹出的驻留通知，避免 A 空间任务标题残留在 B 空间屏幕
  dismissToast();
  resetRefreshCaches();
  loadedExtraRecords = new Map();
  loadedRecentCount = 0;
  didInitialExtras = false;
  lastSlowFetchAt = 0;
  taskDetails.set({});
  tasks.set([]);
  archivedCache.set([]);
  selectedId.set(null);
}

function isHttpClientError(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500;
}

export async function refreshBotsNow(): Promise<void> {
  const serverBots = await fetchBots();
  lastBotsRaw = JSON.stringify(serverBots);
  bots.set([...serverBots.map(fromDto), ROUTER_BOT]);
}

export async function refreshGovernance(): Promise<void> {
  const [gateway, audit, memory] = await Promise.all([
    fetchGatewayPolicy().catch(() => null),
    fetchAudit().catch(() => null),
    fetchMemory().catch(() => null),
  ]);
  if (gateway) gatewayPolicy.set(gateway);
  if (audit) auditData.set(audit);
  if (memory) memoryData.set(memory);
}

export async function refreshAutomationsNow(): Promise<void> {
  const autos = await fetchAutomations().catch(() => null);
  if (autos) automations.set(autos);
}

/** 拉看板第一页 + bot 名单（核心）；旁路数据按当前视图与节流懒拉，避免空闲时每 1.5s 打满 9 个端点 */
/**
 * 任务列表内容指纹（替代每 1.5s 对每个任务做全量 JSON.stringify）：
 * 只拼接影响卡片/看板渲染的字段摘要，finalText 取长度+首尾片段，liveSteps 取步数+末步状态。
 */
function taskFingerprint(rec: TaskRecord): string {
  const r = rec.result;
  const finalText = typeof r?.finalText === "string" ? r.finalText : "";
  const live = Array.isArray(rec.liveSteps) ? rec.liveSteps : [];
  const lastLive = live.length > 0 ? (live[live.length - 1] as unknown as Record<string, unknown>) : undefined;
  const pend = Array.isArray(rec.pendingApprovals) ? rec.pendingApprovals.length : 0;
  const u = (rec.usageTotal ?? {}) as Record<string, unknown>;
  return [
    rec.status,
    rec.customTitle ?? "",
    rec.pinned ? 1 : 0,
    rec.archived ? 1 : 0,
    rec.suspendedSince ?? 0,
    rec.finishedAt ?? 0,
    pend,
    finalText.length,
    finalText.slice(0, 40),
    finalText.slice(-48),
    r?.verification?.status ?? "",
    r?.verification?.revised ? 1 : 0,
    r?.verification?.notes?.length ?? 0,
    rec.deliberation?.updatedAt ?? 0,
    rec.collab?.version ?? "",
    live.length,
    String(lastLive?.state ?? lastLive?.status ?? ""),
    u.inputTokens ?? 0,
    u.outputTokens ?? 0,
    rec.codeOpts?.engine ?? "",
    rec.codeOpts?.mode ?? "",
  ].join("|");
}

export async function refresh(): Promise<void> {
  if (inflight) {
    again = true;
    return;
  }
  inflight = true;
  try {
    const wantHive = view() === "hive" || !didInitialExtras;
    const wantAutos = view() === "automations" || phoneManageOpen() || !didInitialExtras;
    const wantGov = view() === "governance";
    const wantSlow = !didInitialExtras || Date.now() - lastSlowFetchAt > 30_000;
    void refreshCollabState();

    const [board, serverBots, hive, autos, serverCoders, suggestions, slowGateway] = await Promise.all([
      fetchBoard(),
      fetchBots(),
      wantHive ? fetchHive().catch(() => null) : Promise.resolve(null),
      wantAutos ? fetchAutomations().catch(() => null) : Promise.resolve(null),
      wantSlow ? fetchCoders().catch(() => null) : Promise.resolve(null),
      wantSlow ? fetchSuggestions().catch(() => null) : Promise.resolve(null),
      wantSlow ? fetchGatewayPolicy().catch(() => null) : Promise.resolve(null),
    ]);
    if (wantSlow) lastSlowFetchAt = Date.now();
    if (slowGateway) gatewayPolicy.set(slowGateway);
    didInitialExtras = true;

    const seen: Record<string, TaskRecord> = {};
    for (const rec of loadedExtraRecords.values()) seen[rec.taskId] = rec;
    for (const rec of board.recent) seen[rec.taskId] = rec;
    for (const rec of board.needsAction) seen[rec.taskId] = rec;
    // 内容指纹未变的任务复用旧 Task 对象引用，减少整棵列表/卡片的重渲染
    for (const key of Array.from(taskRawCache.keys())) {
      if (!(key in seen)) {
        taskRawCache.delete(key);
        taskObjCache.delete(key);
      }
    }
    const mapped = Object.keys(seen).map((id) => {
      const rawJson = taskFingerprint(seen[id]);
      const prevObj = taskObjCache.get(id);
      if (prevObj && taskRawCache.get(id) === rawJson) return prevObj;
      const nextObj = toTask(seen[id]);
      taskRawCache.set(id, rawJson);
      taskObjCache.set(id, nextObj);
      return nextObj;
    });
    mapped.sort((a, b) => b.createdAt - a.createdAt);
    if (loadedRecentCount === 0) loadedRecentCount = board.recent.length;
    hasMoreOlder.set(mapped.length < (board.summary?.total ?? mapped.length));

    const botsRaw = JSON.stringify(serverBots);
    if (botsRaw !== lastBotsRaw) {
      lastBotsRaw = botsRaw;
      bots.set([...serverBots.map(fromDto), ROUTER_BOT]);
    }
    if (hive) {
      const hiveRaw = JSON.stringify(hive);
      if (hiveRaw !== lastHiveRaw) {
        lastHiveRaw = hiveRaw;
        hiveData.set(hive);
      }
    }
    if (autos) {
      const autosRaw = JSON.stringify(autos);
      if (autosRaw !== lastAutosRaw) {
        lastAutosRaw = autosRaw;
        automations.set(autos);
      }
    }
    if (serverCoders) applyCodersPayload(serverCoders);
    if (suggestions) {
      const tplRaw = JSON.stringify(suggestions.templates);
      const asksRaw = JSON.stringify(suggestions.recent);
      if (tplRaw !== lastTemplatesRaw) {
        lastTemplatesRaw = tplRaw;
        templates.set(suggestions.templates);
      }
      if (asksRaw !== lastAsksRaw) {
        lastAsksRaw = asksRaw;
        recentAsks.set(suggestions.recent);
      }
    }
    const prevTasks = tasks();
    const tasksUnchanged = prevTasks.length === mapped.length && mapped.every((t, i) => prevTasks[i] === t);
    if (!tasksUnchanged) tasks.set(mapped);
    connection.set("online");
    syncError.set(null);
    if (authError()) authError.set(null);
    trackTaskNotifications(mapped);

    if (wantGov) void refreshGovernance();

    // 选中任务：没有详情缓存、状态变了、或圆桌还在推进时，补拉一次完整详情（含 trace / deliberation）
    const sel = selectedTask();
    if (sel) {
      const rawSel = seen[sel.id];
      const cached = taskDetails()[sel.id];
      const stale =
        !cached ||
        (rawSel !== undefined &&
          (cached.status !== rawSel.status ||
            cached.finishedAt !== rawSel.finishedAt ||
            cached.deliberation?.updatedAt !== rawSel.deliberation?.updatedAt ||
            cached.collab?.version !== rawSel.collab?.version)) ||
        sel.deliberation?.status === "running";
      if (stale) void loadTaskDetail(sel.id);
    }
  } catch (e) {
    const status = (e as { status?: unknown } | null)?.status;
    if (status === 401 || status === 403) {
      authError.set(messageOf(e));
      syncError.set(messageOf(e));
    } else {
      connection.set("offline");
      syncError.set(messageOf(e));
    }
  } finally {
    inflight = false;
    if (again) {
      again = false;
      void refresh();
    }
  }
}

/** 任务列表底部「加载更早」：按服务端 offset 翻更早一页合并去重 */
export async function loadOlderTasks(): Promise<void> {
  try {
    const page = await fetchBoard({ limit: 30, offset: loadedRecentCount });
    const fresh: TaskRecord[] = [];
    for (const rec of [...page.recent, ...page.needsAction]) {
      if (!loadedExtraRecords.has(rec.taskId)) {
        loadedExtraRecords.set(rec.taskId, rec);
        fresh.push(rec);
      }
    }
    loadedRecentCount += page.recent.length;
    await refresh();
  } catch (e) {
    syncError.set(messageOf(e));
  }
}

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
export function appendInlineQuote(currentDraft: string, quoteText: string): string {
  const oneLine = quoteText.trim().replace(/\s+/g, " ");
  const piece = `关于「${oneLine}」：`;
  const head = currentDraft.trim();
  return head ? `${head} ${piece}` : piece;
}

let followupQuoteSink: ((quoteText: string) => void) | null = null;
/** 当前详情页「接着交代」输入框挂载时注册接收器，返回注销函数。 */
export function registerFollowupQuoteSink(fn: (quoteText: string) => void): () => void {
  followupQuoteSink = fn;
  return () => {
    if (followupQuoteSink === fn) followupQuoteSink = null;
  };
}

/** 「引用追问」落点：优先填进当前任务的「接着交代」框并聚焦；没有追问框时兜底进全局派活草稿。 */
export function quoteIntoComposer(quoteText: string): void {
  if (followupQuoteSink) {
    followupQuoteSink(quoteText);
    return;
  }
  const next = appendInlineQuote(draft(), quoteText);
  draft.set(next);
  if (view() !== "tasks") view.set("tasks");
  focusComposer();
  setTimeout(() => {
    composerRef()?.setSelection(next.length, next.length);
  }, 30);
}

/** 代码块动作「让鲁班改这段」：把代码块装进主派活框、点名鲁班并把光标放到修改要求处 */
export function handCodeToCoder(block: { code: string; language?: string }): void {
  const lang = (block.language ?? "").trim();
  const fenced = `\`\`\`${lang}\n${block.code.trimEnd()}\n\`\`\``;
  const text = `请帮我修改这段代码：\n\n${fenced}\n\n修改要求：`;
  draft.set(text);
  setTargetBot("coder");
  view.set("tasks");
  const caretPos = text.length;
  setTimeout(() => {
    const r = composerRef();
    r?.focus();
    r?.setSelection(caretPos, caretPos);
  }, 50);
  showToast({
    kind: "success",
    title: "代码已放进派活框，并点名鲁班",
    description: "在「修改要求：」后补充你的改动目标，回车即可派出",
    duration: 5000,
  });
}

export function focusComposer() {
  // 在蜂巢里也可以从菜单 / 命令面板直接来派活：先切回任务工作区，等蒙版挂上再把焦点交给输入框
  if (view() !== "tasks") {
    view.set("tasks");
    setTimeout(() => composerRef()?.focus(), 40);
    return;
  }
  composerRef()?.focus();
}

export function focusSearch() {
  if (view() !== "tasks") {
    view.set("tasks");
    setTimeout(() => searchRef()?.focus(), 40);
    return;
  }
  searchRef()?.focus();
}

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

export const botFormOpen = signal(false);
/** 正在编辑的自建专员 id；null = 新建 */
export const botEditingId = signal<string | null>(null);
export const botDraftName = signal("");
export const botDraftRole = signal("");
export const botDraftBrief = signal("");
export const botDraftSkills = signal("");
export const botDraftHue = signal(4);
export const botDraftAgent = signal("agentia");
export const botDraftEffort = signal("medium");
/** 额度来源：auto（自动）/ space（空间额度），对照 Mira 的「额度来源」 */
export const botDraftQuota = signal("auto");
export const botDraftWorkspace = signal("");
export const botSaving = signal(false);
export const botFormError = signal<string | null>(null);

function nextHue(): number {
  const used = new Set(bots().map((b) => b.hue));
  for (let i = 1; i <= 5; i++) if (!used.has(i)) return i;
  return 4;
}

/** 新建（不传）或编辑某位自建专员（传 bot）：同一套版式，对照 Mira 的「新建助手 / 助手设置」 */
export function openBotForm(bot?: Bot) {
  botFormError.set(null);
  if (bot) {
    botEditingId.set(bot.id);
    botDraftName.set(bot.name);
    botDraftRole.set(bot.role);
    botDraftBrief.set(bot.brief ?? "");
    botDraftSkills.set((bot.skills ?? []).join("，"));
    botDraftHue.set(bot.hue);
    botDraftAgent.set(bot.agent ?? "agentia");
    botDraftEffort.set(bot.effort ?? "medium");
    botDraftQuota.set(bot.quota ?? "auto");
    botDraftWorkspace.set(bot.workspace ?? "");
  } else {
    botEditingId.set(null);
    botDraftName.set("");
    botDraftRole.set("");
    botDraftBrief.set("");
    botDraftSkills.set("");
    botDraftHue.set(nextHue());
    botDraftAgent.set("agentia");
    botDraftEffort.set("medium");
    botDraftQuota.set("auto");
    botDraftWorkspace.set("");
  }
  botFormOpen.set(true);
}

export function closeBotForm() {
  if (botSaving()) return;
  botFormOpen.set(false);
}

/** 提交给 superdesk POST /bots：写盘并重建 Router 名单，成功后重新拉一次（名单里就有了） */
export async function submitBot(): Promise<void> {
  const name = botDraftName().trim();
  const brief = botDraftBrief().trim();
  if (!name) {
    botFormError.set("先给它起个名字");
    return;
  }
  if (!brief) {
    botFormError.set("用一句话写清它帮你做什么");
    return;
  }
  if (botSaving()) return;
  botSaving.set(true);
  botFormError.set(null);
  try {
    // 本事：逗号 / 顿号 / 空格分隔，去空、去重、最多 6 个
    const skills = [
      ...new Set(
        botDraftSkills()
          .split(/[,，、/|\s]+/)
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .map((t) => t.slice(0, 8)),
      ),
    ].slice(0, 6);
    const input = {
      name,
      role: botDraftRole().trim() || "自定义",
      brief,
      hue: botDraftHue(),
      ...(skills.length > 0 ? { skills } : {}),
      agent: botDraftAgent(),
      effort: botDraftEffort(),
      quota: botDraftQuota(),
      ...(botDraftWorkspace().trim() ? { workspace: botDraftWorkspace().trim() } : {}),
    };
    const editing = botEditingId();
    const targetBot = editing ? bots().find((b) => b.id === editing) : undefined;
    if (targetBot?.builtin) {
      // 内置专员：名字与角色固定，职责 / 本事 / 推理强度 / 身份色走服务端覆盖文件真实保存
      await patchBot(editing!, {
        brief: input.brief,
        hue: input.hue,
        ...(skills.length > 0 ? { skills } : {}),
        effort: input.effort,
      });
    } else if (editing) {
      await patchBot(editing, {
        name: input.name,
        role: input.role,
        brief: input.brief,
        hue: input.hue,
        ...(skills.length > 0 ? { skills } : {}),
        agent: "agentia",
        effort: input.effort,
      });
    } else {
      await postBot({
        name: input.name,
        role: input.role,
        brief: input.brief,
        hue: input.hue,
        ...(skills.length > 0 ? { skills } : {}),
        agent: "agentia",
        effort: input.effort,
      });
    }
    botFormOpen.set(false);
    botEditingId.set(null);
    await refresh();
  } catch (e) {
    botFormError.set(messageOf(e));
  } finally {
    botSaving.set(false);
  }
}

/** 切视图：回到任务工作区，同时清掉按 bot 的筛选 */
export function setFilter(id: FilterId) {
  view.set("tasks");
  filter.set(id);
  botFilter.set(null);
}

/** 对当前选中的任务执行命令；不适用时静默，菜单的 disabled 负责提示不可用 */
export function approveSelected() {
  const t = selectedTask();
  if (t && t.state === "needs_approval") approve(t.id);
}

export function rejectSelected() {
  const t = selectedTask();
  if (t && t.state === "needs_approval") reject(t.id);
}

const archivedCache = signal<Task[]>([]);

export const counts = computed(() => {
  const list = tasks();
  const seen = new Set(list.filter((t) => t.archived).map((t) => t.id));
  const extraArchived = archivedCache().filter((t) => t.archived && !seen.has(t.id)).length;
  return {
    all: list.filter((t) => !t.archived).length,
    approval: list.filter((t) => !t.archived && t.state === "needs_approval").length,
    running: list.filter((t) => !t.archived && (t.state === "running" || t.state === "queued")).length,
    done: list.filter((t) => !t.archived && (t.state === "done" || t.state === "failed")).length,
    archived: list.filter((t) => t.archived).length + extraArchived,
  };
});

export function botById(id: string): Bot | undefined {
  return bots().find((b) => b.id === id);
}

/** 单条任务对应的头像状态：只由本任务的 state 决定，绝不被同一专员的其它在跑任务串扰 */
export function taskMood(task: { state: string; cancelled?: boolean }): BotMood {
  if (task.state === "needs_approval") return "waiting";
  if (task.state === "running" || task.state === "queued") return "working";
  if (task.state === "failed" && !task.cancelled) return "failed";
  return "idle";
}

export function botMood(botId: string): BotMood {
  const mine = tasks().filter((t) => t.botId === botId);
  if (mine.some((t) => t.state === "needs_approval")) return "waiting";
  if (mine.some((t) => t.state === "running" || t.state === "queued")) return "working";
  return "idle";
}

export const MOOD_LABEL: Record<BotMood, string> = {
  idle: "空闲",
  working: "在忙",
  waiting: "等你批准",
  failed: "有失败",
};

function matchesFilters(t: Task, skipQuery = false): boolean {
  const b = botFilter();
  if (b && t.botId !== b) return false;
  const f = filter();
  if (f === "archived") {
    if (!t.archived) return false;
    return true;
  }
  if (t.archived) return false;
  if (f === "approval" && t.state !== "needs_approval") return false;
  if (f === "running" && t.state !== "running" && t.state !== "queued") return false;
  if (f === "done" && t.state !== "done" && t.state !== "failed") return false;
  if (skipQuery) return true;
  const q = query().trim().toLowerCase();
  if (q) {
    const bot = botById(t.botId);
    const hay = [
      t.title,
      t.resultText ?? "",
      t.error ?? "",
      bot?.name ?? "",
      bot?.role ?? "",
      ...t.steps.map((s) => s.label),
      ...t.pending.flatMap((p) => [p.action, p.detail]),
    ]
      .join("\n")
      .toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

const LANE: Record<TaskState, number> = {
  needs_approval: 0,
  running: 1,
  queued: 1,
  done: 2,
  failed: 2,
};

/**
 * 列表看到的顺序：等你拍板的在最上，其次进行中，最后已结束；组内新任务在上。
 * 默认选中的是「屏幕上的第一条」，所以它和列表里高亮的那行永远是同一条。
 */
export function visibleTasks(): Task[] {
  const base = tasks();
  if (filter() === "archived") {
    const seen = new Set(base.filter((t) => t.archived).map((t) => t.id));
    const merged = [...base, ...archivedCache().filter((t) => !seen.has(t.id))];
    return merged.filter((t) => matchesFilters(t)).sort((a, b) => b.createdAt - a.createdAt);
  }
  const local = base.filter((t) => matchesFilters(t));
  const q = query().trim();
  if (q && filter() !== "archived") {
    const seen = new Set(local.map((t) => t.id));
    for (const rec of remoteSearchRecords()) {
      if (seen.has(rec.taskId)) continue;
      const t = toTask(rec);
      if (matchesFilters(t)) local.push(t);
    }
  }
  return local.sort(
    (a, b) =>
      LANE[a.state] - LANE[b.state] ||
      Number(b.pinned === true) - Number(a.pinned === true) ||
      b.createdAt - a.createdAt,
  );
}

/** 选中的任务；它被筛掉时退回到列表里的第一条，详情永远说的是屏幕上看得见的任务。 */
export function selectedTask(): Task | undefined {
  if (detailDismissed()) return undefined;
  const list = visibleTasks();
  const id = selectedId();
  const base = list.find((t) => t.id === id) ?? list[0];
  if (!base) return undefined;
  return withDetail(base);
}

/** 把 /tasks/:id 拉到的完整详情（trace 推导出的 steps/sessions、deliberation）合并进列表项，列表最新状态优先 */
function withDetail(base: Task): Task {
  const rec = taskDetails()[base.id];
  if (!rec) return base;
  const full = toTask(rec);
  const steps = full.steps.length > 0 ? full.steps : base.steps;
  return {
    ...full,
    title: base.title,
    customTitle: base.customTitle,
    archived: base.archived,
    pinned: base.pinned,
    cancelled: base.cancelled ?? full.cancelled,
    state: base.state,
    steps,
    resultText: base.state === "done" ? (full.resultText ?? base.resultText) : base.resultText,
    pending: base.state === "needs_approval" ? (full.pending.length > 0 ? full.pending : base.pending) : [],
    deliberation: rec.deliberation ?? base.deliberation,
    collab: full.collab ?? base.collab,
  };
}

const detailInflight = new Set<string>();
export async function loadTaskDetail(taskId: string): Promise<void> {
  if (detailInflight.has(taskId)) return;
  detailInflight.add(taskId);
  try {
    const rec = await fetchTask(taskId);
    taskDetails.update((m) => {
      const cur = m[taskId];
      // 防旧包覆盖新协作状态：在途详情响应回来时若已有更新的协作版本，保留新版协作字段
      if (cur && (cur.collab?.version ?? 0) > (rec.collab?.version ?? 0)) {
        return { ...m, [taskId]: { ...rec, collab: cur.collab } };
      }
      return { ...m, [taskId]: rec };
    });
  } catch {
    // 详情接口暂时不可用时用列表数据兜底，不打断页面
  } finally {
    detailInflight.delete(taskId);
  }
}

/**
 * 每条任务的起点取 startedAt ?? createdAt —— 这段等待是 superdesk 真正耗掉的时间。
 * 没结束的（running / 待批准）算到此刻；读 tick() 让界面每秒重算。
 */
export function elapsed(task: Task): string {
  // 已结束任务的时间固定不变，不订阅每秒时钟，避免整列历史卡片每秒重渲染
  if (task.finishedAt == null) tick();
  const start = task.startedAt ?? task.createdAt;
  const end = task.finishedAt ?? Date.now();
  const s = Math.max(0, Math.round((end - start) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** 派活时实时预判：和 superdesk Router 的 system prompt 同一套判断规则。 */
function pickBot(text: string): Bot {
  const list = bots();
  const want = (id: string) => list.find((b) => b.id === id) ?? list[0];
  // 文本里 @ 了某位专员：直接按点名的来（和 superdesk 的 /route 一致）
  const at = text.match(/@([^\s，,：:]+)/);
  if (at) {
    const picked = list.find((b) => b.name === at[1] || b.id === at[1]);
    if (picked) return picked;
  }
  if (/打开|点击|点开|填写|发送|发出去|截图|安装|操作|窗口|邮件/.test(text)) return want("ops");
  // 自定义专员：草稿里出现它的名字、角色或职责里的词，就预判交给它
  const BUILTIN_ROLES = ["调研分析", "写稿整理", "本机操作", "写代码", "翻译"];
  const custom = list.find((b) => {
    if (b.builtin !== false) return false;
    if (text.includes(b.name) || (!BUILTIN_ROLES.includes(b.role) && text.includes(b.role))) return true;
    const tokens = (b.brief ?? "").split(/[，。、;；,.\s]+/).filter((t) => t.length >= 2);
    return tokens.some((t) => text.includes(t));
  });
  if (custom) return custom;
  // 写代码：交给鲁班 —— superdesk 那边调的是你本机的 Claude Code，动手前要批准
  if (/代码|coding|bug|报错|重构|函数|脚本|接口|组件|编译|类型错误|测试|仓库|repo|commit|项目|实现|修复/i.test(text)) {
    return want("coder");
  }
  if (/翻译|译文|译成|译为|英译中|中译英|translate/i.test(text)) return want("translator");
  if (/写|整理|润色|起草|提纲|周报|日报|摘要|稿|汇总/.test(text)) return want("writer");
  return want("research");
}

export function routePreview(): Bot | null {
  const text = draft().trim();
  if (!text) return null;
  // 点了「指定给某位专员」就按点名的来
  const target = targetBotId();
  if (target) {
    const picked = bots().find((b) => b.id === target);
    if (picked) return picked;
  }
  return pickBot(text);
}

/** 预判的分工（来自 /route，多步/并行时显示）；只有一步且和本地预判一致时不重复展示 */
export function routePlanActive(): RoutePlanDto | null {
  const plan = routePlan();
  // 一步的计划和本地「大概交给」说的是同一件事，不重复；两步以上（顺次 / 并行）才值得提前摊开
  if (!plan || plan.steps.length <= 1) return null;
  return plan;
}

/** 取附件快照：空数组时返回 undefined（不往请求里塞空字段，保持默认请求体干净） */
function draftAttachmentSnapshot(): Array<{ name: string; text: string; path?: string }> | undefined {
  const list = attachmentsPayload();
  return list.length > 0 ? list : undefined;
}

export async function dispatch(): Promise<void> {
  const text = draft().trim();
  if (!text || sending()) return;
  if (isViewer()) {
    dispatchError.set("当前是只读角色，不能派活；你可以在任务详情里添加协作备注");
    return;
  }
  sending.set(true);
  try {
    const botId = targetBotId();
    const forced = effectiveDeliberate(text);
    const attachments = draftAttachmentSnapshot();
    const res = await postDispatch(text, {
      botId: botId ?? undefined,
      ...(forced ? { deliberate: true } : {}),
      ...(forced && deliberateBotIds() ? { botIds: deliberateBotIds()! } : {}),
      ...(activeCodeOpts() ? { codeOpts: activeCodeOpts()! } : {}),
      ...(attachments ? { attachments } : {}),
    });
    clearAttachments();
    draft.set("");
    query.set("");
    targetBotId.set(null);
    routePlan.set(null);
    deliberateMode.set(false);
    dispatchError.set(null);
    // 新任务如果不符合当前筛选或不在任务工作区，就先回到「全部」任务视图，保证它出现在屏幕上
    if (view() !== "tasks" || filter() === "done" || filter() === "approval") {
      view.set("tasks");
      filter.set("all");
      botFilter.set(null);
    }
    selectedId.set(res.taskId);
    await refresh();
  } catch (e) {
    if (isHttpClientError(e)) {
      dispatchError.set(messageOf(e));
    } else {
      connection.set("offline");
      syncError.set(messageOf(e));
    }
  } finally {
    sending.set(false);
  }
}

/** 详情页「接着交代」与圆桌「按建议行动 / 再辩一轮」共用的续派：带 contextId 让后端拼入前序结果 */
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

export function selectTask(id: string) {
  detailDismissed.set(false);
  selectedId.set(id);
  detailOpen.set(true);
  void loadTaskDetail(id);
}

/** 从任务详情返回上级（此刻 / 任务列表）：收起详情并暂停自动兜底选中第一条 */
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

export const marketOpen = signal(false);
export const marketData = signal<MarketDto | null>(null);
export const marketError = signal<string | null>(null);
/** 正在添加的项：`team:content` / `single:meeting`；null = 没在添加 */
export const marketBusy = signal<string | null>(null);
/** 市场分段：助手团 / 单个助手（对照 Mira 的「助手团 / 单个助手」标签） */
export const marketTab = signal<"team" | "single">("team");
/** 市场搜索框（搜名字、一句话职责、成员） */
export const marketQuery = signal("");

async function loadMarket(): Promise<void> {
  try {
    marketData.set(await fetchMarket());
    marketError.set(null);
  } catch (e) {
    marketError.set(messageOf(e));
  }
}

export function openMarket() {
  marketError.set(null);
  marketTab.set("team");
  marketQuery.set("");
  marketOpen.set(true);
  void loadMarket();
}

export function closeMarket() {
  if (marketBusy()) return;
  marketOpen.set(false);
}

/** 添加一个助手团 / 单个助手：POST /market/install → 刷新蜂巢与市场（已添加的标成 installed） */
export async function installMarketItem(kind: "team" | "single", id: string): Promise<void> {
  const key = `${kind}:${id}`;
  if (marketBusy()) return;
  marketBusy.set(key);
  marketError.set(null);
  try {
    await postMarketInstall(kind, id);
    await Promise.all([refresh(), loadMarket()]);
  } catch (e) {
    marketError.set(messageOf(e));
  } finally {
    marketBusy.set(null);
  }
}

/** 删掉某位专员的一条长期规矩（专员档案里 ×）：DELETE /bots/:id/rules/:ruleId → 刷新 */
export async function removeBotRule(botId: string, ruleId: string): Promise<void> {
  try {
    await deleteBotRule(botId, ruleId);
    await refreshBotsNow();
  } catch (e) {
    syncError.set(messageOf(e));
  }
}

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

function activeCodeOpts(): CodeOptsDto | undefined {
  const out: CodeOptsDto = {
    ...(codeEngine() !== "auto" ? { engine: codeEngine() } : {}),
    ...(codeMode() !== "edit" ? { mode: codeMode() } : {}),
    ...(codeCwd() ? { cwd: codeCwd() } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

// ---------------------------------------------------------------- 任务管理：取消 / 置顶 / 归档 / 重命名 / 全文搜索

export const actionError = signal<string | null>(null);
export const taskCancelling = signal<string | null>(null);
export const taskRenamingId = signal<string | null>(null);
export const taskRenameDraft = signal("");
export const taskRenameSaving = signal(false);
export const remoteSearchRecords = signal<TaskRecord[]>([]);

export function isTaskActive(t: Task): boolean {
  return t.state === "running" || t.state === "queued" || t.state === "needs_approval";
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

function applyLocalMeta(id: string, patch: Partial<Task>): void {
  tasks.update((list) => list.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  archivedCache.update((list) => list.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  remoteSearchRecords.update((list) =>
    list.map((r) =>
      r.taskId === id
        ? {
            ...r,
            ...(patch.title !== undefined ? { customTitle: patch.title } : {}),
            ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
            ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
          }
        : r,
    ),
  );
}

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
  const t = tasks().find((x) => x.id === id) ?? (taskDetails()[id] ? toTask(taskDetails()[id]) : undefined);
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

let searchSyncTimer: ReturnType<typeof setTimeout> | null = null;
let searchSyncStarted = false;
let searchSeq = 0;

/** 后端全文搜索：本地即时过滤之外，防抖 250ms 去服务端搜未加载进列表的历史任务 */
export function startSearchSync(): void {
  if (searchSyncStarted) return;
  searchSyncStarted = true;
  effect(() => {
    if (filter() !== "archived") return;
    fetchBoard({ archived: true, limit: 60 })
      .then((b) => {
        const mapped = new Map<string, Task>();
        for (const rec of [...b.recent, ...b.needsAction]) mapped.set(rec.taskId, toTask(rec));
        archivedCache.update((prev) => {
          for (const t of prev) if (!mapped.has(t.id) && t.archived) mapped.set(t.id, t);
          return [...mapped.values()];
        });
      })
      .catch(() => {});
  });
  effect(() => {
    const q = query().trim();
    if (searchSyncTimer) clearTimeout(searchSyncTimer);
    const seq = ++searchSeq;
    if (!q || filter() === "archived") {
      if (remoteSearchRecords().length > 0) remoteSearchRecords.set([]);
      return;
    }
    searchSyncTimer = setTimeout(() => {
      void fetchBoard({ limit: 40, q })
        .then((b) => {
          if (seq !== searchSeq || query().trim() !== q) return;
          const seen = new Set<string>();
          const merged: TaskRecord[] = [];
          for (const rec of [...b.needsAction, ...b.recent]) {
            if (seen.has(rec.taskId)) continue;
            seen.add(rec.taskId);
            merged.push(rec);
          }
          remoteSearchRecords.set(merged);
        })
        .catch(() => {});
    }, 250);
  });
}

// ---------------------------------------------------------------- 自动化结构化排期与运行历史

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

function trackTaskNotifications(list: Task[]): void {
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
