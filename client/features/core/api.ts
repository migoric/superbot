/**
 * superdesk 的 HTTP 客户端。SuperBot 不自己造任务：列表从 GET /board 来，
 * 派活 POST /dispatch，批准/拒绝 POST /tasks/:id/approve。
 *
 * 服务默认跑在本机 8788（superdesk 的 .env.example 里的 PORT）。
 * nsh.json 的 capabilities.network.hosts 已放行 127.0.0.1 / localhost。
 */

import { Storage } from "nsh";

export const DEFAULT_API_BASE = "http://127.0.0.1:8788";
const API_BASE_STORAGE_KEY = "superbot.apiBase";
const API_KEY_STORAGE_KEY = "superbot.apiKey";
const ACTIVE_SPACE_STORAGE_KEY = "superbot.activeSpaceId";

/** 当前选中的协作空间（default 为默认空间，不带 x-space-id 头） */
export let ACTIVE_SPACE_ID = "default";
export function getActiveSpaceId(): string {
  return ACTIVE_SPACE_ID || "default";
}
export async function setActiveSpaceId(id: string | null): Promise<void> {
  const clean = (id ?? "").trim() || "default";
  ACTIVE_SPACE_ID = clean;
  if (clean === "default") await Storage.removeItem(ACTIVE_SPACE_STORAGE_KEY).catch(() => undefined);
  else await Storage.setItem(ACTIVE_SPACE_STORAGE_KEY, clean).catch(() => undefined);
}

/** 当前生效的后端地址：所有请求都在调用时读取这个变量，改了立即对新请求生效 */
export let API_BASE = DEFAULT_API_BASE;
/** 可选访问密钥：后端配置 API_KEY 时，所有请求自动携带 x-api-key */
export let API_KEY = "";

export function isValidApiBase(url: string): boolean {
  const s = url.trim();
  if (!s.startsWith("http://") && !s.startsWith("https://")) return false;
  try {
    const u = new URL(s);
    return Boolean(u.hostname);
  } catch {
    return false;
  }
}

/** 运行时切换接口地址（传 null 恢复默认 127.0.0.1:8788），并写入 nsh Storage 持久化 */
export async function setApiBase(url: string | null): Promise<void> {
  const clean = url === null ? DEFAULT_API_BASE : url.trim().replace(/\/+$/, "");
  if (!isValidApiBase(clean)) throw new Error("接口地址必须是 http:// 或 https:// 开头的合法地址");
  API_BASE = clean;
  if (clean === DEFAULT_API_BASE) await Storage.removeItem(API_BASE_STORAGE_KEY).catch(() => undefined);
  else await Storage.setItem(API_BASE_STORAGE_KEY, clean).catch(() => undefined);
}

/** 保存或清除访问密钥（传空/null 清除） */
export async function setApiKey(key: string | null): Promise<void> {
  const clean = key ? key.trim() : "";
  API_KEY = clean;
  if (clean) await Storage.setItem(API_KEY_STORAGE_KEY, clean);
  else await Storage.removeItem(API_KEY_STORAGE_KEY).catch(() => undefined);
  await setActiveSpaceId(null);
}

/** App 启动时恢复上次保存的接口地址与访问密钥（无保存则保持默认本机地址） */
export async function hydrateApiBase(): Promise<void> {
  try {
    const saved = await Storage.getItem(API_BASE_STORAGE_KEY);
    if (saved && isValidApiBase(saved)) API_BASE = saved.trim().replace(/\/+$/, "");
  } catch {
    // Storage 不可用时静默使用默认本机地址
  }
  try {
    const key = await Storage.getItem(API_KEY_STORAGE_KEY);
    if (key) API_KEY = key.trim();
  } catch {
    // 忽略读取失败
  }
  try {
    const sp = await Storage.getItem(ACTIVE_SPACE_STORAGE_KEY);
    if (sp && sp.trim()) ACTIVE_SPACE_ID = sp.trim();
  } catch {
    // 忽略读取失败
  }
}

/** 统一请求出口：自动注入 x-api-key，并把 NSH 网络白名单拒绝翻译成人话 */
export async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  await ensureApiBaseHydrated();
  const headers: Record<string, string> = { ...((init?.headers as Record<string, string> | undefined) ?? {}) };
  if (API_KEY && !headers["x-api-key"]) headers["x-api-key"] = API_KEY;
  if (ACTIVE_SPACE_ID && ACTIVE_SPACE_ID !== "default" && !headers["x-space-id"]) headers["x-space-id"] = ACTIVE_SPACE_ID;
  try {
    return await globalThis.fetch(url, { ...init, headers });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const code = String((e as { code?: unknown })?.code ?? "");
    if (/ERR_ACCESS_DENIED/.test(msg) || /ERR_ACCESS_DENIED/.test(code)) {
      const err = new Error("该主机未在应用网络白名单内：请在 nsh.json 的 network.hosts 加入该地址后重新打包");
      (err as Error & { code?: string }).code = "NSH_HOST_DENIED";
      throw err;
    }
    throw e;
  }
}

/** 切换前真实探测目标地址：直连候选 base 请求 /board?limit=1（不走全局 API_BASE），验证是 SuperBot 服务且密钥可用 */
export async function probeBackend(
  base: string,
  key?: string,
  timeoutMs = 5000,
): Promise<{ ok: boolean; error?: string }> {
  const clean = (base || "").trim().replace(/\/+$/, "");
  if (!isValidApiBase(clean)) return { ok: false, error: "地址格式不正确" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const k = (key ?? "").trim();
    const res = await globalThis.fetch(`${clean}/board?limit=1`, {
      headers: { accept: "application/json", ...(k ? { "x-api-key": k } : {}) },
      signal: ctrl.signal,
    });
    if (res.status === 401) return { ok: false, error: "访问密钥或成员令牌不正确（HTTP 401）：请核对后重填；成员令牌被轮换后需向负责人索取新令牌" };
    if (res.status === 403) return { ok: false, error: "访问被拒（HTTP 403）：成员可能已被停用，或后端未开启局域网访问（需负责人开启配对）" };
    if (!res.ok) return { ok: false, error: `目标服务返回 HTTP ${res.status}` };
    const body = (await res.json().catch(() => null)) as { summary?: unknown; recent?: unknown } | null;
    if (!body || (!Array.isArray(body.recent) && typeof body.summary !== "object")) {
      return { ok: false, error: "目标端口可以连上，但响应不是 SuperBot 本地服务的数据格式" };
    }
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const code = String((e as { code?: unknown })?.code ?? "");
    if (ctrl.signal.aborted || /abort/i.test(msg)) return { ok: false, error: "连接超时（5 秒无响应），请检查地址、端口与防火墙" };
    if (/ERR_ACCESS_DENIED/.test(msg) || /ERR_ACCESS_DENIED/.test(code)) {
      return { ok: false, error: "该地址不在应用网络白名单（nsh.json network.hosts）内，已被客户端拦截" };
    }
    return { ok: false, error: `连不上目标服务：${msg}` };
  } finally {
    clearTimeout(timer);
  }
}

let apiBaseReadyPromise: Promise<void> | null = null;
/** 幂等的启动恢复：多个入口（首次请求、设置拉取）await 同一个 promise，避免首请求打到旧地址 */
export function ensureApiBaseHydrated(): Promise<void> {
  if (!apiBaseReadyPromise) apiBaseReadyPromise = hydrateApiBase();
  return apiBaseReadyPromise;
}

export interface UsageTotal {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costEstimate?: number;
}

export interface TraceEvent {
  time?: number;
  name: string;
  body?: unknown;
}

export interface TraceSpan {
  kind?: string;
  name?: string;
  status?: string;
  startedAt?: number;
  endedAt?: number;
  attributes?: Record<string, unknown>;
  events?: TraceEvent[];
}

export interface ContentBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  text?: string;
}

export interface ApprovalRecord {
  approved?: boolean;
  decidedBy?: string;
  decidedAt?: number;
  requestedAt?: number;
}

/** 运行中实时步骤（未落 trace 前由后端 liveSteps 提供） */
export interface LiveStepDto {
  id: string;
  tool: string;
  title: string;
  detail?: string;
  status: string;
  startedAt: number;
  endedAt?: number;
}

export type MemberRole = "owner" | "member" | "viewer";
export type ApprovalPolicy = "members" | "owner_only";

export interface CollabWorkspaceDto {
  name: string;
  ownerName: string;
  approvalPolicy: ApprovalPolicy;
}

export interface CollabIdentityDto {
  id: string;
  name: string;
  role: MemberRole;
  via: "master" | "loopback" | "member";
  spaceId?: string;
}

export interface SpaceDto {
  id: string;
  name: string;
  approvalPolicy: ApprovalPolicy;
  isDefault: boolean;
  createdAt: number | null;
  memberCount: number;
}

export interface MemberUsageDto {
  month: string;
  tokens: number;
  cost: number;
  limit: number | null;
}

export interface PushChannelStatusDto {
  configured: boolean;
  host: string | null;
}

export interface MyPushSettingsDto {
  enabled: boolean;
  events: "attention" | "all";
  bark: PushChannelStatusDto;
  wechat: PushChannelStatusDto;
  webhook: PushChannelStatusDto;
}

export interface MyPushInput {
  enabled?: boolean;
  events?: "attention" | "all";
  barkUrl?: string;
  wechatWebhook?: string;
  webhookUrl?: string;
}

export interface MyPushTestResultDto {
  ok: boolean;
  results?: Array<{ channel: string; ok: boolean; status?: number; error?: string }>;
  error?: string;
}

export interface CollabEventBatchDto {
  seq: number;
  full: boolean;
  events: Array<{ seq: number; type: string; taskId?: string; at: number }>;
}

export interface PublicMemberDto {
  id: string;
  name: string;
  role: MemberRole;
  active: boolean;
  isHost: boolean;
  preview: string | null;
  createdAt: number | null;
  lastSeenAt: number | null;
  spaceId?: string;
  spaceName?: string;
  monthlyTokenLimit?: number | null;
  usageTokens?: number;
  pushConfigured?: boolean;
}

export interface CollabStateDto {
  workspace: CollabWorkspaceDto;
  me: CollabIdentityDto;
  members: PublicMemberDto[];
  spaceId?: string;
  spaces?: SpaceDto[];
  myUsage?: MemberUsageDto;
}

export interface TaskCollabNoteDto {
  id: string;
  memberId: string;
  authorName: string;
  text: string;
  createdAt: number;
}

export interface TaskCollabSummaryDto {
  requesterId: string | null;
  requesterName: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  version: number;
  notesCount: number;
}

export interface TaskCollabDetailDto extends TaskCollabSummaryDto {
  notes: TaskCollabNoteDto[];
}

export interface TaskRecord {
  taskId: string;
  status: string;
  collab?: TaskCollabSummaryDto & { notes?: TaskCollabNoteDto[] };
  customTitle?: string;
  archived?: boolean;
  pinned?: boolean;
  liveSteps?: LiveStepDto[];
  spec?: {
    messages?: Array<{ role?: string; content?: unknown }>;
    options?: {
      blackboard?: {
        taskText?: string;
        codeOpts?: CodeOptsDto;
        botId?: string;
        contextId?: string;
        attachmentInputs?: Array<{ name: string; text: string; path?: string }>;
      };
    };
  };
  createdAt?: number;
  startedAt?: number;
  finishedAt?: number;
  suspendedSince?: number;
  result?: {
    finalText?: string;
    stopReason?: string;
    error?: unknown;
    trace?: { spans?: TraceSpan[] };
    verification?: DeliveryVerificationDto;
  };
  error?: unknown;
  pendingApprovals?: string[];
  approvals?: Record<string, ApprovalRecord>;
  usageTotal?: UsageTotal;
  deliberation?: DeliberationViewDto;
  /** 承接链 id（追问 / 圆桌下一步派生出的新任务携带） */
  contextId?: string;
  /** 来源：botfloor / botfloor-quick / automation / followup / dispatch 等 */
  source?: string;
  /** 派发时生成的验收判据 */
  acceptanceCriteria?: string[];
  /** 用户原始任务文本（不含上下文/判据注入块）与编程参数，供「再派一次」原样重发 */
  taskText?: string;
  codeOpts?: CodeOptsDto;
  /** 输出分级：L0 静默 / L1 只进看板 / L2 打断提醒 */
  deliveryLevel?: "L0" | "L1" | "L2";
  /** 是否 L0 静默归档任务 */
  quiet?: boolean;
  /** blackboard 里的来源细分（如 automation） */
  taskSource?: string;
}

export interface DeliveryVerificationDto {
  status: "passed" | "issues_found" | "skipped" | string;
  mode?: string;
  criteria?: string[];
  issues?: string[];
  notes?: string;
  revised?: boolean;
  checkedAt?: number;
  model?: string;
}

/** 圆桌探讨：单次发言 */
export interface DeliberationSpeechDto {
  id: string;
  round: number;
  phase: "propose" | "critique" | "synthesize" | string;
  botId: string;
  name: string;
  role: string;
  hue: number;
  ask: string;
  text: string | null;
  state: "queued" | "running" | "done" | "failed" | string;
  at?: number;
  finishedAt?: number;
  error?: string;
  /** 发言前只读查证来源；空数组表示纯观点推演 */
  sources?: string[];
  /** 查证工具失败回退纯模型推演时为 true */
  factUnverified?: boolean;
}

export interface DeliberationRoundDto {
  index: number;
  phase: "propose" | "critique" | "synthesize" | string;
  title: string;
  subtitle: string;
  speeches: DeliberationSpeechDto[];
}

export interface DeliberationViewDto {
  id: string;
  topic: string;
  status: "running" | "succeeded" | "failed" | string;
  roundsPlanned: number;
  critiqueRounds: number;
  currentRound: number;
  participants: Array<{ botId: string; name: string; role: string; hue: number }>;
  rounds: DeliberationRoundDto[];
  finalText: string | null;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface Board {
  summary: { total: number; inFlight: number; needsAction: number; filteredTotal?: number };
  needsAction: TaskRecord[];
  recent: TaskRecord[];
  hasMore?: boolean;
}

/** 一条长期规矩（用户说「以后……」沉淀下来的；对照 Mira 的助手规矩） */
export interface RuleDto {
  id: string;
  text: string;
  createdAt?: number;
}

/** superdesk 的 bot 定义：内置 research / writer / translator / ops / coder + 用户新建的纯文本专员 */
export interface BotDto {
  id: string;
  name: string;
  role: string;
  brief?: string;
  hue: number;
  /** text=纯文本专员 ops=本机操作 code=写代码（调本机 Claude Code） */
  kind: "text" | "ops" | "code";
  builtin?: boolean;
  /** 擅长的事（短标签） */
  skills?: string[];
  /** 智能体 / 推理强度 / 额度来源 / 工作区 / 可以调用（对照 Mira 的助手设置） */
  agent?: "agentia" | "claude-code" | "local" | "default";
  effort?: "low" | "medium" | "high" | "xhigh";
  quota?: "auto" | "space";
  workspace?: string;
  canCall?: string[];
  rules?: RuleDto[];
  createdAt?: number;
}

/** GET /hive：一位专员此刻的蜂巢投影 */
export interface HiveBotDto {
  id: string;
  name: string;
  role: string;
  brief: string;
  hue: number;
  kind: "router" | "text" | "ops" | "code";
  builtin: boolean;
  skills: string[];
  tools: string[];
  trust: "approval" | "auto" | "router";
  /** 助手设置：智能体 / 推理强度 / 额度来源 / 工作区 / 可以调用 / 长期规矩 */
  agent: "agentia" | "claude-code" | "local" | "default";
  effort: "low" | "medium" | "high" | "xhigh";
  quota: "auto" | "space";
  workspace: string;
  canCall: string[];
  rules: RuleDto[];
  status: "working" | "waiting" | "idle";
  currentTaskId: string | null;
  currentTitle: string | null;
  activeCount: number;
  stats: { total: number; done: number; failed: number; tokens: number; cost: number };
}

export interface HiveResponse {
  summary: {
    total: number;
    inFlight: number;
    needsAction: number;
    tokensTotal: number;
    costTotal: number;
    working: number;
    waiting: number;
    idle: number;
  };
  bots: HiveBotDto[];
}

/** POST /route：派活前的分工预判（不调模型） */
export interface RouteStepDto {
  botId: string;
  name: string;
  role: string;
  action: string;
  needsApproval: boolean;
}

export interface RoutePlanDto {
  task: string;
  /** ops / coding / research / writer / translate / multi / swarm / custom / direct / rule / automate */
  intent: string;
  steps: RouteStepDto[];
  approvals: number;
  summary: string;
  heuristic: boolean;
  /** intent=rule：「以后……」会记成谁的规矩 */
  rule?: { botId: string; name: string; text: string };
  /** intent=automate：「每天 / 每周X + 时间」会建的自动化 */
  automation?: { human: string; task: string; schedule: { freq: "daily" | "weekly"; hour: number; minute: number; weekday?: number } };
  /** 开工查重：和正在跑 / 等批准的哪条任务很像 */
  duplicateOf?: { taskId: string; title: string; status: string };
  /** 涉及权衡取舍时建议先开圆桌（前端一键采纳，不擅自替用户开） */
  deliberateSuggestion?: { botIds: string[]; names: string[]; reason: string };
}

export interface TemplateDto {
  id: string;
  label: string;
  prompt: string;
  botIds: string[];
}

export interface RecentDto {
  taskId: string;
  title: string;
  status: string;
}

export interface SuggestionsDto {
  templates: TemplateDto[];
  recent: RecentDto[];
}

/** GET /coders：多引擎编程状态（Claude Code / Codex 本机 CLI 检测 + Kimi / DeepSeek 内置模型编程 Agent 密钥状态） */
export interface CoderDto {
  id: string;
  label: string;
  /** cli = 本机命令行（用各自登录态）；api = 内置模型编程 Agent（用 API Key，无需装 CLI） */
  kind?: "cli" | "api";
  model?: string;
  bin: string;
  available: boolean;
  version: string | null;
  ready: boolean;
  note?: string;
}

/** 密钥状态（服务端只回脱敏尾号，永不回完整明文）：saved=界面保存在本机，env=来自环境变量 */
export interface CoderCredentialStatusDto {
  configured: boolean;
  source: "saved" | "env" | null;
  preview: string | null;
  baseUrl: string | null;
  model: string;
}

export interface CoderCredentialsDto {
  deepseek: CoderCredentialStatusDto;
  kimi: CoderCredentialStatusDto;
}

export interface CodersPayload {
  coders: CoderDto[];
  credentials: CoderCredentialsDto | null;
}

export interface RouterConfigDto {
  configured: boolean;
  source: "saved" | "env" | "discovered" | null;
  sourceLabel?: string | null;
  preview: string | null;
  baseUrl: string;
  model: string;
  fallbackModels: string[];
}

export interface DiscoveredModelCandidateDto {
  id: string;
  label: string;
  origin: string;
  protocol: "anthropic" | "openai" | "unknown";
  baseUrl: string;
  model: string;
  fallbackModels: string[];
  hasKey: boolean;
  keyPreview: string | null;
  models?: string[];
  usableForRouter: boolean;
  note?: string;
}

async function errorText(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    return body.error ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/** 带 HTTP status 的 Error：4xx 是业务拒绝（如「没听出几点」），不该把连接状态误报成 offline */
async function httpError(res: Response): Promise<Error> {
  const err = new Error(await errorText(res)) as Error & { status?: number };
  err.status = res.status;
  return err;
}

export async function fetchBoard(opts?: { limit?: number; offset?: number; q?: string; archived?: boolean }): Promise<Board> {
  let qs = "";
  if (opts) {
    const params = new URLSearchParams({ limit: String(opts.limit ?? 30), offset: String(opts.offset ?? 0) });
    if (opts.q && opts.q.trim()) params.set("q", opts.q.trim());
    if (opts.archived) params.set("archived", "1");
    qs = `?${params.toString()}`;
  }
  const res = await apiFetch(`${API_BASE}/board${qs}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as Board;
}

export interface CodeOptsDto {
  engine?: string;
  mode?: string;
  cwd?: string;
}

export interface GitFileChangeDto {
  path: string;
  status: "added" | "modified" | "deleted" | string;
  added: number;
  removed: number;
}

export interface TaskChangesDto {
  available: boolean;
  cwd?: string;
  isGit?: boolean;
  engine?: string;
  mode?: string;
  collectedAt?: number;
  files: GitFileChangeDto[];
}

export interface ProjectDto {
  name: string;
  path: string;
}

/** 真取消任务：POST /tasks/:id/cancel（终止运行中的内部循环与子进程组） */
export async function postCancelTask(taskId: string): Promise<{ taskId?: string; status?: string }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: "POST",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { taskId?: string; status?: string };
}

/** 任务元数据：自定义标题 / 归档 / 置顶 */
export async function postTaskMeta(
  taskId: string,
  patch: { title?: string; archived?: boolean; pinned?: boolean },
): Promise<{ ok: boolean; meta: { customTitle?: string; archived: boolean; pinned: boolean } }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/meta`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { ok: boolean; meta: { customTitle?: string; archived: boolean; pinned: boolean } };
}

export async function postTaskExport(taskId: string): Promise<{ path: string; filename: string; markdown: string }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/export`, {
    method: "POST",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { path: string; filename: string; markdown: string };
}

export async function postDataBackup(): Promise<{ path: string; filename: string; files: string[]; skippedSecrets: string[] }> {
  const res = await apiFetch(`${API_BASE}/backup`, {
    method: "POST",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { path: string; filename: string; files: string[]; skippedSecrets: string[] };
}

export async function fetchTaskChanges(taskId: string): Promise<TaskChangesDto> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/changes`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TaskChangesDto;
}

export async function fetchTaskDiff(taskId: string, file: string): Promise<{ file: string; diff: string }> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/diff?file=${encodeURIComponent(file)}`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { file: string; diff: string };
}

export async function fetchProjects(): Promise<ProjectDto[]> {
  const res = await apiFetch(`${API_BASE}/projects`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { projects?: ProjectDto[] };
  return body.projects ?? [];
}

export interface CodeDefaultsDto {
  engine: string;
  mode: string;
  cwd: string;
}

export async function fetchCodeDefaults(): Promise<CodeDefaultsDto> {
  const res = await apiFetch(`${API_BASE}/settings/code-defaults`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { codeDefaults?: CodeDefaultsDto };
  return body.codeDefaults ?? { engine: "auto", mode: "edit", cwd: "" };
}

export async function patchCodeDefaults(input: Partial<CodeDefaultsDto>): Promise<CodeDefaultsDto> {
  const res = await apiFetch(`${API_BASE}/settings/code-defaults`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { codeDefaults?: CodeDefaultsDto };
  return body.codeDefaults ?? { engine: "auto", mode: "edit", cwd: "" };
}

export type NotificationScope = "all" | "approval" | "attention";

export interface NotificationPrefsDto {
  enabled: boolean;
  scope: NotificationScope;
}

export interface RemoteNotifyDto {
  enabled: boolean;
  barkUrl: string;
  wechatWebhook: string;
  webhookUrl: string;
  events: "attention" | "all";
}

export const DEFAULT_REMOTE_NOTIFY: RemoteNotifyDto = {
  enabled: false,
  barkUrl: "",
  wechatWebhook: "",
  webhookUrl: "",
  events: "attention",
};

export interface AppSettingsDto {
  codeDefaults: CodeDefaultsDto;
  notifications: NotificationPrefsDto;
  remoteNotify: RemoteNotifyDto;
}

const DEFAULT_NOTIFICATIONS: NotificationPrefsDto = { enabled: true, scope: "all" };

function normalizeRemote(r?: Partial<RemoteNotifyDto>): RemoteNotifyDto {
  return {
    enabled: typeof r?.enabled === "boolean" ? r.enabled : DEFAULT_REMOTE_NOTIFY.enabled,
    barkUrl: typeof r?.barkUrl === "string" ? r.barkUrl : "",
    wechatWebhook: typeof r?.wechatWebhook === "string" ? r.wechatWebhook : "",
    webhookUrl: typeof r?.webhookUrl === "string" ? r.webhookUrl : "",
    events: r?.events === "all" ? "all" : "attention",
  };
}

export async function fetchAppSettings(): Promise<AppSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as Partial<AppSettingsDto>;
  return {
    codeDefaults: body.codeDefaults ?? { engine: "auto", mode: "edit", cwd: "" },
    notifications: body.notifications ?? DEFAULT_NOTIFICATIONS,
    remoteNotify: normalizeRemote(body.remoteNotify),
  };
}

export async function patchAppSettings(input: {
  codeDefaults?: Partial<CodeDefaultsDto>;
  notifications?: Partial<NotificationPrefsDto>;
  remoteNotify?: Partial<RemoteNotifyDto>;
}): Promise<AppSettingsDto> {
  const res = await apiFetch(`${API_BASE}/settings`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as Partial<AppSettingsDto>;
  return {
    codeDefaults: body.codeDefaults ?? { engine: "auto", mode: "edit", cwd: "" },
    notifications: body.notifications ?? DEFAULT_NOTIFICATIONS,
    remoteNotify: normalizeRemote(body.remoteNotify),
  };
}

export interface RemoteSendResultDto {
  channel: string;
  label: string;
  ok: boolean;
  status?: number;
  error?: string;
}

/** 真实发送一条远程推送测试（支持未保存的草稿地址，由后端直接发 HTTP 到 Bark / 企微 / Webhook） */
export async function postRemoteNotifyTest(
  input?: Partial<RemoteNotifyDto>,
): Promise<{ ok: boolean; results: RemoteSendResultDto[]; error?: string }> {
  const res = await apiFetch(`${API_BASE}/settings/notifications/test-remote`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input ? { remoteNotify: input } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; results?: RemoteSendResultDto[]; error?: string };
  if (!res.ok) throw new Error(body.error ?? `测试推送失败（HTTP ${res.status}）`);
  return { ok: Boolean(body.ok), results: body.results ?? [], ...(body.error ? { error: body.error } : {}) };
}

/** 单条任务详情：含 result.trace（列表已剥离 trace）与完整 deliberation，供详情步骤/会话/圆桌渲染 */
export async function fetchTask(taskId: string): Promise<TaskRecord> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as TaskRecord;
}

const JSON_ACCEPT_HEADERS = { "content-type": "application/json", accept: "application/json" };

export async function fetchCollabState(): Promise<CollabStateDto> {
  const res = await apiFetch(`${API_BASE}/collab/state`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as CollabStateDto;
}

export async function patchCollabWorkspace(input: Partial<CollabWorkspaceDto>): Promise<CollabWorkspaceDto> {
  const res = await apiFetch(`${API_BASE}/collab/workspace`, {
    method: "PATCH",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { workspace: CollabWorkspaceDto }).workspace;
}

export async function createCollabSpace(input: { name: string; approvalPolicy?: ApprovalPolicy }): Promise<SpaceDto> {
  const res = await apiFetch(`${API_BASE}/collab/spaces`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { space: SpaceDto }).space;
}

export async function updateCollabSpace(id: string, patch: { name?: string; approvalPolicy?: ApprovalPolicy }): Promise<SpaceDto> {
  const res = await apiFetch(`${API_BASE}/collab/spaces/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { space: SpaceDto }).space;
}

export async function deleteCollabSpace(id: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/collab/spaces/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
}

export async function fetchMyPush(): Promise<MyPushSettingsDto> {
  const res = await apiFetch(`${API_BASE}/collab/me/push`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { push: MyPushSettingsDto }).push;
}

export async function patchMyPush(input: MyPushInput): Promise<MyPushSettingsDto> {
  const res = await apiFetch(`${API_BASE}/collab/me/push`, {
    method: "PATCH",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { push: MyPushSettingsDto }).push;
}

export async function testMyPush(input: MyPushInput): Promise<MyPushTestResultDto> {
  const res = await apiFetch(`${API_BASE}/collab/me/push/test`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => null)) as MyPushTestResultDto | null;
  if (body && typeof body.ok === "boolean") return body;
  if (!res.ok) throw await httpError(res);
  return { ok: true };
}

export async function pollCollabEvents(since?: number, timeoutMs = 15000, externalSignal?: AbortSignal): Promise<CollabEventBatchDto> {
  const ctrl = new AbortController();
  const onExternalAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs + 8000);
  try {
    const qs = since === undefined ? "" : `?since=${encodeURIComponent(String(since))}&timeout=${encodeURIComponent(String(timeoutMs))}`;
    const res = await apiFetch(`${API_BASE}/collab/events${qs}`, {
      headers: { accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) throw await httpError(res);
    return (await res.json()) as CollabEventBatchDto;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function createCollabMember(input: { name: string; role: MemberRole; spaceId?: string; monthlyTokenLimit?: number | null }): Promise<{ member: PublicMemberDto; token: string }> {
  const res = await apiFetch(`${API_BASE}/collab/members`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { member: PublicMemberDto; token: string };
}

export async function updateCollabMember(
  memberId: string,
  patch: { name?: string; role?: MemberRole; active?: boolean; spaceId?: string; monthlyTokenLimit?: number | null },
): Promise<PublicMemberDto> {
  const res = await apiFetch(`${API_BASE}/collab/members/${encodeURIComponent(memberId)}`, {
    method: "PATCH",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { member: PublicMemberDto }).member;
}

export async function rotateCollabMemberToken(memberId: string): Promise<{ member: PublicMemberDto; token: string }> {
  const res = await apiFetch(`${API_BASE}/collab/members/${encodeURIComponent(memberId)}/rotate`, {
    method: "POST",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { member: PublicMemberDto; token: string };
}

export async function deleteCollabMember(memberId: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/collab/members/${encodeURIComponent(memberId)}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
}

export async function claimTaskCollab(taskId: string, expectedVersion?: number): Promise<TaskCollabDetailDto> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/claim`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify(expectedVersion === undefined ? {} : { expectedVersion }),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { collab: TaskCollabDetailDto }).collab;
}

export async function assignTaskCollab(taskId: string, assigneeId: string | null, expectedVersion?: number): Promise<TaskCollabDetailDto> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/assign`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify({ assigneeId, ...(expectedVersion === undefined ? {} : { expectedVersion }) }),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { collab: TaskCollabDetailDto }).collab;
}

export async function addTaskNote(taskId: string, text: string): Promise<TaskCollabDetailDto> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/notes`, {
    method: "POST",
    headers: JSON_ACCEPT_HEADERS,
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { collab: TaskCollabDetailDto }).collab;
}

/** 撤销一条长期记忆（若为规矩记忆会同步删除专员身上的规矩真值） */
export async function revokeMemory(key: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/memory/revoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key }),
  });
  if (!res.ok) throw await httpError(res);
}

export async function postDispatch(
  task: string,
  opts?: {
    botId?: string;
    source?: string;
    deliberate?: boolean;
    botIds?: string[];
    contextId?: string;
    codeOpts?: CodeOptsDto;
    attachments?: Array<{ name: string; text: string; path?: string }>;
  },
): Promise<{ taskId: string }> {
  const codeOpts = opts?.codeOpts && Object.keys(opts.codeOpts).length > 0 ? opts.codeOpts : undefined;
  const res = await apiFetch(`${API_BASE}/dispatch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      task,
      source: opts?.source ?? "botfloor",
      ...(opts?.botId ? { botId: opts.botId } : {}),
      ...(opts?.deliberate ? { deliberate: true } : {}),
      ...(opts?.botIds && opts.botIds.length > 0 ? { botIds: opts.botIds } : {}),
      ...(opts?.contextId ? { contextId: opts.contextId } : {}),
      ...(codeOpts ? { codeOpts } : {}),
      ...(opts?.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
    }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { taskId: string };
}

/** 显式写入一条长期偏好/事实（POST /memory，敏感凭据会被后端过滤器拦下并返回 400） */
export async function postMemoryFact(text: string, topic?: string): Promise<MemoryDto> {
  const res = await apiFetch(`${API_BASE}/memory`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ text, ...(topic ? { topic } : {}) }),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { entries?: MemoryDto["entries"] };
  return { entries: body.entries ?? [], count: (body.entries ?? []).length };
}

/** 读取本机一个文本文件作为任务上下文（后端拦截 .env/密钥/二进制/超大文件） */
export async function readContextFile(path: string): Promise<{ name: string; path: string; chars: number; content: string }> {
  const res = await apiFetch(`${API_BASE}/context/file`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { name: string; path: string; chars: number; content: string };
}

/** decisions: { tool_use_id: true | false } —— 和 superdesk 的 /approve 契约一致 */
export async function postDecision(
  taskId: string,
  decisions: Record<string, boolean>,
  decidedBy: string,
  reason?: string,
): Promise<void> {
  const res = await apiFetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      decisions,
      decidedBy,
      ...(reason && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
    }),
  });
  if (!res.ok) throw await httpError(res);
}

export async function fetchBots(): Promise<BotDto[]> {
  const res = await apiFetch(`${API_BASE}/bots`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { bots: BotDto[] };
  return body.bots;
}

export interface BotInput {
  name: string;
  role: string;
  brief: string;
  hue: number;
  skills?: string[];
  agent?: string;
  effort?: string;
  quota?: string;
  workspace?: string;
}

/** 新建一位纯文本专员：superdesk 写盘、重建 Router 名单，返回落盘的定义 */
export async function postBot(input: BotInput): Promise<BotDto> {
  const res = await apiFetch(`${API_BASE}/bots`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { bot: BotDto };
  return body.bot;
}

/** 改一位自建专员的设置（对照 Mira 的「助手设置」）：逐字段合并，缺省的保持原样 */
export async function patchBot(id: string, input: Partial<BotInput>): Promise<BotDto> {
  const res = await apiFetch(`${API_BASE}/bots/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { bot: BotDto };
  return body.bot;
}

/** 删掉某位专员的一条长期规矩 */
export async function deleteBotRule(botId: string, ruleId: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/bots/${encodeURIComponent(botId)}/rules/${encodeURIComponent(ruleId)}`, {
    method: "DELETE",
  });
  if (!res.ok) throw await httpError(res);
}

/** 助手市场：助手团（一类工作配好的几个助手）+ 单个助手 */
export interface MarketBotDto {
  name: string;
  role: string;
  brief: string;
  hue?: number;
  skills: string[];
  agent?: string;
  effort?: string;
  canCall?: string[];
}

export interface MarketTeamDto {
  id: string;
  name: string;
  tagline: string;
  bots: MarketBotDto[];
  installed: boolean;
}

export interface MarketSingleDto extends MarketBotDto {
  id: string;
  tagline: string;
  installed: boolean;
}

export interface MarketDto {
  teams: MarketTeamDto[];
  singles: MarketSingleDto[];
}

export async function fetchMarket(): Promise<MarketDto> {
  const res = await apiFetch(`${API_BASE}/market`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as MarketDto;
}

export async function postMarketInstall(kind: "team" | "single", id: string): Promise<{ bots: BotDto[]; skipped: string[] }> {
  const res = await apiFetch(`${API_BASE}/market/install`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, id }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { bots: BotDto[]; skipped: string[] };
}

/** 自动化（定时任务）：说一句「每天早上 9 点……」就建，到点服务自己开工 */
export interface AutomationScheduleDto {
  freq: "daily" | "weekly" | "interval" | "once";
  hour: number;
  minute: number;
  weekday?: number;
  days?: number[];
  intervalMinutes?: number;
  runAt?: number;
}

export interface AutomationRunDto {
  /** 预检跳过时没有创建任务，taskId 为空 */
  taskId?: string;
  at: number;
  trigger: string;
  status?: string | null;
  settled?: boolean;
  skipReason?: string;
}

export type AutomationPrecheckDto =
  | { type: "command"; command: string; cwd?: string }
  | { type: "url_change"; url: string };

export interface AutomationDto {
  id: string;
  title: string;
  botId: string | null;
  schedule: AutomationScheduleDto;
  human: string;
  enabled: boolean;
  createdAt: number;
  lastRunAt: number | null;
  lastTaskId: string | null;
  nextRunAt: number;
  lastStatus?: string | null;
  createdByName?: string;
  runs?: AutomationRunDto[];
  consecutiveFailures?: number;
  needsAttention?: boolean;
  missedCount?: number;
  lastMissedAt?: number | null;
  spaceId?: string;
  precheck?: AutomationPrecheckDto;
  precheckState?: { lastHash?: string; lastCheckAt?: number; lastResult?: string };
}

export async function postAutomationStructured(input: {
  title: string;
  botId?: string | null;
  schedule: AutomationScheduleDto;
  precheck?: AutomationPrecheckDto | null;
}): Promise<AutomationDto> {
  const res = await apiFetch(`${API_BASE}/automations`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { automation: AutomationDto };
  return body.automation;
}

export async function patchAutomation(
  id: string,
  patch: {
    title?: string;
    botId?: string | null;
    schedule?: AutomationScheduleDto;
    enabled?: boolean;
    precheck?: AutomationPrecheckDto | null;
  },
): Promise<AutomationDto> {
  const res = await apiFetch(`${API_BASE}/automations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { automation: AutomationDto };
  return body.automation;
}

export async function fetchAutomations(): Promise<AutomationDto[]> {
  const res = await apiFetch(`${API_BASE}/automations`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { automations: AutomationDto[] };
  return body.automations;
}

export async function postAutomation(text: string, botId?: string): Promise<AutomationDto> {
  const res = await apiFetch(`${API_BASE}/automations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, ...(botId ? { botId } : {}) }),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { automation: AutomationDto };
  return body.automation;
}

export async function postAutomationRun(id: string): Promise<{ taskId: string }> {
  const res = await apiFetch(`${API_BASE}/automations/${encodeURIComponent(id)}/run`, { method: "POST" });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { taskId: string };
}

export async function postAutomationToggle(id: string, enabled: boolean): Promise<AutomationDto> {
  const res = await apiFetch(`${API_BASE}/automations/${encodeURIComponent(id)}/toggle`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { automation: AutomationDto };
  return body.automation;
}

export async function deleteAutomation(id: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/automations/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await httpError(res);
}

export interface WebhookDto {
  id: string;
  name: string;
  task: string;
  botId: string | null;
  enabled: boolean;
  tokenPreview: string;
  createdAt: number;
  lastTriggeredAt: number | null;
  lastTaskId: string | null;
  triggerCount: number;
  path: string;
}

export async function fetchWebhooks(): Promise<WebhookDto[]> {
  const res = await apiFetch(`${API_BASE}/webhooks`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { webhooks: WebhookDto[] }).webhooks ?? [];
}

export async function postWebhook(input: { name: string; task: string; botId?: string | null }): Promise<{ webhook: WebhookDto; token: string }> {
  const res = await apiFetch(`${API_BASE}/webhooks`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { webhook: WebhookDto; token: string };
}

export async function patchWebhook(id: string, patch: { name?: string; task?: string; botId?: string | null; enabled?: boolean }): Promise<WebhookDto> {
  const res = await apiFetch(`${API_BASE}/webhooks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { webhook: WebhookDto }).webhook;
}

export async function rotateWebhook(id: string): Promise<{ webhook: WebhookDto; token: string }> {
  const res = await apiFetch(`${API_BASE}/webhooks/${encodeURIComponent(id)}/rotate`, { method: "POST", headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { webhook: WebhookDto; token: string };
}

export async function deleteWebhook(id: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/webhooks/${encodeURIComponent(id)}`, { method: "DELETE", headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
}

export async function fetchCoders(): Promise<CodersPayload> {
  const res = await apiFetch(`${API_BASE}/coders`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { coders: CoderDto[]; credentials?: CoderCredentialsDto };
  return { coders: body.coders ?? [], credentials: body.credentials ?? null };
}

/** 保存 DeepSeek / Kimi 的 API 密钥（apiKey 留空表示只改模型/接口地址、沿用已存密钥）；保存即生效 */
export async function postCoderCredential(input: {
  engine: "deepseek" | "kimi";
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}): Promise<CodersPayload> {
  const res = await apiFetch(`${API_BASE}/coders/credentials`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { credentials?: CoderCredentialsDto; coders?: CoderDto[] };
  return { coders: body.coders ?? [], credentials: body.credentials ?? null };
}

export async function deleteCoderCredential(engine: "deepseek" | "kimi"): Promise<CodersPayload> {
  const res = await apiFetch(`${API_BASE}/coders/credentials/${encodeURIComponent(engine)}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { credentials?: CoderCredentialsDto; coders?: CoderDto[] };
  return { coders: body.coders ?? [], credentials: body.credentials ?? null };
}

export interface RemoteAccessDto {
  enabled: boolean;
  listeningHost: string;
  port: number;
  preview: string | null;
  urls: string[];
  bonjourUrl: string | null;
}

export async function fetchRemoteAccess(): Promise<RemoteAccessDto> {
  const res = await apiFetch(`${API_BASE}/settings/remote-access`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { remoteAccess: RemoteAccessDto }).remoteAccess;
}

export async function updateRemoteAccess(input: { enabled: boolean; rotateKey?: boolean }): Promise<{ remoteAccess: RemoteAccessDto; apiKey: string }> {
  const res = await apiFetch(`${API_BASE}/settings/remote-access`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { remoteAccess: RemoteAccessDto; apiKey: string };
}

export async function fetchRouterConfig(): Promise<RouterConfigDto> {
  const res = await apiFetch(`${API_BASE}/settings/router`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { router: RouterConfigDto }).router;
}

export async function patchRouterConfig(input: {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  fallbackModels?: string[];
  test?: boolean;
}): Promise<RouterConfigDto> {
  const res = await apiFetch(`${API_BASE}/settings/router`, {
    method: "PATCH",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { router: RouterConfigDto }).router;
}

export async function deleteRouterConfig(): Promise<RouterConfigDto> {
  const res = await apiFetch(`${API_BASE}/settings/router`, { method: "DELETE", headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { router: RouterConfigDto }).router;
}

export async function fetchDiscoveredModels(refresh = false): Promise<DiscoveredModelCandidateDto[]> {
  const suffix = refresh ? "?refresh=1" : "";
  const res = await apiFetch(`${API_BASE}/settings/router/discover${suffix}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { candidates: DiscoveredModelCandidateDto[] }).candidates;
}

export async function applyDiscoveredModelConfig(candidateId: string, model?: string): Promise<RouterConfigDto> {
  const res = await apiFetch(`${API_BASE}/settings/router/apply-discovered`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ candidateId, ...(model ? { model } : {}) }),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { router: RouterConfigDto }).router;
}

export async function fetchRouterModels(input: { baseUrl?: string; candidateId?: string }): Promise<string[]> {
  const res = await apiFetch(`${API_BASE}/settings/router/models`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return ((await res.json()) as { models: string[] }).models;
}

/** 蜂巢投影：专员状态 / 技能 / 工具 / 统计（老服务没有这个端点时由 store 本地兜底） */
export async function fetchHive(): Promise<HiveResponse> {
  const res = await apiFetch(`${API_BASE}/hive`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as HiveResponse;
}

/** 派活预判：这句话大概交给谁、要不要批准 */
export async function postRoute(
  task: string,
  botId?: string,
  opts?: { deliberate?: boolean; botIds?: string[] },
): Promise<RoutePlanDto> {
  const res = await apiFetch(`${API_BASE}/route`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      task,
      ...(botId ? { botId } : {}),
      ...(opts?.deliberate ? { deliberate: true } : {}),
      ...(opts?.botIds && opts.botIds.length > 0 ? { botIds: opts.botIds } : {}),
    }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as RoutePlanDto;
}

/** 快捷派活的起手式 + 最近派过的活 */
export async function fetchSuggestions(): Promise<SuggestionsDto> {
  const res = await apiFetch(`${API_BASE}/suggestions`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as SuggestionsDto;
}

// ---------------------------------------------------------------- 六图策略层（superdesk runtime）
/** 可逐项放权的审批工具候选 */
export interface TrustCandidateDto {
  name: string;
  label: string;
  description: string;
  warning: string;
  level: string;
  autoApprove: boolean;
  /** 仅 code_agent：已放权的绝对项目目录（精确匹配 cwd，对该目录下所有编程引擎生效） */
  cwds?: string[];
}

/** GET /gateway/policy：L0-L3 工具网关分级表 + 按工具显式放权清单 */
export interface GatewayPolicyDto {
  levels: Record<string, string>;
  tools: Array<{ name: string; level: string }>;
  trust?: {
    autoApprove: string[];
    codeCwds?: string[];
    claudeCodeCwds?: string[];
    projects?: Array<{ name: string; path: string }>;
    candidates: TrustCandidateDto[];
  };
}

/** GET /audit：append-only 行为记录（图 6/6 的「用户能看到 Agent 做过什么」） */
export interface AuditDto {
  events: Array<{
    seq: number;
    at: number;
    traceId: string;
    actor: "agent" | "human" | "system";
    action: string;
    decision: "allow" | "confirm" | "deny" | "record";
    level?: string;
    detail?: Record<string, unknown>;
  }>;
  onDisk: number;
  count: number;
  record: string;
}

/** GET /memory：记忆条目（分层 + 来源 + 可撤销） */
export interface MemoryDto {
  entries: Array<{
    key: string;
    value: string;
    tier: "working" | "episodic" | "semantic" | "profile";
    origin: "user" | "tool" | "web" | "inferred";
    source: string;
    at: number;
    confidence: number;
    revoked?: boolean;
  }>;
  count: number;
}

export async function fetchGatewayPolicy(): Promise<GatewayPolicyDto> {
  const res = await apiFetch(`${API_BASE}/gateway/policy`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as GatewayPolicyDto;
}

/** 按工具开启/收回免审批放权（开启前由 UI 做显式二次确认） */
export async function postGatewayTrust(
  tool: string,
  enabled: boolean,
  cwd?: string,
  ttlMinutes?: number,
): Promise<{ ok: boolean; trust: NonNullable<GatewayPolicyDto["trust"]> }> {
  const res = await apiFetch(`${API_BASE}/gateway/trust`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      tool,
      enabled,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
    }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { ok: boolean; trust: NonNullable<GatewayPolicyDto["trust"]> };
}

export async function fetchAudit(): Promise<AuditDto> {
  const res = await apiFetch(`${API_BASE}/audit`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as AuditDto;
}

export async function fetchMemory(): Promise<MemoryDto> {
  const res = await apiFetch(`${API_BASE}/memory`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as MemoryDto;
}
