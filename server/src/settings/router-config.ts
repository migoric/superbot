/**
 * 主 Router 的 Anthropic 兼容模型配置。
 * 密钥只落本机 0600 文件；HTTP 只回脱敏状态。保存后立即更新进程环境，
 * main.ts 重建 Router 后生效，无需用户手改 env.sh 或重启服务。
 *
 * 生效优先级：界面保存（saved） > 启动环境变量（env，含 ANTHROPIC_AUTH_TOKEN 归一化） > 本机自动发现（discovered）。
 * 自动发现只在未显式保存且进程环境无 ANTHROPIC_API_KEY 时填充进程内环境变量，不改写 env.sh，清除界面配置后可干净回退。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TASKS_FILE } from '../paths.js';
import { fallbackModelsFor } from '../router/model-chain.js';
import {
  collectSyncModelCandidates,
  defaultFallbacksFor,
  fetchModelsFromEndpoint,
  invalidateModelDiscoveryCache,
  maskSecret,
  resolveDiscoveredCandidate,
  toPublicCandidate,
  discoverLocalModelCandidates,
  type DiscoveredModelCandidate,
} from './local-model-discovery.js';
import { isLoopbackBaseUrl, normalizeOpenAIBaseUrl, normalizeProtocol, type ModelProtocol } from '../router/model-client-factory.js';

interface RouterConfigEntry {
  apiKey?: string;
  baseUrl?: string;
  model: string;
  fallbackModels?: string[];
  protocol?: ModelProtocol;
}

export interface RouterConfigStatus {
  configured: boolean;
  source: 'saved' | 'env' | 'discovered' | null;
  sourceLabel: string | null;
  preview: string | null;
  baseUrl: string;
  model: string;
  fallbackModels: string[];
  protocol: ModelProtocol;
}

const ENV_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'AGENTIA_MODEL', 'SUPERDESK_FALLBACK_MODELS', 'SUPERDESK_ROUTER_PROTOCOL'] as const;
const previousEnv = new Map<string, string | undefined>();
let memoryEntry: RouterConfigEntry | null = null;
let autoApplied: { key: string; label: string } | null = null;

function configFile(): string | null {
  const explicit = process.env.SUPERDESK_ROUTER_CONFIG?.trim();
  if (explicit) return explicit;
  return TASKS_FILE === ':memory:' ? null : join(dirname(TASKS_FILE), 'router-config.json');
}

function text(value: unknown, max = 300): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function mask(key: string): string {
  return maskSecret(key);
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
      protocol: raw.protocol === 'openai' ? 'openai' : 'anthropic',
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
  const protocol = normalizeProtocol(entry.protocol);
  // OpenAI 协议地址/密钥不写入 ANTHROPIC_BASE_URL，避免污染本机其他读 Anthropic 环境变量的工具；
  // 主循环与后台模型调用通过 getRouterConfigStatus + currentRouterApiKey 显式取配置构造 client。
  if (protocol === 'openai') {
    overrideEnv('SUPERDESK_ROUTER_PROTOCOL', 'openai');
    if (entry.apiKey) {
      // 清理早期可能写入的 ANTHROPIC_* 覆盖（仅当它们就是上一次我们写入的值）
      const prevBase = previousEnv.get('ANTHROPIC_BASE_URL');
      if (process.env.ANTHROPIC_BASE_URL === entry.baseUrl) overrideEnv('ANTHROPIC_BASE_URL', prevBase);
    }
  } else {
    overrideEnv('SUPERDESK_ROUTER_PROTOCOL', 'anthropic');
    if (entry.apiKey) overrideEnv('ANTHROPIC_API_KEY', entry.apiKey);
    if (entry.baseUrl) overrideEnv('ANTHROPIC_BASE_URL', entry.baseUrl);
  }
  overrideEnv('AGENTIA_MODEL', entry.model);
  overrideEnv('SUPERDESK_FALLBACK_MODELS', (entry.fallbackModels ?? []).join(','));
}

/** 主模型当前生效的明文 API Key（只供后端内部构造 client，绝不经 HTTP 返回） */
export function currentRouterApiKey(): string {
  const saved = readSaved();
  if (saved) return saved.apiKey ?? '';
  return text(process.env.ANTHROPIC_API_KEY, 512) || text(process.env.ANTHROPIC_AUTH_TOKEN, 512);
}

export function initRouterConfig(): void {
  autoApplied = null;
  const saved = readSaved();
  if (saved) {
    applyEntry(saved);
    return;
  }
  // Claude Code 等工具常用 ANTHROPIC_AUTH_TOKEN 作为令牌名；agentia 客户端只读 ANTHROPIC_API_KEY，这里补齐
  if (!text(process.env.ANTHROPIC_API_KEY, 512) && text(process.env.ANTHROPIC_AUTH_TOKEN, 512)) {
    overrideEnv('ANTHROPIC_API_KEY', text(process.env.ANTHROPIC_AUTH_TOKEN, 512));
  }
  if (text(process.env.ANTHROPIC_API_KEY, 512)) return;

  // 未显式保存、进程环境也没 key 时：尝试从本机配置（Claude Code / shell rc / launchctl / KIMI_*）自动发现
  if (process.env.SUPERDESK_DISABLE_MODEL_DISCOVERY === '1') return;
  const candidates = collectSyncModelCandidates({ includeLocalServers: false });
  const hit = candidates.find((c) => c.usableForRouter && c.apiKey && !c.id.startsWith('env:anthropic'));
  if (!hit) return;
  applyEntry({
    apiKey: hit.apiKey,
    baseUrl: hit.baseUrl,
    model: hit.model,
    protocol: hit.protocol === 'openai' ? 'openai' : 'anthropic',
    fallbackModels: hit.fallbackModels.length ? hit.fallbackModels : defaultFallbacksFor(hit.baseUrl, hit.model),
  });
  autoApplied = { key: hit.apiKey, label: `${hit.label} · ${hit.origin}` };
}

export function getRouterConfigStatus(): RouterConfigStatus {
  const saved = readSaved();
  const protocol: ModelProtocol = saved ? normalizeProtocol(saved.protocol) : normalizeProtocol(process.env.SUPERDESK_ROUTER_PROTOCOL);
  const envKey = protocol === 'anthropic' ? (text(process.env.ANTHROPIC_API_KEY, 512) || text(process.env.ANTHROPIC_AUTH_TOKEN, 512)) : '';
  const key = saved?.apiKey || envKey;
  const model = saved?.model || text(process.env.AGENTIA_MODEL, 100) || (protocol === 'openai' ? '' : 'kimi-k2.5');
  const baseUrl = saved?.baseUrl || (protocol === 'anthropic' ? text(process.env.ANTHROPIC_BASE_URL) : '') || (protocol === 'openai' ? 'http://127.0.0.1:1234' : 'https://api.anthropic.com');
  const isAutoDiscovered = !saved && autoApplied !== null && autoApplied.key === text(process.env.ANTHROPIC_API_KEY, 512);
  const source: RouterConfigStatus['source'] = saved ? 'saved' : isAutoDiscovered ? 'discovered' : envKey ? 'env' : null;
  const sourceLabel = source === 'saved'
    ? '界面手动保存'
    : source === 'discovered'
      ? autoApplied!.label
      : source === 'env'
        ? '环境变量（env.sh / 启动环境）'
        : null;
  const fallbackModels = saved?.fallbackModels?.length
    ? saved.fallbackModels
    : protocol === 'anthropic' ? fallbackModelsFor(model) : [];
  return {
    configured: Boolean(key) || (protocol === 'openai' && isLoopbackBaseUrl(baseUrl)),
    source,
    sourceLabel,
    preview: key ? mask(key) : null,
    baseUrl,
    model,
    fallbackModels,
    protocol,
  };
}

export async function listDiscoveredModelCandidates(refresh = false): Promise<DiscoveredModelCandidate[]> {
  const list = await discoverLocalModelCandidates({ refresh, includeLocalServers: true });
  return list.map(toPublicCandidate);
}

/** 用服务端保存/发现的真实密钥直接测试并保存，全程不经过前端传输明文密钥 */
export async function applyDiscoveredModel(candidateId: string, modelOverride?: string): Promise<RouterConfigStatus> {
  const c = await resolveDiscoveredCandidate(candidateId);
  if (!c) throw new Error('未找到这份本机配置来源，请点「重新扫描」后再试');
  const protocol: ModelProtocol = c.protocol === 'openai' ? 'openai' : 'anthropic';
  if (!c.usableForRouter && !(protocol === 'openai' && (c.models?.length || modelOverride))) {
    throw new Error('该来源不是可直接用于主模型的模型接口');
  }
  const model = text(modelOverride, 100) || c.model || c.models?.[0] || '';
  if (!model) throw new Error('未发现可用模型名，请先在「主模型」里填写一个模型名再应用');
  autoApplied = null;
  invalidateModelDiscoveryCache();
  return saveRouterConfig({
    ...(c.apiKey ? { apiKey: c.apiKey } : {}),
    baseUrl: c.baseUrl,
    model,
    protocol,
    fallbackModels: protocol === 'anthropic' ? c.fallbackModels : [],
    test: true,
  });
}

export async function fetchModelsForRouter(body: Record<string, unknown>): Promise<{ models: string[] }> {
  const candidateId = text(body.candidateId, 120);
  let baseUrl = text(body.baseUrl);
  let apiKey = text(body.apiKey, 512);
  if (candidateId) {
    const c = await resolveDiscoveredCandidate(candidateId);
    if (!c) throw new Error('未找到该本机配置来源，请重新扫描');
    baseUrl = c.baseUrl;
    apiKey = c.apiKey;
  } else {
    const saved = readSaved();
    if (!baseUrl) baseUrl = saved?.baseUrl || text(process.env.ANTHROPIC_BASE_URL) || 'https://api.anthropic.com';
    if (!apiKey) apiKey = saved?.apiKey || text(process.env.ANTHROPIC_API_KEY, 512);
  }
  return { models: await fetchModelsFromEndpoint(baseUrl, apiKey) };
}

function parseFallbacks(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return [...new Set(raw.map((m) => text(m, 100)).filter(Boolean))].slice(0, 5);
}

function candidateFromBody(body: Record<string, unknown>): { entry: RouterConfigEntry; key: string } {
  const previous = readSaved();
  const protocol: ModelProtocol = body.protocol === 'openai' || body.protocol === 'anthropic'
    ? body.protocol
    : previous?.protocol ? normalizeProtocol(previous.protocol) : normalizeProtocol(process.env.SUPERDESK_ROUTER_PROTOCOL);
  const suppliedKey = text(body.apiKey, 512);
  const previousKeyForProtocol = previous && normalizeProtocol(previous.protocol) === protocol ? previous.apiKey : undefined;
  const key = suppliedKey || previousKeyForProtocol || (protocol === 'anthropic' ? text(process.env.ANTHROPIC_API_KEY, 512) : '');
  const rawBase = text(body.baseUrl)
    || (previous && normalizeProtocol(previous.protocol) === protocol ? previous.baseUrl : '')
    || (protocol === 'openai' ? 'http://127.0.0.1:1234' : text(process.env.ANTHROPIC_BASE_URL) || 'https://api.anthropic.com');
  const baseUrl = protocol === 'openai' ? normalizeOpenAIBaseUrl(rawBase) : rawBase.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('模型接口地址需以 http:// 或 https:// 开头');
  if (!key && !(protocol === 'openai' && isLoopbackBaseUrl(baseUrl))) throw new Error('请填写主模型 API Key');
  const model = text(body.model, 100) || (protocol === 'anthropic' ? previous?.model || text(process.env.AGENTIA_MODEL, 100) || 'kimi-k2.5' : previous?.model || '');
  if (!model) throw new Error('请填写主模型名称（model）');
  const hasFallbacks = Object.prototype.hasOwnProperty.call(body, 'fallbackModels');
  const fallbackModels = hasFallbacks
    ? parseFallbacks(body.fallbackModels)
    : (previous && normalizeProtocol(previous.protocol) === protocol ? previous.fallbackModels : undefined) ?? (protocol === 'anthropic' ? fallbackModelsFor(model) : []);
  return {
    key,
    entry: {
      ...(key ? { apiKey: key } : {}),
      baseUrl,
      model,
      protocol,
      fallbackModels: fallbackModels.filter((m) => m !== model),
    },
  };
}

export async function testRouterConnection(body: Record<string, unknown>): Promise<{ ok: true; model: string }> {
  const { entry, key } = candidateFromBody(body);
  const isOpenAI = entry.protocol === 'openai';
  const url = isOpenAI
    ? `${normalizeOpenAIBaseUrl(entry.baseUrl!)}/v1/chat/completions`
    : `${entry.baseUrl!.replace(/\/+$/, '')}/v1/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: isOpenAI
        ? {
            'content-type': 'application/json',
            ...(key ? { authorization: `Bearer ${key}` } : {}),
          }
        : {
            'content-type': 'application/json',
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
          },
      body: JSON.stringify({
        model: entry.model,
        max_tokens: isOpenAI ? 8 : 4,
        ...(isOpenAI ? { stream: false } : {}),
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
  autoApplied = null;
  writeSaved(entry);
  applyEntry(entry);
  invalidateModelDiscoveryCache();
  return getRouterConfigStatus();
}

export function clearRouterConfig(): RouterConfigStatus {
  writeSaved(null);
  autoApplied = null;
  for (const name of ENV_NAMES) {
    if (!previousEnv.has(name)) continue;
    const previous = previousEnv.get(name);
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
    previousEnv.delete(name);
  }
  memoryEntry = null;
  invalidateModelDiscoveryCache();
  // 清除界面配置后重新按「环境变量 > 本机自动发现」回落，尽量不让软件回到不可用状态
  initRouterConfig();
  return getRouterConfigStatus();
}
