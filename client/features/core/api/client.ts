/**
 * 客户端 HTTP API 统一门面（兼容入口）。
 *
 * 原 1883 行单文件已按领域拆到 ./<domain>-api.ts：
 * - http-api.ts  HTTP 基础：地址/密钥/空间状态、统一请求与探测
 * - board-api.ts  看板与任务详情读取
 * - tasks-api.ts  任务动作、插话队列、上下文与运行归因
 * - dispatch-api.ts  派活、路由预判与起手式建议
 * - backup-api.ts  数据备份/恢复
 * - settings-api.ts  应用设置、模型路由、编程引擎与远程访问
 * - collab-api.ts  协作空间、成员与协作事件
 * - bots-api.ts  专员、规矩与助手市场
 * - automations-api.ts  定时自动化与 Webhook
 * - governance-api.ts  权限放行、审计、记忆与反馈账本
 * - skills-api.ts  专员手艺库与 RSI
 * - mcp-api.ts  MCP 服务与反向桥
 * - channels-api.ts  飞书 / Telegram 双向通道设置
 *
 * 新代码建议直接从对应领域模块导入；本文件只做显式重导出，保证既有调用与测试无需改动。
 * 注意：必须逐名显式导出（export * 遇同名冲突会静默丢导出），新增 API 请同步在本门面登记。
 */
export * from "../protocol/protocol-types";

// ---- http-api: HTTP 基础：地址/密钥/空间状态、统一请求与探测
export {
  onActiveSpaceIdChange,
  getActiveSpaceId,
  setActiveSpaceId,
  isValidApiBase,
  setApiBase,
  setApiKey,
  hydrateApiBase,
  apiFetch,
  probeBackend,
  ensureApiBaseHydrated,
  DEFAULT_API_BASE,
  ACTIVE_SPACE_ID,
  API_BASE,
  API_KEY,
} from "./http-api";

// ---- board-api: 看板与任务详情读取
export {
  fetchBoard,
  searchFilesForPalette,
  fetchTask,
} from "./board-api";
export type {
  PaletteFileItem,
} from "./board-api";

// ---- tasks-api: 任务动作、插话队列、上下文与运行归因
export {
  postCancelTask,
  postTaskMeta,
  postTaskExport,
  fetchTaskChanges,
  fetchTaskDiff,
  readContextFile,
  postDecision,
  postTaskFeedback,
  postTaskSteer,
  fetchTaskQueue,
  cancelTaskQueueItem,
  fetchContextStats,
  fetchTaskLiveStream,
  openTaskLiveStream,
  postContextCompact,
  fetchExternalSessions,
  postTaskEvent,
  postTaskFork,
  fetchTaskInsights,
} from "./tasks-api";
export type {
  SteerQueueItemDto,
  SteerResponseDto,
  ContextStatsDto,
  CompactResultDto,
  LiveThinkingChunkDto,
  TaskLiveStreamDto,
  ExternalClaudeSessionDto,
  ExternalSessionsDto,
} from "./tasks-api";

// ---- dispatch-api: 派活、路由预判与起手式建议
export {
  postDispatch,
  postRoute,
  fetchSuggestions,
} from "./dispatch-api";

// ---- backup-api: 数据备份/恢复
export {
  postDataBackup,
  fetchDataBackups,
  postRestoreDataBackup,
} from "./backup-api";

// ---- settings-api: 应用设置、模型路由、编程引擎与远程访问
export {
  fetchProjects,
  fetchCodeDefaults,
  patchCodeDefaults,
  fetchAppSettings,
  patchAppSettings,
  postRemoteNotifyTest,
  fetchCoders,
  postCoderCredential,
  deleteCoderCredential,
  fetchRemoteAccess,
  fetchLanPairing,
  updateRemoteAccess,
  fetchRouterConfig,
  patchRouterConfig,
  deleteRouterConfig,
  fetchDiscoveredModels,
  applyDiscoveredModelConfig,
  fetchRouterModels,
  DEFAULT_REMOTE_NOTIFY,
} from "./settings-api";

// ---- collab-api: 协作空间、成员与协作事件
export {
  fetchCollabState,
  patchCollabWorkspace,
  createCollabSpace,
  updateCollabSpace,
  deleteCollabSpace,
  fetchMyPush,
  patchMyPush,
  testMyPush,
  pollCollabEvents,
  createCollabMember,
  updateCollabMember,
  rotateCollabMemberToken,
  deleteCollabMember,
  claimTaskCollab,
  assignTaskCollab,
  addTaskNote,
} from "./collab-api";

// ---- bots-api: 专员、规矩与助手市场
export {
  fetchBots,
  postBot,
  patchBot,
  postBotRule,
  deleteBot,
  deleteBotRule,
  fetchMarket,
  postMarketInstall,
  fetchHive,
} from "./bots-api";

// ---- automations-api: 定时自动化与 Webhook
export {
  postAutomationStructured,
  patchAutomation,
  fetchAutomations,
  postAutomation,
  postAutomationRun,
  postAutomationToggle,
  deleteAutomation,
  fetchWebhooks,
  postWebhook,
  patchWebhook,
  rotateWebhook,
  deleteWebhook,
} from "./automations-api";

// ---- governance-api: 权限放行、审计、记忆与反馈账本
export {
  revokeMemory,
  postMemoryFact,
  fetchGatewayPolicy,
  postGatewayTrust,
  fetchAudit,
  fetchMemory,
  postMemoryConfirm,
  postMemoryReject,
  postMemoryUpdate,
  postMemoryLearn,
  fetchSourceStats,
  postSourceStatsReset,
  fetchFeedback,
} from "./governance-api";
export type {
  MemoryItemDto,
  MemoryKind,
  MemoryScopeDto,
  SourceReachabilityDto,
  SourceStatsDto,
  FeedbackEventDto,
  BotFeedbackStatsDto,
  FeedbackSummaryDto,
  FeedbackDto,
} from "./governance-api";

// ---- skills-api: 专员手艺库与 RSI
export {
  fetchSkills,
  fetchSkillDetail,
  postSkillPropose,
  postSkillAction,
  postSkillEdit,
  postSkillValidate,
  harvestTasksApi,
  fetchSkillAutoEvolution,
  postSkillAutoEvolutionConfig,
  postSkillAutoEvolutionRun,
} from "./skills-api";
export { fetchAgentEvolution, postAgentEvolutionConfig, postAgentEvolutionRun, postAgentEvolutionAction } from "./agents-api";
export type { AutoAgentConfigDto, AutoAgentViewDto, AutoAgentEventDto, AutoAgentEvolutionDto } from "./agents-api";
export type {
  EvolvingSkillDto,
  SkillValidationDto,
  SkillCatalogItemDto,
  SkillConsolidationDto,
  SkillsDto,
  SkillDetailDto,
  SkillAutoEvolutionConfigDto,
  SkillAutoEvolutionEventDto,
  SkillAutoEvolutionSnapshotDto,
} from "./skills-api";

// ---- mcp-api: MCP 服务与反向桥
export {
  fetchMcpOverview,
  createMcpServerApi,
  importMcpServersApi,
  toggleMcpServerApi,
  refreshMcpServerApi,
  deleteMcpServerApi,
  setMcpReverseApi,
} from "./mcp-api";
export type {
  McpOverviewDto,
  McpReverseStatusDto,
} from "./mcp-api";

// ---- channels-api: 飞书 / Telegram 双向通道设置
export {
  fetchFeishuSettings,
  patchFeishuSettings,
  postFeishuConnectionTest,
  postFeishuBindCodeRotate,
  postFeishuUnbind,
  postFeishuQrStart,
  fetchFeishuQr,
  postFeishuQrCancel,
  fetchTelegramSettings,
  patchTelegramSettings,
  postTelegramQrStart,
  postTelegramQrPassword,
  postTelegramQrCancel,
  postTelegramLogout,
  fetchTelegramBotSettings,
  patchTelegramBotSettings,
  postTelegramBotTest,
  postTelegramBotBindCodeRotate,
  postTelegramBotUnbind,
} from "./channels-api";
export type {
  FeishuConnStateDto,
  FeishuSettingsDto,
  FeishuSettingsPatch,
  FeishuQrStateDto,
  FeishuQrStatusDto,
  TelegramConnStateDto,
  TelegramQrStateDto,
  TelegramQrDto,
  TelegramSettingsDto,
  TelegramSettingsPatch,
  TelegramBotSettingsDto,
  TelegramBotSettingsPatch,
} from "./channels-api";
