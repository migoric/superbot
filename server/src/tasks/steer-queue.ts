/**
 * 在跑任务「排队接着说」（queue）持久化队列与串行续派器。
 *
 * 语义：
 * - 排队项挂在承接链 chainId（= contextId）上，而不是只挂在某一条物理 taskId 上：
 *   因为同一话题后续会有多轮续派任务，按 chain 排队才能保证「前一条链上任务全跑完后再自动派下一条交代」。
 * - 严格串行：同一 chainId 下只要还有任何非终态任务（queued / running / suspended），就绝不自动并发起新分支；
 *   一次 drain 对同一 chain 最多派出 1 条排队项，剩下的等下一轮（续派任务完成后）再继续。
 * - 重启可恢复：队列落盘 steer-queue.json（原子替换），进程重启后由 BackgroundJobs 每 5s 兜底扫描继续派发。
 * - 防并发双派与防丢单：在途认领由内存 claiming 集合同步互斥；提交前不预写 dispatched 状态（避免「已标 dispatched 但进程崩溃/提交失败」永久丢单），
 *   每次提交携带幂等键 steer-q:<item.id> —— 即便 submit 成功后、落盘前断电重启，重启重试也只会复用同一底层任务，绝不丢单也不双跑。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { siblingDataPath } from '../paths.js';
import type { CodeOptsInput } from './task-input.js';
import { contextIdOfRecord } from './context.js';
import { taskSpaceOfRecord } from './task-space.js';
import type { DispatchSubmitOptions } from './dispatch-service.js';
import type { CollabIdentity } from '../collab/collab-store.js';
import type { AsyncRunner, TaskRecord } from '@migor/agentia';
import { taskViewsOf } from './task-view.js';

export interface SteerQueueItem {
  id: string;
  chainId: string;
  originTaskId: string;
  spaceId: string;
  text: string;
  source: string;
  botId?: string;
  codeOpts?: CodeOptsInput;
  requester?: CollabIdentity;
  status: 'pending' | 'dispatched' | 'cancelled' | 'failed';
  attempts: number;
  createdAt: number;
  updatedAt: number;
  dispatchedTaskId?: string;
  dispatchedAt?: number;
  lastError?: string;
}

interface QueueFile { version: 1; items: SteerQueueItem[] }

function isActiveStatus(status: string): boolean {
  return status === 'queued' || status === 'running' || status === 'suspended';
}

function defaultFile(): string {
  return process.env.SUPERDESK_STEER_QUEUE_FILE?.trim() || siblingDataPath('SUPERDESK_STEER_QUEUE_FILE', 'steer-queue.json');
}

export class SteerQueueStore {
  private items: SteerQueueItem[] = [];
  private readonly claiming = new Set<string>();

  constructor(opts: { file?: string; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    const f = opts.file !== undefined ? (opts.file === ':memory:' ? undefined : opts.file) : defaultFile() === ':memory:' ? undefined : defaultFile();
    this.file = f;
    if (this.file && existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as QueueFile;
        if (Array.isArray(raw?.items)) this.items = raw.items.filter((x) => x && typeof x.id === 'string' && typeof x.text === 'string');
      } catch {
        // 损坏时保留原文件不覆盖，以空队列启动
      }
    }
  }

  private readonly now: () => number;
  private readonly file?: string;

  private persist(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    // 只保留最近 200 条历史（pending 全保留，绝不丢未执行的排队）
    const pending = this.items.filter((i) => i.status === 'pending');
    const history = this.items.filter((i) => i.status !== 'pending').slice(-200);
    this.items = [...pending, ...history].sort((a, b) => a.createdAt - b.createdAt);
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, items: this.items } satisfies QueueFile)}\n`, 'utf8');
    renameSync(tmp, this.file);
  }

  enqueue(input: {
    chainId: string;
    originTaskId: string;
    spaceId: string;
    text: string;
    source?: string;
    botId?: string;
    codeOpts?: CodeOptsInput;
    requester?: CollabIdentity;
  }): SteerQueueItem {
    const now = this.now();
    const item: SteerQueueItem = {
      id: `sq_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      chainId: input.chainId,
      originTaskId: input.originTaskId,
      spaceId: input.spaceId || 'default',
      text: input.text.trim().slice(0, 4_000),
      source: input.source ?? 'followup',
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.codeOpts ? { codeOpts: input.codeOpts } : {}),
      ...(input.requester ? { requester: input.requester } : {}),
      status: 'pending',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.items.push(item);
    this.persist();
    return { ...item };
  }

  cancel(id: string, spaceId?: string): boolean {
    const item = this.items.find((x) => x.id === id && (!spaceId || x.spaceId === spaceId));
    if (!item || item.status !== 'pending') return false;
    item.status = 'cancelled';
    item.updatedAt = this.now();
    this.persist();
    return true;
  }

  listForChain(chainId: string): SteerQueueItem[] {
    return this.items
      .filter((i) => i.chainId === chainId && i.status !== 'cancelled')
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((i) => ({ ...i }));
  }

  pendingForChain(chainId: string): SteerQueueItem[] {
    return this.listForChain(chainId).filter((i) => i.status === 'pending');
  }

  async drain(opts: {
    records: Array<Record<string, unknown>>;
    submit: (text: string, o: DispatchSubmitOptions) => Promise<TaskRecord & { coalesced: boolean }>;
    chainId?: string;
    spaceId?: string;
    onAudit?: (item: SteerQueueItem, ok: boolean, detail: string) => void;
  }): Promise<SteerQueueItem[]> {
    const activeChains = new Set<string>();
    for (const r of opts.records) {
      if (isActiveStatus(String(r.status ?? ''))) activeChains.add(contextIdOfRecord(r) ?? String(r.taskId ?? ''));
    }
    const pending = this.items
      .filter((i) => i.status === 'pending' && !this.claiming.has(i.id))
      .filter((i) => (!opts.chainId || i.chainId === opts.chainId) && (!opts.spaceId || i.spaceId === opts.spaceId))
      .sort((a, b) => a.createdAt - b.createdAt);

    const handledThisRound = new Set<string>();
    const dispatched: SteerQueueItem[] = [];
    for (const item of pending) {
      if (activeChains.has(item.chainId) || handledThisRound.has(item.chainId) || this.claiming.has(item.id)) continue;
      // 同步占坑：claiming 内存集合挡住本进程并发 drain；磁盘上保持 pending 直到 submit 真正成功
      this.claiming.add(item.id);
      handledThisRound.add(item.chainId);
      try {
        const rec = await opts.submit(item.text, {
          source: item.source || 'followup',
          contextId: item.chainId,
          spaceId: item.spaceId,
          idempotencyKey: `steer-q:${item.id}`,
          ...(item.botId ? { botId: item.botId } : {}),
          ...(item.codeOpts ? { codeOpts: item.codeOpts } : {}),
          ...(item.requester ? { requester: item.requester } : {}),
        });
        item.attempts += 1;
        item.status = 'dispatched';
        item.dispatchedTaskId = String(rec.taskId);
        item.dispatchedAt = this.now();
        item.updatedAt = this.now();
        delete item.lastError;
        this.persist();
        dispatched.push({ ...item });
        opts.onAudit?.(item, true, `排队交代已自动续派（新任务 ${rec.taskId}）：${item.text.slice(0, 40)}`);
      } catch (e) {
        item.lastError = e instanceof Error ? e.message.slice(0, 200) : String(e);
        // 额度超限（429）只是暂缓，不消耗失败重试次数，等下轮/调额后再派
        const st = (e as { status?: number; statusCode?: number } | null)?.status ?? (e as { statusCode?: number } | null)?.statusCode;
        if (st !== 429) item.attempts += 1;
        item.status = item.attempts >= 3 ? 'failed' : 'pending';
        item.updatedAt = this.now();
        this.persist();
        opts.onAudit?.(item, false, `排队交代续派失败：${item.lastError}`);
      } finally {
        this.claiming.delete(item.id);
      }
    }
    return dispatched;
  }
}

let singleton: SteerQueueStore | null = null;
export function steerQueue(): SteerQueueStore {
  if (!singleton) singleton = new SteerQueueStore();
  return singleton;
}

export function resetSteerQueueForTest(): SteerQueueStore {
  singleton = new SteerQueueStore({ file: process.env.SUPERDESK_STEER_QUEUE_FILE ?? ':memory:' });
  return singleton;
}

export async function drainSteerQueueWithRunner(opts: {
  runner: AsyncRunner;
  submit: (text: string, o: DispatchSubmitOptions) => Promise<TaskRecord & { coalesced: boolean }>;
  spaceId?: string;
  chainId?: string;
  onAudit?: (item: SteerQueueItem, ok: boolean, detail: string) => void;
}): Promise<SteerQueueItem[]> {
  const raw = taskViewsOf(await opts.runner.list());
  return steerQueue().drain({
    records: opts.spaceId ? filterSpaceRecords(raw, opts.spaceId) : raw,
    submit: opts.submit,
    ...(opts.spaceId ? { spaceId: opts.spaceId } : {}),
    ...(opts.chainId ? { chainId: opts.chainId } : {}),
    ...(opts.onAudit ? { onAudit: opts.onAudit } : {}),
  });
}

/** 供 HTTP 路由组装 drain 所需的 records 过滤（同空间隔离） */
export function filterSpaceRecords(records: Array<Record<string, unknown>>, spaceId: string): Array<Record<string, unknown>> {
  return records.filter((r) => taskSpaceOfRecord(r) === spaceId);
}
