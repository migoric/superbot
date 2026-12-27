/**
 * 记忆系统 —— 图 3/6「写入、召回与生命周期」的应用层实现。
 *
 * 框架给的 `MemoryStore` 是一块 CAS 的 KV（水合 → 回写），它是**存储**，不是**记忆系统**。
 * 图里的三件事框架刻意不做，都在这里：
 *   A 写入路径：对话/任务结果 → 提炼器 → 过滤器 → 写入决策 → 记忆库（带来源+时间戳+可撤销）
 *   B 召回路径：查询改写 → 混合检索 → 重排+时效衰减 → 预算裁剪注入
 *   C 分层与生命周期：working → episodic → semantic → profile，夜间整理合并/冲突/淘汰
 *
 * 提炼器在 demo 里是**确定性的规则抽取**（零 key）；生产换成 LLM 抽取时，接口不变，
 * 只要实现 `ExtractStrategy` 即可 —— 这正是「记忆是可审计的数据，不是模型权重」的好处。
 */
import type { MemoryEntry, MemoryKind, MemoryScope, MemoryTier, StrategyOptions } from './types.js';
import { readJsonFileSafe, writeJsonAtomic } from './safe-json.js';

/** 提炼策略：从一段对话/任务结果里抽出候选事实 */
export interface ExtractStrategy {
  extract(text: string, origin: MemoryEntry['origin'], source: string, at: number): MemoryEntry[];
  /** 可选异步 LLM 提炼（实现抛错或返回空时由调用方降级到同步规则提炼） */
  extractAsync?(text: string, origin: MemoryEntry['origin'], source: string, at: number): Promise<MemoryEntry[]>;
}

/** 过滤器：敏感信息默认不存，存之前先问 —— 这里用规则挡，生产可接 PII 服务 */
const SENSITIVE = [
  { re: /\b\d{17}[\dXx]\b/, name: '证件号' },
  { re: /\b\d{16,19}\b/, name: '卡号' },
  { re: /sk-[A-Za-z0-9_-]{12,}/, name: '密钥' },
];

export interface FilterResult {
  kept: MemoryEntry[];
  dropped: Array<{ entry: MemoryEntry; why: string }>;
  needConfirm: MemoryEntry[];
}

export function filterCandidates(candidates: MemoryEntry[], minConfidence = 0.5): FilterResult {
  const kept: MemoryEntry[] = [];
  const dropped: FilterResult['dropped'] = [];
  const needConfirm: MemoryEntry[] = [];
  for (const e of candidates) {
    const hit = SENSITIVE.find((s) => s.re.test(e.value) || s.re.test(e.key));
    if (hit) {
      dropped.push({ entry: e, why: `敏感信息默认不存：${hit.name}` });
      continue;
    }
    if (e.confidence < minConfidence) {
      dropped.push({ entry: e, why: `置信度 ${e.confidence} 低于阈值 ${minConfidence}` });
      continue;
    }
    if (e.confidence < 0.75) {
      needConfirm.push(e); // 敏感 / 与旧值冲突：先问人（demo 里只是标记）
      continue;
    }
    kept.push(e);
  }
  return { kept, dropped, needConfirm };
}

function shortHash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36);
}

export function normalizeMemoryValue(value: string): string {
  return value.toLowerCase().replace(/[\s，。！？、；：,.!?;:（）()【】\[\]「」"'’‘\-—]/g, '');
}

export function hasNegation(value: string): boolean {
  return /(不要|别|不能|无需|避免|不再|不要再用|别用|禁用|勿|换成|改用|停止|严禁|不许|切勿|拒绝)/.test(value);
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  if (s.length === 1) out.add(s);
  return out;
}

export function memoryValueSimilarity(a: string, b: string): number {
  const na = normalizeMemoryValue(a);
  const nb = normalizeMemoryValue(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ga = bigrams(na);
  const gb = bigrams(nb);
  if (ga.size === 0 || gb.size === 0) return 0;
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  return inter / (ga.size + gb.size - inter);
}

/**
 * 通用显式事实提炼器（零模型调用、确定可断言）：不写死任何个人领域词，
 * 抽「我的 X 是 Y」「我偏好 / 我习惯 / 我喜欢 …」「预算 …」以及会被敏感过滤器拦下的证件/密钥候选。
 * 更自由的偏好由 POST /memory（writeFact）直接显式写入。
 */
export class RuleExtractor implements ExtractStrategy {
  extract(text: string, origin: MemoryEntry['origin'], source: string, at: number): MemoryEntry[] {
    const out: MemoryEntry[] = [];
    const push = (key: string, value: string, tier: MemoryTier): void => {
      if (out.some((e) => e.key === key)) return;
      const kind: MemoryKind = key.startsWith('pref.') ? 'preference' : 'fact';
      out.push({ key, value: value.trim(), tier, origin, source, at, confidence: 0.92, kind });
    };
    for (const m of text.matchAll(/我的([^，。,.\n]{1,16}?)(?:是|为)([^，。,\n]{1,40})/g)) {
      const topic = m[1]!.trim();
      push(`fact.${shortHash(topic)}`, `${topic}是${m[2]!.trim()}`, 'semantic');
    }
    for (const m of text.matchAll(/(?:我偏好|我喜欢|我习惯)([^，。,\n]{2,30})/g)) {
      push(`pref.${shortHash(m[1]!.trim())}`, m[0].trim(), 'semantic');
    }
    // 明确的未来向规矩交代（「以后/今后 X 都/要/不要 Y」「下次要/别 Y」）：零 token 兜底也能识别，key 按主题稳定以便新规矩取代旧规矩
    for (const m of text.matchAll(/(?:以后|今后)([^，。,.\n]{0,10}?)(?:都|一律|要|不要)([^，。,\n]{1,32})/g)) {
      const topic = (m[1] || '通用').trim() || '通用';
      const value = m[0].trim().slice(0, 80);
      if (!out.some((e) => e.key === `guard.topic.${shortHash(topic)}`)) {
        out.push({ key: `guard.topic.${shortHash(topic)}`, value, tier: 'semantic', origin, source, at, confidence: 0.88, kind: 'guardrail' });
      }
    }
    for (const m of text.matchAll(/下次(?:要|不要)([^，。,\n]{2,28})/g)) {
      const value = m[0].trim().slice(0, 80);
      out.push({ key: `guard.next.${shortHash(value.slice(2, 14))}`, value, tier: 'semantic', origin, source, at, confidence: 0.86, kind: 'guardrail' });
    }
    const budget = text.match(/预算(?:改成|改为|调到|不超过|是|为)?\s*([\d.]+\s*(?:万|千|元|块|k|w)?)/i);
    if (budget) push('pref.budget', budget[0], 'semantic');
    // 故意产出会被 filterCandidates 拦下的敏感候选：验证「提炼不等于入库」
    const idm = text.match(/身份证\s*\d{17}[\dXx]/);
    if (idm) push('identity.document', idm[0], 'episodic');
    const skm = text.match(/sk-[A-Za-z0-9_-]{12,}/);
    if (skm) push('credential.key', skm[0], 'episodic');
    return out;
  }
}

const QUERY_STOPWORDS =
  /帮我|请帮|告诉我|告诉我一下|一下|这个|那个|什么|怎么|为什么|能不能|可以不可以|有没有|我们|你们|还是|或者|以及|如果|现在|今天|明天|昨天|我想|我要|给我|看看|查一下|请问|相关|有关|关于|的|了|吗|呢|吧|和|跟|与|把|被|在|是|有|去|来|到|用|按|从/g;

/** 通用查询改写：提取英文标识符 + 切掉停用词后的中文片段及其二字词（不做领域硬编码） */
export function extractQueryTokens(query: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (t: string): void => {
    const clean = t.trim();
    if (clean.length < 2 || clean.length > 24) return;
    const lower = clean.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      tokens.push(lower);
    }
  };
  for (const m of query.matchAll(/[a-zA-Z0-9_][a-zA-Z0-9_.-]{1,}/g)) add(m[0]);
  const segments = query.replace(QUERY_STOPWORDS, ' ').split(/[^\u4e00-\u9fa5]+/);
  for (const seg of segments) {
    const s = seg.trim();
    if (s.length < 2) continue;
    add(s);
    for (let i = 0; i < s.length - 1; i++) add(s.slice(i, i + 2));
  }
  return tokens;
}

export interface WritePathResult {
  written: MemoryEntry[];
  dropped: FilterResult['dropped'];
  needConfirm: MemoryEntry[];
  /** 被更新的旧值（保留历史，不抹掉） */
  superseded: MemoryEntry[];
}

export interface RecallResult {
  /** 注入上下文的条目（已按预算裁剪） */
  injected: MemoryEntry[];
  /** 每条注入的来源标注，供用户点开查看/纠正/删除 */
  citations: Array<{ key: string; source: string; origin: string }>;
  /** 查询改写后的检索词（可观测：改写成什么样） */
  rewritten: string[];
  /** 检索后、裁剪前的候选及得分（可观测：为什么选这几条） */
  ranked: Array<{ entry: MemoryEntry; score: number }>;
}

export interface MemoryWriteOptions {
  needConfirm?: boolean;
  kind?: MemoryKind;
  scope?: MemoryScope;
  /** 显式指定该批写入项直接挂起待确认（即使 confidence 高） */
  forceConfirm?: boolean;
  isClaim?: boolean;
  /** 自动学习时设为 true：needConfirm 条目也持久化存档（带 needConfirm 标记，不召回），等待 confirm 闭环 */
  persistPending?: boolean;
  /** 自动学习时设为 true：isClaim=true 的主观主张强制先进入 needConfirm（防持久谄媚） */
  gateClaims?: boolean;
}

export interface MemoryRecallScope {
  spaceId?: string;
  projectId?: string;
  botId?: string;
  allowBotIds?: string[];
}

export interface MemoryListOptions {
  q?: string;
  kind?: MemoryKind;
  scopeKind?: MemoryScope['kind'];
  includeRevoked?: boolean;
  onlyPending?: boolean;
  limit?: number;
}

export function inferMemoryKind(key: string): MemoryKind {
  if (key.startsWith('rule:') || key.startsWith('guard.')) return 'guardrail';
  if (key.startsWith('pref.')) return 'preference';
  return 'fact';
}

function normalizedScope(scope?: MemoryScope): { kind: NonNullable<MemoryScope>['kind']; id: string } {
  return { kind: scope?.kind ?? 'global', id: scope?.id?.trim() ?? '' };
}

function sameScope(a?: MemoryScope, b?: MemoryScope): boolean {
  const na = normalizedScope(a);
  const nb = normalizedScope(b);
  return na.kind === nb.kind && na.id === nb.id;
}

/** 作用域匹配：非 global 作用域在调用方未提供匹配 scope 时 fail-closed（绝不跨项目/跨专员泄漏） */
export function memoryScopeMatches(entryScope: MemoryScope | undefined, ctx?: MemoryRecallScope): boolean {
  const ns = normalizedScope(entryScope);
  if (ns.kind === 'global') return true;
  if (!ns.id || !ctx) return false;
  if (ns.kind === 'bot') return ctx.botId === ns.id || (ctx.allowBotIds?.includes(ns.id) ?? false);
  if (ns.kind === 'workspace') return ctx.spaceId === ns.id;
  if (ns.kind === 'project') return ctx.projectId === ns.id;
  return false;
}

/** 防谄媚注入格式：主观主张/观点类记忆带显式「非客观定论」标注，避免模型盲从旧记录 */
export function formatMemoryInjectionLine(e: MemoryEntry): string {
  if (e.isClaim) {
    return `- [用户此前记录的观点/主张，非客观定论；若与当前已核实证据冲突，以当前证据为准并礼貌提示用户] ${e.value}`;
  }
  if (e.kind === 'guardrail' || e.key.startsWith('guard.')) {
    return `- [历史避坑经验，当前环境不适用时可忽略] ${e.value}`;
  }
  return `- ${e.value}`;
}

export class MemorySystem {
  private readonly entries: MemoryEntry[] = [];
  private readonly now: () => number;
  private readonly extractor: ExtractStrategy;
  private readonly file?: string;
  private seq = 0;

  constructor(opts: StrategyOptions & { extractor?: ExtractStrategy; file?: string } = {}) {
    this.now = opts.now ?? Date.now;
    this.extractor = opts.extractor ?? new RuleExtractor();
    this.file = opts.file && opts.file !== ':memory:' ? opts.file : undefined;
    if (this.file) {
      const res = readJsonFileSafe(this.file);
      if (res.ok) {
        const raw = res.raw;
        const list = Array.isArray(raw) ? raw : (raw as { entries?: unknown })?.entries;
        if (Array.isArray(list)) {
          for (const item of list) {
            if (item && typeof item === 'object' && typeof (item as MemoryEntry).key === 'string' && typeof (item as MemoryEntry).value === 'string') {
              this.entries.push(item as MemoryEntry);
            }
          }
        }
      }
    }
  }

  private persist(): void {
    if (!this.file) return;
    writeJsonAtomic(this.file, { entries: this.entries });
  }

  private nextId(key: string, at: number): string {
    this.seq += 1;
    return `m_${shortHash(`${key}:${at}:${this.seq}`)}_${this.seq.toString(36)}`;
  }

  private commitCandidates(candidates: MemoryEntry[], opts: MemoryWriteOptions): WritePathResult {
    const filtered = filterCandidates(candidates);
    const written: MemoryEntry[] = [];
    const superseded: MemoryEntry[] = [];
    const droppedSet = new Set(filtered.dropped.map((d) => d.entry));
    const toPending = new Set<MemoryEntry>(filtered.needConfirm);
    for (const e of candidates) {
      if (droppedSet.has(e)) continue;
      if (opts.forceConfirm || (opts.gateClaims && e.isClaim)) toPending.add(e);
    }
    const pendingItems = candidates.filter((e) => toPending.has(e));
    const pendingOut: MemoryEntry[] = [];

    // 1) 待确认条目：persistPending=true 时持久化存档（needConfirm=true，召回排除）；否则只在返回值里报告不落库
    if (opts.persistPending) {
      for (const p of pendingItems) {
        const entry: MemoryEntry = {
          ...p,
          id: this.nextId(p.key, p.at),
          kind: p.kind ?? opts.kind ?? inferMemoryKind(p.key),
          scope: p.scope ?? opts.scope,
          needConfirm: true,
          ...(p.isClaim !== undefined ? { isClaim: p.isClaim } : {}),
        };
        const dup = this.entries.find((x) => !x.revoked && x.needConfirm && x.key === entry.key && x.value === entry.value && sameScope(x.scope, entry.scope));
        if (!dup) {
          this.entries.push(entry);
          pendingOut.push({ ...entry });
        } else {
          pendingOut.push({ ...dup });
        }
      }
    } else {
      for (const p of pendingItems) pendingOut.push({ ...p });
    }

    // 2) 正式条目：同 key 且同 scope 才 supersede，绝不跨项目覆盖，也绝不全文重写
    for (const e of filtered.kept) {
      if (toPending.has(e)) continue;
      const entry: MemoryEntry = {
        ...e,
        id: this.nextId(e.key, e.at),
        kind: e.kind ?? opts.kind ?? inferMemoryKind(e.key),
        scope: e.scope ?? opts.scope,
        needConfirm: false,
      };
      const olds = this.entries.filter((x) => x.key === entry.key && !x.revoked && !x.needConfirm && sameScope(x.scope, entry.scope));
      let replaced = false;
      for (const old of olds) {
        if (old.value === entry.value) {
          // 重复观察到同一事实：不重复插条目，只强化置信度并刷新时间（支持自动晋升生命周期）
          old.confidence = Math.min(0.99, Math.max(old.confidence, entry.confidence) + 0.02);
          old.at = Math.max(old.at, entry.at);
          replaced = true;
          break;
        }
        old.revoked = true;
        old.supersededBy = entry.id;
        superseded.push({ ...old });
      }
      if (replaced) continue;
      this.entries.push(entry);
      written.push(entry);
    }
    this.persist();
    return { written, dropped: filtered.dropped, needConfirm: pendingOut.map((e) => ({ ...e })), superseded };
  }

  /** 直接写一条已提炼好的事实/规矩（人确认过的内容，默认直接生效；opts 可指定 scope/kind/needConfirm） */
  writeFact(key: string, value: string, origin: MemoryEntry['origin'], source: string, opts: MemoryWriteOptions = {}): WritePathResult {
    const candidate: MemoryEntry = {
      key,
      value,
      tier: 'profile',
      origin,
      source,
      at: this.now(),
      confidence: 0.95,
      kind: opts.kind ?? inferMemoryKind(key),
      ...(opts.scope ? { scope: opts.scope } : {}),
      isClaim: opts.isClaim === true,
    };
    return this.commitCandidates([candidate], { ...opts, forceConfirm: opts.needConfirm === true || opts.forceConfirm });
  }

  /** A 写入路径（同步确定性策略）：提炼 → 过滤 → 写入决策 → 落库 */
  writePath(text: string, origin: MemoryEntry['origin'], source: string, opts: MemoryWriteOptions = {}): WritePathResult {
    const candidates = this.extractor.extract(text, origin, source, this.now()).map((c) => ({
      ...c,
      kind: c.kind ?? opts.kind ?? inferMemoryKind(c.key),
    }));
    return this.commitCandidates(candidates, opts);
  }

  /** A 写入路径（异步 LLM 策略）：优先 extractAsync；仅在模型异常/未配置时回退同步规则，模型明确判空 [] 时不回退 */
  async writePathAsync(text: string, origin: MemoryEntry['origin'], source: string, opts: MemoryWriteOptions = {}): Promise<WritePathResult> {
    let candidates: MemoryEntry[] = [];
    if (this.extractor.extractAsync) {
      try {
        candidates = await this.extractor.extractAsync(text, origin, source, this.now());
      } catch {
        candidates = this.extractor.extract(text, origin, source, this.now());
      }
    } else {
      candidates = this.extractor.extract(text, origin, source, this.now());
    }
    candidates = candidates.map((c) => ({ ...c, kind: c.kind ?? opts.kind ?? inferMemoryKind(c.key) }));
    return this.commitCandidates(candidates, opts);
  }

  /** 使用指定提炼策略（如允许借用主模型的 LlmExtractStrategy）做手动触发提炼，异常回退默认策略、明确判空不回退 */
  async learnWith(
    text: string,
    origin: MemoryEntry['origin'],
    source: string,
    strategy: ExtractStrategy,
    opts: MemoryWriteOptions = {},
  ): Promise<WritePathResult> {
    let candidates: MemoryEntry[] = [];
    if (strategy.extractAsync) {
      try { candidates = await strategy.extractAsync(text, origin, source, this.now()); } catch { candidates = strategy.extract(text, origin, source, this.now()); }
    } else {
      candidates = strategy.extract(text, origin, source, this.now());
    }
    return this.commitCandidates(candidates.map((c) => ({ ...c, kind: c.kind ?? opts.kind ?? inferMemoryKind(c.key) })), opts);
  }

  /**
   * B 召回路径：只召回已生效（非 revoked 且非 needConfirm）且作用域匹配的条目。
   * 对绑定当前 botId（精确相等，不含 allowBotIds 透传）的已确认避坑规矩（guardrail），额外提供最多
   * maxGuardrailPins 个保底槽位：即使本次任务措辞与规矩字面不重合（BM25 零词项命中）也能送达该专员，
   * 避免「用户确认了避坑规矩、换个说法就永远召不到」。仍严格受 maxEntries / maxChars 总预算约束，
   * 不影响无 bot 绑定或偏好/事实类记忆的「无关查询零注入」。
   */
  recallPath(
    query: string,
    opts: { maxEntries?: number; maxChars?: number; halfLifeMs?: number; scope?: MemoryRecallScope; maxGuardrailPins?: number } = {},
  ): RecallResult {
    const maxEntries = opts.maxEntries ?? 3;
    const maxChars = opts.maxChars ?? 200;
    const halfLifeMs = opts.halfLifeMs ?? 30 * 24 * 60 * 60 * 1000;
    const now = this.now();

    const rewritten = extractQueryTokens(query);
    const maxPins = Math.max(0, Math.min(opts.maxGuardrailPins ?? Math.min(2, maxEntries), maxEntries));
    const botScopeId = opts.scope?.botId?.trim();
    const poolForPins = botScopeId && maxPins > 0
      ? this.entries
          .filter((e) => {
            if (e.revoked || e.needConfirm) return false;
            const ns = normalizedScope(e.scope);
            if (ns.kind !== 'bot' || ns.id !== botScopeId) return false;
            return (e.kind ?? inferMemoryKind(e.key)) === 'guardrail';
          })
          .sort((a, b) => (b.confidence - a.confidence) || (b.at - a.at))
      : [];

    if (rewritten.length === 0) {
      const fallback: MemoryEntry[] = [];
      let usedChars = 0;
      for (const e of poolForPins) {
        // 零分词分支同样受 maxPins 约束（不能只按 maxEntries 放行整池保底规矩）
        if (fallback.length >= maxPins) break;
        if (usedChars + e.value.length > maxChars) continue;
        fallback.push({ ...e });
        usedChars += e.value.length;
      }
      return {
        injected: fallback,
        citations: fallback.map((e) => ({ key: e.key, source: e.source, origin: e.origin })),
        rewritten,
        ranked: [],
      };
    }

    const pool = this.entries.filter((e) => !e.revoked && !e.needConfirm && memoryScopeMatches(e.scope, opts.scope));
    const countTerm = (hay: string, term: string): number => {
      if (!term) return 0;
      let count = 0;
      let pos = 0;
      while (count < 10) {
        const idx = hay.indexOf(term, pos);
        if (idx < 0) break;
        count += 1;
        pos = idx + Math.max(1, term.length);
      }
      return count;
    };
    const docLen = (v: string): number => Math.max(8, v.length / 2.2);
    const avgdl = pool.length > 0 ? pool.reduce((acc, e) => acc + docLen(e.value), 0) / pool.length : 30;
    const N = Math.max(1, pool.length);
    const k1 = 1.2;
    const b = 0.7;
    const dfMap = new Map<string, number>();
    const prepped = pool.map((e) => {
      const hay = `${e.key}\n${e.value}`.toLowerCase();
      const tfs = rewritten.map((term) => ({ term, tf: countTerm(hay, term) })).filter((x) => x.tf > 0);
      for (const x of tfs) dfMap.set(x.term, (dfMap.get(x.term) ?? 0) + 1);
      return { e, tfs, dl: docLen(e.value) };
    });
    const rank = prepped
      .filter((x) => x.tfs.length > 0)
      .map(({ e, tfs, dl }) => {
        // 标准 BM25（idf 平滑）+ 原有时效/层级/置信度权重，兼顾相关度精度与生命周期
        let bm25 = 0;
        for (const { term, tf } of tfs) {
          const df = dfMap.get(term) ?? 1;
          const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
          bm25 += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / Math.max(1, avgdl)))));
        }
        const coverage = tfs.length / Math.min(rewritten.length, 8);
        const age = Math.max(0, now - e.at);
        const freshness = 0.5 ** (age / halfLifeMs);
        const tierWeight = { working: 0.6, episodic: 0.8, semantic: 1, profile: 1.2 }[e.tier];
        const kindWeight = (e.kind ?? inferMemoryKind(e.key)) === 'guardrail' ? 1.12 : 1;
        const score = bm25 * (0.65 + 0.35 * coverage) * freshness * tierWeight * e.confidence * kindWeight;
        return { entry: e, score };
      })
      .sort((a, b) => b.score - a.score);

    const scoreByKey = new Map(rank.map((r) => [r.entry.key, r.score] as const));
    const pinned = [...poolForPins]
      .sort((a, b) => {
        const sa = scoreByKey.get(a.key) ?? -1;
        const sb = scoreByKey.get(b.key) ?? -1;
        return (sb - sa) || (b.confidence - a.confidence) || (b.at - a.at);
      })
      .slice(0, maxPins);

    const injected: MemoryEntry[] = [];
    const seenKeys = new Set<string>();
    let chars = 0;
    const tryAdd = (e: MemoryEntry): void => {
      if (injected.length >= maxEntries || seenKeys.has(e.key)) return;
      if (chars + e.value.length > maxChars) return;
      injected.push({ ...e });
      seenKeys.add(e.key);
      chars += e.value.length;
    };
    // 1) 保留 BM25 最相关首条不被保底槽挤掉；2) 放入同 bot 已确认避坑规矩保底；3) 其余按 BM25 补足
    if (rank[0]) tryAdd(rank[0].entry);
    for (const e of pinned) tryAdd(e);
    for (const r of rank) tryAdd(r.entry);
    return {
      injected,
      citations: injected.map((e) => ({ key: e.key, source: e.source, origin: e.origin })),
      rewritten,
      ranked: rank,
    };
  }

  /** C 生命周期：夜间整理 —— working → episodic → semantic → profile（只晋升已生效条目） */
  consolidate(): { promoted: Array<{ key: string; from: MemoryTier; to: MemoryTier }> } {
    const promoted: Array<{ key: string; from: MemoryTier; to: MemoryTier }> = [];
    for (const e of this.entries) {
      if (e.revoked || e.needConfirm) continue;
      const next: Record<MemoryTier, MemoryTier | undefined> = {
        working: 'episodic',
        episodic: 'semantic',
        semantic: 'profile',
        profile: undefined,
      };
      const to = next[e.tier];
      if (to && e.confidence >= 0.85) {
        promoted.push({ key: e.key, from: e.tier, to });
        e.tier = to;
      }
    }
    this.persist();
    return { promoted };
  }

  /**
   * 自动优化（C 路径巩固）：对已生效的非专员规矩记忆做归一化去重、近义合并（防否定语义误并）与置信度强化，
   * 随后执行 working → episodic → semantic → profile 层级晋升。可安全周期性重复调用（幂等）。
   */
  optimize(): { merged: number; reinforced: number; promoted: number } {
    // 已撤销墓碑保留 30 天供审计追溯后物理清理，避免 entries 无限膨胀拖慢每次全量序列化
    const tombstoneCutoff = this.now() - 30 * 24 * 3600_000;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!;
      if (e.revoked && e.at < tombstoneCutoff) this.entries.splice(i, 1);
    }
    const active = this.entries
      .filter((e) => !e.revoked && !e.needConfirm && !e.key.startsWith('rule:'))
      .sort((a, b) => b.confidence - a.confidence || b.at - a.at)
      .slice(0, 300);
    const keepers: MemoryEntry[] = [];
    let merged = 0;
    let reinforced = 0;
    for (const cand of active) {
      const keeper = keepers.find(
        (k) =>
          sameScope(k.scope, cand.scope) &&
          (k.isClaim === true) === (cand.isClaim === true) &&
          (normalizeMemoryValue(k.value) === normalizeMemoryValue(cand.value) ||
            (hasNegation(k.value) === hasNegation(cand.value) && memoryValueSimilarity(k.value, cand.value) >= 0.84)),
      );
      if (!keeper) {
        keepers.push(cand);
        continue;
      }
      cand.revoked = true;
      cand.supersededBy = keeper.id;
      keeper.confidence = Math.min(0.99, Math.max(keeper.confidence, cand.confidence) + 0.04);
      keeper.at = Math.max(keeper.at, cand.at);
      merged += 1;
      reinforced += 1;
    }
    const { promoted } = this.consolidate();
    this.persist();
    return { merged, reinforced, promoted: promoted.length };
  }

  /** 待确认记忆确认生效 */
  confirm(idOrKey: string): MemoryEntry | null {
    const e = this.entries.find((x) => !x.revoked && x.needConfirm && (x.id === idOrKey || x.key === idOrKey));
    if (!e) return null;
    e.needConfirm = false;
    e.confirmedAt = this.now();
    e.confidence = Math.max(e.confidence, 0.85);
    this.persist();
    return { ...e };
  }

  /** 拒绝待确认记忆（保留历史审计，标记撤销不再出现） */
  rejectPending(idOrKey: string): boolean {
    const e = this.entries.find((x) => !x.revoked && x.needConfirm && (x.id === idOrKey || x.key === idOrKey));
    if (!e) return false;
    e.needConfirm = false;
    e.revoked = true;
    this.persist();
    return true;
  }

  /** 用户编辑一条已生效记忆的内容/分类/作用域（原地小改，不重写整库） */
  updateEntry(
    idOrKey: string,
    patch: { value?: string; kind?: MemoryKind; scope?: MemoryScope; isClaim?: boolean },
  ): MemoryEntry | null {
    const e = this.entries.find((x) => !x.revoked && !x.needConfirm && (x.id === idOrKey || x.key === idOrKey));
    if (!e) return null;
    if (patch.value !== undefined) {
      const v = patch.value.trim().slice(0, 500);
      if (!v) return null;
      e.value = v;
    }
    if (patch.kind) e.kind = patch.kind;
    if (patch.scope) e.scope = patch.scope;
    if (patch.isClaim !== undefined) e.isClaim = patch.isClaim;
    this.persist();
    return { ...e };
  }

  /** 撤销入口：优先按实例 id 精确撤销（同 key 不同 scope 互不波及），其次按 key 撤销所有生效项 */
  revoke(keyOrId: string): boolean {
    const byId = this.entries.find((x) => x.id === keyOrId && !x.revoked);
    if (byId) {
      byId.revoked = true;
      byId.needConfirm = false;
      this.persist();
      return true;
    }
    let hit = false;
    for (const e of this.entries) {
      if (e.key === keyOrId && !e.revoked) {
        e.revoked = true;
        hit = true;
      }
    }
    if (hit) this.persist();
    return hit;
  }

  list(opts: MemoryListOptions = {}): MemoryEntry[] {
    const q = opts.q?.trim().toLowerCase();
    const limit = Math.max(1, Math.min(2_000, opts.limit ?? 500));
    return this.entries
      .filter((e) => {
        if (!opts.includeRevoked && e.revoked) return false;
        if (opts.onlyPending && !e.needConfirm) return false;
        if (opts.kind && (e.kind ?? inferMemoryKind(e.key)) !== opts.kind) return false;
        if (opts.scopeKind && (e.scope?.kind ?? 'global') !== opts.scopeKind) return false;
        if (q && !`${e.key}\n${e.value}\n${e.source}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => Number(Boolean(b.needConfirm)) - Number(Boolean(a.needConfirm)) || b.at - a.at)
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }

  pendingCount(): number {
    return this.entries.filter((e) => !e.revoked && e.needConfirm).length;
  }

  snapshot(): MemoryEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }
}
