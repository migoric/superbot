/**
 * API 编程引擎密钥的本机存取（DeepSeek / Kimi）：
 * - 落盘文件默认与 tasks.jsonl 同目录的 coder-keys.json（SUPERDESK_CODER_KEYS 可覆盖；SUPERDESK_TASKS=':memory:' 时只存内存），
 *   写盘走 tmp + rename 原子替换并强制 chmod 0600（仅当前用户可读）；
 * - 对 HTTP 接口只暴露脱敏预览（•••• + 尾 4 位）与来源（saved=界面保存 / env=环境变量），绝不回传完整明文；
 * - 保存/清除后立即写入或恢复 process.env，配合 resetCoderCache() 让下一次执行与 /coders 立刻生效，无需重启服务。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TASKS_FILE } from '../paths.js';
import { collectSyncModelCandidates } from '../settings/local-model-discovery.js';

export type CredentialEngine = 'deepseek' | 'kimi';
export const CREDENTIAL_ENGINES: readonly CredentialEngine[] = ['deepseek', 'kimi'];

export function isCredentialEngine(v: unknown): v is CredentialEngine {
  return v === 'deepseek' || v === 'kimi';
}

interface CredentialEntry {
  apiKey: string;
  baseUrl?: string;
  model?: string;
}
type CredentialFile = Partial<Record<CredentialEngine, CredentialEntry>>;

export interface CoderCredentialStatus {
  configured: boolean;
  source: 'saved' | 'env' | null;
  /** 脱敏预览（••••尾4位），未配置为 null；永不包含完整明文 */
  preview: string | null;
  baseUrl: string | null;
  model: string;
}

export interface CoderCredentialsSummary {
  deepseek: CoderCredentialStatus;
  kimi: CoderCredentialStatus;
}

/** 本进程内由保存的密钥改过的环境变量原值（用于「清除」时精确还原，绝不误删用户原本的 shell 环境变量） */
const prevEnv = new Map<string, string | undefined>();

function keysFile(): string | null {
  const explicit = process.env.SUPERDESK_CODER_KEYS?.trim();
  if (explicit) return explicit;
  const tasksFile = TASKS_FILE;
  if (tasksFile === ':memory:') return null;
  return join(dirname(tasksFile), 'coder-keys.json');
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function maskKey(key: string): string {
  return key.length <= 4 ? '••••' : `••••${key.slice(-4)}`;
}

function readFileData(): CredentialFile {
  const file = keysFile();
  if (!file || !existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const out: CredentialFile = {};
    for (const id of CREDENTIAL_ENGINES) {
      const e = raw?.[id] as Record<string, unknown> | undefined;
      const apiKey = nonEmpty(e?.apiKey);
      if (!apiKey) continue;
      out[id] = {
        apiKey,
        ...(nonEmpty(e?.baseUrl) ? { baseUrl: nonEmpty(e?.baseUrl)! } : {}),
        ...(nonEmpty(e?.model) ? { model: nonEmpty(e?.model)! } : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeFileData(data: CredentialFile): void {
  const file = keysFile();
  if (!file) return;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* 文件系统不支持 chmod 时忽略 */ }
}

function setEnvOverride(name: string, value: string | undefined): void {
  if (!prevEnv.has(name)) prevEnv.set(name, process.env[name]);
  if (value !== undefined) process.env[name] = value;
  else delete process.env[name];
}

function clearEnvOverride(name: string): void {
  if (!prevEnv.has(name)) return;
  const prev = prevEnv.get(name);
  if (prev === undefined) delete process.env[name];
  else process.env[name] = prev;
  prevEnv.delete(name);
}

const ENV_NAMES: Record<CredentialEngine, { key: string[]; baseUrl: string; model: string }> = {
  deepseek: { key: ['DEEPSEEK_API_KEY'], baseUrl: 'DEEPSEEK_BASE_URL', model: 'DEEPSEEK_MODEL' },
  // kimi 优先写 SUPERDESK_KIMI_API_KEY（apiCoderSpec 里优先级最高），避免覆盖同名 KIMI_API_KEY 后难以精确还原
  kimi: { key: ['SUPERDESK_KIMI_API_KEY'], baseUrl: 'KIMI_CODE_BASE_URL', model: 'KIMI_CODE_MODEL' },
};

function applyEntryToEnv(engine: CredentialEngine, entry: CredentialEntry): void {
  const env = ENV_NAMES[engine];
  setEnvOverride(env.key[0]!, entry.apiKey);
  setEnvOverride(env.baseUrl, entry.baseUrl);
  setEnvOverride(env.model, entry.model);
}

function clearEntryFromEnv(engine: CredentialEngine): void {
  const env = ENV_NAMES[engine];
  clearEnvOverride(env.key[0]!);
  clearEnvOverride(env.baseUrl);
  clearEnvOverride(env.model);
}

/** 服务启动时加载已保存密钥（在 main.ts 首次 detectCoders 前调用）；Kimi 未配密钥时尝试本机配置自动发现 */
export function initCoderCredentials(): void {
  const data = readFileData();
  for (const id of CREDENTIAL_ENGINES) {
    const e = data[id];
    if (e?.apiKey) applyEntryToEnv(id, e);
  }
  if (!effectiveSaved('kimi') && !kimiEnvKey() && process.env.SUPERDESK_DISABLE_MODEL_DISCOVERY !== '1') {
    try {
      const kimiHit = collectSyncModelCandidates({ includeLocalServers: false }).find((c) =>
        Boolean(c.apiKey) && /kimi|moonshot/i.test(`${c.baseUrl} ${c.label}`),
      );
      if (kimiHit) {
        applyEntryToEnv('kimi', {
          apiKey: kimiHit.apiKey,
          baseUrl: kimiHit.baseUrl,
          model: kimiHit.model || 'kimi-k2.5',
        });
      }
    } catch { /* 自动发现失败不影响原有凭据逻辑 */ }
  }
}

function kimiEnvKey(): string | undefined {
  return nonEmpty(process.env.SUPERDESK_KIMI_API_KEY) ?? nonEmpty(process.env.KIMI_API_KEY) ?? nonEmpty(process.env.MOONSHOT_API_KEY);
}

/** 内存模式（keysFile() 为 null）下刚保存还没落盘的密钥，以进程内覆盖值为准回显 saved */
function effectiveSaved(engine: CredentialEngine): CredentialEntry | undefined {
  const data = readFileData();
  if (data[engine]) return data[engine];
  const keyEnv = ENV_NAMES[engine].key[0]!;
  if (!prevEnv.has(keyEnv)) return undefined;
  const k = nonEmpty(process.env[keyEnv]);
  return k ? { apiKey: k } : undefined;
}

export function getCoderCredentialsStatus(): CoderCredentialsSummary {
  const dsSaved = effectiveSaved('deepseek');
  const dsEnv = nonEmpty(process.env.DEEPSEEK_API_KEY);
  const dsKey = dsSaved?.apiKey ?? dsEnv;
  const kimiSaved = effectiveSaved('kimi');
  const kimiKey = kimiSaved?.apiKey ?? kimiEnvKey();

  return {
    deepseek: {
      configured: Boolean(dsKey),
      source: dsSaved?.apiKey ? 'saved' : dsEnv ? 'env' : null,
      preview: dsKey ? maskKey(dsKey) : null,
      baseUrl: dsSaved?.baseUrl ?? nonEmpty(process.env.DEEPSEEK_BASE_URL) ?? 'https://api.deepseek.com',
      model: dsSaved?.model ?? nonEmpty(process.env.DEEPSEEK_MODEL) ?? 'deepseek-chat',
    },
    kimi: {
      configured: Boolean(kimiKey),
      source: kimiSaved?.apiKey ? 'saved' : kimiEnvKey() ? 'env' : null,
      preview: kimiKey ? maskKey(kimiKey) : null,
      baseUrl: kimiSaved?.baseUrl ?? nonEmpty(process.env.KIMI_CODE_BASE_URL) ?? nonEmpty(process.env.KIMI_BASE_URL) ?? null,
      model: kimiSaved?.model ?? nonEmpty(process.env.KIMI_CODE_MODEL) ?? 'kimi-k2.5',
    },
  };
}

/** 保存（或只更新模型 / 接口地址）某引擎密钥；校验失败抛中文 Error（HTTP 层转 400） */
export function saveCoderCredential(body: Record<string, unknown>): CoderCredentialsSummary {
  const engine = body.engine;
  if (!isCredentialEngine(engine)) throw new Error('engine 必须是 deepseek 或 kimi');
  if (typeof body.apiKey !== 'undefined' && typeof body.apiKey !== 'string') throw new Error('apiKey 必须是字符串');
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (apiKey.length > 512) throw new Error('apiKey 过长（最多 512 字符）');

  const rawBaseUrl = body.baseUrl;
  if (typeof rawBaseUrl !== 'undefined' && typeof rawBaseUrl !== 'string') throw new Error('baseUrl 必须是字符串');
  const baseUrl = typeof rawBaseUrl === 'string' ? rawBaseUrl.trim() : '';
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) throw new Error('baseUrl 需以 http:// 或 https:// 开头');
  if (baseUrl.length > 300) throw new Error('baseUrl 过长');

  const rawModel = body.model;
  if (typeof rawModel !== 'undefined' && typeof rawModel !== 'string') throw new Error('model 必须是字符串');
  const model = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (model.length > 100) throw new Error('model 过长（最多 100 字符）');

  const data = readFileData();
  const prev = data[engine];
  const effectiveKey = apiKey || prev?.apiKey || '';
  if (!effectiveKey) throw new Error('请填写 API Key 后再保存');

  const entry: CredentialEntry = {
    apiKey: effectiveKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
  };
  data[engine] = entry;
  writeFileData(data);
  applyEntryToEnv(engine, entry);
  return getCoderCredentialsStatus();
}

/** 清除界面保存的密钥；环境变量原本提供的 Key 不受影响 */
export function clearCoderCredential(engine: unknown): CoderCredentialsSummary {
  if (!isCredentialEngine(engine)) throw new Error('engine 必须是 deepseek 或 kimi');
  const data = readFileData();
  delete data[engine];
  writeFileData(data);
  clearEntryFromEnv(engine);
  return getCoderCredentialsStatus();
}
