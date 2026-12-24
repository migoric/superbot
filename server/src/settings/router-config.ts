/**
 * 主 Router 的 Anthropic 兼容模型配置。
 * 密钥只落本机 0600 文件；HTTP 只回脱敏状态。保存后立即更新进程环境，
 * main.ts 重建 Router 后生效，无需用户手改 env.sh 或重启服务。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TASKS_FILE } from '../paths.js';
import { fallbackModelsFor } from '../router/model-chain.js';

interface RouterConfigEntry {
  apiKey?: string;
  baseUrl?: string;
  model: string;
  fallbackModels?: string[];
}

export interface RouterConfigStatus {
  configured: boolean;
  source: 'saved' | 'env' | null;
  preview: string | null;
  baseUrl: string;
  model: string;
  fallbackModels: string[];
}

const ENV_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'AGENTIA_MODEL', 'SUPERDESK_FALLBACK_MODELS'] as const;
const previousEnv = new Map<string, string | undefined>();
let memoryEntry: RouterConfigEntry | null = null;

function configFile(): string | null {
  const explicit = process.env.SUPERDESK_ROUTER_CONFIG?.trim();
  if (explicit) return explicit;
  return TASKS_FILE === ':memory:' ? null : join(dirname(TASKS_FILE), 'router-config.json');
}

function text(value: unknown, max = 300): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function mask(key: string): string {
  return key.length <= 4 ? '••••' : `••••${key.slice(-4)}`;
}

function readSaved(): RouterConfigEntry | null {
  const file = configFile();
  if (!file) return memoryEntry;
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const model = text(raw.model, 100);
    if (!model) return null;
    const apiKey = text(raw.apiKey, 512);
    const baseUrl = text(raw.baseUrl, 300);
    const fallbackModels = Array.isArray(raw.fallbackModels)
      ? raw.fallbackModels.map((m) => text(m, 100)).filter(Boolean).slice(0, 5)
      : [];
    return {
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      model,
      fallbackModels,
    };
  } catch {
    return null;
  }
}

function writeSaved(entry: RouterConfigEntry | null): void {
  memoryEntry = entry;
  const file = configFile();
  if (!file) return;
  mkdirSync(dirname(file), { recursive: true });
  if (!entry) {
    if (existsSync(file)) writeFileSync(file, '{}\n', { encoding: 'utf8', mode: 0o600 });
    return;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(entry, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* 不支持 chmod 的文件系统 */ }
}

function overrideEnv(name: string, value: string | undefined): void {
  if (!previousEnv.has(name)) previousEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function applyEntry(entry: RouterConfigEntry): void {
  if (entry.apiKey) overrideEnv('ANTHROPIC_API_KEY', entry.apiKey);
  if (entry.baseUrl) overrideEnv('ANTHROPIC_BASE_URL', entry.baseUrl);
  overrideEnv('AGENTIA_MODEL', entry.model);
  overrideEnv('SUPERDESK_FALLBACK_MODELS', (entry.fallbackModels ?? []).join(','));
}

export function initRouterConfig(): void {
  const saved = readSaved();
  if (saved) applyEntry(saved);
}

export function getRouterConfigStatus(): RouterConfigStatus {
  const saved = readSaved();
  const envKey = text(process.env.ANTHROPIC_API_KEY, 512);
  const key = saved?.apiKey || envKey;
  const model = saved?.model || text(process.env.AGENTIA_MODEL, 100) || 'kimi-k2.5';
  const baseUrl = saved?.baseUrl || text(process.env.ANTHROPIC_BASE_URL) || 'https://api.anthropic.com';
  return {
    configured: Boolean(key),
    source: saved ? 'saved' : envKey ? 'env' : null,
    preview: key ? mask(key) : null,
    baseUrl,
    model,
    fallbackModels: saved?.fallbackModels?.length ? saved.fallbackModels : fallbackModelsFor(model),
  };
}

function parseFallbacks(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return [...new Set(raw.map((m) => text(m, 100)).filter(Boolean))].slice(0, 5);
}

function candidateFromBody(body: Record<string, unknown>): { entry: RouterConfigEntry; key: string } {
  const previous = readSaved();
  const suppliedKey = text(body.apiKey, 512);
  const key = suppliedKey || previous?.apiKey || text(process.env.ANTHROPIC_API_KEY, 512);
  if (!key) throw new Error('请填写主模型 API Key');
  const baseUrl = text(body.baseUrl) || previous?.baseUrl || text(process.env.ANTHROPIC_BASE_URL) || 'https://api.anthropic.com';
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('模型接口地址需以 http:// 或 https:// 开头');
  const model = text(body.model, 100) || previous?.model || text(process.env.AGENTIA_MODEL, 100) || 'kimi-k2.5';
  const hasFallbacks = Object.prototype.hasOwnProperty.call(body, 'fallbackModels');
  const fallbackModels = hasFallbacks ? parseFallbacks(body.fallbackModels) : previous?.fallbackModels ?? fallbackModelsFor(model);
  return {
    key,
    entry: {
      ...(suppliedKey || previous?.apiKey ? { apiKey: suppliedKey || previous?.apiKey } : {}),
      baseUrl,
      model,
      fallbackModels: fallbackModels.filter((m) => m !== model),
    },
  };
}

export async function testRouterConnection(body: Record<string, unknown>): Promise<{ ok: true; model: string }> {
  const { entry, key } = candidateFromBody(body);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(`${entry.baseUrl!.replace(/\/+$/, '')}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: entry.model,
        max_tokens: 4,
        messages: [{ role: 'user', content: 'Reply OK.' }],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const raw = (await response.text()).slice(0, 800);
      let message = raw;
      try {
        const parsed = JSON.parse(raw) as { error?: { message?: string } | string };
        message = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? raw;
      } catch { /* 保留原始错误摘要 */ }
      throw new Error(`模型连接测试失败（HTTP ${response.status}）：${message || response.statusText}`);
    }
    return { ok: true, model: entry.model };
  } catch (error) {
    if (controller.signal.aborted) throw new Error('模型连接测试超时，请检查接口地址与网络');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function saveRouterConfig(body: Record<string, unknown>): Promise<RouterConfigStatus> {
  const { entry } = candidateFromBody(body);
  if (body.test === true) await testRouterConnection(body);
  writeSaved(entry);
  applyEntry(entry);
  return getRouterConfigStatus();
}

export function clearRouterConfig(): RouterConfigStatus {
  writeSaved(null);
  for (const name of ENV_NAMES) {
    if (!previousEnv.has(name)) continue;
    const previous = previousEnv.get(name);
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
    previousEnv.delete(name);
  }
  memoryEntry = null;
  return getRouterConfigStatus();
}
