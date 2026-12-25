/**
 * 原地打转拦截（运行期防重复同参调用）+ 收尾 struggleSignals 汇总。
 *
 * 只拦截「完全相同入参重复执行也不会产生新信息」的只读检索工具与子代理委派：
 * - 明确不拦 screen_snapshot（点完界面再读同一 app 是正常 GUI 循环）、不拦 bash（系统状态可变）；
 * - 同一 run 内允许执行 allowRepeats 次（默认 2 次，给一次手误/瞬时重试余地），第 3 次起返回工具错误让模型换路；
 * - 按 runToken / runId 隔离计数，带 TTL 与容量修剪，不跨任务泄漏。
 */
import { RunContext, type CapabilityMiddleware, type Trace } from '@migor/agentia';
import { struggleSignals, type StruggleSignals } from '@migor/agentia';

const GUARDED_TOOLS = new Set([
  'find_files',
  'search_text',
  'read_text_file',
  'list_directory',
  'fetch_webpage',
  'researcher',
]);

/** 规范化对象键顺序后序列化，避免 {a:1,b:2} 与 {b:2,a:1} 被误判为两次不同查询 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function loopGuardMessage(tool: string, attempt: number): string {
  return (
    `重复调用拦截：本轮第 ${attempt} 次发起参数完全相同的 ${tool} 查询，前几次结果已经在上下文里，重复执行不会产生新信息。` +
    '请直接引用已有结果继续分析；若结果不够，请更换关键词、扩大/缩小 path 范围或换用其他工具；若材料已够请立即交付结论。'
  );
}

export function createLoopGuardMiddleware(opts: { allowRepeats?: number; ttlMs?: number; now?: () => number } = {}): CapabilityMiddleware {
  const allowRepeats = opts.allowRepeats ?? 2;
  const ttlMs = opts.ttlMs ?? 15 * 60_000;
  const now = opts.now ?? Date.now;
  const counts = new Map<string, { count: number; at: number }>();

  return async (call, next) => {
    const tool = call.capability.name;
    if (!GUARDED_TOOLS.has(tool)) return next();

    const ctx = RunContext.current();
    const tokenFromBb = ctx?.get('runToken');
    const runKey = typeof tokenFromBb === 'string' && tokenFromBb ? tokenFromBb : (ctx?.runId ?? 'default-run');
    const ts = now();
    if (counts.size > 4_000) {
      for (const [k, v] of counts) {
        if (ts - v.at > ttlMs) counts.delete(k);
      }
      if (counts.size > 4_000) {
        const keys = [...counts.keys()].slice(0, 2_000);
        for (const k of keys) counts.delete(k);
      }
    }

    const key = `${runKey} ${tool} ${stableStringify(call.input ?? {})}`;
    const prev = counts.get(key);
    const nextCount = prev && ts - prev.at <= ttlMs ? prev.count + 1 : 1;
    counts.set(key, { count: nextCount, at: ts });

    if (nextCount > allowRepeats) {
      throw new Error(loopGuardMessage(tool, nextCount));
    }
    return next();
  };
}

export interface RunStruggleSummary extends StruggleSignals {
  /** 是否需要写入审计与验收备注的门槛 */
  notable: boolean;
}

export function summarizeRunStruggle(trace: unknown): RunStruggleSummary | undefined {
  const t = trace as Trace | undefined;
  if (!t || !Array.isArray(t.spans)) return undefined;
  try {
    const s = struggleSignals(t);
    return {
      ...s,
      notable: s.repeatedInputs >= 2 || s.rereadsAfterCompaction >= 1 || s.toolErrors >= 4,
    };
  } catch {
    return undefined;
  }
}
