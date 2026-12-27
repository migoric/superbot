/**
 * SuperBot 前后端共享协议 DTO（唯一真值源）。
 *
 * 本文件为纯类型声明（零运行时代码）：服务端直接 import 使用；
 * 客户端的 client/features/core/protocol/protocol-types.ts 由 scripts/sync-protocol.mjs 从本文件生成，
 * CI 通过 `node scripts/sync-protocol.mjs --check` 校验两端零漂移，禁止手改客户端生成文件。
 */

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
  suspendedReason?: string | null;
  wakeAt?: number | null;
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
  status: "passed" | "issues_found" | "skipped" | "unverified" | string;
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
  protocol?: "anthropic" | "openai";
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

export interface CodeDefaultsDto {
  engine: string;
  mode: string;
  cwd: string;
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

export interface AppSettingsDto {
  codeDefaults: CodeDefaultsDto;
  notifications: NotificationPrefsDto;
  remoteNotify: RemoteNotifyDto;
  utilityModel?: string;
  maxRunTokens?: number;
}

export interface RemoteSendResultDto {
  channel: string;
  label: string;
  ok: boolean;
  status?: number;
  error?: string;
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
  /** 非空时：收到事件不新建任务，而是把事件投递给该挂起任务（提前叫醒/追加输入） */
  targetTaskId?: string;
}

export interface RemoteAccessDto {
  enabled: boolean;
  listeningHost: string;
  port: number;
  preview: string | null;
  urls: string[];
  bonjourUrl: string | null;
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
  total?: number;
  hasMore?: boolean;
  nextBeforeSeq?: number;
}

/** GET /memory：记忆条目（分层 + 来源 + 可撤销） */
export interface MemoryEntryDto {
  id?: string;
  key: string;
  value: string;
  tier: "working" | "episodic" | "semantic" | "profile";
  origin: "user" | "tool" | "web" | "inferred";
  source: string;
  at: number;
  confidence: number;
  revoked?: boolean;
  kind?: "fact" | "preference" | "guardrail";
  scope?: { kind: "global" | "workspace" | "project" | "bot"; id?: string };
  needConfirm?: boolean;
  isClaim?: boolean;
  supersededBy?: string;
  confirmedAt?: number;
}

export interface MemoryDto {
  entries: MemoryEntryDto[];
  count: number;
  pendingCount?: number;
}

export interface McpServerToolDto {
  name: string;
  description: string;
}

export interface McpServerDto {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string[];
  cwd: string;
  url: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  enabled: boolean;
  requireApproval: boolean;
  callTimeoutMs: number;
  status: "disabled" | "connecting" | "ready" | "error";
  error: string | null;
  toolCount: number;
  tools: McpServerToolDto[];
  createdAt: number;
  updatedAt: number;
}

export interface TaskInsightsDto {
  traceId: string;
  summary: {
    traceId: string;
    peakContextTokens?: number | null;
    compactions: number;
    toolCalls: number;
    iterations: number;
  };
  capabilityCosts: Array<{
    capability: string;
    calls: number;
    costUsd: number | null;
    costPerCall: number | null;
    maxCostUsd: number | null;
    tokensTotal: number | null;
    unpricedCalls: number;
  }>;
  capabilities: Array<{
    capability: string;
    calls: number;
    errors: number;
    totalMs: number;
    maxMs: number;
    tokensTotal: number | null;
    costUsd: number | null;
  }>;
  models: Array<{ model: string; turns: number; tokensTotal: number; costUsd: number | null; unpricedTurns: number }>;
  scores: Array<{ name: string; value: number; source?: string; comment?: string }>;
}

/** HTTP 协议主版本：破坏性协议变更时递增，客户端 /healthz 握手可据此识别 */
export const API_PROTOCOL_VERSION = 1;
