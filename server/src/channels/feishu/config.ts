/**
 * 飞书通道配置持久化（appSecret 经 writeJsonAtomic 0600 落盘，view() 只回传掩码）与视图类型。
 */
import { siblingDataPath } from '../../paths.js';
import { readJsonFileSafe, writeJsonAtomic } from '../../runtime/safe-json.js';
import { genBindCode } from '../shared/bind-code.js';
import type { ChannelConnState } from '../shared/types.js';

export type FeishuDomain = 'feishu' | 'lark';

export interface FeishuChannelConfig {
  enabled: boolean;
  domain: FeishuDomain;
  appId: string;
  appSecret: string;
  notifyEnabled: boolean;
  allowedOpenIds: string[];
  bindCode: string;
}

export type FeishuConnState = ChannelConnState;

function filePath(): string {
  return siblingDataPath('SUPERDESK_FEISHU_FILE', 'feishu-channel.json');
}

let memoryStore: FeishuChannelConfig | null = null;

export function defaultFeishuConfig(): FeishuChannelConfig {
  return { enabled: false, domain: 'feishu', appId: '', appSecret: '', notifyEnabled: true, allowedOpenIds: [], bindCode: genBindCode() };
}

export function loadFeishuConfig(): FeishuChannelConfig {
  const path = filePath();
  const base = defaultFeishuConfig();
  if (path === ':memory:') return memoryStore ?? (memoryStore = base);
  const res = readJsonFileSafe(path);
  if (!res.ok || !res.raw || typeof res.raw !== 'object') return base;
  const raw = res.raw as Partial<FeishuChannelConfig>;
  return {
    enabled: raw.enabled === true,
    domain: raw.domain === 'lark' ? 'lark' : 'feishu',
    appId: typeof raw.appId === 'string' ? raw.appId.trim() : '',
    appSecret: typeof raw.appSecret === 'string' ? raw.appSecret.trim() : '',
    notifyEnabled: raw.notifyEnabled !== false,
    allowedOpenIds: Array.isArray(raw.allowedOpenIds) ? [...new Set(raw.allowedOpenIds.filter((x): x is string => typeof x === 'string' && x.startsWith('ou_')))] : [],
    bindCode: typeof raw.bindCode === 'string' && raw.bindCode.length >= 4 ? raw.bindCode : base.bindCode,
  };
}

export function persistFeishuConfig(cfg: FeishuChannelConfig): void {
  if (filePath() === ':memory:') {
    memoryStore = { ...cfg, allowedOpenIds: [...cfg.allowedOpenIds] };
    return;
  }
  writeJsonAtomic(filePath(), cfg);
}

export function resetFeishuConfigMemory(): void {
  memoryStore = null;
}

/** 从飞书 text 消息 content JSON 中提取纯文本并剥掉 @机器人 占位符 */

export function resetFeishuConfigForTest(): void {
  resetFeishuConfigMemory();
}
export interface FeishuViewDto {
  enabled: boolean;
  domain: FeishuDomain;
  appId: string;
  hasSecret: boolean;
  appSecretPreview: string;
  notifyEnabled: boolean;
  allowedOpenIds: string[];
  boundCount: number;
  bindCode: string;
  state: FeishuConnState;
  detail: string;
}

