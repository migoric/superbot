/**
 * 上下文与成本预算护栏装配（复用 @migor/agentia 原生原语）。
 *
 * 分层原则（已对照 agentia@0.11.3 源码核实）：
 * - `contextPolicy` 只作用于 Router 主循环（框架刻意不把应用级 contextPolicy 传进子循环）；
 * - `maxToolResultChars` / `maxTotalTokens` / `maxCostUsd` 经 forwardToolContext 透传进各级子循环，
 *   且 `maxTotalTokens` 按主+子共享 recorder 的累计账单口径判定；
 * - 不在 Router 全局设短 `toolTimeoutMs`：它会同时套在 @SubAgent 和 code_agent 外层包装器上，
 *   把正常需要数分钟的子代理/编程任务中途杀掉。挂死保护只下放到内置 API 编程循环的内层工具上
 *   （内层 bash 自身上限 120s，外层 toolTimeoutMs 给 130s 余量，只在工具自身超时也失效时兜底）。
 */
import { createBudgetPolicy, type ContextPolicy } from '@migor/agentia';
import { anthropicTextModel } from './acceptance.js';
import { currentPrimaryModel, fallbackModelsFor } from '../router/model-chain.js';

export function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function envPositiveNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** 压缩摘要器：把超预算的旧前缀浓缩成保留目标/来源/结论/未决事项的事实摘要；失败由框架降级回 context editing */
function makeSummarizer(): (historyText: string) => Promise<string> {
  const callModel = anthropicTextModel();
  return async (historyText: string) => {
    const model = process.env.SUPERDESK_COMPACT_MODEL?.trim() || fallbackModelsFor(currentPrimaryModel())[0] || currentPrimaryModel();
    const bounded =
      historyText.length > 70_000
        ? `${historyText.slice(0, 32_000)}\n\n…（中段省略）…\n\n${historyText.slice(-36_000)}`
        : historyText;
    return callModel({
      model,
      timeoutMs: 30_000,
      maxTokens: 1600,
      system:
        '你是上下文压缩器。把给定的 agent 旧对话与工具往来压缩成一份精炼中文备忘（不超过 700 字），必须保留：' +
        '1) 用户本轮原始目标与明确约束；2) 已查证的关键事实、数字、文件绝对路径、URL 来源；' +
        '3) 已执行过的有副作用操作及结果（避免重复执行）；4) 已排除的错误路径与未决事项。' +
        '只输出备忘正文，不要客套话，不要编造原文没有的事实。',
      prompt: `请压缩以下对话与工具记录：\n\n${bounded}`,
    });
  };
}

/** Router 主循环上下文策略：超预算先丢旧工具对（保留最近 keepToolPairs 对），仍超再压缩旧前缀（带滞回） */
export function routerContextPolicy(): ContextPolicy {
  const opts = {
    budgetTokens: envPositiveInt('SUPERDESK_CONTEXT_BUDGET_TOKENS', 80_000),
    keepToolPairs: envPositiveInt('SUPERDESK_KEEP_TOOL_PAIRS', 6),
    keepRecent: envPositiveInt('SUPERDESK_COMPACT_KEEP_RECENT', 16),
    editBeforeCompact: true,
    compactEvery: 3,
  };
  if (process.env.SUPERDESK_COMPACT_SUMMARY === '0') return createBudgetPolicy(opts);
  return createBudgetPolicy({ ...opts, summarize: makeSummarizer() });
}

/** 单条工具结果回模型的字符上限（透传进子循环；只截给模型看的内容，不影响副作用与 trace） */
export function routerMaxToolResultChars(): number {
  return envPositiveInt('SUPERDESK_MAX_TOOL_RESULT_CHARS', 24_000);
}

/**
 * 单次 run 的累计 token / 成本硬顶（主+子共享账单，防失控）。
 * 默认 token 兜底额度很宽（交互 2M / 定时自动化 1M），只拦失控循环，不影响正常任务；
 * maxCostUsd 默认不强制开启（未定价模型成本恒 0），可通过环境变量按美元显式开启。
 */
export function routerRunBudgets(taskSource?: string): { maxTotalTokens: number; maxCostUsd?: number } {
  const auto = taskSource === 'automation';
  const maxTotalTokens = auto
    ? envPositiveInt('SUPERDESK_AUTOMATION_MAX_TOKENS', 1_000_000)
    : envPositiveInt('SUPERDESK_TASK_MAX_TOKENS', 2_000_000);
  const maxCostUsd = envPositiveNumber(auto ? 'SUPERDESK_AUTOMATION_MAX_COST_USD' : 'SUPERDESK_TASK_MAX_COST_USD');
  return { maxTotalTokens, ...(maxCostUsd !== undefined ? { maxCostUsd } : {}) };
}

/** 内置 API 编程 Agent（runAgent 直连循环）的上下文/截断/挂死/预算护栏 */
export function apiCoderRunPolicy(): {
  contextPolicy: ContextPolicy;
  maxToolResultChars: number;
  toolTimeoutMs: number;
  maxTotalTokens: number;
} {
  return {
    contextPolicy: createBudgetPolicy({
      budgetTokens: envPositiveInt('SUPERDESK_CODE_CONTEXT_BUDGET_TOKENS', 100_000),
      keepToolPairs: envPositiveInt('SUPERDESK_CODE_KEEP_TOOL_PAIRS', 10),
      keepRecent: 20,
      editBeforeCompact: true,
    }),
    maxToolResultChars: envPositiveInt('SUPERDESK_CODE_MAX_TOOL_RESULT_CHARS', 20_000),
    toolTimeoutMs: envPositiveInt('SUPERDESK_CODE_TOOL_TIMEOUT_MS', 130_000),
    maxTotalTokens: envPositiveInt('SUPERDESK_CODE_MAX_TOKENS', 3_000_000),
  };
}
