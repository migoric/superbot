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

export interface LoopGuardTripInfo {
  tool: string;
  kind: 'repeat' | 'near_repeat' | 'domain_budget' | 'total_budget' | 'search_budget';
  attempt: number;
  runKey: string;
}

/** 近似查询归一化：忽略大小写、首尾空白、多余空格与常见标点，防换标点/加空格绕过同参拦截 */
export function normalizeQuerySignature(value: unknown): string {
  if (value === null || typeof value !== 'object') return typeof value === 'string' ? value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim() : stableStringify(value);
  const obj = value as Record<string, unknown>;
  const norm: Record<string, unknown> = {};
  for (const k of Object.keys(obj).sort()) {
    const v = obj[k];
    if (k === 'query' || k === 'question' || k === 'pattern' || k === 'task' || k === 'brief') {
      norm[k] = typeof v === 'string' ? v.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim() : v;
    } else if (k === 'path' || k === 'cwd' || k === 'url') {
      norm[k] = typeof v === 'string' ? v.trim().replace(/\/+$/, '').toLowerCase() : v;
    } else {
      norm[k] = v;
    }
  }
  return stableStringify(norm);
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
    /** 连续被拦截次数达到该值后给出强制收敛措辞（默认 3） */
    escalateAfterBlocks?: number;
    onTrip?: (info: LoopGuardTripInfo) => void;
  } = {},
): CapabilityMiddleware {
  const allowRepeats = opts.allowRepeats ?? 2;
  const ttlMs = opts.ttlMs ?? 15 * 60_000;
  const maxFetchesPerDomain = opts.maxFetchesPerDomain ?? 20;
  const maxTotalFetches = opts.maxTotalFetches ?? 60;
  const maxWebSearches = opts.maxWebSearches ?? 30;
  const escalateAfterBlocks = opts.escalateAfterBlocks ?? 3;
  const now = opts.now ?? Date.now;
  const counts = new Map<string, { count: number; at: number }>();
  const normCounts = new Map<string, { count: number; at: number }>();
  const budgets = new Map<string, FetchBudgetState>();
  const blocks = new Map<string, number>();
  const reported = new Map<string, number>();

  return async (call, next) => {
    const tool = call.capability.name;
    if (!GUARDED_TOOLS.has(tool)) return next();

    const ctx = RunContext.current();
    const tokenFromBb = ctx?.get('runToken');
    const runKey = typeof tokenFromBb === 'string' && tokenFromBb ? tokenFromBb : (ctx?.runId ?? 'default-run');
    const ts = now();
    if (counts.size > 4_000 || budgets.size > 2_000 || normCounts.size > 4_000) {
      for (const [k, v] of counts) if (ts - v.at > ttlMs) counts.delete(k);
      for (const [k, v] of normCounts) if (ts - v.at > ttlMs) normCounts.delete(k);
      for (const [k, v] of budgets) if (ts - v.at > ttlMs) budgets.delete(k);
      if (blocks.size > 4_000) {
        for (const k of [...blocks.keys()].slice(0, 2_000)) blocks.delete(k);
      }
      if (reported.size > 8_000) {
        for (const k of [...reported.keys()].slice(0, 4_000)) reported.delete(k);
      }
    }

    const reportTrip = (kind: LoopGuardTripInfo['kind'], attempt: number): void => {
      const rk = `${runKey}:${tool}:${kind}`;
      const prev = reported.get(rk) ?? 0;
      if (prev < 2) {
        reported.set(rk, prev + 1);
        try { opts.onTrip?.({ tool, kind, attempt, runKey }); } catch { /* 观测回调异常不影响护栏 */ }
      }
    };
    const escalateMsg = (): string => {
      const n = blocks.get(runKey) ?? 0;
      if (n < escalateAfterBlocks) return '';
      return `【防循环强制收敛：你已连续 ${n} 次被拦截】禁止再发起任何网页抓取、换皮重搜或重复检索；请立刻停止调用工具，直接基于手头材料写出最终结论，未核实处如实说明。`;
    };
    const block = (kind: LoopGuardTripInfo['kind'], msg: string, attempt: number): never => {
      blocks.set(runKey, (blocks.get(runKey) ?? 0) + 1);
      reportTrip(kind, attempt);
      throw new Error(`${msg}${escalateMsg()}`);
    };

    // 抓取类工具的「换参数换 URL 空转」预算
    if (tool === 'fetch_webpage' || tool === 'web_search') {
      let b = budgets.get(runKey);
      if (!b || ts - b.at > ttlMs) {
        b = { at: ts, domains: new Map(), totalFetches: 0, webSearches: 0 };
        budgets.set(runKey, b);
      }
      b.at = ts;
      if (tool === 'web_search') {
        if (b.webSearches + 1 > maxWebSearches) {
          block(
            'search_budget',
            `搜索预算拦截：本任务 web_search 已调用 ${maxWebSearches} 次，继续换词重搜只会空耗额度。` +
              '请立即停止继续搜索，基于已拿到的搜索结果与网页材料写出结论，未核实的信息如实说明缺口。',
            b.webSearches + 1,
          );
        }
        b.webSearches += 1;
      } else {
        const rawUrl = typeof (call.input as { url?: unknown } | null)?.url === 'string' ? String((call.input as { url: string }).url) : '';
        let host = '';
        try { host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, ''); } catch { host = ''; }
        if (host && (b.domains.get(host) ?? 0) + 1 > maxFetchesPerDomain) {
          block(
            'domain_budget',
            `抓取预算拦截：本任务对站点 ${host} 的 fetch_webpage 调用已达 ${maxFetchesPerDomain} 次（换 URL 参数重复抓同一站点不会产生新信息）。` +
              '请停止抓取该站点，可改用 web_search 查其他来源，或直接基于已有材料写结论并注明该来源未完整核验。',
            (b.domains.get(host) ?? 0) + 1,
          );
        }
        if (b.totalFetches + 1 > maxTotalFetches) {
          block(
            'total_budget',
            `抓取预算拦截：本任务 fetch_webpage 总调用已达 ${maxTotalFetches} 次上限（主循环与并行子代理合计），继续批量抓网页只会空耗上下文与 token。` +
              '请立即停止所有网页抓取，汇总已有工具结果写出结论，未覆盖的来源如实说明。',
            b.totalFetches + 1,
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
      block('repeat', loopGuardMessage(tool, nextCount), nextCount);
    }

    // 近似同参拦截：仅对带 query/question/pattern 的检索工具启用（URL 不同参数页不算近似）
    if (tool === 'web_search' || tool === 'find_files' || tool === 'search_text' || tool === 'researcher') {
      const nkey = `${runKey} ${tool} ${normalizeQuerySignature(call.input ?? {})}`;
      const np = normCounts.get(nkey);
      const nNext = np && ts - np.at <= ttlMs ? np.count + 1 : 1;
      normCounts.set(nkey, { count: nNext, at: ts });
      if (nNext > allowRepeats + 1) {
        block('near_repeat', loopGuardMessage(tool, nNext) + '（识别到仅调整空格/标点或词序的近似重复查询）', nNext);
      }
    }

    try {
      const out = await next();
      // 有真实新工具调用成功执行则重置连续拦截计数（打断了「连续空转」）
      blocks.set(runKey, 0);
      return out;
    } catch (e) {
      throw e;
    }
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
