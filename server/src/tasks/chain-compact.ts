/**
 * 承接链（contextId）上下文用量统计与手动压缩：
 * - 统计：估算当前链续派会携带的历史上下文字符/token、上下文窗口预算占比、该链累计消耗 token；
 * - 手动压缩：把整条链的原始拼接历史压成一份精炼「链交接备忘」（优先 Utility Model / 主模型摘要，
 *   模型不可用时确定性抽取最近交付结论 + 来源 URL + 未决项降级），原子落盘 0600；
 * - 生效方式：同一 chain 后续「接着交代」时，DispatchService 检测到压缩备忘后优先注入它替代 24KB 原文拼接，
 *   真正降低后续轮次 prompt 体积，而不是只在界面上改个数字。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { utilityComplete } from '../settings/utility-model.js';
import { buildHandoffBlock, handoffDir, safeChainFileName } from './handoff.js';
import { buildContextText, contextIdOfRecord } from './context.js';
import { envPositiveInt } from '../runtime/budget.js';

export interface ChainContextStats {
  chainId: string;
  contextChars: number;
  estimatedContextTokens: number;
  contextBudgetTokens: number;
  contextUsageRatio: number;
  chainTotalTokens: number;
  taskCount: number;
  compacted: boolean;
  compactedAt?: number;
  compactedChars?: number;
  lastCompaction?: { beforeChars: number; afterChars: number; savedPct: number; method: 'model' | 'rule' };
}

function compactFilePaths(chainId: string, tasksFile?: string): { md: string; meta: string } | null {
  const name = safeChainFileName(chainId);
  if (!name) return null;
  const dir = handoffDir(tasksFile);
  return { md: join(dir, `compact-${name}`), meta: join(dir, `compact-${name}.json`) };
}

export function readChainCompactBlock(chainId: string, tasksFile?: string): string | undefined {
  const paths = compactFilePaths(chainId, tasksFile);
  if (!paths || !existsSync(paths.md)) return undefined;
  try {
    const body = readFileSync(paths.md, 'utf8').trim();
    if (!body) return undefined;
    return `【本链已压缩交接摘要：以下为历史多轮对话的压缩备忘（用户已手动压缩），请在此基础上继续，无需重复展开已压缩细节】\n${body}`;
  } catch {
    return undefined;
  }
}

function readCompactMeta(chainId: string, tasksFile?: string): { at?: number; coveredTaskIds?: string[]; beforeChars?: number; afterChars?: number; savedPct?: number; method?: 'model' | 'rule' } | null {
  const paths = compactFilePaths(chainId, tasksFile);
  if (!paths || !existsSync(paths.meta)) return null;
  try {
    return JSON.parse(readFileSync(paths.meta, 'utf8')) as { at?: number };
  } catch {
    return null;
  }
}

/**
 * 续派时真正注入的承接上下文：若存在压缩备忘，则注入「压缩备忘 + 压缩点之后新增/更新的轮次原文」，
 * 绝不因为用了旧快照而把压缩后新聊的内容丢掉；未压缩时返回 undefined，由调用方走常规 buildContextText。
 */
export function buildChainContextForDispatch(
  chainId: string,
  allRecords: Array<Record<string, unknown>>,
  tasksFile?: string,
): string | undefined {
  const paths = compactFilePaths(chainId, tasksFile);
  if (!paths || !existsSync(paths.md)) return undefined;
  let memo = '';
  try { memo = readFileSync(paths.md, 'utf8').trim(); } catch { return undefined; }
  if (!memo) return undefined;
  const meta = readCompactMeta(chainId, tasksFile);
  const since = meta?.at ?? 0;
  // 优先按快照已覆盖的 taskId 集合判定增量：模型摘要期间完成的任务不在 coveredTaskIds 中，必然被当成新增轮次附上，绝不丢失
  const newer = Array.isArray(meta?.coveredTaskIds)
    ? (() => {
        const covered = new Set(meta!.coveredTaskIds);
        return allRecords.filter((r) => (contextIdOfRecord(r) === chainId || r.taskId === chainId) && !covered.has(String(r.taskId ?? '')));
      })()
    : since > 0
      ? allRecords.filter((r) => (contextIdOfRecord(r) === chainId || r.taskId === chainId) && Number(r.updatedAt ?? r.createdAt ?? 0) > since)
      : [];
  const newerText = newer.length > 0 ? (buildContextText(newer, chainId) ?? '') : '';
  const head = `【本链已压缩交接摘要：压缩点之前的多轮历史已整理为以下备忘；其后新增轮次附在末尾】\n${memo}`;
  return newerText ? `${head}\n\n【压缩点之后新增的后续对话轮次（原文）】\n${newerText}` : head;
}

function usageTokensOf(rec: Record<string, unknown>): number {
  const u = (rec.usageTotal ?? {}) as Record<string, number>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  if (typeof u.totalTokens === 'number') return u.totalTokens;
  return num(u.inputTokens) + num(u.outputTokens) + num(u.cacheReadTokens) + num(u.cacheCreationTokens);
}

export function computeChainContextStats(
  allRecords: Array<Record<string, unknown>>,
  chainId: string,
  tasksFile?: string,
): ChainContextStats {
  const related = allRecords.filter((r) => contextIdOfRecord(r) === chainId || r.taskId === chainId);
  const rawContext = buildContextText(related, chainId) ?? '';
  const compactCtx = buildChainContextForDispatch(chainId, allRecords, tasksFile);
  const effectiveContextChars = (compactCtx ?? rawContext).length;
  const handoff = buildHandoffBlock(chainId, tasksFile) ?? '';
  // 与 DispatchService 实际拼装口径一致（handoffBlock + contextBlock），压缩后占比会立刻真实下降
  // 压缩备忘本身已纳入最新 HANDOFF 摘要，有压缩上下文时不再额外叠加 handoff 长度
  const contextChars = effectiveContextChars + (!compactCtx && handoff ? handoff.length + 2 : 0);
  const estimatedContextTokens = Math.round(contextChars / 2.2);
  const contextBudgetTokens = envPositiveInt('SUPERDESK_CONTEXT_BUDGET_TOKENS', 80_000);
  const chainTotalTokens = related.reduce((acc, r) => acc + usageTokensOf(r), 0);

  const paths = compactFilePaths(chainId, tasksFile);
  let compactedAt: number | undefined;
  let compactedChars: number | undefined;
  let lastCompaction: ChainContextStats['lastCompaction'];
  const m = readCompactMeta(chainId, tasksFile);
  if (m) {
    compactedAt = m.at;
    compactedChars = m.afterChars;
    if (m.at && typeof m.beforeChars === 'number' && typeof m.afterChars === 'number') {
      lastCompaction = { beforeChars: m.beforeChars, afterChars: m.afterChars, savedPct: m.savedPct ?? 0, method: m.method ?? 'rule' };
    }
  }

  return {
    chainId,
    contextChars,
    estimatedContextTokens,
    contextBudgetTokens,
    contextUsageRatio: Math.min(1, contextBudgetTokens > 0 ? estimatedContextTokens / contextBudgetTokens : 0),
    chainTotalTokens,
    taskCount: related.length,
    compacted: Boolean(compactedAt),
    ...(compactedAt ? { compactedAt } : {}),
    ...(compactedChars !== undefined ? { compactedChars } : {}),
    ...(lastCompaction ? { lastCompaction } : {}),
  };
}

export async function compactTaskChain(opts: {
  allRecords: Array<Record<string, unknown>>;
  chainId: string;
  tasksFile?: string;
  /** 测试注入的摘要函数（生产不传则走 utilityComplete allowMainFallback:true） */
  summarize?: (raw: string) => Promise<string | null>;
}): Promise<{ ok: true; beforeChars: number; afterChars: number; savedPct: number; method: 'model' | 'rule'; text: string; stats: ChainContextStats } | { error: string }> {
  const related = opts.allRecords.filter((r) => contextIdOfRecord(r) === opts.chainId || r.taskId === opts.chainId);
  // 空闲门控：链上还有在跑/排队/等审批任务时拒绝压缩，避免把进行中的半截任务固化进历史备忘
  const activeCount = related.filter((r) => r.status === 'queued' || r.status === 'running' || r.status === 'suspended').length;
  if (activeCount > 0) {
    return { error: `这条承接链上还有 ${activeCount} 条正在执行或等待审批的任务，请等它们结束后再压缩（防止压缩窗口内任务丢失或状态错乱）` };
  }
  // 在调用模型前固定快照水位：记录快照时刻与已纳入备忘的任务 ID
  const snapshotAt = Date.now();
  const coveredTaskIds = related.map((r) => String(r.taskId ?? '')).filter(Boolean);
  const rawContext = buildContextText(related, opts.chainId) ?? '';
  const handoffRaw = buildHandoffBlock(opts.chainId, opts.tasksFile) ?? '';
  const handoff = handoffRaw;
  const raw = [handoff ? `【最新交接状态】\n${handoff}` : '', rawContext].filter(Boolean).join('\n\n').trim();
  if (!raw) return { error: '这条承接链还没有足够的历史交付内容可压缩（先完成至少一轮任务）' };

  let text: string | null = null;
  let method: 'model' | 'rule' = 'model';
  if (opts.summarize) {
    text = await opts.summarize(raw);
  } else {
    text = await utilityComplete(
      [
        '把下面这份多轮任务承接链记录压缩成一份不超过 900 字的「后续执行交接备忘」。',
        '必须保留：1) 用户核心目标与口味偏好；2) 已确认的结论/数字/文件绝对路径/URL 来源；3) 用户明确否决过的方向（绝不再犯）；4) 尚未完成的待办。',
        '用紧凑要点写，不要客套话，不要编造原文没有的内容。只输出备忘正文：',
        raw.slice(0, 40_000),
      ].join('\n'),
      { system: '你是精准的上下文压缩器，只做忠实压缩，不引入新信息。', maxTokens: 1_200, timeoutMs: 30_000, allowMainFallback: true },
    );
  }

  if (!text || text.trim().length < 20) {
    method = 'rule';
    const urls = new Set<string>();
    for (const m of raw.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)) {
      if (urls.size < 10) urls.add(m[0].slice(0, 200));
    }
    const tail = raw.slice(-3_200);
    text = [
      '（确定性压缩备忘：模型摘要不可用，已保留最新交接与末尾关键记录、来源链接）',
      ...([...urls].length > 0 ? [`关键来源 URL：\n${[...urls].map((u) => `- ${u}`).join('\n')}`] : []),
      '最新记录摘录：',
      tail.replace(/\n{3,}/g, '\n\n'),
    ].join('\n\n');
  }

  const paths = compactFilePaths(opts.chainId, opts.tasksFile);
  if (paths) {
    mkdirSync(dirname(paths.md), { recursive: true, mode: 0o700 });
    const tmp = `${paths.md}.${process.pid}.tmp`;
    writeFileSync(tmp, text.trim() + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, paths.md);
    const beforeChars = raw.length;
    const afterChars = text.trim().length;
    const savedPct = Math.max(0, Math.round((1 - afterChars / Math.max(1, beforeChars)) * 100));
    const metaTmp = `${paths.meta}.${process.pid}.tmp`;
    writeFileSync(metaTmp, JSON.stringify({ at: snapshotAt, coveredTaskIds: coveredTaskIds.slice(-1000), beforeChars, afterChars, savedPct, method }), { encoding: 'utf8', mode: 0o600 });
    renameSync(metaTmp, paths.meta);
    const stats = computeChainContextStats(opts.allRecords, opts.chainId, opts.tasksFile);
    return { ok: true, beforeChars, afterChars, savedPct, method, text: text.trim(), stats };
  }

  return {
    ok: true,
    beforeChars: raw.length,
    afterChars: text.trim().length,
    savedPct: Math.max(0, Math.round((1 - text.trim().length / Math.max(1, raw.length)) * 100)),
    method,
    text: text.trim(),
    stats: computeChainContextStats(opts.allRecords, opts.chainId, opts.tasksFile),
  };
}
