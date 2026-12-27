/**
 * Telegram 通道统一导出入口：
 * - Bot Token 模式（bot-*）：默认推荐，私聊 + 原生流式草稿 + 内联按钮审批；
 * - 个人账号模式（account-*）：MTProto 扫码登录，收藏夹 Saved Messages 对话；
 * - mode.ts 负责两种模式互斥持久化。
 */
export * from './bot-channel.js';
export {
  TelegramChannel,
  initTelegramChannel,
  getTelegramChannel,
  resetTelegramChannelForTest,
  loadTelegramConfig,
  persistTelegramConfig,
  defaultTelegramConfig,
  type TelegramBridgeDeps,
  type TelegramChannelConfig,
  type TelegramViewDto,
  type TelegramConnState,
  type TelegramQrDto,
} from './account-channel.js';
