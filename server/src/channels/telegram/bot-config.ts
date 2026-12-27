/**
 * Telegram Bot Token 模式：配置持久化（0600）、视图 DTO 与代理字符串解析。
 */
import { siblingDataPath } from '../../paths.js';
import { readJsonFileSafe, writeJsonAtomic } from '../../runtime/safe-json.js';
import { genBindCode } from '../shared/bind-code.js';
import { parseTelegramProxyUrl } from './proxy.js';
import type { TelegramMode } from './mode.js';
import type { ChannelBridgeDeps } from '../shared/types.js';

export type BotConnState = 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'error' | 'stopped';

export interface TelegramBotConfig {
  enabled: boolean;
  botToken: string;
  notifyEnabled: boolean;
  streamingEnabled: boolean;
  allowedUserIds: string[];
  bindCode: string;
  proxyUrl: string;
}

export interface TelegramBotViewDto {
  mode: TelegramMode;
  enabled: boolean;
  hasToken: boolean;
  botTokenPreview: string;
  notifyEnabled: boolean;
  streamingEnabled: boolean;
  allowedUserIds: string[];
  boundCount: number;
  bindCode: string;
  proxyUrl: string;
  proxyNotice: string;
  state: BotConnState;
  detail: string;
  botUsername: string;
}


export type TelegramBotBridgeDeps = ChannelBridgeDeps;

function defaultBotConfig(): TelegramBotConfig {
  return { enabled: false, botToken: '', notifyEnabled: true, streamingEnabled: true, allowedUserIds: [], bindCode: genBindCode(), proxyUrl: '' };
}

function filePath(): string {
  return siblingDataPath('SUPERDESK_TELEGRAM_BOT_FILE', 'telegram-bot-channel.json');
}

let botConfigMemory: TelegramBotConfig | null = null;

export function loadTelegramBotConfig(): TelegramBotConfig {
  const path = filePath();
  const base = defaultBotConfig();
  if (path === ':memory:') return botConfigMemory ?? (botConfigMemory = base);
  const res = readJsonFileSafe(path);
  if (!res.ok || !res.raw || typeof res.raw !== 'object') return base;
  const raw = res.raw as Partial<TelegramBotConfig>;
  return {
    enabled: raw.enabled === true,
    botToken: typeof raw.botToken === 'string' ? raw.botToken.trim() : '',
    notifyEnabled: raw.notifyEnabled !== false,
    streamingEnabled: raw.streamingEnabled !== false,
    allowedUserIds: Array.isArray(raw.allowedUserIds)
      ? [...new Set(raw.allowedUserIds.filter((x): x is string => typeof x === 'string' && /^\d+$/.test(x)))]
      : [],
    bindCode: typeof raw.bindCode === 'string' && raw.bindCode.length >= 4 ? raw.bindCode : base.bindCode,
    proxyUrl: typeof raw.proxyUrl === 'string' ? raw.proxyUrl.trim().slice(0, 200) : '',
  };
}

export function persistTelegramBotConfig(cfg: TelegramBotConfig): void {
  if (filePath() === ':memory:') {
    botConfigMemory = { ...cfg, allowedUserIds: [...cfg.allowedUserIds] };
    return;
  }
  writeJsonAtomic(filePath(), cfg);
}

export function validateBotProxy(raw: string): void {
  const s = raw.trim();
  if (!s || s.toLowerCase() === 'off') return;
  if (/^https?:\/\//i.test(s)) {
    const u = new URL(s);
    if (!u.hostname) throw new Error('HTTP 代理缺少主机地址');
    return;
  }
  parseTelegramProxyUrl(s);
}

export function resolveBotProxyString(proxyUrl: string, autoProxy: string | undefined): string {
  const p = proxyUrl.trim();
  if (!p) return autoProxy ?? '';
  if (p.toLowerCase() === 'off') return 'off';
  if (/^https?:\/\//i.test(p)) return p;
  const opt = parseTelegramProxyUrl(p);
  return `socks5://${opt.ip}:${opt.port}`;
}


export function getBotConfigMemory(): TelegramBotConfig | null { return botConfigMemory; }
export function setBotConfigMemory(v: TelegramBotConfig | null): void { botConfigMemory = v; }
export function resetTelegramBotConfigMemoryForTest(): void { botConfigMemory = null; }

export function buildBotView(args: {
  cfg: TelegramBotConfig;
  mode: TelegramMode;
  state: BotConnState;
  detail: string;
  botUsername: string;
  proxyNotice: string;
}): TelegramBotViewDto {
  const { cfg, mode, state, detail, botUsername, proxyNotice } = args;
  return {
    mode,
    enabled: cfg.enabled,
    hasToken: Boolean(cfg.botToken),
    botTokenPreview: cfg.botToken ? `••••${cfg.botToken.slice(-4)}` : '',
    notifyEnabled: cfg.notifyEnabled,
    streamingEnabled: cfg.streamingEnabled,
    allowedUserIds: [...cfg.allowedUserIds],
    boundCount: cfg.allowedUserIds.length,
    bindCode: cfg.bindCode,
    proxyUrl: cfg.proxyUrl,
    proxyNotice,
    state,
    detail,
    botUsername,
  };
}

export function applyBotConfigPatch(cfg: TelegramBotConfig, patch: Record<string, unknown>): TelegramBotConfig {
  const next: TelegramBotConfig = { ...cfg, allowedUserIds: [...cfg.allowedUserIds] };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch.notifyEnabled === 'boolean') next.notifyEnabled = patch.notifyEnabled;
  if (typeof patch.streamingEnabled === 'boolean') next.streamingEnabled = patch.streamingEnabled;
  if (typeof patch.botToken === 'string' && patch.botToken.trim()) next.botToken = patch.botToken.trim().slice(0, 120);
  if (typeof patch.proxyUrl === 'string') {
    const p = patch.proxyUrl.trim().slice(0, 200);
    validateBotProxy(p);
    next.proxyUrl = p;
  }
  return next;
}
