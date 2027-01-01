/**
 * 圆桌默认模型调用器（双协议：Anthropic Messages SSE 与 OpenAI Chat Completions）。
 * 从 deliberate.ts 拆出，保证 deliberate 编排文件行数只减不增；每次发言动态读 getRouterConfigStatus().protocol，
 * 用户在设置里切换协议后无需重启即可生效。本文件只 import type 自 deliberate.ts，不构成值级循环依赖。
 */
import type { Usage } from '@migor/agentia';
import { createConfiguredModelClient } from './model-client-factory.js';
import { getRouterConfigStatus, currentRouterApiKey } from '../settings/router-config.js';
import { fallbackModelsFor } from './model-chain.js';
import type { CallModelOutput, RoundtableCallModel } from './deliberate.js';

interface MessageUsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

function usageOfMessage(u: MessageUsageLike | undefined): Usage | undefined {
  if (!u) return undefined;
  return {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
  };
}


/** 发言轻清洗：原生 Text 不解析 markdown，去掉 ** 加粗与反引号，保留换行和列表 */
export function cleanSpeechText(raw: string): string {
  return raw.replace(/\*\*/g, '').replace(/`/g, '').trim();
}

/**
 * 默认圆桌模型调用：直接走 Anthropic Messages SSE（与 agentia 同一套 ANTHROPIC_* / AGENTIA_MODEL 环境变量）。
 * 为什么不用 createAnthropicClient：它不发送 temperature / thinking 参数，而部分兼容网关默认给模型开长思考，
 * 思考块会把 max_tokens 吃光导致正文为空（实测 kimi-k2.5 在 4096 max_tokens 下 70% 的发言在思考里耗尽额度）。
 * 这里显式 `temperature: 0.6` + `thinking: { type: 'disabled' }`（非思考模式原生要求 0.6）：
 * - 实测单次发言 ~6s 出正文（原来 ~50s）；
 * - 若上游（如官方 Anthropic 或自定义网关）不认这两个参数返回 400，自动去掉这两个字段回退一次（maxTokens 提到 8192 防思考吃额度）。
 */
function anthropicRoundtableCall(model: string): RoundtableCallModel {
  const modelsToTry = [model, ...fallbackModelsFor(model)];
  return async ({ system, prompt, maxTokens, signal }) => {
    const baseURL = (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
    const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
    const temperature = Number(process.env.SUPERDESK_ROUNDTABLE_TEMPERATURE ?? '0.6');
    const baseBody: Record<string, unknown> = {
      max_tokens: maxTokens,
      stream: true,
      system,
      messages: [{ role: 'user', content: prompt }],
    };
    const withExtra: Record<string, unknown> = {
      ...baseBody,
      temperature: Number.isFinite(temperature) ? temperature : 0.6,
      thinking: { type: 'disabled' },
    };

    const post = async (m: string, body: Record<string, unknown>): Promise<Response> =>
      fetch(`${baseURL}/v1/messages`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          ...(apiKey ? { 'x-api-key': apiKey, authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ ...body, model: m }),
        ...(signal ? { signal } : {}),
      });

    let lastErr: unknown = null;
    for (let idx = 0; idx < modelsToTry.length; idx++) {
      if (signal?.aborted) break;
      const m = modelsToTry[idx]!;
      try {
        let res = await post(m, withExtra);
        if (res.status === 400) {
          // 上游可能不接受 temperature 或 thinking 参数：去掉扩展字段重试，并放宽 token 上限给思考留空间
          await res.arrayBuffer().catch(() => undefined);
          res = await post(m, { ...baseBody, max_tokens: Math.max(maxTokens, 8192) });
        }
        if (!res.ok) {
          const status = res.status;
          const detail = (await res.text().catch(() => '')).slice(0, 300);
          const httpErr = new Error(`模型请求失败（HTTP ${status}）：${detail || res.statusText}`);
          if (idx + 1 < modelsToTry.length && [401, 403, 429, 500, 502, 503, 529].includes(status) && !signal?.aborted) {
            lastErr = httpErr;
            console.warn(`[roundtable] 模型 ${m} 返回 HTTP ${status}，切换备用模型 ${modelsToTry[idx + 1]}`);
            continue;
          }
          throw httpErr;
        }

        if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
          return await readSseRoundtable(res);
        }
        // 少数网关忽略 stream=true 直接回 JSON
        const body = (await res.json()) as { content?: Array<{ type?: string; text?: string }>; usage?: MessageUsageLike; stop_reason?: string };
        const text = (body.content ?? [])
          .map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
          .filter(Boolean)
          .join('\n');
        return finishRoundtableText(text, body.usage, body.stop_reason);
      } catch (e) {
        lastErr = e;
        if (signal?.aborted || idx + 1 >= modelsToTry.length) throw e;
        if (e instanceof Error && /模型请求失败（HTTP (400|404)）/.test(e.message)) throw e;
        console.warn(`[roundtable] 模型 ${m} 调用异常，尝试备用模型 ${modelsToTry[idx + 1]}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    throw lastErr ?? new Error('圆桌模型调用失败');
  };
}

async function readSseRoundtable(res: Response): Promise<CallModelOutput> {
  if (!res.body) throw new Error('模型流式响应没有 body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  let stopReason = '';
  const usage: MessageUsageLike = {};

  const handleLine = (line: string) => {
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') return;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = ev.type;
    if (type === 'error') {
      throw new Error(`模型流内错误：${JSON.stringify(ev.error ?? ev).slice(0, 240)}`);
    } else if (type === 'message_start') {
      const msg = ev.message as { usage?: MessageUsageLike } | undefined;
      if (msg?.usage) Object.assign(usage, msg.usage);
    } else if (type === 'content_block_delta') {
      const d = ev.delta as { type?: string; text?: string } | undefined;
      if (d?.type === 'text_delta' && typeof d.text === 'string') text += d.text;
    } else if (type === 'message_delta') {
      const d = ev.delta as { stop_reason?: string } | undefined;
      if (d?.stop_reason) stopReason = d.stop_reason;
      if (ev.usage) Object.assign(usage, ev.usage as MessageUsageLike);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      handleLine(buf.slice(0, nl).replace(/\r$/, ''));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
    }
  }
  buf += decoder.decode();
  for (const line of buf.split('\n')) handleLine(line);
  return finishRoundtableText(text, usage, stopReason);
}

function finishRoundtableText(rawText: string, usage: MessageUsageLike | undefined, stopReason: string | undefined): CallModelOutput {
  const text = cleanSpeechText(rawText);
  // 即使 stop_reason=max_tokens，只要正文非空也收下这段有效发言（不要整段作废）
  if (!text) throw new Error(`模型没有返回正文（stop_reason=${stopReason || 'unknown'}）`);
  return { text, ...(usageOfMessage(usage) ? { usage: usageOfMessage(usage)! } : {}) };
}

/**
 * OpenAI 兼容协议圆桌发言（/v1/chat/completions，非流式语义收集全文与 usage）：
 * 优先使用设置面板配置的模型与备用模型链，不再触碰 ANTHROPIC_* 环境变量；支持外部 signal 取消。
 */
function openAIRoundtableCall(defaultModel: string): RoundtableCallModel {
  return async ({ system, prompt, maxTokens, signal }) => {
    const st = getRouterConfigStatus();
    const apiKey = currentRouterApiKey() || undefined;
    const preferred = st.model?.trim() ?? '';
    const primary = preferred && (!defaultModel || defaultModel.startsWith('claude-')) ? preferred : (defaultModel || preferred);
    if (!primary) throw new Error('未配置圆桌主模型');
    const modelsToTry = [primary, ...st.fallbackModels.filter((m) => m && m !== primary)];
    const timeoutMs = 120_000;
    const client = createConfiguredModelClient({
      protocol: 'openai',
      baseURL: st.baseUrl,
      ...(apiKey ? { apiKey } : {}),
      timeoutMs,
    });
    let lastErr: unknown = null;
    for (let idx = 0; idx < modelsToTry.length; idx++) {
      if (signal?.aborted) break;
      const m = modelsToTry[idx]!;
      try {
        const stream = client.messages.stream({
          model: m,
          max_tokens: maxTokens,
          system,
          messages: [{ role: 'user', content: prompt }],
          ...(signal ? { signal } : {}),
        });
        let deltaText = '';
        stream.on('text', (d) => { deltaText += d; });
        const msg = await stream.finalMessage();
        const fromBlocks = (Array.isArray(msg.content) ? msg.content : [])
          .filter((b) => b && (b as { type?: string }).type === 'text' && typeof (b as { text?: unknown }).text === 'string')
          .map((b) => (b as { text: string }).text)
          .join('\n');
        const text = cleanSpeechText(fromBlocks || deltaText);
        if (!text) throw new Error('模型返回空正文');
        const u = msg.usage as MessageUsageLike | undefined;
        const usage = usageOfMessage(u);
        return { text, ...(usage ? { usage } : {}) };
      } catch (e) {
        lastErr = e;
        if (signal?.aborted || idx + 1 >= modelsToTry.length) throw e;
        console.warn(`[roundtable] OpenAI 模型 ${m} 调用异常，尝试备用模型 ${modelsToTry[idx + 1]}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    throw lastErr ?? new Error('圆桌模型调用失败');
  };
}

/** 默认圆桌模型入口：按当前主模型配置协议分流（OpenAI 兼容或 Anthropic） */
export function defaultRoundtableCallModel(model: string): RoundtableCallModel {
  return async (input) => {
    const protocol = getRouterConfigStatus().protocol;
    return protocol === 'openai' ? openAIRoundtableCall(model)(input) : anthropicRoundtableCall(model)(input);
  };
}
