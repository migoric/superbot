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
  'web_search',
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

interface FetchBudgetState {
  at: number;
  domains: Map<string, number>;
  totalFetches: number;
  webSearches: number;
}

export function createLoopGuardMiddleware(
  opts: {
    allowRepeats?: number;
    ttlMs?: number;
    now?: () => number;
    /** 单个任务内对同一域名 fetch_webpage 的最大次数（默认 20，防换 URL 参数反复刷同一站点） */
    maxFetchesPerDomain?: number;
    /** 单个任务内 fetch_webpage 总次数上限（默认 60，主循环与并行子代理共享 runToken 账单） */
    maxTotalFetches?: number;
    /** 单个任务内 web_search 关键词搜索次数上限（默认 30） */
    maxWebSearches?: number;
  } = {},
): CapabilityMiddleware {
  const allowRepeats = opts.allowRepeats ?? 2;
  const ttlMs = opts.ttlMs ?? 15 * 60_000;
  const maxFetchesPerDomain = opts.maxFetchesPerDomain ?? 20;
  const maxTotalFetches = opts.maxTotalFetches ?? 60;
  const maxWebSearches = opts.maxWebSearches ?? 30;
  const now = opts.now ?? Date.now;
  const counts = new Map<string, { count: number; at: number }>();
  const budgets = new Map<string, FetchBudgetState>();

  return async (call, next) => {
    const tool = call.capability.name;
    if (!GUARDED_TOOLS.has(tool)) return next();

    const ctx = RunContext.current();
    const tokenFromBb = ctx?.get('runToken');
    const runKey = typeof tokenFromBb === 'string' && tokenFromBb ? tokenFromBb : (ctx?.runId ?? 'default-run');
    const ts = now();
    if (counts.size > 4_000 || budgets.size > 2_000) {
      for (const [k, v] of counts) {
        if (ts - v.at > ttlMs) counts.delete(k);
      }
      for (const [k, v] of budgets) {
        if (ts - v.at > ttlMs) budgets.delete(k);
      }
      if (counts.size > 4_000) {
        const keys = [...counts.keys()].slice(0, 2_000);
        for (const k of keys) counts.delete(k);
      }
      if (budgets.size > 2_000) {
        const keys = [...budgets.keys()].slice(0, 1_000);
        for (const k of keys) budgets.delete(k);
      }
    }

    // 抓取类工具的「换参数换 URL 空转」预算：同 runToken 下主+子代理共享（runToken 经 blackboard 透传进子循环）
    if (tool === 'fetch_webpage' || tool === 'web_search') {
      let b = budgets.get(runKey);
      if (!b || ts - b.at > ttlMs) {
        b = { at: ts, domains: new Map(), totalFetches: 0, webSearches: 0 };
        budgets.set(runKey, b);
      }
      b.at = ts;
      if (tool === 'web_search') {
        if (b.webSearches + 1 > maxWebSearches) {
          throw new Error(
            `搜索预算拦截：本任务 web_search 已调用 ${maxWebSearches} 次，继续换词重搜只会空耗额度。` +
              '请立即停止继续搜索，基于已拿到的搜索结果与网页材料写出结论，未核实的信息如实说明缺口。',
          );
        }
        b.webSearches += 1;
      } else {
        const rawUrl = typeof (call.input as { url?: unknown } | null)?.url === 'string' ? String((call.input as { url: string }).url) : '';
        let host = '';
        try {
          host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
        } catch {
          host = '';
        }
        // 先判后扣：被任一预算拦下的请求不占用另一项预算额度（并发同批调用也按同步扣减顺序精确计数）
        if (host && (b.domains.get(host) ?? 0) + 1 > maxFetchesPerDomain) {
          throw new Error(
            `抓取预算拦截：本任务对站点 ${host} 的 fetch_webpage 调用已达 ${maxFetchesPerDomain} 次（换 URL 参数重复抓同一站点不会产生新信息）。` +
              '请停止抓取该站点，可改用 web_search 查其他来源，或直接基于已有材料写结论并注明该来源未完整核验。',
          );
        }
        if (b.totalFetches + 1 > maxTotalFetches) {
          throw new Error(
            `抓取预算拦截：本任务 fetch_webpage 总调用已达 ${maxTotalFetches} 次上限（主循环与并行子代理合计），继续批量抓网页只会空耗上下文与 token。` +
              '请立即停止所有网页抓取，汇总已有工具结果写出结论，未覆盖的来源如实说明。',
          );
        }
        b.totalFetches += 1;
        if (host) b.domains.set(host, (b.domains.get(host) ?? 0) + 1);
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
