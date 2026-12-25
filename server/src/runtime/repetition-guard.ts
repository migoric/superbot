/**
 * 思考 / 正文重复循环熔断策略（包装现有 ContextPolicy，带 forRun 实例隔离）。
 *
 * 为什么需要它：loop-guard.ts 只能看到「工具入参重复」，模型在思考块/正文里反复推演同一段内容（每轮措辞略变、或原样复读）
 * 再随便调一个不同参数的搜索绕过入参去重时，纯工具参数拦截抓不到。agentia 的 ContextPolicy.beforeTurn 每回合都能看到完整消息流。
 *
 * 行为（借鉴「先自救收敛，再硬顶止损」）：
 * - 抽取最近窗口内 assistant 消息里的 text / thinking 块（忽略太短的过渡句 <80 字），用 8-gram 字符片段 Jaccard ≥0.82 判近似重复；
 * - 窗口内相似块达到阈值（默认 3 次）→ 向最后一条 user 消息安全合并一条「强制收敛指令」（不新增连续同角色消息，兼容严格 API）；
 * - 若提醒后仍继续复读（再次命中）→ 升级提醒强度，并触发 onTrip 回调（写反馈账本 loop_guard_tripped）；
 * - 真正的硬顶由 maxTotalTokens（含子代理共享账单，默认收紧到 50 万）兜底，杜绝烧满 200 万 token。
 */
import type { ContextPolicy, MessageParam } from '@migor/agentia';

export interface RepetitionGuardOptions {
  /** 窗口内相似文本块达到几次算命中（默认 3） */
  threshold?: number;
  /** 相似度阈值（Jaccard，默认 0.82） */
  similarity?: number;
  /** 参与判重的最小文本长度（默认 80 字符，防「好的」「继续」误伤） */
  minChars?: number;
  /** 往回看最近多少条含文本的 assistant 消息（默认 8） */
  windowMessages?: number;
  onTrip?: (info: { hits: number; stage: number; iteration: number; sample: string }) => void;
}

function extractBlocks(m: MessageParam): string[] {
  if (m.role !== 'assistant') return [];
  const c = m.content;
  if (typeof c === 'string') return c.trim().length >= 80 ? [c] : [];
  if (!Array.isArray(c)) return [];
  const out: string[] = [];
  for (const b of c) {
    if (!b || typeof b !== 'object') continue;
    const t = (b as { type?: string }).type;
    if (t === 'text' && typeof (b as { text?: unknown }).text === 'string') out.push((b as { text: string }).text);
    else if (t === 'thinking' && typeof (b as unknown as { thinking?: unknown }).thinking === 'string') out.push((b as unknown as { thinking: string }).thinking);
  }
  return out.filter((s) => s.trim().length >= 80);
}

function normalizeText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').replace(/[，。！？、；：「」【】（）()\[\]{}*"'\-_=+.,!?;:<>|~`#]/g, '').trim();
}

function shingles(s: string, n = 8): Set<string> {
  const clean = normalizeText(s);
  if (clean.length < n) return new Set(clean ? [clean] : []);
  const out = new Set<string>();
  const step = Math.max(2, Math.floor(n / 2));
  for (let i = 0; i + n <= clean.length; i += step) out.add(clean.slice(i, i + n));
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

class RepetitionRunPolicy implements ContextPolicy {
  private readonly shingleGroups: Array<{ set: Set<string>; lastAt: number }> = [];
  private stage = 0;
  private lastHitFingerprint = '';
  private lastHitTurn = -1;

  constructor(private readonly inner: ContextPolicy, private readonly opts: Required<Omit<RepetitionGuardOptions, 'onTrip'>> & { onTrip?: RepetitionGuardOptions['onTrip'] }) {}

  get budgetTokens(): number | undefined {
    return this.inner.budgetTokens;
  }

  private findRepeatCluster(assistantTexts: string[]): { count: number; sample: string } | null {
    const current = assistantTexts.slice(-this.opts.windowMessages);
    for (let i = current.length - 1; i >= 0; i--) {
      const target = current[i]!;
      const sh = shingles(target);
      if (sh.size < 4) continue;
      let count = 0;
      for (const cand of current) {
        if (jaccard(sh, shingles(cand)) >= this.opts.similarity) count += 1;
      }
      if (count >= this.opts.threshold) return { count, sample: target.replace(/\s+/g, ' ').slice(0, 120) };
    }
    return null;
  }

  async beforeTurn(messages: MessageParam[], info: { iteration: number; model: string; onCompactionFailure?: (m: string) => void }): Promise<MessageParam[]> {
    // 1) 先跑内层预算裁剪/压缩，保持原压缩行为与缓存
    const base = await this.inner.beforeTurn(messages, info);

    // 2) 在返回的消息集上检测 assistant 文本/思考重复
    const texts: string[] = [];
    for (const m of base) {
      for (const t of extractBlocks(m)) {
        if (normalizeText(t).length >= this.opts.minChars) texts.push(t);
      }
    }
    const cluster = this.findRepeatCluster(texts);
    if (!cluster) return base;

    // 同一轮 iteration 不重复触发（避免多工具批内重复提醒）
    const fp = `${normalizeText(cluster.sample).slice(0, 60)}`;
    if (this.lastHitFingerprint === fp && info.iteration - this.lastHitTurn <= 1) return base;
    if (info.iteration - this.lastHitTurn <= 1 && this.stage === 0) return base;
    this.lastHitFingerprint = fp;
    this.lastHitTurn = info.iteration;
    this.stage += 1;
    this.opts.onTrip?.({ hits: cluster.count, stage: this.stage, iteration: info.iteration, sample: cluster.sample });

    const reminder = this.stage === 1
      ? `【系统防循环提醒（非用户新增需求，请遵照执行）】检测到你最近已有 ${cluster.count} 段思考或正文内容高度重复。请立刻停止重复分析与换词重搜，直接基于上下文中已经收集到的材料输出最终交付结论；材料不足的地方如实写「未能核实」，不要再用不同措辞重复推演同一件事。`
      : `【系统防循环强制收敛（第 ${this.stage} 次干预）】你仍在重复相似的思考或正文（窗口内相似 ${cluster.count} 段）。现在禁止输出新的重复分析、禁止再发起非必要的检索调用，请在本回合直接写出结构化最终答案并结束任务。`;

    // 安全合并进最后一条 user 消息（避免两条连续 user 触发严格 Anthropic 网关 400）
    const next = base.map((m) => ({ ...m, content: Array.isArray(m.content) ? [...m.content] : m.content })) as MessageParam[];
    for (let i = next.length - 1; i >= 0; i--) {
      const m = next[i]!;
      if (m.role !== 'user') continue;
      if (typeof m.content === 'string') next[i] = { ...m, content: `${m.content}\n\n${reminder}` } as MessageParam;
      else next[i] = { ...m, content: [...(m.content as unknown[]), { type: 'text', text: reminder }] } as unknown as MessageParam;
      return next;
    }
    return next;
  }
}

export function withRepetitionGuard(inner: ContextPolicy, opts: RepetitionGuardOptions = {}): ContextPolicy {
  const merged = {
    threshold: Math.max(2, opts.threshold ?? 3),
    similarity: opts.similarity ?? 0.82,
    minChars: opts.minChars ?? 80,
    windowMessages: opts.windowMessages ?? 8,
    ...(opts.onTrip ? { onTrip: opts.onTrip } : {}),
  };
  const makeRun = (innerRun: ContextPolicy): ContextPolicy => new RepetitionRunPolicy(innerRun, merged);
  const wrapper: ContextPolicy = {
    ...(inner.budgetTokens !== undefined ? { budgetTokens: inner.budgetTokens } : {}),
    beforeTurn: (messages, info) => makeRun(inner).beforeTurn(messages, info),
    forRun: () => {
      const innerRun = typeof inner.forRun === 'function' ? inner.forRun() : inner;
      return makeRun(innerRun);
    },
  };
  return wrapper;
}
