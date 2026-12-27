/**
 * 任务视图适配层：宿主与 @migor/agentia `TaskRecord` 之间的唯一类型桥。
 *
 * agentia 的记录是通用持久化结构（spec / result / usageTotal 等为开放式 JSON 字段），
 * 而 SuperBot 的视图投影（stripTrace / withMeta / 任务空间判定 / 标题提取）与终态管线
 * 按动态字段读取它。把 `as unknown as Record<string, unknown>` 强转收敛在本文件，
 * 其余模块只调用这里导出的类型化入口，不再各自强转。
 */
import type { TaskRecord } from '@migor/agentia';

export type TaskRecordView = Record<string, unknown>;

/** 唯一强转点：把框架 TaskRecord（或任意结构化对象）投影为动态字段视图 */
export function taskViewOf(rec: object): TaskRecordView {
  return rec as unknown as TaskRecordView;
}

/** 可空版本的唯一强转点（runner.poll 等可能返回 undefined 的入口） */
export function maybeTaskViewOf(rec: object | undefined | null): TaskRecordView | undefined {
  return rec === undefined || rec === null ? undefined : taskViewOf(rec);
}

/** 批量投影：`(await runner.list())` 的强转统一走这里 */
export function taskViewsOf(recs: readonly object[]): TaskRecordView[] {
  return recs.map((rec) => taskViewOf(rec));
}

/**
 * 任务终态摘要（类型化）：终态管线、通知与反馈账本需要的稳定字段。
 * 缺省安全回退，不抛异常，便于在终态回调里使用。
 */
export interface TaskOutcome {
  taskId: string;
  status: string;
  chainId?: string;
  botId?: string;
  tokens: number;
  durationMs?: number;
  /** result.verification.status（无交付验收时为 undefined） */
  verificationStatus?: string;
  /** result.verification.issues 过滤字符串并用「；」拼接（截断 60 字由调用方决定）；非数组时为 undefined */
  verificationIssues?: string;
}

function asPlainRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function taskOutcomeOf(rec: TaskRecord | object): TaskOutcome {
  const view = taskViewOf(rec);
  const spec = asPlainRecord(view.spec);
  const options = asPlainRecord(spec?.options);
  const blackboard = asPlainRecord(options?.blackboard) ?? {};
  const routeDecision = asPlainRecord(blackboard.routeDecision) ?? {};
  const botId =
    (typeof blackboard.botId === 'string' && blackboard.botId) ||
    (typeof routeDecision.botId === 'string' && routeDecision.botId) ||
    undefined;
  const chainId = typeof blackboard.contextId === 'string' && blackboard.contextId ? blackboard.contextId : undefined;

  const usage = asPlainRecord(view.usageTotal) ?? {};
  const total = finiteNumber(usage.totalTokens);
  const tokens =
    total ??
    (finiteNumber(usage.inputTokens) ?? finiteNumber(usage.input) ?? 0) +
      (finiteNumber(usage.outputTokens) ?? finiteNumber(usage.output) ?? 0) +
      (finiteNumber(usage.cacheReadTokens) ?? finiteNumber(usage.cacheRead) ?? 0) +
      (finiteNumber(usage.cacheCreationTokens) ?? finiteNumber(usage.cacheWrite) ?? 0);

  const createdAt = finiteNumber(view.createdAt);
  const finishedAt = finiteNumber(view.finishedAt);
  const durationMs = finishedAt !== undefined && createdAt !== undefined ? finishedAt - createdAt : undefined;

  const result = asPlainRecord(view.result);
  const verification = asPlainRecord(result?.verification);

  return {
    taskId: typeof view.taskId === 'string' ? view.taskId : '',
    status: typeof view.status === 'string' ? view.status : 'unknown',
    ...(chainId ? { chainId } : {}),
    ...(botId ? { botId } : {}),
    tokens,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(typeof verification?.status === 'string' ? { verificationStatus: verification.status } : {}),
    ...(Array.isArray(verification?.issues)
      ? { verificationIssues: verification.issues.filter((x): x is string => typeof x === 'string').join('；') }
      : {}),
  };
}
