/**
 * 外部 Webhook 定义：令牌只存 SHA-256 摘要，完整 token 仅创建/轮换响应返回一次。
 * 入站请求走独立令牌鉴权 + 每触发器限流，不复用管理面 API_KEY。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { siblingDataPath, TASKS_FILE } from '../paths.js';

interface WebhookEntry {
  id: string;
  name: string;
  task: string;
  botId: string | null;
  spaceId?: string;
  enabled: boolean;
  tokenHash: string;
  tokenPreview: string;
  createdAt: number;
  lastTriggeredAt: number | null;
  lastTaskId: string | null;
  triggerCount: number;
  targetTaskId?: string;
}

export interface WebhookDto {
  id: string;
  name: string;
  task: string;
  botId: string | null;
  spaceId: string;
  enabled: boolean;
  tokenPreview: string;
  createdAt: number;
  lastTriggeredAt: number | null;
  lastTaskId: string | null;
  triggerCount: number;
  path: string;
  targetTaskId?: string;
}

let memoryEntries: WebhookEntry[] = [];
const requestWindows = new Map<string, number[]>();
export const WEBHOOK_LIMIT_PER_MINUTE = 20;

function file(): string {
  return siblingDataPath('SUPERDESK_WEBHOOKS_FILE', 'webhooks.json');
}

function readAll(): WebhookEntry[] {
  if (TASKS_FILE === ':memory:') return memoryEntries;
  if (!existsSync(file())) return [];
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as { webhooks?: WebhookEntry[] };
    return Array.isArray(raw.webhooks) ? raw.webhooks : [];
  } catch {
    return [];
  }
}

function writeAll(list: WebhookEntry[]): void {
  memoryEntries = list;
  if (TASKS_FILE === ':memory:') return;
  const path = file();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ webhooks: list }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

const digest = (token: string): Buffer => createHash('sha256').update(token).digest();

function dto(entry: WebhookEntry): WebhookDto {
  return {
    id: entry.id,
    name: entry.name,
    task: entry.task,
    botId: entry.botId,
    spaceId: entry.spaceId || 'default',
    enabled: entry.enabled,
    tokenPreview: entry.tokenPreview,
    createdAt: entry.createdAt,
    lastTriggeredAt: entry.lastTriggeredAt,
    lastTaskId: entry.lastTaskId,
    triggerCount: entry.triggerCount,
    path: `/hooks/${entry.id}`,
    ...(entry.targetTaskId ? { targetTaskId: entry.targetTaskId } : {}),
  };
}

function newToken(): string {
  return `whk_${randomBytes(24).toString('base64url')}`;
}

function cleanString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function listWebhooks(): WebhookDto[] {
  return readAll().map(dto);
}

export function findWebhookDto(id: string): WebhookDto | undefined {
  const found = readAll().find((w) => w.id === id);
  return found ? dto(found) : undefined;
}

export function createWebhook(input: Record<string, unknown>): { webhook: WebhookDto; token: string } {
  const name = cleanString(input.name, 80);
  const targetTaskId = cleanString(input.targetTaskId, 160);
  const task = cleanString(input.task, 2000) || (targetTaskId ? `处理外部回调事件（投递到挂起任务 ${targetTaskId}）` : '');
  if (name.length < 2) throw new Error('请给 Webhook 起一个至少 2 个字的名字');
  if (task.length < 2) throw new Error('请填写收到事件后要执行的任务（或在「投递给挂起任务」模式确认任务 ID）');
  const botId = cleanString(input.botId, 80) || null;
  const spaceId = cleanString(input.spaceId, 80) || 'default';
  const token = newToken();
  const entry: WebhookEntry = {
    id: `wh_${randomBytes(6).toString('hex')}`,
    name,
    task,
    botId,
    spaceId,
    enabled: input.enabled !== false,
    tokenHash: digest(token).toString('hex'),
    tokenPreview: `••••${token.slice(-4)}`,
    createdAt: Date.now(),
    lastTriggeredAt: null,
    lastTaskId: null,
    triggerCount: 0,
    ...(targetTaskId ? { targetTaskId } : {}),
  };
  writeAll([entry, ...readAll()]);
  return { webhook: dto(entry), token };
}

export function updateWebhook(id: string, input: Record<string, unknown>): WebhookDto | null {
  const list = readAll();
  const index = list.findIndex((w) => w.id === id);
  if (index < 0) return null;
  const current = list[index]!;
  const next: WebhookEntry = {
    ...current,
    name: input.name === undefined ? current.name : cleanString(input.name, 80),
    task: input.task === undefined ? current.task : cleanString(input.task, 2000),
    botId: input.botId === undefined ? current.botId : cleanString(input.botId, 80) || null,
    spaceId: input.spaceId === undefined ? (current.spaceId || 'default') : cleanString(input.spaceId, 80) || 'default',
    enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
    ...(input.targetTaskId === undefined
      ? (current.targetTaskId ? { targetTaskId: current.targetTaskId } : {})
      : (cleanString(input.targetTaskId, 160) ? { targetTaskId: cleanString(input.targetTaskId, 160) } : {})),
  };
  if (next.name.length < 2) throw new Error('名字至少 2 个字');
  if (next.task.length < 2) throw new Error('任务说明不能为空');
  list[index] = next;
  writeAll(list);
  return dto(next);
}

export function removeWebhook(id: string): boolean {
  const list = readAll();
  const next = list.filter((w) => w.id !== id);
  if (next.length === list.length) return false;
  requestWindows.delete(id);
  writeAll(next);
  return true;
}

export function rotateWebhookToken(id: string): { webhook: WebhookDto; token: string } | null {
  const list = readAll();
  const entry = list.find((w) => w.id === id);
  if (!entry) return null;
  const token = newToken();
  entry.tokenHash = digest(token).toString('hex');
  entry.tokenPreview = `••••${token.slice(-4)}`;
  writeAll(list);
  return { webhook: dto(entry), token };
}

export function authenticateWebhook(id: string, token: string, now = Date.now()): { ok: true; webhook: WebhookDto } | { ok: false; status: number; error: string } {
  const entry = readAll().find((w) => w.id === id);
  if (!entry) return { ok: false, status: 404, error: 'Webhook 不存在' };
  const supplied = token.trim();
  if (!supplied) return { ok: false, status: 401, error: '缺少 x-webhook-token 或 Bearer token' };
  const expectedHash = Buffer.from(entry.tokenHash, 'hex');
  const actualHash = digest(supplied);
  if (expectedHash.length !== actualHash.length || !timingSafeEqual(expectedHash, actualHash)) {
    return { ok: false, status: 401, error: 'Webhook token 不正确' };
  }
  if (!entry.enabled) return { ok: false, status: 403, error: '该 Webhook 已暂停' };
  const recent = (requestWindows.get(id) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= WEBHOOK_LIMIT_PER_MINUTE) {
    requestWindows.set(id, recent);
    return { ok: false, status: 429, error: '触发过于频繁：每分钟最多 20 次' };
  }
  recent.push(now);
  requestWindows.set(id, recent);
  return { ok: true, webhook: dto(entry) };
}

export function recordWebhookTrigger(id: string, taskId: string): WebhookDto | null {
  const list = readAll();
  const entry = list.find((w) => w.id === id);
  if (!entry) return null;
  entry.lastTriggeredAt = Date.now();
  entry.lastTaskId = taskId;
  entry.triggerCount += 1;
  writeAll(list);
  return dto(entry);
}
