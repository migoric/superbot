/**
 * Utility Model（后台轻量模型）分层调用：
 * - 用途：后台经验提炼、技能提案蒸馏、夜间整理等非用户前台交互任务；
 * - 模型选择：显式 opts.model > env SUPERDESK_UTILITY_MODEL > 设置面板 utilityModel >（仅 allowMainFallback 时）主 Router 模型；
 * - 成本纪律：后台自动任务默认 allowMainFallback=false —— 未配置专用轻量模型时返回 null，由调用方走零 token 的确定性规则降级，
 *   绝不悄悄拿昂贵主模型在后台狂烧 token；用户主动点击「提炼/生成提案」时可传 allowMainFallback=true 借用当前已配模型。
 * - 直连复用 runtime/acceptance.ts 的 anthropicTextModel（非流式、thinking disabled、带超时与温度兼容重试）。
 */
import type { JsonSchema } from '@migor/agentia';
import { anthropicTextModel } from '../runtime/acceptance.js';
import { createConfiguredModelClient, localModelPriceOverride, textModelFromClient } from '../router/model-client-factory.js';
import { completeStructured } from '../runtime/structured-complete.js';
import { estimateTextCallCostUsd } from '../runtime/cost-ledger.js';
import { getAppSettings } from './settings.js';
import { currentRouterApiKey, getRouterConfigStatus } from './router-config.js';

export interface UtilityCompleteOptions {
  system?: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** 未配专用 utility model 时是否允许回退主模型（仅用户显式触发的动作传 true） */
  allowMainFallback?: boolean;
  model?: string;
  /** 调用完成后回报本次成本（美元，按真实或字符估算+未定价兜底），供自动进化预算账本记账 */
  onCost?: (costUsd: number) => void;
}

export function resolveUtilityModel(opts: Pick<UtilityCompleteOptions, 'model' | 'allowMainFallback'> = {}): {
  model: string;
  dedicated: boolean;
} {
  const explicit = opts.model?.trim() || process.env.SUPERDESK_UTILITY_MODEL?.trim() || getAppSettings().utilityModel?.trim();
  if (explicit) return { model: explicit, dedicated: true };
  if (opts.allowMainFallback) {
    const main = getRouterConfigStatus().model || process.env.AGENTIA_MODEL?.trim() || '';
    if (main) return { model: main, dedicated: false };
  }
  return { model: '', dedicated: false };
}

export function getUtilityModelStatus(): { model: string; dedicated: boolean; configured: boolean; mainModel: string } {
  const resolved = resolveUtilityModel({ allowMainFallback: false });
  const mainModel = getRouterConfigStatus().model || process.env.AGENTIA_MODEL || '';
  return {
    model: resolved.model || mainModel,
    dedicated: resolved.dedicated,
    configured: resolved.dedicated || Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) || getRouterConfigStatus().configured,
    mainModel,
  };
}

export async function utilityComplete(prompt: string, opts: UtilityCompleteOptions = {}): Promise<string | null> {
  const resolved = resolveUtilityModel(opts);
  if (!resolved.model) return null;
  const routerCfg = getRouterConfigStatus();
  const timeoutMs = Math.max(2_000, Math.min(60_000, opts.timeoutMs ?? 25_000));
  const call = routerCfg.protocol === 'openai'
    ? textModelFromClient(createConfiguredModelClient({
        protocol: 'openai',
        baseURL: routerCfg.baseUrl,
        ...(currentRouterApiKey() ? { apiKey: currentRouterApiKey() } : {}),
        timeoutMs,
      }))
    : anthropicTextModel();
  try {
    const text = await call({
      model: resolved.model,
      timeoutMs,
      maxTokens: Math.max(128, Math.min(4_096, opts.maxTokens ?? 900)),
      system: opts.system ?? '你是简洁可靠的后台助手，严格按要求输出。',
      prompt,
    });
    const clean = typeof text === 'string' && text.trim() ? text.trim() : null;
    if (clean && opts.onCost) {
      opts.onCost(estimateTextCallCostUsd({ model: resolved.model, promptChars: prompt.length, outputChars: clean.length }));
    }
    return clean;
  } catch {
    return null;
  }
}

/** 基于 agentia resultSchema 的结构化轻量模型调用（优先 submit_result，失败自动走带 schema 校验的文本兜底） */
export async function utilityCompleteStructured<T>(
  prompt: string,
  opts: UtilityCompleteOptions & { schema: JsonSchema },
): Promise<T | undefined> {
  const resolved = resolveUtilityModel(opts);
  if (!resolved.model) return undefined;
  const routerCfg = getRouterConfigStatus();
  const key = currentRouterApiKey();
  return completeStructured<T>({
    system: opts.system ?? '你是严谨的后台助手，严格按要求提交结构化结果。',
    prompt,
    model: resolved.model,
    schema: opts.schema,
    protocol: routerCfg.protocol,
    baseURL: routerCfg.baseUrl,
    ...(key ? { apiKey: key } : {}),
    maxTokens: Math.max(128, Math.min(4_096, opts.maxTokens ?? 1_000)),
    timeoutMs: Math.max(2_000, Math.min(60_000, opts.timeoutMs ?? 25_000)),
    priceOverrides: localModelPriceOverride(routerCfg.baseUrl, resolved.model),
    ...(opts.onCost ? { onCost: opts.onCost } : {}),
  });
}
