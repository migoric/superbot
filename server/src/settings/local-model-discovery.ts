/**
 * 本机模型配置自动发现。
 *
 * 解决的问题：macOS 桌面 App / launchd 后端不会加载用户的 shell rc，用户已经在
 * Claude Code、Codex、~/.zshrc、launchctl 或本地模型服务（Ollama / LM Studio /
 * claude-code-router）里配好的模型地址与密钥，SuperBot 之前完全看不到。
 *
 * 安全纪律：
 * - shell rc 只做白名单 `export KEY=value` 静态解析，绝不执行 rc 脚本；
 * - 拒绝含 `$`、反引号、`;`、`|` 等展开/拼接特征的 value，防止解析半截命令；
 * - 对外 HTTP 序列化只给脱敏预览；原始密钥只保存在服务进程内的 Resolved 对象；
 * - 本地端口探测只打 127.0.0.1 的固定常见端口且带短超时，测试可注入 fetchImpl 保持无网络隔离。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type DiscoveryProtocol = 'anthropic' | 'openai' | 'unknown';

export interface DiscoveredModelCandidate {
  id: string;
  label: string;
  origin: string;
  protocol: DiscoveryProtocol;
  baseUrl: string;
  model: string;
  fallbackModels: string[];
  hasKey: boolean;
  keyPreview: string | null;
  models?: string[];
  usableForRouter: boolean;
  note?: string;
}

export interface ResolvedModelCandidate extends DiscoveredModelCandidate {
  /** 仅服务端内部使用，绝不直接 JSON 序列化到 HTTP 响应 */
  apiKey: string;
  /** 同步来源（非端口探测）的候选可用于启动时无阻塞自动生效 */
  sync: boolean;
}

export interface DiscoveryOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  includeLocalServers?: boolean;
  /** 测试注入假的本地服务响应；默认使用全局 fetch */
  fetchImpl?: typeof fetch;
  /** 测试注入 launchctl getenv；默认仅 darwin 下执行真实 launchctl */
  launchctlGetenv?: ((name: string) => string | undefined) | null;
}

const SHELL_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_MODEL',
  'KIMI_BASE_URL',
  'KIMI_CODE_BASE_URL',
  'KIMI_API_KEY',
  'AGENTIA_MODEL',
]);

function cleanStr(value: unknown, max = 300): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function maskSecret(key: string): string {
  return key.length <= 4 ? '••••' : `••••${key.slice(-4)}`;
}

export function defaultModelForBaseUrl(baseUrl: string): string {
  const b = baseUrl.toLowerCase();
  if (b.includes('anthropic.com')) return 'claude-sonnet-4-5';
  return 'kimi-k2.5';
}

export function defaultFallbacksFor(baseUrl: string, model: string): string[] {
  const b = baseUrl.toLowerCase();
  const list = b.includes('kimi.com') || b.includes('moonshot.cn') || b.includes('127.0.0.1') || b.includes('localhost')
    ? ['k3d2-flash', 'k2d8-preview']
    : [];
  return list.filter((m) => m !== model).slice(0, 5);
}

function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const v = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 静态解析 shell rc 中的白名单 export 赋值。
 * 不 source、不 fork shell，遇命令替换 / 变量引用 / 管道拼接一律跳过该值。
 */
export function parseShellRcExports(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const name = m[1]!;
    if (!SHELL_KEYS.has(name)) continue;
    let val = (m[2] ?? '').trim();
    if (!val) continue;
    if (val.startsWith('"') || val.startsWith("'")) {
      const quote = val[0]!;
      const end = val.lastIndexOf(quote);
      if (end <= 0) continue;
      const rest = val.slice(end + 1).trim();
      if (rest && !rest.startsWith('#')) continue;
      val = val.slice(1, end);
    } else {
      val = val.replace(/\s+#.*$/, '').trim();
    }
    if (!val || val.length > 512) continue;
    if (/[$`;\n|<>]/.test(val)) continue;
    out[name] = val;
  }
  return out;
}

/** 极简 TOML 读取：只支持顶层与 [table.sub] 下的裸键字符串值，足够覆盖 codex config.toml */
export function parseCodexToml(content: string): { root: Record<string, string>; providers: Record<string, Record<string, string>> } {
  const root: Record<string, string> = {};
  const providers: Record<string, Record<string, string>> = {};
  let section = '';
  const cleanVal = (raw: string): string => {
    const t = raw.trim();
    if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) return t.slice(1, -1);
    if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1);
    return t.replace(/\s+#.*$/, '').trim();
  };
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      section = sec[1]!.trim().replace(/^"|"$/g, '');
      continue;
    }
    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1]!;
    const val = cleanVal(kv[2]!);
    if (section === '' || section === 'model') {
      if (section === '') root[key] = val;
    } else if (section.startsWith('model_providers.')) {
      const name = section.slice('model_providers.'.length).replace(/^"|"$/g, '');
      if (!providers[name]) providers[name] = {};
      providers[name]![key] = val;
    }
  }
  return { root, providers };
}

function makeCandidate(input: {
  id: string;
  label: string;
  origin: string;
  protocol: DiscoveryProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  sync: boolean;
  models?: string[];
  usableForRouter?: boolean;
  note?: string;
  noKeyRequired?: boolean;
}): ResolvedModelCandidate {
  const baseUrl = input.baseUrl.replace(/\/+$/, '');
  const model = input.model || defaultModelForBaseUrl(baseUrl);
  const apiKey = input.apiKey;
  const hasKey = Boolean(apiKey) && !input.noKeyRequired;
  const usableForRouter = input.usableForRouter
    ?? (input.protocol === 'anthropic' && (hasKey || baseUrl.startsWith('http://127.0.0.1') || baseUrl.startsWith('http://localhost')));
  return {
    id: input.id,
    label: input.label,
    origin: input.origin,
    protocol: input.protocol,
    baseUrl,
    model,
    fallbackModels: input.protocol === 'openai' ? [] : defaultFallbacksFor(baseUrl, model),
    hasKey,
    keyPreview: hasKey ? maskSecret(apiKey) : (input.protocol === 'anthropic' || input.noKeyRequired) ? '本机免密钥' : null,
    ...(input.models?.length ? { models: input.models.slice(0, 30) } : {}),
    usableForRouter,
    ...(input.note ? { note: input.note } : {}),
    apiKey,
    sync: input.sync,
  };
}

function candidatesFromEnvMap(
  envMap: Record<string, string>,
  origin: string,
  label: string,
  idPrefix: string,
  sync: boolean,
): ResolvedModelCandidate[] {
  const out: ResolvedModelCandidate[] = [];
  const anthropicKey = cleanStr(envMap.ANTHROPIC_API_KEY) || cleanStr(envMap.ANTHROPIC_AUTH_TOKEN);
  const anthropicBase = cleanStr(envMap.ANTHROPIC_BASE_URL);
  if (anthropicKey) {
    out.push(makeCandidate({
      id: `${idPrefix}:anthropic`,
      label,
      origin,
      protocol: 'anthropic',
      baseUrl: anthropicBase || 'https://api.anthropic.com',
      apiKey: anthropicKey,
      model: cleanStr(envMap.AGENTIA_MODEL || envMap.ANTHROPIC_MODEL, 100) || defaultModelForBaseUrl(anthropicBase || 'https://api.anthropic.com'),
      sync,
      note: !anthropicBase ? '未单独设 ANTHROPIC_BASE_URL，使用 Anthropic 官方地址' : undefined,
    }));
  }
  const kimiKey = cleanStr(envMap.KIMI_API_KEY);
  const kimiBase = cleanStr(envMap.KIMI_BASE_URL || envMap.KIMI_CODE_BASE_URL);
  if (kimiKey && (kimiBase || !anthropicKey)) {
    out.push(makeCandidate({
      id: `${idPrefix}:kimi`,
      label: `${label}（Kimi）`,
      origin,
      protocol: 'anthropic',
      baseUrl: kimiBase || 'https://api.moonshot.cn/anthropic',
      apiKey: kimiKey,
      model: cleanStr(envMap.AGENTIA_MODEL, 100) || 'kimi-k2.5',
      sync,
    }));
  }
  return out;
}

function defaultLaunchctlGetenv(name: string): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    const out = execFileSync('launchctl', ['getenv', name], {
      encoding: 'utf8',
      timeout: 800,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out && out.length <= 512 ? out : undefined;
  } catch {
    return undefined;
  }
}

interface SyncCollectResult {
  candidates: ResolvedModelCandidate[];
  shellEnv: Record<string, string>;
}

function collectSyncCandidates(opts: DiscoveryOptions, home: string, env: NodeJS.ProcessEnv): SyncCollectResult {
  const all: ResolvedModelCandidate[] = [];

  // 1. 当前进程环境变量
  all.push(...candidatesFromEnvMap({
    ANTHROPIC_BASE_URL: cleanStr(env.ANTHROPIC_BASE_URL),
    ANTHROPIC_API_KEY: cleanStr(env.ANTHROPIC_API_KEY),
    ANTHROPIC_AUTH_TOKEN: cleanStr(env.ANTHROPIC_AUTH_TOKEN),
    AGENTIA_MODEL: cleanStr(env.AGENTIA_MODEL, 100),
    KIMI_BASE_URL: cleanStr(env.KIMI_BASE_URL),
    KIMI_CODE_BASE_URL: cleanStr(env.KIMI_CODE_BASE_URL),
    KIMI_API_KEY: cleanStr(env.KIMI_API_KEY),
  }, '进程环境变量', '环境变量', 'env', true).map((c) => ({
    ...c,
    label: c.id.endsWith(':anthropic') ? '环境变量（ANTHROPIC_*）' : '环境变量（KIMI_*）',
  })));

  // 2. Claude Code 用户级 settings.json / settings.local.json
  const settingsBase = readJsonFile(join(home, '.claude', 'settings.json'));
  const settingsLocal = readJsonFile(join(home, '.claude', 'settings.local.json'));
  if (settingsBase || settingsLocal) {
    const envOf = (s: Record<string, unknown> | null): Record<string, unknown> =>
      (s && s.env && typeof s.env === 'object' && !Array.isArray(s.env) ? s.env : {}) as Record<string, unknown>;
    const e1 = envOf(settingsBase);
    const e2 = envOf(settingsLocal);
    const mergedEnv: Record<string, unknown> = { ...e1, ...e2 };
    const claudeEnv: Record<string, string> = {};
    for (const k of SHELL_KEYS) {
      const v = cleanStr(mergedEnv[k], 512);
      if (v) claudeEnv[k] = v;
    }
    const topModel = cleanStr(mergedEnv.model || settingsLocal?.model || settingsBase?.model, 100);
    if (topModel && !claudeEnv.ANTHROPIC_MODEL) claudeEnv.ANTHROPIC_MODEL = topModel;
    if (claudeEnv.ANTHROPIC_BASE_URL || claudeEnv.ANTHROPIC_API_KEY || claudeEnv.ANTHROPIC_AUTH_TOKEN) {
      const files = settingsLocal ? '~/.claude/settings.local.json / settings.json' : '~/.claude/settings.json';
      all.push(...candidatesFromEnvMap(claudeEnv, files, 'Claude Code 本地配置', 'claude-settings', true));
    }
  }

  // 3. Shell rc 文件（按常见加载顺序静态合并）
  const shellEnv: Record<string, string> = {};
  const rcSources: Record<string, string> = {};
  const rcFiles = ['.zshenv', '.zprofile', '.zshrc', '.bash_profile', '.bashrc', '.profile'];
  for (const name of rcFiles) {
    const p = join(home, name);
    try {
      if (!existsSync(p)) continue;
      const parsed = parseShellRcExports(readFileSync(p, 'utf8'));
      for (const [k, v] of Object.entries(parsed)) {
        shellEnv[k] = v;
        rcSources[k] = name;
      }
    } catch { /* 读不了就跳过 */ }
  }
  if (Object.keys(shellEnv).length > 0) {
    const fromFile = rcSources.ANTHROPIC_BASE_URL || rcSources.ANTHROPIC_API_KEY || rcSources.ANTHROPIC_AUTH_TOKEN || rcSources.KIMI_API_KEY || '.zshrc';
    const shortOrigin = `~/${fromFile}`;
    const list = candidatesFromEnvMap(shellEnv, shortOrigin, 'Shell 环境配置', 'shell-rc', true);
    for (const c of list) {
      c.origin = `${shortOrigin}（App 启动默认不会加载）`;
    }
    all.push(...list);
  }

  // 4. launchctl setenv 设置的图形会话环境变量
  const lcGet = opts.launchctlGetenv === undefined
    ? (process.env.SUPERDESK_DISABLE_MODEL_DISCOVERY === '1' ? null : defaultLaunchctlGetenv)
    : opts.launchctlGetenv;
  if (lcGet) {
    const lcEnv: Record<string, string> = {};
    for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'KIMI_BASE_URL', 'KIMI_API_KEY']) {
      try {
        const v = lcGet(key);
        if (v) lcEnv[key] = v;
      } catch { /* 忽略单项失败 */ }
    }
    if (lcEnv.ANTHROPIC_API_KEY || lcEnv.ANTHROPIC_AUTH_TOKEN || lcEnv.KIMI_API_KEY) {
      all.push(...candidatesFromEnvMap(lcEnv, 'launchctl 图形会话环境', 'launchctl 环境变量', 'launchctl', true));
    }
  }

  // 5. Codex CLI 配置（多为 OpenAI 协议，展示发现结果并标明协议）
  const codexTomlPath = join(home, '.codex', 'config.toml');
  const codexToml = existsSync(codexTomlPath) ? (() => {
    try { return readFileSync(codexTomlPath, 'utf8'); } catch { return ''; }
  })() : '';
  if (codexToml) {
    const parsed = parseCodexToml(codexToml);
    const providerId = cleanStr(parsed.root.model_provider, 100);
    const prov = providerId ? parsed.providers[providerId] : undefined;
    const baseUrl = cleanStr(prov?.base_url || (providerId ? '' : ''), 300);
    const envKeyName = cleanStr(prov?.env_key, 80);
    const authJson = readJsonFile(join(home, '.codex', 'auth.json'));
    const authKey = cleanStr(authJson?.OPENAI_API_KEY, 512);
    const key = (envKeyName && (env[envKeyName]?.trim() || shellEnv[envKeyName]?.trim())) || authKey || '';
    if (baseUrl) {
      const isAnthropic = /anthropic|\/claude/i.test(baseUrl);
      all.push(makeCandidate({
        id: `codex:${providerId || 'default'}`,
        label: `Codex CLI 配置（${providerId || '默认'}）`,
        origin: '~/.codex/config.toml',
        protocol: isAnthropic ? 'anthropic' : 'openai',
        baseUrl,
        apiKey: key,
        model: cleanStr(parsed.root.model, 100) || defaultModelForBaseUrl(baseUrl),
        sync: true,
        noKeyRequired: !isAnthropic && !key,
        usableForRouter: isAnthropic ? Boolean(key) : Boolean(baseUrl),
        note: isAnthropic ? undefined : 'OpenAI 兼容协议接口，可直接一键应用为主模型',
      }));
    }
  }

  return { candidates: all, shellEnv };
}

async function probeLocalServers(opts: DiscoveryOptions, home: string): Promise<ResolvedModelCandidate[]> {
  const f = opts.fetchImpl ?? fetch;
  const results: ResolvedModelCandidate[] = [];
  const probeJson = async (url: string): Promise<{ status: number; json: any } | null> => {
    try {
      const res = await f(url, { signal: AbortSignal.timeout(700), headers: { accept: 'application/json' } });
      const text = (await res.text()).slice(0, 128 * 1024);
      let parsed: any = null;
      try { parsed = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: res.status, json: parsed };
    } catch {
      return null;
    }
  };

  // Ollama (Anthropic Messages 兼容于新版 Ollama；保存前仍会真实 /v1/messages 测试)
  const ollama = await probeJson('http://127.0.0.1:11434/api/tags');
  if (ollama && ollama.status === 200 && ollama.json && Array.isArray(ollama.json.models)) {
    const models = ollama.json.models.map((m: any) => cleanStr(m?.name, 100)).filter(Boolean).slice(0, 30) as string[];
    results.push(makeCandidate({
      id: 'local:ollama',
      label: '本机 Ollama 服务',
      origin: 'http://127.0.0.1:11434（本机运行中）',
      protocol: 'anthropic',
      baseUrl: 'http://127.0.0.1:11434',
      apiKey: 'ollama-local',
      model: models[0] || 'llama3.2',
      sync: false,
      models,
      noKeyRequired: true,
      note: models.length ? `发现 ${models.length} 个本地模型` : 'Ollama 正在运行（尚未拉取模型）',
    }));
  }

  // LM Studio (OpenAI 兼容)
  const lm = await probeJson('http://127.0.0.1:1234/v1/models');
  if (lm && lm.status === 200 && lm.json && Array.isArray(lm.json.data)) {
    const models = lm.json.data.map((m: any) => cleanStr(m?.id, 100)).filter(Boolean).slice(0, 30) as string[];
    results.push(makeCandidate({
      id: 'local:lmstudio',
      label: '本机 LM Studio 服务',
      origin: 'http://127.0.0.1:1234（本机运行中）',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:1234',
      apiKey: '',
      model: models[0] || '',
      sync: false,
      models,
      noKeyRequired: true,
      usableForRouter: true,
      note: 'OpenAI 兼容接口（本机免密钥），支持一键应用为主模型',
    }));
  }

  // claude-code-router（默认 3456，本身就是 Anthropic /v1/messages 入口）
  const ccrCfg = readJsonFile(join(home, '.claude-code-router', 'config.json'));
  const ccrProbe = await probeJson('http://127.0.0.1:3456/v1/models');
  if (ccrProbe || ccrCfg) {
    const ccrKey = cleanStr(ccrCfg?.APIKEY, 512) || 'ccr-local';
    const models = ccrProbe?.json && Array.isArray(ccrProbe.json.data)
      ? (ccrProbe.json.data.map((m: any) => cleanStr(m?.id, 100)).filter(Boolean) as string[])
      : [];
    results.push(makeCandidate({
      id: 'local:ccr',
      label: '本机 claude-code-router 网关',
      origin: 'http://127.0.0.1:3456（本机 Claude Code 路由）',
      protocol: 'anthropic',
      baseUrl: 'http://127.0.0.1:3456',
      apiKey: ccrKey,
      model: models[0] || 'kimi-k2.5',
      sync: false,
      models,
      usableForRouter: true,
      noKeyRequired: ccrKey === 'ccr-local',
      note: ccrProbe ? '端口正在监听' : '检测到 ~/.claude-code-router/config.json（服务当前未监听）',
    }));
  }

  return results;
}

let cachedScan: { at: number; candidates: ResolvedModelCandidate[] } | null = null;
const lastCandidateById = new Map<string, ResolvedModelCandidate>();
const CACHE_TTL_MS = 15_000;

/** 仅同步来源的发现（启动时调用，无网络探测、零延迟） */
export function collectSyncModelCandidates(opts: DiscoveryOptions = {}): ResolvedModelCandidate[] {
  const home = opts.homeDir ?? process.env.SUPERDESK_DISCOVERY_HOME?.trim() ?? homedir();
  const env = opts.env ?? process.env;
  const sync = collectSyncCandidates(opts, home, env).candidates;
  const deduped = dedupeCandidates(sync);
  for (const c of deduped) lastCandidateById.set(c.id, c);
  return deduped;
}

function dedupeCandidates(list: ResolvedModelCandidate[]): ResolvedModelCandidate[] {
  const seen = new Set<string>();
  const out: ResolvedModelCandidate[] = [];
  for (const c of list) {
    const k = `${c.baseUrl.toLowerCase()}|${c.apiKey}|${c.model}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

export async function discoverLocalModelCandidates(opts: DiscoveryOptions & { refresh?: boolean } = {}): Promise<ResolvedModelCandidate[]> {
  if (!opts.refresh && cachedScan && Date.now() - cachedScan.at < CACHE_TTL_MS) return cachedScan.candidates;
  const home = opts.homeDir ?? process.env.SUPERDESK_DISCOVERY_HOME?.trim() ?? homedir();
  const env = opts.env ?? process.env;
  const sync = collectSyncCandidates(opts, home, env).candidates;
  const local = opts.includeLocalServers === false || process.env.SUPERDESK_DISABLE_LOCAL_PROBE === '1'
    ? []
    : await probeLocalServers(opts, home);
  const deduped = dedupeCandidates([...sync, ...local]);
  for (const c of deduped) lastCandidateById.set(c.id, c);
  cachedScan = { at: Date.now(), candidates: deduped };
  return deduped;
}

/** 清除缓存（保存/清除主模型配置后调用，保证候选与当前来源状态新鲜） */
export function invalidateModelDiscoveryCache(): void {
  cachedScan = null;
}

export function toPublicCandidate(c: ResolvedModelCandidate): DiscoveredModelCandidate {
  const { apiKey: _apiKey, sync: _sync, ...pub } = c;
  return pub;
}

/** 按 id 取服务端内部的完整候选（含真实密钥）；优先从最近扫描缓存取，找不到时现场重扫 */
export async function resolveDiscoveredCandidate(id: string): Promise<ResolvedModelCandidate | null> {
  const cleanId = cleanStr(id, 120);
  if (!cleanId) return null;
  if (cachedScan && Date.now() - cachedScan.at < CACHE_TTL_MS) {
    const hit = cachedScan.candidates.find((c) => c.id === cleanId);
    if (hit) return hit;
  }
  const syncHit = lastCandidateById.get(cleanId);
  if (syncHit) return syncHit;
  const fresh = await discoverLocalModelCandidates({ refresh: true });
  return fresh.find((c) => c.id === cleanId) ?? null;
}

/** 查询 Anthropic / OpenAI 兼容网关的可用模型列表（兼容 /v1/models 与裸 /models） */
export async function fetchModelsFromEndpoint(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const base = cleanStr(baseUrl, 300).replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('模型接口地址需以 http:// 或 https:// 开头');
  const urls = base.endsWith('/v1') ? [`${base}/models`] : [`${base}/v1/models`, `${base}/models`];
  const headers: Record<string, string> = { accept: 'application/json' };
  if (apiKey) {
    headers['x-api-key'] = apiKey;
    headers.authorization = `Bearer ${apiKey}`;
  }
  let lastErr = '未返回模型列表';
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(8000) });
      const raw = (await res.text()).slice(0, 256 * 1024);
      if (!res.ok) {
        lastErr = `模型列表接口返回 HTTP ${res.status}`;
        continue;
      }
      const parsed = JSON.parse(raw) as { data?: Array<{ id?: unknown }>; models?: Array<{ id?: unknown; name?: unknown }> };
      const ids = Array.isArray(parsed.data)
        ? parsed.data.map((m) => cleanStr(m?.id, 100)).filter(Boolean)
        : Array.isArray(parsed.models)
          ? parsed.models.map((m) => cleanStr(m?.id ?? m?.name, 100)).filter(Boolean)
          : [];
      if (ids.length) return [...new Set(ids)].slice(0, 60);
      lastErr = '接口返回成功但模型列表为空';
    } catch (e) {
      lastErr = e instanceof Error ? `读取模型列表失败：${e.message}` : String(e);
    }
  }
  throw new Error(lastErr);
}
