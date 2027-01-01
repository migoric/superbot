/**
 * Router 顶层执行包装（AppCallable）：圆桌直通 / 模型冷却熔断 / 无副作用失败自动降级 /
 * 交付前证据包复核 / 挣扎信号观测。通过 getApp() 动态读取最新 Router 实例，重建后立即生效。
 */
import { createHash } from 'node:crypto';
import { attachScore, runSummary, struggleSignals, type Trace } from '@migor/agentia';
import type { AppCallable } from '@migor/agentia';
import { createConfiguredModelClient } from './model-client-factory.js';
import { currentRouterApiKey, getRouterConfigStatus, type RouterConfigStatus } from '../settings/router-config.js';
import { envPositiveInt } from '../runtime/budget.js';
import type { MacBridge } from '../bridge/mac.js';
import { localBridgeAvailable } from '../bridge/mac.js';
import { abortChildrenForToken, pushLiveText, pushLiveThinking } from '../tasks/live.js';
import { mockRoundtableModel, readDeliberateSeed, runRoundtable } from './deliberate.js';
import { mockBridge, mockClient } from '../mock.js';
import { actualModelFromResult, fallbackModelsFor, isModelChannelError, isSideEffectFreeFailure, nativeFallbackLinks } from './model-chain.js';
import { ModelCircuitBreaker } from '../runtime/resource-scheduler.js';
import { routerRunBudgets } from '../runtime/budget.js';
import { runtime } from '../runtime/index.js';
import {
  deriveAcceptanceCriteria, shouldSkipModelReview, toolNamesFromResult, verifyDelivery,
} from '../runtime/acceptance.js';
import { buildEvidencePack } from '../runtime/evidence.js';
import { summarizeRunStruggle } from '../runtime/loop-guard.js';
import { taskViewOf } from '../tasks/task-view.js';
import { subagentFallbackFinalText } from './final-text-fallback.js';

/**
 * 识别「网页新闻/快讯汇总」轻量意图（硬通道）：这类任务要求 30–60s 内直出精炼简报，
 * 不应倒手慢思考子代理或写几千字研究报告。本地文件/编程/git 相关一律排除，防误伤。
 */
export function isQuickNewsTask(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 90) return false;
  if (/代码|仓库|commit|PR\b|issue|bug|测试|本地文件|目录|git|工作区|论文|paper|深度调研|深度分析/i.test(t)) return false;
  const topic = /新闻|资讯|动态|头条|快讯|简报/.test(t);
  const freshness = /今天|今日|最新|近期|最近|现在|当下|刚刚|拉一下|总结一下|汇总/.test(t);
  return topic && freshness;
}

export function createRouterCallable(opts: {
  getApp: () => AppCallable;
  macBridge: MacBridge;
  modelBreaker: ModelCircuitBreaker;
  mock: boolean;
}): AppCallable {
  const { getApp, macBridge, modelBreaker } = opts;
  const MOCK = opts.mock;
  // 按当前主模型配置（Anthropic 或 OpenAI 协议）构造带单次请求超时的共享 client（子代理 ctx.client 与 fallback 环复用它）；
  // 配置变更时缓存键变化自动切新 client，无需重启服务。
  const sharedClients = new Map<string, ReturnType<typeof createConfiguredModelClient>>();
  const getSharedTimeoutClient = (cfg: RouterConfigStatus, apiKey: string): ReturnType<typeof createConfiguredModelClient> => {
    const timeoutMs = envPositiveInt('SUPERDESK_LLM_REQUEST_TIMEOUT_MS', 120_000);
    const keyHash = createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
    const cacheKey = `${cfg.protocol}|${cfg.baseUrl}|${keyHash}|${timeoutMs}`;
    let client = sharedClients.get(cacheKey);
    if (!client) {
      if (sharedClients.size >= 6) sharedClients.clear();
      client = createConfiguredModelClient({
        protocol: cfg.protocol,
        baseURL: cfg.baseUrl,
        ...(apiKey ? { apiKey } : {}),
        timeoutMs,
      });
      sharedClients.set(cacheKey, client);
    }
    return client;
  };
  // agentia 0.11.4 起 RunPolicyInput 原生声明 onThinking；beforeFlush 仍在 ExecuteRunOptions
  // （run 层把入参透传给 executeRun，故仅这一项需要附加声明）。
  type RouterRunOptions = NonNullable<Parameters<AppCallable['run']>[1]> & {
    beforeFlush?: (trace: Trace, result: unknown) => void | Promise<void>;
  };
  const callable: AppCallable = {
    name: getApp().name,
    run: async (messages, opts?: RouterRunOptions) => {
      const runToken = typeof opts?.blackboard?.runToken === 'string' ? opts.blackboard.runToken : undefined;
      const onAbort = (): void => abortChildrenForToken(runToken);
      if (opts?.signal) {
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        const deliberateSeed = readDeliberateSeed(opts?.blackboard?.deliberate);
        if (deliberateSeed) {
          const rawTopic = messages
            .map((m) => (typeof m.content === 'string' ? m.content : ''))
            .filter(Boolean)
            .join('\n');
          const topic = rawTopic.replace(/^@\S+\s+/, '') || rawTopic;
          const contextText = typeof opts?.blackboard?.contextText === 'string' ? opts.blackboard.contextText : undefined;
          const result = await runRoundtable({
            seed: deliberateSeed,
            topic,
            ...(contextText ? { contextText } : {}),
            ...(opts?.signal ? { signal: opts.signal } : {}),
            ...(MOCK ? { callModel: mockRoundtableModel } : {}),
          });
          runtime().audit.append({
            traceId: result.trace.traceId,
            actor: 'agent',
            action: result.stopReason === 'end_turn' ? `圆桌定稿：${topic.slice(0, 48)}` : `圆桌未收敛（${result.stopReason}）：${topic.slice(0, 40)}`,
            decision: 'record',
            detail: { participants: deliberateSeed.botIds.length, rounds: deliberateSeed.critiqueRounds + 2 },
          });
          return {
            run: { runId: result.trace.traceId, status: result.stopReason === 'end_turn' ? 'succeeded' : 'failed' },
            result,
          };
        }
        const bridge = MOCK ? mockBridge : localBridgeAvailable() ? macBridge : undefined;
        const routerCfg = getRouterConfigStatus();
        const primaryModel = routerCfg.model || process.env.AGENTIA_MODEL?.trim() || 'kimi-k2.5';
        // OpenAI 兼容（尤其本地模型）只用显式配置的备用模型，防止误把默认云端备用模型名发到本地端点
        const fallbackPool = routerCfg.protocol === 'openai' ? routerCfg.fallbackModels : fallbackModelsFor(primaryModel);
        const rawCandidates = MOCK ? [primaryModel] : [primaryModel, ...fallbackPool].slice(0, 3);
        const { usable: modelCandidates, skipped: cooledModels } = MOCK
          ? { usable: rawCandidates, skipped: [] }
          : modelBreaker.filterCandidates(rawCandidates);
        if (cooledModels.length > 0) {
          try {
            runtime().audit.append({
              traceId: runToken ?? 'model-gate',
              actor: 'system',
              action: `零模型门禁：${cooledModels.map((c) => c.model).join('、')} 处于通道冷却期，直接跳过`,
              decision: 'allow',
              detail: { skipped: cooledModels, chosen: modelCandidates },
            });
          } catch { /* 审计异常不阻断 */ }
        }
        const routerMaxIters = Number(process.env.SUPERDESK_ROUTER_MAX_ITERS) || 16;
        const rawTaskText =
          (typeof opts?.blackboard?.taskText === 'string' && opts.blackboard.taskText.trim()) ||
          [...messages].reverse().map((m) => (typeof m.content === 'string' ? m.content : '')).find((s) => s.trim()) || '';
        const quickNews = isQuickNewsTask(rawTaskText);
        const explicitTextTarget = (opts?.blackboard?.routeDecision as { kind?: unknown } | undefined)?.kind === 'target' && !opts?.blackboard?.codeOpts;
        const nowLocalStr = new Date().toLocaleString('zh-CN', { hour12: false });
        const runMessages = quickNews
          ? messages.map((m, idx) =>
              idx === 0 && typeof m.content === 'string'
                ? {
                    ...m,
                    content:
                      `${m.content}\n\n【快讯硬通道（系统强制）】当前本机时间：${nowLocalStr}（无需跑 bash date 查时间）。本轮是轻量新闻快讯：你的工具列表里已有 web_search 和 fetch_webpage，禁止调用 researcher / delegate / bash；请第一轮就直接并行调用 2 次 web_search（中文核心词一次、英文核心词一次，不要抓 RSS 地址），拿到候选摘要后立刻用不超过 600 字中文写一份精炼简报（5–8 条要点，每条一句话带日期与来源链接，末尾一句趋势点评），禁止写长篇研究报告，禁止发起多轮扩搜。`,
                  }
                : m,
            )
          : messages;
        if (quickNews) {
          try {
            runtime().audit.append({
              traceId: runToken ?? 'quick-news',
              actor: 'system',
              action: '快讯硬通道生效：禁派子代理、搜索预算收紧至 6 次、输出限 600 字并跳过模型复核',
              decision: 'allow',
              detail: { taskText: rawTaskText.slice(0, 80) },
            });
          } catch { /* 审计异常不影响执行 */ }
        }
        let out: Awaited<ReturnType<AppCallable['run']>> | undefined;
        let usedFallbackFrom: string | undefined;
        const routerApiKey = currentRouterApiKey();
        for (let i = 0; i < modelCandidates.length; i++) {
          const m = modelCandidates[i]!;
          if (opts?.signal?.aborted) break;
          const runBudgets = routerRunBudgets(typeof opts?.blackboard?.taskSource === 'string' ? opts.blackboard.taskSource : undefined);
          out = await getApp().run(runMessages, {
            ...opts,
            maxTotalTokens: opts?.maxTotalTokens ?? (quickNews ? Math.min(runBudgets.maxTotalTokens, 120_000) : runBudgets.maxTotalTokens),
            ...(opts?.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : runBudgets.maxCostUsd !== undefined ? { maxCostUsd: runBudgets.maxCostUsd } : {}),
            model: m,
            maxIterations: opts?.maxIterations ?? (quickNews ? 5 : explicitTextTarget ? 4 : routerMaxIters),
            client: MOCK ? mockClient : (opts?.client ?? getSharedTimeoutClient(routerCfg, routerApiKey)),
            ...({
              beforeFlush: (trace: Trace) => {
                // 在 sinks 冲刷前挂执行效率分与运行行为读数（metricsSink 聚合进指标；不用作任务成败判据）
                try {
                  const summary = runSummary(trace);
                  const st = struggleSignals(trace);
                  const repeatPenalty = Math.min(0.6, st.repeatedInputs * 0.15);
                  const errorPenalty = Math.min(0.3, Math.max(0, st.toolErrors - 2) * 0.05);
                  const value = Number(Math.max(0, Math.min(1, 1 - repeatPenalty - errorPenalty)).toFixed(2));
                  attachScore(trace, {
                    name: 'run_efficiency',
                    value,
                    source: 'runtime-summary',
                    comment: `工具 ${summary.toolCalls} 次 / 重复 ${st.repeatedInputs} / 工具错 ${st.toolErrors} / 压缩 ${summary.compactions}`,
                  });
                } catch { /* 评分不击穿业务 */ }
              },
            }),
            ...(!MOCK ? { fallbacks: routerCfg.protocol === 'openai' ? routerCfg.fallbackModels.map((fm) => ({ model: fm })).filter((l) => l.model !== m) : nativeFallbackLinks(m, modelBreaker.coolingModelSet()) } : {}),
            onText: (delta: string) => {
              opts?.onText?.(delta);
              if (!MOCK && runToken) pushLiveText(runToken, delta);
            },
            onThinking: (delta: string) => {
              opts?.onThinking?.(delta);
              if (!MOCK && runToken) pushLiveThinking(runToken, delta);
            },
            blackboard: { ...(opts?.blackboard ?? {}), ...(quickNews ? { quickNewsMode: true } : {}), ...(bridge ? { bridge } : {}) },
          });
          if (!MOCK) {
            if (isModelChannelError(out)) {
              const blob = JSON.stringify(out.result?.error ?? out.result?.stopReason ?? '').slice(0, 200);
              modelBreaker.recordFailure(actualModelFromResult(out, m, true), blob);
            } else if (out.result?.stopReason === 'end_turn') {
              modelBreaker.recordSuccess(m);
              modelBreaker.recordSuccess(actualModelFromResult(out, m, false));
            }
          }
          if (i + 1 < modelCandidates.length && !opts?.signal?.aborted && isSideEffectFreeFailure(out)) {
            const nextModel = modelCandidates[i + 1]!;
            console.warn(`[router] 模型 ${m} 通道失败（未执行有副作用工具），自动降级到备用模型 ${nextModel}`);
            usedFallbackFrom = usedFallbackFrom ?? m;
            try {
              runtime().audit.append({
                traceId: out.result?.trace?.traceId ?? runToken ?? 'router-fallback',
                actor: 'system',
                action: `模型自动降级：${m} 调用失败，切换备用模型 ${nextModel}`,
                decision: 'record',
                detail: { from: m, to: nextModel },
              });
            } catch {
              // 审计落盘失败不阻断主流程降级
            }
            await new Promise((r) => setTimeout(r, 500));
            continue;
          }
          break;
        }
        if (out && usedFallbackFrom && out.result && out.result.stopReason === 'end_turn') {
          taskViewOf(out.result).modelFallbackFrom = usedFallbackFrom;
        }
        // 交付前自检：规则检查（空正文/未完成占位/超字数）+ 真实模式下一次轻量模型复核（纯文本不过可自动修订一次，绝不重跑工具）
        if (out && out.result && !deliberateSeed && (out.run?.status === 'succeeded' || out.result.stopReason === 'end_turn')) {
          try {
            const resObj = taskViewOf(out.result);
            const bb = opts?.blackboard ?? {};
            const taskText =
              typeof bb.taskText === 'string' && bb.taskText
                ? bb.taskText
                : messages.map((m) => (typeof m.content === 'string' ? m.content : '')).filter(Boolean).join('\n').slice(0, 4000);
            const criteria = Array.isArray(bb.acceptanceCriteria)
              ? bb.acceptanceCriteria.filter((x): x is string => typeof x === 'string').slice(0, 4)
              : deriveAcceptanceCriteria(taskText);
            const pack = buildEvidencePack(resObj);
            const toolNames = toolNamesFromResult(resObj);
            const routeDecisionBb = bb.routeDecision as { hardCode?: unknown; codeOpts?: { mode?: string } } | undefined;
            const hardRouteBb = bb.codeHardRoute as { hard?: unknown } | undefined;
            const requireTools = (routeDecisionBb ? routeDecisionBb.hardCode === true : hardRouteBb?.hard === true) ? ['code_agent'] : [];
            const rawFinalText = typeof resObj.finalText === 'string' ? resObj.finalText : '';
            const finalTextNow = rawFinalText.trim() ? rawFinalText : subagentFallbackFinalText(resObj);
            const verified = await verifyDelivery({
              taskText,
              finalText: finalTextNow,
              criteria,
              ...(typeof bb.taskSource === 'string' ? { source: bb.taskSource } : {}),
              toolNames,
              evidenceText: pack.text,
              evidenceSources: pack.sources,
              grounding: pack.grounding,
              ...(requireTools.length > 0 ? { requireTools } : {}),
              ...( (routeDecisionBb?.codeOpts?.mode ?? (bb.codeOpts as { mode?: string } | undefined)?.mode) === 'plan' ? { planMode: true } : {}),
              skipModelReview: quickNews || shouldSkipModelReview({
                taskText,
                finalText: finalTextNow,
                criteria,
                toolNames,
                grounding: pack.grounding,
                ...(requireTools.length > 0 ? { requireTools } : {}),
              }),
              ...(MOCK ? { mock: true } : {}),
              ...(opts?.signal ? { signal: opts.signal } : {}),
            });
            resObj.finalText = verified.finalText;
            resObj.verification = verified.verification;
            // 把真实验收结论挂到 trace 根（持久化在 TaskRecord.result.trace 上，可供 harvest/回放按质量筛选）
            if ((verified.verification.status === 'passed' || verified.verification.status === 'issues_found') && resObj.trace && typeof resObj.trace === 'object') {
              try {
                attachScore(resObj.trace as Trace, {
                  name: 'acceptance',
                  value: verified.verification.status === 'passed' ? 1 : 0,
                  source: 'delivery-gate',
                  ...(verified.verification.notes ? { comment: verified.verification.notes.slice(0, 200) } : {}),
                });
              } catch { /* 忽略 */ }
            }
            if (verified.verification.status !== 'skipped' || verified.verification.revised) {
              try {
                runtime().audit.append({
                  traceId: runToken ?? 'acceptance',
                  actor: 'system',
                  action: `交付自检：${verified.verification.status}${verified.verification.revised ? '（已自动修订）' : ''}`,
                  decision: verified.verification.status === 'passed' ? 'allow' : 'confirm',
                  detail: { status: verified.verification.status, issues: verified.verification.issues, mode: verified.verification.mode },
                });
              } catch { /* 审计异常不影响交付 */ }
            }
          } catch {
            // 自检层自身异常绝不拖挂已完成的交付
          }
        }
        // 挣扎信号汇总（struggleSignals）与预算护栏触发审计：可观测、可归因，不改变引擎原生 stopReason
        if (out?.result) {
          try {
            const resObj = taskViewOf(out.result);
            const struggle = summarizeRunStruggle(resObj.trace);
            if (struggle) {
              resObj.struggle = struggle;
              if (struggle.notable) {
                const ver = resObj.verification as { notes?: string } | undefined;
                if (ver && typeof ver === 'object') {
                  const tag = `执行效率提示：本轮有 ${struggle.repeatedInputs} 次重复工具调用${struggle.toolErrors >= 3 ? `、${struggle.toolErrors} 次工具报错` : ''}`;
                  ver.notes = ver.notes ? `${ver.notes}；${tag}` : tag;
                }
                runtime().audit.append({
                  traceId: resObj.trace && typeof (resObj.trace as { traceId?: string }).traceId === 'string' ? (resObj.trace as { traceId: string }).traceId : (runToken ?? 'struggle'),
                  actor: 'system',
                  action: `执行挣扎信号：重复工具调用 ${struggle.repeatedInputs} 次 / 工具报错 ${struggle.toolErrors} 次`,
                  decision: 'record',
                  detail: { repeatedInputs: struggle.repeatedInputs, toolErrors: struggle.toolErrors, toolRecoveries: struggle.toolRecoveries, rereadsAfterCompaction: struggle.rereadsAfterCompaction },
                });
              }
            }
            if (resObj.stopReason === 'budget_exceeded') {
              runtime().audit.append({
                traceId: runToken ?? 'budget',
                actor: 'system',
                action: '预算护栏触发：本次任务累计 token/费用达到上限，已安全停止后续工具调用',
                decision: 'record',
                detail: { stopReason: out.result.stopReason, usage: (resObj.trace as { totalUsage?: unknown } | undefined)?.totalUsage ?? null },
              });
            }
          } catch { /* 观测增强不阻断交付 */ }
        }
        return out!;
      } finally {
        opts?.signal?.removeEventListener('abort', onAbort);
      }
    },
  };

  return callable;
}
