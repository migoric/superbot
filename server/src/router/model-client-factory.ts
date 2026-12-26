/**
 * 主模型 / 子循环模型客户端工厂：统一支持 Anthropic（/v1/messages）与 OpenAI 兼容（/v1/chat/completions）协议。
 *
 * - agentia 的 createOpenAIClient 会把 baseURL 末尾斜杠去掉后直接拼 `/v1/chat/completions`，
 *   因此用户填写以 `/v1` 结尾的 OpenAI 地址（如 LM Studio `http://127.0.0.1:1234/v1`）时必须先剥掉尾部 `/v1`，避免 `/v1/v1/...`。
 * - OpenAI 适配器本身没有 timeout 选项，这里用自管 AbortController + 清理函数把请求超时与引擎 signal 合成，
 *   既不泄漏监听器，也不破坏调用方取消（aborted 语义仍由引擎 classifyError 归类）。
 * - createOpenAIClient 的 maxRetries 与引擎层 retry 叠加会放大尝试次数：适配器层默认 maxRetries: 0，重试交给引擎统一做。
 */
import { createAnthropicClient, createOpenAIClient, type ModelClient } from '@migor/agentia';

export type ModelProtocol = 'anthropic' | 'openai';

export function normalizeProtocol(v: unknown): ModelProtocol {
  return v === 'openai' ? 'openai' : 'anthropic';
}

/** 把用户输入的 OpenAI baseUrl 规整为「不含末尾 /v1 与 /chat/completions」的根地址，供适配器拼 /v1/chat/completions */
export function normalizeOpenAIBaseUrl(baseUrl: string): string {
  let b = (baseUrl || '').trim().replace(/\/+$/, '');
  b = b.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
  b = b.replace(/\/v1$/i, '');
  return b.replace(/\/+$/, '');
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

function linkAbortSignal(target: AbortController, source?: AbortSignal): () => void {
  if (!source) return () => undefined;
  if (source.aborted) {
    target.abort();
    return () => undefined;
  }
  const onAbort = (): void => target.abort();
  source.addEventListener('abort', onAbort, { once: true });
  return () => source.removeEventListener('abort', onAbort);
}

function withRequestTimeout(client: ModelClient, timeoutMs: number): ModelClient {
  return {
    messages: {
      stream: (params) => {
        const ac = new AbortController();
        const unlink = linkAbortSignal(ac, params.signal);
        const timer = setTimeout(() => ac.abort(), timeoutMs);
        timer.unref?.();
        let inner: ReturnType<ModelClient['messages']['stream']>;
        try {
          inner = client.messages.stream({ ...params, signal: ac.signal });
        } catch (e) {
          clearTimeout(timer);
          unlink();
          throw e;
        }
        return {
          on: (event, cb) => inner.on(event, cb),
          finalMessage: () => inner.finalMessage().finally(() => {
            clearTimeout(timer);
            unlink();
          }),
        };
      },
    },
  };
}

export interface CreateModelClientInput {
  protocol?: ModelProtocol;
  baseURL?: string;
  apiKey?: string;
  timeoutMs?: number;
}

/** 构造带单次请求超时的 ModelClient（Anthropic 走原生 timeout；OpenAI 走合成 signal 包装） */
export function createConfiguredModelClient(input: CreateModelClientInput = {}): ModelClient {
  const protocol = normalizeProtocol(input.protocol);
  const timeoutMs = input.timeoutMs && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.floor(input.timeoutMs) : 120_000;
  if (protocol === 'openai') {
    const baseURL = input.baseURL ? normalizeOpenAIBaseUrl(input.baseURL) : undefined;
    const apiKey = input.apiKey?.trim() || undefined;
    const stream = process.env.SUPERDESK_OPENAI_STREAM !== '0';
    const inner = createOpenAIClient({ ...(apiKey ? { apiKey } : {}), ...(baseURL ? { baseURL } : {}), stream, maxRetries: 0 });
    return withRequestTimeout(inner, timeoutMs);
  }
  return createAnthropicClient({
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.baseURL ? { baseURL: input.baseURL } : {}),
    timeout: timeoutMs,
    maxRetries: 0,
  });
}

export interface TextCallRequestLike {
  model: string;
  timeoutMs: number;
  maxTokens: number;
  system: string;
  prompt: string;
  signal?: AbortSignal;
}

/** 基于任意 ModelClient（Anthropic 或 OpenAI）实现非流式语义的 TextCallModel（供轻量模型/修订模型等使用） */
export function textModelFromClient(client: ModelClient): (req: TextCallRequestLike) => Promise<string> {
  return async (req) => {
    const ac = new AbortController();
    const unlink = linkAbortSignal(ac, req.signal);
    const timer = setTimeout(() => ac.abort(), Math.max(1_000, req.timeoutMs));
    timer.unref?.();
    try {
      const stream = client.messages.stream({
        model: req.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: [{ role: 'user', content: req.prompt }],
        signal: ac.signal,
      });
      let deltaText = '';
      stream.on('text', (d) => { deltaText += d; });
      const msg = await stream.finalMessage();
      const fromBlocks = (Array.isArray(msg.content) ? msg.content : [])
        .filter((b) => b && (b as { type?: string }).type === 'text' && typeof (b as { text?: unknown }).text === 'string')
        .map((b) => (b as { text: string }).text)
        .join('\n')
        .trim();
      const text = fromBlocks || deltaText.trim();
      if (!text) throw new Error('模型返回空正文');
      return text;
    } finally {
      clearTimeout(timer);
      unlink();
    }
  };
}

/** 本地回环模型成本为 0，显式补 priceOverrides 防止 maxCostUsd 因未定价而失效 */
export function localModelPriceOverride(baseUrl: string, model: string): Record<string, ModelPricingLike> {
  if (!isLoopbackBaseUrl(baseUrl) || !model) return {};
  return { [model]: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 } };
}

interface ModelPricingLike {
  in: number;
  out: number;
  cacheRead?: number;
  cacheWrite?: number;
}
