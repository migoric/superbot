/**
 * 后台模型调用成本账本：给自动进化等后台闭环提供「真实 token 计量优先、未定价模型保守兜底」的成本口径。
 *
 * 背景（对照 agentia@0.11.4 engine/usage 与 limits 注释核实）：
 * - `usage.costEstimate` 在模型不在价格表内时恒为 undefined / 0，若直接把该值累进预算账本，
 *   日美元预算对自定义 OpenAI 兼容端点会静默失效；
 * - 本模块通过包装 `ModelClient` 拦截每次 `finalMessage()` 的真实 `usage`，按价格表折算美元；
 *   查不到价格时返回调用方给定的保守兜底单价（非 0），而显式标价为 0 的本机回环模型仍记 0（如实）。
 */
import { DEFAULT_PRICING, type ModelClient, type ModelPricing } from '@migor/agentia';

type PriceTable = Record<string, ModelPricing>;

function lookupPrice(model: string, table: PriceTable): ModelPricing | undefined {
  if (table[model]) return table[model];
  const key = Object.keys(table).find((k) => k.length >= 4 && model.startsWith(k));
  return key ? table[key] : undefined;
}

function computeFromPrice(
  price: ModelPricing,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): number {
  const usd = (
    inputTokens * price.in +
    outputTokens * price.out +
    cacheReadTokens * price.in * (price.cacheRead ?? 0.1) +
    cacheWriteTokens * price.in * (price.cacheWrite ?? 1.25)
  ) / 1_000_000;
  return Number.isFinite(usd) && usd >= 0 ? usd : 0;
}

/** 包装 ModelClient：透传所有流事件，同时在 finalMessage 结算时累加真实 token 用量 */
export function createUsageCostTracker(opts: {
  model: string;
  priceOverrides?: Record<string, ModelPricing>;
  fallbackUsd?: number;
}) {
  const fallbackUsd = opts.fallbackUsd && opts.fallbackUsd > 0 ? opts.fallbackUsd : 0.006;
  const price = lookupPrice(opts.model, { ...(DEFAULT_PRICING as PriceTable), ...(opts.priceOverrides ?? {}) });
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let calls = 0;

  const wrapClient = (client: ModelClient): ModelClient => ({
    messages: {
      stream(params) {
        const inner = client.messages.stream(params);
        return {
          on(event, cb) {
            inner.on(event, cb);
          },
          async finalMessage() {
            const msg = await inner.finalMessage();
            calls += 1;
            const u = msg.usage;
            if (u && !u.unreported) {
              input += u.input_tokens || 0;
              output += u.output_tokens || 0;
              cacheRead += u.cache_read_input_tokens ?? 0;
              cacheWrite += u.cache_creation_input_tokens ?? 0;
            }
            return msg;
          },
        };
      },
    },
  });

  return {
    wrapClient,
    callCount: () => calls,
    costUsd(): number {
      if (calls === 0) return 0;
      if (!price) return fallbackUsd;
      if (price.in === 0 && price.out === 0) return 0;
      return computeFromPrice(price, input, output, cacheRead, cacheWrite);
    },
  };
}

/** 纯文本直连调用（未走 ModelClient 流包装时）的保守成本估算：按字符量折 token，未定价模型用兜底单价 */
export function estimateTextCallCostUsd(input: {
  model: string;
  promptChars: number;
  outputChars: number;
  priceOverrides?: Record<string, ModelPricing>;
  fallbackUsd?: number;
}): number {
  const fallbackUsd = input.fallbackUsd && input.fallbackUsd > 0 ? input.fallbackUsd : 0.006;
  const price = lookupPrice(input.model, { ...(DEFAULT_PRICING as PriceTable), ...(input.priceOverrides ?? {}) });
  if (!price) return fallbackUsd;
  if (price.in === 0 && price.out === 0) return 0;
  const estInTokens = Math.ceil(Math.max(0, input.promptChars) / 3);
  const estOutTokens = Math.ceil(Math.max(0, input.outputChars) / 3);
  return computeFromPrice(price, estInTokens, estOutTokens, 0, 0);
}
