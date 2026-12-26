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
  const timeoutMs = Math.max(2_000, opts.timeoutMs ?? 30_000);
  const client = opts.client ?? createConfiguredModelClient({
    protocol: opts.protocol,
    baseURL: opts.baseURL,
    apiKey: opts.apiKey,
    timeoutMs,
  });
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
      maxIterations: 5,
      retry: { maxAttempts: 2 },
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
}
