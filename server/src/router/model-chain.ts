/**
 * 模型韧性链：备用模型候选、安全降级判据与面向用户的错误翻译。
 *
 * 两层配合：
 * 1. 单次 run 内：agentia 原生 `fallbacks`（rate_limit/server/timeout/connection 换环，不重复执行工具）；
 * 2. Router 整轮重试：遇到 401/403（如网关 Request not allowed）这类 agentia 判为「不可换环」的错误，
 *    只要还没执行过有副作用的工具（本机操作 / 编程），换候选模型重跑整个 Router run 是零副作用的。
 */
import type { ModelFallbackLink } from '@migor/agentia';

/** 纯文本/只读子代理：内部只用 research-tools（只读文件/目录/git/公开网页）或纯生成，失败后可整轮安全重跑 */
const READONLY_SUBAGENT_TOOLS = new Set(['researcher', 'writer', 'translator', 'delegate']);

export function currentPrimaryModel(): string {
  return process.env.AGENTIA_MODEL?.trim() || 'kimi-k2.5';
}

/** 备用模型候选（不含主模型本身）：环境变量 SUPERDESK_FALLBACK_MODELS 可逗号分隔覆盖 */
export function fallbackModelsFor(primary: string = currentPrimaryModel()): string[] {
  const custom = process.env.SUPERDESK_FALLBACK_MODELS?.trim();
  let list: string[];
  if (custom) {
    list = custom.split(',').map((s) => s.trim()).filter(Boolean);
  } else {
    const base = (process.env.ANTHROPIC_BASE_URL ?? '').toLowerCase();
    // 当前 Kimi 中转网关实测可用的模型：k3d2-flash（约 0.74s）与 k2d8-preview（约 0.85s）
    if (base.includes('kimi.com') || base.includes('moonshot.cn') || !base) {
      list = ['k3d2-flash', 'k2d8-preview'];
    } else {
      list = [];
    }
  }
  const seen = new Set<string>([primary]);
  const out: string[] = [];
  for (const m of list) {
    if (!m || seen.has(m)) continue;
    seen.add(m);
    out.push(m);
  }
  return out;
}

/** 传给 agentia 原生 per-turn fallback 链（排除主模型与正处于熔断冷却的模型，避免内层换环去打冷却名单） */
export function nativeFallbackLinks(
  primary: string = currentPrimaryModel(),
  exclude: ReadonlySet<string> = new Set<string>(),
): ModelFallbackLink[] {
  return fallbackModelsFor(primary)
    .filter((m) => !exclude.has(m))
    .map((model) => ({ model }));
}

/** 从 run trace 里找真正出错/出结果的模型名（用于把熔断记账记到真实模型而不是外层候选名下） */
export function actualModelFromResult(out: unknown, fallbackModel: string, preferError: boolean): string {
  const spans = (out as { result?: { trace?: { spans?: Array<Record<string, unknown>> } } })?.result?.trace?.spans ?? [];
  const llmSpans = spans.filter((s) => s?.kind === 'llm.turn' || s?.kind === 'llm');
  for (let i = llmSpans.length - 1; i >= 0; i--) {
    const s = llmSpans[i]!;
    const attrs = (s.attributes ?? {}) as Record<string, unknown>;
    const model = typeof attrs.model === 'string' ? attrs.model : '';
    if (!model) continue;
    if (!preferError || s.status === 'error') return model;
  }
  return fallbackModel;
}

function errorBlobOf(out: unknown): string {
  try {
    const r = (out as { result?: { error?: unknown; stopReason?: unknown } })?.result;
    return JSON.stringify(r?.error ?? '') + ' ' + String(r?.stopReason ?? '');
  } catch {
    return '';
  }
}

/** 是否属于「换模型/重试可能治好」的模型调用失败（403/401 权限或额度、429 限流、5xx/超时/连接错误） */
export function isModelChannelError(out: unknown): boolean {
  const r = (out as { result?: { stopReason?: string; error?: unknown } })?.result;
  if (r?.stopReason !== 'error' && !r?.error) return false;
  return /403|401|429|Request not allowed|rate_limit|overloaded|timeout|timed out|ECONNRESET|ETIMEDOUT|50[234]|529|authentication|permission/i.test(
    errorBlobOf(out),
  );
}

/** 副作用护栏：只要执行过本机操作 screen_* 或编程 code_agent，就绝不整轮重跑，防止重复点屏/重复改代码 */
export function isSideEffectFreeFailure(out: unknown): boolean {
  if (!isModelChannelError(out)) return false;
  const spans = (out as { result?: { trace?: { spans?: Array<Record<string, unknown>> } } })?.result?.trace?.spans ?? [];
  for (const s of spans) {
    if (s.kind !== 'capability') continue;
    const name = String(s.name ?? '');
    const attrs = (s.attributes ?? {}) as Record<string, unknown>;
    const subagent = typeof attrs.subagent === 'string' ? attrs.subagent : '';
    const toolName = String(attrs.tool ?? '');
    if (READONLY_SUBAGENT_TOOLS.has(name) && !toolName) continue;
    if (subagent && READONLY_SUBAGENT_TOOLS.has(subagent)) continue;
    return false;
  }
  return true;
}

/** 把英文网关错误翻译为用户能立刻行动的中文指引（前端 cleanErrorText 也有一道兜底） */
export function humanizeModelError(raw: string): string {
  if (/Request not allowed|HTTP 403/i.test(raw) && /403|Request not allowed/i.test(raw)) {
    return '模型网关拒绝了本次请求（HTTP 403）：通常是中转网关额度/模型权限受限。已自动尝试备用模型，若仍失败请在本地服务环境变量中调整 AGENTIA_MODEL 或检查网关套餐。';
  }
  if (/HTTP 401|invalid x-api-key|authentication_error/i.test(raw)) {
    return '模型服务鉴权失败（HTTP 401）：API Key 无效或已过期，请检查 ~/.superdesk/env.sh 里的密钥配置。';
  }
  if (/HTTP 429|rate_limit_error|Too Many Requests/i.test(raw)) {
    return '模型请求触发限流（HTTP 429）：请稍等片刻再发，或在环境变量里调低并发。';
  }
  return raw;
}
