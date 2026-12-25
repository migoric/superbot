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
import { envPositiveInt } from './budget.js';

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
  researcherCalls: number;
  /** 本 run（主代理 + 所有子代理共享 runToken）已成功检索到的材料摘要账本，用于超预算/超轮次时回收兜底 */
  notes: Array<{ label: string; snippet: string }>;
}

function renderDigest(b: FetchBudgetState, maxItems = 14, perItemChars = 480): string {
  const items = b.notes.slice(-maxItems);
  return items.map((n, i) => `${i + 1}. [${n.label}] ${n.snippet}`).join('\n');
}

function textOfToolOut(out: unknown): string {
  if (typeof out === 'string') return out;
  if (out && typeof out === 'object' && typeof (out as { content?: unknown }).content === 'string') return (out as { content: string }).content;
  try { return JSON.stringify(out) ?? ''; } catch { return String(out); }
}

export interface LoopGuardTripInfo {
  tool: string;
  kind: 'repeat' | 'near_repeat' | 'domain_budget' | 'total_budget' | 'search_budget' | 'researcher_budget' | 'researcher_recovered';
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
    /** 单个任务内 web_search 关键词搜索次数上限（默认 30，主循环与子代理共享 runToken 账单） */
    maxWebSearches?: number;
    /** 单个任务内 researcher 子代理派生次数硬上限（默认 3，可用 SUPERDESK_MAX_RESEARCHER_CALLS 覆盖） */
    maxResearcherCalls?: number;
    /** 连续被拦截次数达到该值后给出强制收敛措辞（默认 3） */
    escalateAfterBlocks?: number;
    onTrip?: (info: LoopGuardTripInfo) => void;
  } = {},
): CapabilityMiddleware {
  const allowRepeats = opts.allowRepeats ?? 2;
  const ttlMs = opts.ttlMs ?? 15 * 60_000;
  const maxFetchesPerDomain = opts.maxFetchesPerDomain ?? 20;
  const maxTotalFetches = opts.maxTotalFetches ?? 60;
  const maxWebSearches = opts.maxWebSearches ?? envPositiveInt('SUPERDESK_MAX_WEB_SEARCHES', 30);
  const maxResearcherCalls = opts.maxResearcherCalls ?? envPositiveInt('SUPERDESK_MAX_RESEARCHER_CALLS', 2);
  const escalateAfterBlocks = opts.escalateAfterBlocks ?? 3;
  const now = opts.now ?? Date.now;
  const counts = new Map<string, { count: number; at: number }>();
  const normCounts = new Map<string, { count: number; at: number }>();
  const budgets = new Map<string, FetchBudgetState>();
  const blocks = new Map<string, number>();
  const reported = new Map<string, number>();

  return async (call, next) => {
    const tool = call.capability.name;
    if (tool === 'bash' && RunContext.current()?.get('quickNewsMode') === true) {
      return '【快讯模式无需执行 bash】当前日期时间已在用户消息提示块里给出，网页搜索请直接使用你菜单里的 web_search 工具，不要执行 shell 命令，直接开始并行 web_search 搜索。';
    }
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

    const getBudget = (): FetchBudgetState => {
      let b = budgets.get(runKey);
      if (!b || ts - b.at > ttlMs) {
        b = { at: ts, domains: new Map(), totalFetches: 0, webSearches: 0, researcherCalls: 0, notes: [] };
        budgets.set(runKey, b);
      }
      b.at = ts;
      return b;
    };
    const budgetStopResult = (msg: string): string => {
      const b = getBudget();
      const digest = renderDigest(b);
      return (
        `【检索预算已到上限，立即收口】${msg}\n` +
        `本任务已检索到的材料摘要如下（共 ${b.notes.length} 条，最新 ${Math.min(14, b.notes.length)} 条附后）：\n` +
        (digest || '（已获得的检索结果请直接引用上下文前文）') +
        '\n\n【强制要求】禁止再次调用 web_search / fetch_webpage / researcher，也不要换关键词绕过；请立即用正常文本基于以上材料写出最终报告（附来源链接、未核实项如实说明），不得把本条当作工具故障重试。'
      );
    };

    // 快讯硬通道标记：由 router-callable 识别「新闻快讯汇总」后写入 blackboard，工具层物理禁子代理、收紧搜索预算
    const quickNewsMode = RunContext.current()?.get('quickNewsMode') === true;
    if (quickNewsMode && tool === 'bash') {
      return '【快讯模式无需执行 bash】当前日期时间已在用户消息提示块里给出，网页搜索请直接使用你菜单里的 web_search 工具，不要执行 shell 命令，直接开始并行 web_search 搜索。';
    }
    const effectiveMaxResearcher = quickNewsMode ? 0 : maxResearcherCalls;
    const effectiveMaxSearches = quickNewsMode ? Math.min(maxWebSearches, 6) : maxWebSearches;
    const effectiveMaxFetches = quickNewsMode ? Math.min(maxTotalFetches, 4) : maxTotalFetches;

    // researcher 子代理派生硬上限：防「派子代理→子代理超轮失败→再派子代理」嵌套放大（主/子共享 runKey）
    if (tool === 'researcher') {
      const b = getBudget();
      if (b.researcherCalls + 1 > effectiveMaxResearcher) {
        if (quickNewsMode) {
          return (
            '【快讯模式禁止派 researcher 子代理】请由你主代理直接并行调用 web_search（中英文核心词各一次，共不超过 3 次），拿到摘要后立刻写 600 字以内的精炼新闻简报交付，不要来回倒手子代理。'
          );
        }
        reportTrip('researcher_budget', b.researcherCalls + 1);
        return (
          `【调研员派生预算已达上限（本任务最多 ${maxResearcherCalls} 次 researcher），不再派出新调研员】\n` +
          (b.notes.length > 0
            ? `以下是本任务至今已成功检索到的材料摘要（主代理与子代理共享账本），请直接据此成稿：\n${renderDigest(b, 16, 520)}`
            : '（此前尚未入库网页摘要材料，若上下文前文已有搜索/抓取结果请直接引用。）') +
          '\n\n【强制要求】现在直接输出面向用户的最终总结文本，不要再调用 researcher 或反复换词扩搜；材料没覆盖的细节如实注明「未进一步核实」即可。'
        );
      }
      b.researcherCalls += 1;
    }

    // 抓取类工具的「换参数换 URL 空转」预算
    if (tool === 'fetch_webpage' || tool === 'web_search') {
      const b = getBudget();
      if (tool === 'web_search') {
        if (b.webSearches + 1 > effectiveMaxSearches) {
          reportTrip('search_budget', b.webSearches + 1);
          blocks.set(runKey, (blocks.get(runKey) ?? 0) + 1);
          return budgetStopResult(`本任务 web_search 已调用 ${effectiveMaxSearches} 次（快讯/紧凑预算上限），继续换词重搜只会空耗额度。`);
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
        if (b.totalFetches + 1 > effectiveMaxFetches) {
          reportTrip('total_budget', b.totalFetches + 1);
          blocks.set(runKey, (blocks.get(runKey) ?? 0) + 1);
          return budgetStopResult(`本任务 fetch_webpage 总调用已达 ${effectiveMaxFetches} 次上限（主循环与子代理合计），继续批量抓网页只会空耗上下文与 token。`);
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
      if (tool === 'web_search' || tool === 'fetch_webpage') {
        const b = getBudget();
        const raw = textOfToolOut(out).trim();
        if (raw) {
          const input = (call.input ?? {}) as { query?: unknown; url?: unknown };
          const label = tool === 'web_search' ? `搜索:${String(input.query ?? '').slice(0, 40)}` : `网页:${String(input.url ?? '').slice(0, 60)}`;
          b.notes.push({ label, snippet: raw.slice(0, 620) });
          if (b.notes.length > 24) b.notes = b.notes.slice(-24);
        }
        // 搜索预算用到 2/3 起在结果尾部给出软收口预警，提前逼模型收敛而非撞墙
        if (tool === 'web_search' && b.webSearches >= Math.ceil(effectiveMaxSearches * 0.66) && typeof out === 'string') {
          return `${out}\n\n【检索预算提醒】本任务累计搜索已用 ${b.webSearches}/${effectiveMaxSearches} 次：请立即停止扩搜，基于已拿到的候选摘要直接写出最终简报并注明未核实项。`;
        }
      }
      return out;
    } catch (e) {
      // 子代理跑满 maxIterations 时，agentia 会丢弃子上下文里的全部中间材料只抛 max_iterations。
      // 这里拦截该失败，把共享账本（runToken 贯穿主/子循环）里它已搜到的材料正常交回主代理，杜绝「报错→再派 researcher」死循环。
      if (tool === 'researcher') {
        const msg = e instanceof Error ? e.message : String(e);
        const sigAborted = Boolean((call as { ctx?: { signal?: AbortSignal } }).ctx?.signal?.aborted);
        const isUserAbort = sigAborted || /run 已被取消|已取消/.test(msg);
        if (!isUserAbort && /max_iterations|达到循环上限/.test(msg)) {
          const b = getBudget();
          blocks.set(runKey, 0);
          reportTrip('researcher_recovered', b.researcherCalls);
          return (
            `【调研员子任务已用尽内部轮次未主动成稿，已停止本次子任务并自动回收检索材料，无需重派】\n` +
            `以下是本任务至今（含刚才那位调研员检索期间）已实时入库的真实材料摘要（共 ${b.notes.length} 条）：\n` +
            (renderDigest(b, 16, 520) || '（子任务未留下可用网页摘要，请基于你上下文前文已有材料作答）') +
            '\n\n【强制要求】请主代理立即直接基于以上材料写出最终总结交付用户（附来源链接、未核实处如实标注），禁止再次调用 researcher 重搜同一问题。'
          );
        }
      }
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
