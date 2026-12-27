/**
 * 看板数据与派生列表：任务信号、详情缓存、轮询刷新、筛选计数与搜索同步
 * 拆分自原 store.ts（按领域内聚，跨模块依赖显式 import；对外统一门面见 ./store.ts）。
 */
import {
  computed,
  effect,
  signal,
} from "nsh";
import { platform } from "nsh";

import {
  dismissToast,
} from "../../../ui/overlays/toast";


import { matchesTaskSearch } from "../../core/protocol/board-filter";
import {
  fetchAutomations,
  fetchBoard,
  fetchBots,
  fetchCoders,
  fetchHive,
  fetchAudit,
  fetchGatewayPolicy,
  fetchMemory,
  fetchSuggestions,
  fetchTask,
} from "../../core/api/client";
import {
  fromDto,
  ROUTER_BOT,
  toTask as toTaskModel,
} from "../../core/protocol/task-model";
import {
  applyCodersPayload,
} from "../settings/coder-keys";
import {
  authError,
  refreshCollabState,
} from "../collab";
import { detailDismissed, phoneManageOpen, view } from "../navigation-store";
import { recentAsks, templates } from "./dispatch-store";
import { botById, bots, hiveData } from "../bots-store";
import { automations } from "../automations-store";
import { trackTaskNotifications } from "../settings/settings-store";
import { auditData, gatewayPolicy, memoryData } from "../governance/governance-store";
import { registerBoardExports } from "../store-bus";

import type { Connection, FilterId, Task, TaskState } from "../../core/protocol/task-model";
import type { TaskRecord } from "../../core/api/client";
export function taskFromRecord(rec: TaskRecord): Task {
  return toTaskModel(rec, bots());
}


export const HOST_PHONE = platform.os === "ios" || platform.os === "android";

// ---------------------------------------------------------------- 状态


export const tasks = signal<Task[]>([]);

export const connection = signal<Connection>("connecting");

export const syncError = signal<string | null>(null);

export const taskDetails = signal<Record<string, TaskRecord>>({});
/** 详情页「接着交代」与圆桌定稿「一键派行动 / 再辩一轮」的发送状态与错误 */

export const hasMoreOlder = signal(false);

export const filter = signal<FilterId>("all");

export const botFilter = signal<string | null>(null);

export const selectedId = signal<string | null>(null);

/** 「我负责」筛选：提升到 store 层，跨页打开任务时可正确判断目标是否会被它挡住 */
export const onlyMine = signal(false);

export const query = signal("");
/** 手机端：列表 / 详情两个页面 */

export const tick = signal(0);
/** 派活输入框的 ref：⌘K 和菜单的「派活…」都聚焦到这里 */


export function messageOf(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  const s = String(e ?? "");
  return s || "请求失败";
}


// 代次（epoch）隔离：切空间 / 重置缓存时递增，旧代次的慢响应回来后一律丢弃，绝不把 A 空间写进 B 空间
let refreshEpoch = 0;

const activeRefreshEpochs = new Set<number>();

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
const taskDetailsInflight = new Set<string>();

const taskRawCache = new Map<string, string>();

const taskObjCache = new Map<string, Task>();

/** 切换后端接口地址时调用：清空按内容指纹复用的渲染缓存，确保新服务的数据一定刷进界面 */

export function resetRefreshCaches(): void {
  refreshEpoch += 1;
  again = false;
  taskDetailsInflight.clear();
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


export function isHttpClientError(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500;
}


export async function refreshBotsNow(): Promise<void> {
  const serverBots = await fetchBots();
  lastBotsRaw = JSON.stringify(serverBots);
  bots.set([...serverBots.map(fromDto), ROUTER_BOT]);
}


/** 治理基础数据（放权/审计/记忆）拉取失败提示：与「加载成功但没有数据」严格区分 */
export const governanceLoadError = signal<string | null>(null);

export async function refreshGovernance(): Promise<void> {
  const settle = <T,>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
  const [gatewayRes, auditRes, memoryRes] = await Promise.all([
    settle(fetchGatewayPolicy()),
    settle(fetchAudit()),
    settle(fetchMemory()),
  ]);
  const failedLabels: string[] = [];
  if (gatewayRes.ok) gatewayPolicy.set(gatewayRes.value);
  else failedLabels.push("权限配置");
  if (auditRes.ok) auditData.set(auditRes.value);
  else failedLabels.push("执行记录");
  if (memoryRes.ok) memoryData.set(memoryRes.value);
  else failedLabels.push("长期记忆");
  if (failedLabels.length > 0) {
    const firstErr = !gatewayRes.ok ? gatewayRes.error : !auditRes.ok ? auditRes.error : !memoryRes.ok ? memoryRes.error : null;
    governanceLoadError.set(`${failedLabels.join("、")}加载失败${firstErr ? `：${messageOf(firstErr)}` : "，请检查服务连接后重试"}`);
  } else {
    governanceLoadError.set(null);
  }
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

function hashTextFnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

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
    hashTextFnv1a(finalText),
    r?.verification?.status ?? "",
    r?.verification?.revised ? 1 : 0,
    r?.verification?.notes?.length ?? 0,
    rec.deliberation?.updatedAt ?? 0,
    rec.collab?.version ?? "",
    live.length,
    String(lastLive?.state ?? lastLive?.status ?? ""),
    hashTextFnv1a(`${String(lastLive?.title ?? lastLive?.label ?? "")}:${String(lastLive?.detail ?? lastLive?.summary ?? lastLive?.output ?? "")}`),
    u.inputTokens ?? 0,
    u.outputTokens ?? 0,
    rec.codeOpts?.engine ?? "",
    rec.codeOpts?.mode ?? "",
  ].join("|");
}


export async function refresh(): Promise<void> {
  const epoch = refreshEpoch;
  // 只与「同代次」的在途请求互斥；旧空间慢请求挂起时不阻塞新空间立刻发起刷新
  if (activeRefreshEpochs.has(epoch)) {
    again = true;
    return;
  }
  activeRefreshEpochs.add(epoch);
  try {
    const wantHive = view() === "hive" || !didInitialExtras;
    const wantAutos = view() === "automations" || phoneManageOpen() || !didInitialExtras;
    const wantGov = view() === "governance";
    const wantSlow = !didInitialExtras || Date.now() - lastSlowFetchAt > 30_000;
    void refreshCollabState();

    const [board, serverBots, hive, autos, serverCoders, suggestions, slowGateway, slowMemory] = await Promise.all([
      fetchBoard(),
      fetchBots(),
      wantHive ? fetchHive().catch(() => null) : Promise.resolve(null),
      wantAutos ? fetchAutomations().catch(() => null) : Promise.resolve(null),
      wantSlow ? fetchCoders().catch(() => null) : Promise.resolve(null),
      wantSlow ? fetchSuggestions().catch(() => null) : Promise.resolve(null),
      wantSlow ? fetchGatewayPolicy().catch(() => null) : Promise.resolve(null),
      // 首次启动与慢刷新周期同步拉一次记忆，保证未进过治理页时「待确认」外露角标也能出现并随后台沉淀更新
      wantSlow ? fetchMemory().catch(() => null) : Promise.resolve(null),
    ]);
    if (epoch !== refreshEpoch) return;
    if (wantSlow) lastSlowFetchAt = Date.now();
    if (slowGateway) gatewayPolicy.set(slowGateway);
    if (slowMemory) memoryData.set(slowMemory);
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
      const nextObj = taskFromRecord(seen[id]);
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
            cached.collab?.version !== rawSel.collab?.version ||
            (rawSel.liveSteps?.length ?? 0) !== (cached.liveSteps?.length ?? 0) ||
            (rawSel.result?.finalText?.length ?? 0) !== (cached.result?.finalText?.length ?? 0))) ||
        sel.deliberation?.status === "running" ||
        isTaskActive(sel);
      if (stale) void loadTaskDetail(sel.id);
    }
  } catch (e) {
    if (epoch !== refreshEpoch) return;
    const status = (e as { status?: unknown } | null)?.status;
    if (status === 401 || status === 403) {
      authError.set(messageOf(e));
      syncError.set(messageOf(e));
    } else {
      connection.set("offline");
      syncError.set(messageOf(e));
    }
  } finally {
    activeRefreshEpochs.delete(epoch);
    if (again) {
      again = false;
      void refresh();
    }
  }
}

/** 任务列表底部「加载更早」：按服务端 offset 翻更早一页合并去重 */

export async function loadOlderTasks(): Promise<void> {
  const epoch = refreshEpoch;
  try {
    const page = await fetchBoard({ limit: 30, offset: loadedRecentCount });
    if (epoch !== refreshEpoch) return;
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


export const archivedCache = signal<Task[]>([]);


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
    if (!matchesTaskSearch(t, q, botById(t.botId))) return false;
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
      const t = taskFromRecord(rec);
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

/** 在全量缓存（看板、归档缓存、远端搜索、详情缓存）里按 id 解析任务，绝不因当前筛选挡住就串成别的任务 */
function findTaskAnywhere(id: string): Task | undefined {
  const direct = tasks().find((t) => t.id === id) ?? archivedCache().find((t) => t.id === id);
  if (direct) return direct;
  const remote = remoteSearchRecords().find((r) => r.taskId === id);
  if (remote) return taskFromRecord(remote);
  const rec = taskDetails()[id];
  return rec ? taskFromRecord(rec) : undefined;
}

/**
 * 选中的任务：
 * - 显式指定了 selectedId 时只解析该 id（归档 / 未翻页 / 搜索外的任务也能打开，找不到不静默回退成列表第一条）；
 * - selectedId 为 null 且未主动收起详情时，才按列表第一条做初始兜底。
 */
export function selectedTask(): Task | undefined {
  if (detailDismissed()) return undefined;
  const id = selectedId();
  if (id !== null) {
    const found = findTaskAnywhere(id);
    return found ? withDetail(found) : undefined;
  }
  const first = visibleTasks()[0];
  return first ? withDetail(first) : undefined;
}

/** 把 /tasks/:id 拉到的完整详情（trace 推导出的 steps/sessions、deliberation）合并进列表项，列表最新状态优先 */

function withDetail(base: Task): Task {
  const rec = taskDetails()[base.id];
  if (!rec) return base;
  const full = taskFromRecord(rec);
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


export async function loadTaskDetail(taskId: string): Promise<void> {
  const epoch = refreshEpoch;
  const key = `${epoch}:${taskId}`;
  if (taskDetailsInflight.has(key)) return;
  taskDetailsInflight.add(key);
  try {
    const rec = await fetchTask(taskId);
    if (epoch !== refreshEpoch) return;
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
    taskDetailsInflight.delete(key);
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

export function setFilter(id: FilterId) {
  view.set("tasks");
  filter.set(id);
  botFilter.set(null);
}

/** 对当前选中的任务执行命令；不适用时静默，菜单的 disabled 负责提示不可用 */


export function isTaskActive(t: Task): boolean {
  return t.state === "running" || t.state === "queued" || t.state === "needs_approval";
}


export function applyLocalMeta(id: string, patch: Partial<Task>): void {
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

export const remoteSearchRecords = signal<TaskRecord[]>([]);

export function startSearchSync(): void {
  if (searchSyncStarted) return;
  searchSyncStarted = true;
  effect(() => {
    if (filter() !== "archived") return;
    fetchBoard({ archived: true, limit: 60 })
      .then((b) => {
        const mapped = new Map<string, Task>();
        for (const rec of [...b.recent, ...b.needsAction]) mapped.set(rec.taskId, taskFromRecord(rec));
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


let searchSyncTimer: ReturnType<typeof setTimeout> | null = null;

let searchSyncStarted = false;

let searchSeq = 0;

/** 后端全文搜索：本地即时过滤之外，防抖 250ms 去服务端搜未加载进列表的历史任务 */


export const actionError = signal<string | null>(null);

// 注册到 store-bus 惰性端口，供其他领域 store 在事件回调中反向调用而不形成静态循环 import
registerBoardExports({
  HOST_PHONE,
  actionError,
  applyLocalMeta,
  archivedCache,
  botFilter,
  connection,
  counts,
  elapsed,
  filter,
  governanceLoadError,
  hasMoreOlder,
  isHttpClientError,
  isTaskActive,
  loadOlderTasks,
  loadTaskDetail,
  messageOf,
  onlyMine,
  query,
  refresh,
  refreshAutomationsNow,
  refreshBotsNow,
  refreshGovernance,
  remoteSearchRecords,
  resetRefreshCaches,
  resetSpaceViewCaches,
  selectedId,
  selectedTask,
  setFilter,
  startSearchSync,
  syncError,
  taskDetails,
  taskFromRecord,
  tasks,
  tick,
  visibleTasks
});
