/**
 * Telegram 个人账号模式：配置持久化（0600）与对外类型契约（Transport / Channel 共用，无运行时反向依赖）。
 */
import { chmodSync } from 'node:fs';
import { siblingDataPath } from '../../paths.js';
import { readJsonFileSafe, writeJsonAtomic } from '../../runtime/safe-json.js';
import type { TelegramProxyOption } from './proxy.js';
import type { ChannelBridgeDeps, ChannelConnState } from '../shared/types.js';

export const DEFAULT_TELEGRAM_API_ID = 2040;
export const DEFAULT_TELEGRAM_API_HASH = 'b18441a1ff607e10a989891a5462e627';

export interface TelegramChannelConfig {
  enabled: boolean;
  notifyEnabled: boolean;
  /** 自定义 MTProto 应用 api_id（0 表示使用内置桌面端默认凭据） */
  customApiId: number;
  /** 自定义 MTProto 应用 api_hash（空串表示使用内置默认） */
  customApiHash: string;
  /** 已授权的 MTProto StringSession（敏感，仅本地 0600 持久化，绝不进 view） */
  sessionString: string;
  /** 代理配置：'' 自动检测系统 SOCKS 代理；'off' 强制直连；其余 socks5:// 地址 */
  proxyUrl: string;
}

export type TelegramConnState = ChannelConnState;

export interface TelegramSelfInfo {
  id: string;
  firstName: string;
  lastName?: string;
  username?: string;
  phone?: string;
}

export interface TelegramIncomingMessage {
  messageId: string;
  chatId: string;
  senderId: string;
  /** 仅当 peer 为本人（收藏夹）且消息由本人发出时为 true */
  isSavedMessages: boolean;
  text: string;
  replyToMessageId?: number;
}

export interface TelegramTransportHandlers {
  onMessage(e: TelegramIncomingMessage): void | Promise<void>;
  onState(state: TelegramConnState, detail?: string): void;
  onPasswordPrompt(info: { hint: string; attempts: number; wrongPassword: boolean }): void;
}

export interface TelegramTransport {
  /** 建立连接并绑定事件；已有有效 session 时返回本人信息，否则返回 null */
  start(handlers: TelegramTransportHandlers): Promise<TelegramSelfInfo | null>;
  /** 执行扫码登录（内部刷新二维码 token 并通过 onQrCode 回调；需要 2FA 时经 submitTwoFactorPassword 提供密码） */
  loginWithQr(opts: { onQrCode(info: { url: string; expiresAt: number }): void; signal: AbortSignal }): Promise<TelegramSelfInfo>;
  submitTwoFactorPassword(password: string): boolean;
  getSessionString(): string;
  /** 发送消息到本人 Saved Messages；markdown=true 解析失败时由传输层自动降级纯文本，返回消息 id（若有） */
  sendSavedMessage(text: string, opts?: { markdown?: boolean; replyTo?: number }): Promise<number | void>;
  /** 注销远端设备授权并断开连接 */
  logout(): Promise<void>;
  stop(): Promise<void>;
}

export type TelegramTransportFactory = (opts: { apiId: number; apiHash: string; sessionString: string; proxy?: TelegramProxyOption }) => TelegramTransport;

export type TelegramBridgeDeps = ChannelBridgeDeps;

export type TelegramQrStatus = 'idle' | 'connecting' | 'waiting' | 'password' | 'connected' | 'cancelled' | 'error';

export interface TelegramQrDto {
  status: TelegramQrStatus;
  url: string;
  matrix: string[];
  expiresAt: number;
  message: string;
  passwordHint: string;
  passwordAttempts: number;
}

export interface TelegramViewDto {
  enabled: boolean;
  notifyEnabled: boolean;
  state: TelegramConnState;
  detail: string;
  hasSession: boolean;
  accountLabel: string;
  accountUsername: string;
  accountPhoneTail: string;
  usingCustomCredentials: boolean;
  customApiId: number;
  hasCustomApiHash: boolean;
  customApiHashPreview: string;
  proxyUrl: string;
  proxyNotice: string;
  qr: TelegramQrDto;
}

export function defaultQr(message = ''): TelegramQrDto {
  return { status: 'idle', url: '', matrix: [], expiresAt: 0, message, passwordHint: '', passwordAttempts: 0 };
}

function filePath(): string {
  return siblingDataPath('SUPERDESK_TELEGRAM_FILE', 'telegram-channel.json');
}

let memoryStore: TelegramChannelConfig | null = null;

export function defaultTelegramConfig(): TelegramChannelConfig {
  return { enabled: false, notifyEnabled: true, customApiId: 0, customApiHash: '', sessionString: '', proxyUrl: '' };
}

export function loadTelegramConfig(): TelegramChannelConfig {
  const path = filePath();
  const base = defaultTelegramConfig();
  if (path === ':memory:') return memoryStore ?? (memoryStore = base);
  const res = readJsonFileSafe(path);
  if (!res.ok || !res.raw || typeof res.raw !== 'object') return base;
  const raw = res.raw as Partial<TelegramChannelConfig>;
  return {
    enabled: raw.enabled === true,
    notifyEnabled: raw.notifyEnabled !== false,
    customApiId: typeof raw.customApiId === 'number' && Number.isInteger(raw.customApiId) && raw.customApiId > 0 ? raw.customApiId : 0,
    customApiHash: typeof raw.customApiHash === 'string' ? raw.customApiHash.trim() : '',
    sessionString: typeof raw.sessionString === 'string' ? raw.sessionString.trim() : '',
    proxyUrl: typeof raw.proxyUrl === 'string' ? raw.proxyUrl.trim().slice(0, 200) : '',
  };
}

export function persistTelegramConfig(cfg: TelegramChannelConfig): void {
  if (filePath() === ':memory:') {
    memoryStore = { ...cfg };
    return;
  }
  writeJsonAtomic(filePath(), cfg);
  try { chmodSync(filePath(), 0o600); } catch { /* 非 POSIX 平台忽略 */ }
}

// ---------------------------------------------------------------- Channel 实现


export function resetTelegramConfigMemoryForTest(): void {
  memoryStore = null;
}

export function friendlyTelegramError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/FLOOD_WAIT_(\d+)/.test(raw)) {
    const sec = raw.match(/FLOOD_WAIT_(\d+)/)?.[1];
    return `操作太频繁被 Telegram 限流，请约 ${sec ?? '若干'} 秒后再试`;
  }
  if (/AUTH_USER_CANCEL/.test(raw)) return '已取消扫码登录';
  if (/PHONE_NUMBER_BANNED/.test(raw)) return '该手机号被 Telegram 限制登录，请更换账号';
  if (/NETWORK|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket|timeout|timed out|connect failed/i.test(raw)) {
    return `连不上 Telegram 服务器（当前网络直连不通时需开启代理，或在设置里配置 SOCKS5 代理）：${raw.slice(0, 120)}`;
  }
  return raw.slice(0, 200) || 'Telegram 登录失败';
}


export function accountLabelOf(self: TelegramSelfInfo | null): string {
  if (!self) return '';
  const name = [self.firstName, self.lastName].filter(Boolean).join(' ').trim();
  if (name) return name;
  if (self.username) return `@${self.username}`;
  if (self.phone) return `手机号 •••${self.phone.slice(-4)}`;
  return `账号 ${self.id.slice(-4)}`;
}

import { parseTelegramProxyUrl, maskTelegramProxyUrl } from './proxy.js';

export function effectiveAccountCredentials(cfg: TelegramChannelConfig): { apiId: number; apiHash: string } {
  const envId = Number(process.env.TELEGRAM_API_ID ?? '');
  const envHash = (process.env.TELEGRAM_API_HASH ?? '').trim();
  if (cfg.customApiId > 0 && cfg.customApiHash) return { apiId: cfg.customApiId, apiHash: cfg.customApiHash };
  if (Number.isInteger(envId) && envId > 0 && envHash) return { apiId: envId, apiHash: envHash };
  return { apiId: DEFAULT_TELEGRAM_API_ID, apiHash: DEFAULT_TELEGRAM_API_HASH };
}

export function applyAccountConfigPatch(cfg: TelegramChannelConfig, patch: Record<string, unknown>): TelegramChannelConfig {
  const next = { ...cfg };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch.notifyEnabled === 'boolean') next.notifyEnabled = patch.notifyEnabled;
  if (typeof patch.proxyUrl === 'string') {
    const p = patch.proxyUrl.trim().slice(0, 200);
    if (p && p.toLowerCase() !== 'off') parseTelegramProxyUrl(p);
    next.proxyUrl = p;
  }
  if (patch.resetCredentials === true) {
    next.customApiId = 0;
    next.customApiHash = '';
  } else {
    if (typeof patch.customApiId === 'number' && Number.isInteger(patch.customApiId) && patch.customApiId >= 0) {
      next.customApiId = patch.customApiId;
    }
    if (typeof patch.customApiHash === 'string' && patch.customApiHash.trim()) {
      next.customApiHash = patch.customApiHash.trim().slice(0, 80);
    }
  }
  const prevCreds = effectiveAccountCredentials(cfg);
  const nextCreds = effectiveAccountCredentials(next);
  if ((prevCreds.apiId !== nextCreds.apiId || prevCreds.apiHash !== nextCreds.apiHash) && next.sessionString) {
    next.sessionString = '';
  }
  return next;
}

export function buildAccountView(args: {
  cfg: TelegramChannelConfig;
  self: TelegramSelfInfo | null;
  state: TelegramConnState;
  detail: string;
  proxyNotice: string;
  qr: TelegramQrDto;
}): TelegramViewDto {
  const { cfg, self, state, detail, proxyNotice, qr } = args;
  const creds = effectiveAccountCredentials(cfg);
  return {
    enabled: cfg.enabled,
    notifyEnabled: cfg.notifyEnabled,
    state,
    detail,
    hasSession: Boolean(cfg.sessionString),
    accountLabel: accountLabelOf(self),
    accountUsername: self?.username ? `@${self.username}` : '',
    accountPhoneTail: self?.phone ? `•••${self.phone.slice(-4)}` : '',
    usingCustomCredentials: (cfg.customApiId > 0 && Boolean(cfg.customApiHash)) || creds.apiId !== DEFAULT_TELEGRAM_API_ID,
    customApiId: cfg.customApiId,
    hasCustomApiHash: Boolean(cfg.customApiHash),
    customApiHashPreview: cfg.customApiHash ? `••••${cfg.customApiHash.slice(-4)}` : '',
    proxyUrl: maskTelegramProxyUrl(cfg.proxyUrl),
    proxyNotice,
    qr: { ...qr, matrix: [...qr.matrix] },
  };
}
