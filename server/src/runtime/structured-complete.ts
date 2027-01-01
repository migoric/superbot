/**
 * 结构化模型调用器：优先使用 agentia 原生 `resultSchema`（隐藏 `submit_result` 工具 + JSON Schema 校验），
 * 解决「模型多一句前言/少个括号就 JSON.parse 失败」的脆弱点。
 *
 * 兼容兜底：部分本地 OpenAI 小模型不支持 tool_calls，当工具提交路径异常或未产出 typed 时，
 * 退回一次纯文本 JSON 输出并用框架公开 `validateJsonSchema` 校验通过后才返回——绝不把未校验 JSON 直接当结果。
 */
import {
  runAgent,
  isSuccessStopReason,
  validateJsonSchema,
  type JsonSchema,
  type ModelClient,
  type ModelPricing,
  type TypedSchema,
} from '@migor/agentia';
import { createConfiguredModelClient, textModelFromClient, type ModelProtocol } from '../router/model-client-factory.js';
import { createUsageCostTracker } from './cost-ledger.js';

export interface StructuredCompleteOptions<S extends JsonSchema> {
  system: string;
  prompt: string;
  model: string;
  schema: S;
  client?: ModelClient;
  protocol?: ModelProtocol;
  baseURL?: string;
  apiKey?: string;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  priceOverrides?: Record<string, ModelPricing>;
  fallbackModels?: string[];
  /** 完成后回报本次调用的实测/估算总成本（美元），供后台进化预算账本记账 */
  onCost?: (costUsd: number) => void;
}

type StreamParams = Parameters<ModelClient['messages']['stream']>[0];
type StreamHandle = ReturnType<ModelClient['messages']['stream']>;

/**
 * 给结构化提交客户端包一层「关闭 thinking」保护（仅 Anthropic 协议）：
 * - 部分 Anthropic 兼容网关默认开启思考，700–900 的小 maxTokens 会被思考块吃光，导致 submit_result / 正文都没产出；
 * - 显式带 `thinking: { type: 'disabled' }` + `temperature: 0.6`（非思考模式原生温度），agentia 适配器会把额外字段透传进请求体；
 * - 若上游拒绝扩展字段（HTTP 400 或报文提及 thinking/temperature），去掉这两个扩展字段、
 *   把 max_tokens 提到 ≥4096 给思考留空间后自动重发一次（与 router/deliberate.ts 已验证策略一致）。
 */
export function withNonThinkingGuard(client: ModelClient, protocol: ModelProtocol): ModelClient {
  if (protocol !== 'anthropic') return client;
  return {
    messages: {
      stream(params: StreamParams): StreamHandle {
        const guarded = {
          ...params,
          thinking: { type: 'disabled' },
          temperature: 0.6,
        } as unknown as StreamParams;
        const inner = client.messages.stream(guarded);
        const textCbs: Array<(d: string) => void> = [];
        return {
          on(event: 'text', cb: (delta: string) => void): void {
            if (event === 'text') textCbs.push(cb);
            inner.on(event, cb);
          },
          async finalMessage() {
            try {
              return await inner.finalMessage();
            } catch (err) {
              if (params.signal?.aborted) throw err;
              const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : undefined;
              const msg = err instanceof Error ? err.message : String(err);
              if (status !== 400 && !/thinking|temperature/i.test(msg)) throw err;
              const retryInner = client.messages.stream({
                ...params,
                max_tokens: Math.max(params.max_tokens, 4_096),
              });
              for (const cb of textCbs) retryInner.on('text', cb);
              return retryInner.finalMessage();
            }
          },
        };
      },
    },
  };
}

/** 从纯文本里提取第一个平衡的 JSON 对象（字符串内引号/转义感知），失败返回 undefined */
function extractFirstJsonObject(raw: string): unknown {
  const start = raw.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(raw.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

export async function completeStructured<T, S extends JsonSchema = JsonSchema>(
  opts: StructuredCompleteOptions<S>,
): Promise<T | undefined> {
  const tracker = createUsageCostTracker({ model: opts.model, priceOverrides: opts.priceOverrides });
  try {
    const timeoutMs = Math.max(2_000, opts.timeoutMs ?? 30_000);
    const rawClient = opts.client ?? createConfiguredModelClient({
      protocol: opts.protocol,
      baseURL: opts.baseURL,
      apiKey: opts.apiKey,
      timeoutMs,
    });
    const client = withNonThinkingGuard(tracker.wrapClient(rawClient), opts.protocol ?? 'anthropic');
    const ac = new AbortController();
    const onCallerAbort = (): void => ac.abort();
    if (opts.signal) {
      if (opts.signal.aborted) ac.abort();
      else opts.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
    timer.unref?.();
    try {
      const result = await runAgent({
        model: opts.model,
        client,
        system: opts.system,
        messages: [{ role: 'user', content: opts.prompt }],
        tools: [],
        resultSchema: opts.schema as TypedSchema<T>,
        maxTokens: opts.maxTokens ?? 1_200,
        // submit_result 正常 1–2 轮即可完成；引擎单次尝试（适配器 maxRetries 已为 0），失败走下方文本兜底而非叠着重试烧预算
        maxIterations: 3,
        retry: { maxAttempts: 1 },
        signal: ac.signal,
        runName: 'structured-complete',
        systemVersion: 'structured-v1',
        ...(opts.priceOverrides ? { priceOverrides: opts.priceOverrides } : {}),
        ...(opts.fallbackModels?.length ? { fallbacks: opts.fallbackModels.map((m) => ({ model: m })) } : {}),
      });
      if (isSuccessStopReason(result.stopReason) && result.typed !== undefined) {
        if (validateJsonSchema(opts.schema, result.typed) === null) return result.typed;
      }
      if (opts.signal?.aborted) return undefined;
    } catch (e) {
      if (opts.signal?.aborted) return undefined;
      console.warn(`[structured] submit_result 路径未产出合法结果，尝试文本兜底：${e instanceof Error ? e.message.slice(0, 160) : String(e)}`);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onCallerAbort);
    }

    // 文本兜底（仍过框架 schema 校验）；超时不再追加请求以免翻倍等待
    if (timedOut) return undefined;
    const ac2 = new AbortController();
    const onAbort2 = (): void => ac2.abort();
    if (opts.signal) {
      if (opts.signal.aborted) return undefined;
      opts.signal.addEventListener('abort', onAbort2, { once: true });
    }
    const timer2 = setTimeout(() => ac2.abort(), timeoutMs);
    timer2.unref?.();
    try {
      const callText = textModelFromClient(client);
      const raw = await callText({
        model: opts.model,
        timeoutMs,
        maxTokens: opts.maxTokens ?? 1_200,
        system: `${opts.system}\n只输出一个合法 JSON 对象，不要输出任何解释、Markdown 代码围栏或多余文字。`,
        prompt: opts.prompt,
        signal: ac2.signal,
      });
      const parsed = extractFirstJsonObject(raw);
      if (parsed === undefined) return undefined;
      return validateJsonSchema(opts.schema, parsed) === null ? (parsed as T) : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer2);
      opts.signal?.removeEventListener('abort', onAbort2);
    }

  } finally {
    try { opts.onCost?.(tracker.costUsd()); } catch { /* 记账回调异常不影响主结果 */ }
  }
}
