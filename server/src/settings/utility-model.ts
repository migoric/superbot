/**
 * Utility Model（后台轻量模型）分层调用：
 * - 用途：后台经验提炼、技能提案蒸馏、夜间整理等非用户前台交互任务；
 * - 模型选择：显式 opts.model > env SUPERDESK_UTILITY_MODEL > 设置面板 utilityModel >（仅 allowMainFallback 时）主 Router 模型；
 * - 成本纪律：后台自动任务默认 allowMainFallback=false —— 未配置专用轻量模型时返回 null，由调用方走零 token 的确定性规则降级，
 *   绝不悄悄拿昂贵主模型在后台狂烧 token；用户主动点击「提炼/生成提案」时可传 allowMainFallback=true 借用当前已配模型。
 * - 直连复用 runtime/acceptance.ts 的 anthropicTextModel（非流式、thinking disabled、带超时与温度兼容重试）。
 */
import { anthropicTextModel } from '../runtime/acceptance.js';
import { getAppSettings } from './settings.js';
import { getRouterConfigStatus } from './router-config.js';

export interface UtilityCompleteOptions {
  system?: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** 未配专用 utility model 时是否允许回退主模型（仅用户显式触发的动作传 true） */
  allowMainFallback?: boolean;
  model?: string;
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
    configured: resolved.dedicated || Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
    mainModel,
  };
}

export async function utilityComplete(prompt: string, opts: UtilityCompleteOptions = {}): Promise<string | null> {
  const resolved = resolveUtilityModel(opts);
  if (!resolved.model) return null;
  const call = anthropicTextModel();
  try {
    const text = await call({
      model: resolved.model,
      timeoutMs: Math.max(2_000, Math.min(60_000, opts.timeoutMs ?? 25_000)),
      maxTokens: Math.max(128, Math.min(4_096, opts.maxTokens ?? 900)),
      system: opts.system ?? '你是简洁可靠的后台助手，严格按要求输出。',
      prompt,
    });
    return typeof text === 'string' && text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}
