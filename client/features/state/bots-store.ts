/**
 * 专员与团队：专员名单、蜂巢统计、专员表单与助手市场
 * 拆分自原 store.ts（按领域内聚，跨模块依赖显式 import；对外统一门面见 ./store.ts）。
 */
import { computed, effect, signal, Notifications, type InputRef } from "nsh";
import { platform } from "nsh";
import { hapticNotify } from "../../ui/foundation/native";
import { dismissToast, showToast } from "../../ui/toast";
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
  postBotRule,
  deleteBot as deleteBotApi,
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
import { messageOf, refresh, refreshBotsNow, syncError, tasks } from "./board-store";

export const bots = signal<Bot[]>([ROUTER_BOT]);


export const hiveData = signal<HiveResponse | null>(null);

// ---------------------------------------------------------------- 治理（六图策略层：网关 / 记忆 / 审计）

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

/** 给专员添加一条长期规矩：返回 null 成功，否则返回错误文案 */
export async function addBotRule(botId: string, text: string): Promise<string | null> {
  const clean = text.trim();
  if (clean.length < 3) return "规矩至少写 3 个字，写清楚以后要照做的那句";
  try {
    await postBotRule(botId, clean);
    await refreshBotsNow();
    return null;
  } catch (e) {
    return messageOf(e);
  }
}

/** 删除一位自建专员：成功后从当前列表缓存移除并刷新 */
export async function removeCustomBot(id: string): Promise<string | null> {
  try {
    await deleteBotApi(id);
    bots.set(bots().filter((b) => b.id !== id));
    await refresh();
    return null;
  } catch (e) {
    return messageOf(e);
  }
}
