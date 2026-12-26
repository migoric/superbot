/**
 * LLM 经验提炼策略（实现 memory.ts 的 ExtractStrategy.extractAsync 扩展口）：
 * - 语言对齐：value 必须使用与用户输入相同的语言（中文输入写简体中文，不擅自翻成英文）；
 * - 三槽分类：fact（客观事实）/ preference（用户偏好）/ guardrail（避坑规矩与操作经验）；
 * - 防谄媚：区分「用户个人偏好」与「用户对外部事实的主观主张（isClaim=true）」——后者由 MemorySystem 门控进 needConfirm，
 *   未经确认不注入，且注入时强制带「非客观定论」标注；
 * - 防膨胀与防覆盖：只抽「跨任务可复用」的经验（丢弃一次性任务细节、密钥路径等），最多 5 条，单条 ≤120 字；
 * - 降级：Utility Model 未配置或输出非法 JSON 时，自动回退到零模型 RuleExtractor。
 */
import type { ExtractStrategy } from './memory.js';
import { RuleExtractor } from './memory.js';
import type { MemoryEntry, MemoryKind } from './types.js';
import type { JsonSchema } from '@migor/agentia';
import { utilityCompleteStructured } from '../settings/utility-model.js';

function hash36(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36);
}

const KIND_PREFIX: Record<MemoryKind, string> = { fact: 'fact', preference: 'pref', guardrail: 'guard' };

const MEMORY_EXTRACT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      maxItems: 5,
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          value: { type: 'string' },
          kind: { type: 'string', enum: ['fact', 'preference', 'guardrail'] },
          tier: { type: 'string' },
          confidence: { type: 'number' },
          isClaim: { type: 'boolean' },
        },
        required: ['value', 'kind'],
        additionalProperties: false,
      },
    },
  },
  required: ['items'],
  additionalProperties: false,
};

export class LlmExtractStrategy implements ExtractStrategy {
  private readonly fallback = new RuleExtractor();
  constructor(private readonly opts: { allowMainFallback?: boolean } = {}) {}

  extract(text: string, origin: MemoryEntry['origin'], source: string, at: number): MemoryEntry[] {
    return this.fallback.extract(text, origin, source, at);
  }

  async extractAsync(text: string, origin: MemoryEntry['origin'], source: string, at: number): Promise<MemoryEntry[]> {
    const clean = text.trim().slice(0, 6_000);
    if (clean.length < 4) return [];
    const prompt = [
      '从下面这段任务交互/反馈里提炼「未来其他任务也能复用」的长期记忆，宁缺毋滥，没有值得记的就返回 []。',
      '分类与规则：',
      '- kind="preference"：用户的表达/格式/口味偏好（如汇报用中文、喜欢简洁三条）。',
      '- kind="guardrail"：可操作的避坑规矩或工作法（如某类接口要先传什么参数、抓不到某站时改用什么替代路径）。',
      '- kind="fact"：长期有效的客观环境事实（如某仓库的默认分支、本机某目录路径）。一次性任务的具体内容不要记。',
      '- 如果内容是用户对外部事实/观点的主观断言而非个人偏好（可能过时或错误），标 isClaim=true；个人偏好标 isClaim=false。',
      '- value 必须使用与用户输入完全相同的语言（中文就写简体中文），每条 ≤80 字，不要包含卡号、身份证、API Key。',
      '完成后通过 submit_result 提交 {"items":[{"key":"短英文slug","value":"...","kind":"fact|preference|guardrail","tier":"semantic","confidence":0.8,"isClaim":false}]}（没有值得记的提交 items: []）。',
      '',
      `来源类型：${origin}；材料来源：${source.slice(0, 120)}`,
      '材料正文：',
      clean,
    ].join('\n');
    const structured = await utilityCompleteStructured<{ items: Array<Record<string, unknown>> }>(prompt, {
      schema: MEMORY_EXTRACT_SCHEMA,
      system: '你是严谨的个人助理经验提炼器，只通过 submit_result 提交合法结构化结果，不输出解释。',
      maxTokens: 900,
      timeoutMs: 25_000,
      allowMainFallback: this.opts.allowMainFallback === true,
    });
    // 只有模型不可用/格式彻底失败才回退零模型规则；模型明确返回 items: []（无可泛化经验）时尊重判断，绝不强塞正则猜测
    if (!structured || !Array.isArray(structured.items)) return this.fallback.extract(text, origin, source, at);
    try {
      const rows = structured.items.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x))).slice(0, 5);
      const out: MemoryEntry[] = [];
      for (const r of rows) {
        const value = typeof r.value === 'string' ? r.value.trim().slice(0, 200) : '';
        if (!value) continue;
        const kind: MemoryKind = r.kind === 'preference' || r.kind === 'guardrail' ? r.kind : 'fact';
        const slug = String(r.key ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || hash36(value);
        const tier = r.tier === 'episodic' || r.tier === 'working' || r.tier === 'profile' ? r.tier : 'semantic';
        const confRaw = Number(r.confidence);
        const confidence = Number.isFinite(confRaw) ? Math.max(0.3, Math.min(0.99, confRaw)) : 0.8;
        out.push({
          key: `${KIND_PREFIX[kind]}.${slug}`,
          value,
          tier,
          origin,
          source: source.slice(0, 200),
          at,
          confidence,
          kind,
          isClaim: r.isClaim === true,
        });
      }
      return out;
    } catch {
      return this.fallback.extract(text, origin, source, at);
    }
  }
}
