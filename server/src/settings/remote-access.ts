/**
 * 局域网/手机配对配置。
 * 只允许本机回环调用方修改监听地址与访问密钥；密钥落 0600 文件，GET 只回尾号。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { networkInterfaces, hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { siblingDataPath, TASKS_FILE } from '../paths.js';

interface RemoteAccessEntry {
  enabled: boolean;
  apiKey: string;
}

export interface RemoteAccessStatus {
  enabled: boolean;
  listeningHost: string;
  port: number;
  preview: string | null;
  urls: string[];
  bonjourUrl: string | null;
}

const initialHost = process.env.SUPERDESK_HOST ?? '127.0.0.1';
const initialKey = process.env.API_KEY;
let memoryEntry: RemoteAccessEntry | null = null;
let configuredHost: string | undefined;

function file(): string | null {
  const explicit = process.env.SUPERDESK_REMOTE_CONFIG?.trim();
  if (explicit) return explicit;
  if (TASKS_FILE === ':memory:') return null;
  return siblingDataPath('SUPERDESK_REMOTE_ACCESS_FILE', 'remote-access.json');
}

function readSaved(): RemoteAccessEntry | null {
  const path = file();
  if (!path) return memoryEntry;
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<RemoteAccessEntry>;
    if (typeof raw.apiKey !== 'string' || raw.apiKey.length < 16) return null;
    return { enabled: raw.enabled === true, apiKey: raw.apiKey };
  } catch {
    return null;
  }
}

function writeSaved(entry: RemoteAccessEntry | null): void {
  memoryEntry = entry;
  const path = file();
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, entry ? `${JSON.stringify(entry, null, 2)}\n` : '{}\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

function apply(entry: RemoteAccessEntry | null): void {
  if (entry?.enabled) {
    process.env.SUPERDESK_HOST = '0.0.0.0';
    process.env.API_KEY = entry.apiKey;
    configuredHost = '0.0.0.0';
    return;
  }
  process.env.SUPERDESK_HOST = initialHost;
  if (initialKey === undefined) delete process.env.API_KEY;
  else process.env.API_KEY = initialKey;
  configuredHost = initialHost ?? '127.0.0.1';
}

export function initRemoteAccess(): void {
  apply(readSaved());
}

export function activeRemoteApiKey(fallback: string | undefined): string | undefined {
  return process.env.API_KEY ?? fallback;
}

export function currentConfiguredRemoteHost(): string {
  return configuredHost ?? process.env.SUPERDESK_HOST ?? initialHost ?? '127.0.0.1';
}

function mask(value: string | undefined): string | null {
  return value ? `••••${value.slice(-4)}` : null;
}

const VIRTUAL_NIC_PATTERN = /^(utun|awdl|llw|bridge|docker|veth|virbr|vmnet|vboxnet|wg)/i;

function isPrivateLanIpv4(address: string): boolean {
  return /^192\.168\./.test(address) || /^10\./.test(address) || /^172\.(1[6-9]|2\d|3[01])\./.test(address);
}

export function getRemoteAccessStatus(listeningHost = currentConfiguredRemoteHost(), port = Number(process.env.PORT ?? 8788)): RemoteAccessStatus {
  const enabled = listeningHost !== '127.0.0.1' && listeningHost !== 'localhost';
  const urls = new Set<string>();
  const addresses: string[] = [];
  for (const [iface, list] of Object.entries(networkInterfaces())) {
    // 跳过 VPN 隧道（utun）、隔空投送/接力（awdl/llw）、虚拟机网桥等虚拟网卡，避免把对方连不上的地址放在第一个
    if (VIRTUAL_NIC_PATTERN.test(iface)) continue;
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) addresses.push(item.address);
    }
  }
  // RFC1918 私网 IPv4 排最前，保证邀请复制与「填入」优先拿到真实局域网地址
  addresses.sort((a, b) => Number(isPrivateLanIpv4(b)) - Number(isPrivateLanIpv4(a)));
  for (const addr of addresses) urls.add(`http://${addr}:${port}`);
  const rawHost = hostname().replace(/\.local$/i, '');
  const bonjourUrl = rawHost ? `http://${rawHost}.local:${port}` : null;
  if (bonjourUrl) urls.add(bonjourUrl);
  return {
    enabled,
    listeningHost,
    port,
    preview: mask(activeRemoteApiKey(undefined)),
    urls: [...urls].slice(0, 8),
    bonjourUrl,
  };
}

export function updateRemoteAccess(body: Record<string, unknown>): { status: RemoteAccessStatus; apiKey: string; targetHost: string } {
  const enabled = body.enabled === true;
  const rotate = body.rotateKey === true;
  const previous = readSaved();
  const generated = `sbp_${randomBytes(24).toString('base64url')}`;
  const apiKey = enabled ? (!rotate && previous?.apiKey ? previous.apiKey : generated) : previous?.apiKey ?? generated;
  const entry: RemoteAccessEntry = { enabled, apiKey };
  writeSaved(entry);
  apply(entry);
  const targetHost = enabled ? '0.0.0.0' : initialHost;
  return {
    status: getRemoteAccessStatus(targetHost),
    // 仅在开启/换密钥响应中返回一次，供桌面自动记住；绝不放进 GET 或审计。
    apiKey: enabled ? apiKey : '',
    targetHost,
  };
}
