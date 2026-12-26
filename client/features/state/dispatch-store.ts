/**
 * 派活与预判：草稿、路由预判、圆桌席位、快捷派活、模板与选段引用
 * 拆分自原 store.ts（按领域内聚，跨模块依赖显式 import；对外统一门面见 ./store.ts）。
 */
import { computed, effect, signal, Notifications, type InputRef } from "nsh";
import { platform } from "nsh";
import { hapticNotify } from "../../ui/foundation/native";
import { dismissToast, showToast } from "../../ui/toast";
import { attachmentsPayload, clearAttachments } from "../core/attachments";
import { pruneMentionBotIds, type MentionPick } from "../dispatch/mention-model";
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
import { botFilter, connection, filter, isHttpClientError, messageOf, query, refresh, selectedId, syncError } from "./board-store";
import { view } from "./navigation-store";
import { bots } from "./bots-store";
import { activeCodeOpts } from "./settings-store";

export const sending = signal(false);
/** 派活被服务端 4xx 拒绝时的业务原因（显示在输入框下方，不把连接误标成 offline） */

export const dispatchError = signal<string | null>(null);
/** 单条任务完整详情缓存（/board 列表已剥离 result.trace，详情步骤/会话靠它补齐） */

export const draft = signal("");

const mentionPicks = signal<MentionPick[]>([]);

/** 用户在 @ 候选弹窗里点选专员时记录真实 botId（不依赖后续文本正则猜名字） */
export function recordMentionPick(bot: { id: string; name: string }): void {
  const cur = mentionPicks();
  const next = cur.filter((p) => p.botId !== bot.id);
  mentionPicks.set([...next, { botId: bot.id, name: bot.name }]);
}

/** 当前草稿里仍然存在的已选提及 botId（按点选顺序） */
export function activeMentionBotIds(): string[] {
  return pruneMentionBotIds(draft(), mentionPicks());
}

/** 点将组队显式指定的 botIds（手机点将玩偶等场景：不依赖草稿里输入 @名字，派活与 /route 预判共用） */
export const dispatchCastBotIds = signal<string[]>([]);

/** 当前生效的点名 botIds：显式点将优先，其次为草稿里的 @ 提及；圆桌强制开启时不叠加 */
function activeSeatBotIds(): string[] {
  const cast = dispatchCastBotIds();
  return cast.length > 0 ? cast : activeMentionBotIds();
}
/** 工具栏搜索框：按标题、结果、步骤、bot 名字过滤当前列表 */

export const composerRef = signal<InputRef>();
/** 搜索框的 ref：⌘F 和菜单的「搜索任务…」聚焦到这里 */

export const searchRef = signal<InputRef>();
/** ⌘K 命令面板：开关、过滤词、输入框 ref */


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
  const mentionIds = forced ? [] : activeSeatBotIds();
  const customSeats = forced ? deliberateBotIds() : mentionIds.length > 0 ? mentionIds : null;
  const seatsKey = customSeats ? customSeats.join(",") : "";
  routeTimer = setTimeout(() => {
    const seq = ++routeSeq;
    void postRoute(q, botId ?? undefined, {
      ...(forced ? { deliberate: true } : {}),
      ...(customSeats ? { botIds: customSeats } : {}),
    })
      .then((plan) => {
        if (seq !== routeSeq) return;
        // 文本、圆桌开关或自选席位已经变了就不落旧结果
        const curMentionKey = forced ? (deliberateBotIds() ? deliberateBotIds()!.join(",") : "") : activeSeatBotIds().join(",");
        if (draft().trim() !== q || effectiveDeliberate(draft()) !== forced || curMentionKey !== seatsKey) return;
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
    const mentionIds = forced ? [] : activeSeatBotIds();
    const routeBotIds = forced ? deliberateBotIds() : (mentionIds.length > 0 ? mentionIds : null);
    const res = await postDispatch(text, {
      botId: botId ?? mentionIds[0] ?? undefined,
      ...(forced ? { deliberate: true } : {}),
      ...(routeBotIds ? { botIds: routeBotIds } : {}),
      ...(activeCodeOpts() ? { codeOpts: activeCodeOpts()! } : {}),
      ...(attachments ? { attachments } : {}),
    });
    clearAttachments();
    draft.set("");
    query.set("");
    targetBotId.set(null);
    dispatchCastBotIds.set([]);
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
