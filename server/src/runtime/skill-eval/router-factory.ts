/**
 * 隔离评测 Router 装配工厂：
 *
 * 与线上 `buildRouter()` 保持同一套 system 骨架、contextPolicy、maxToolResultChars 与工具菜单结构，
 * 但做四处刻意的隔离（评测绝不能污染线上运行态）：
 * 1. providers 中副作用工具替换为内存沙盒桩（`eval-stubs.ts`），只保留真实 `SkillTools`；
 * 2. `tools: []` 不挂真实 MCP 外部工具、`claudeDir` 由调用方传空目录隔离本机无关技能；
 * 3. 不接 `sharedMetricsSink`（不污染线上 Prometheus 指标）、不接 `liveStepMiddleware`（不往实时看板塞假步骤）；
 * 4. 网关审计用纯内存 `AuditLog`、loopGuard 触发不写线上 feedback 账本、不抢线上 `sharedResourceLocks`。
 *
 * 本文件零 `runtime()` 全局访问、零真实 `buildRouter` 修改，线上默认装配路径完全不变。
 */
import { SystemPrompt, createApp, type AppCallable, type Provider } from '@migor/agentia';
import { providers as baseProviders } from '../../router/registry.js';
import { ROUTER_SYSTEM, superdeskPricing } from '../../router/router.js';
import { routerContextPolicy, routerMaxToolResultChars } from '../budget.js';
import { createLoopGuardMiddleware } from '../loop-guard.js';
import { createReportEnvelopeMiddleware } from '../report-envelope.js';
import { createCodeAgentContextMiddleware } from '../coding-context-middleware.js';
import { AuditLog } from '../audit.js';
import { ToolGateway } from '../gateway.js';
import { TOOL_RULES } from '../index.js';
import type { SkillCatalog } from '../../tools/skill-catalog.js';
import type { BotDef } from '../../bots/bots.js';
import { createAutoAgentProvider, createAutoAgentCanaryMiddleware, AUTO_AGENT_PROVIDER_TOKEN } from '../../bots/agentia-builder.js';
import { localModelPriceOverride } from '../../router/model-client-factory.js';
import { EvalBuiltinSubagents, EvalResearchTools } from './eval-agent-workers.js';
import {
  EvalCodingTools,
  EvalFileReadTools,
  EvalLocalTools,
  EvalTimerTools,
  EvalWebSearchTools,
  EvalWorkers,
} from './eval-stubs.js';

const TOOL_SOURCES = ['workers', 'local-tools', 'coding-tools', 'skill-tools', 'web-search-tools', 'file-read-tools', 'timer-tools'];

const STUB_BY_TOKEN: Record<string, Extract<Provider, { useClass: unknown }>['useClass']> = {
  workers: EvalWorkers,
  'local-tools': EvalLocalTools,
  'coding-tools': EvalCodingTools,
  'timer-tools': EvalTimerTools,
  'web-search-tools': EvalWebSearchTools,
  'file-read-tools': EvalFileReadTools,
};

export async function createSkillEvalApp(input: {
  catalog: SkillCatalog;
  model: string;
  baseUrl?: string;
  nameSuffix?: string;
  /** 显式挂载到评测 Router 的自动 agentia 子代理（不传 = 不挂任何 auto-agents，天然与线上 bots.json 隔离） */
  autoAgents?: BotDef[];
  autoRosterText?: string;
  /** true 时内置 workers 换为真实 @SubAgent 专员并额外挂沙盒 research-tools（供子代理引用），供 Agent 进化做公平对照 */
  realSubagentWorkers?: boolean;
}): Promise<AppCallable> {
  const evalProviders: Provider[] = baseProviders
    .filter((p) => TOOL_SOURCES.includes(String(p.provide)))
    .map((p) => {
      const stub = STUB_BY_TOKEN[String(p.provide)];
      return stub ? { ...p, useClass: stub } : p;
    });
  const toolSources = [...TOOL_SOURCES];
  if (input.realSubagentWorkers) {
    const wi = evalProviders.findIndex((p) => String(p.provide) === 'workers');
    if (wi >= 0) evalProviders[wi] = { provide: 'workers', useClass: EvalBuiltinSubagents };
    evalProviders.push({ provide: 'research-tools', useClass: EvalResearchTools });
  }
  const autoProvider = input.autoAgents ? createAutoAgentProvider(input.autoAgents) : null;
  if (autoProvider) {
    evalProviders.push(autoProvider);
    toolSources.push(AUTO_AGENT_PROVIDER_TOKEN);
  }
  const basePrice = superdeskPricing() as Record<string, { in: number; out: number; cacheRead?: number; cacheWrite?: number }>;
  if (input.model && !basePrice[input.model]) basePrice[input.model] = { in: 0.28, out: 0.42 };
  Object.assign(basePrice, localModelPriceOverride(input.baseUrl ?? '', input.model));

  const gateway = new ToolGateway({
    audit: new AuditLog({ memoryCap: 1_000 }),
    rules: TOOL_RULES,
  });
  const skillsSummary = input.catalog.promptSummary();

  return createApp({
    name: `superdesk-skill-eval-${input.nameSuffix ?? 'variant'}`,
    providers: evalProviders,
    toolSources,
    tools: [],
    priceOverrides: basePrice,
    contextPolicy: routerContextPolicy({ onRepetition: () => { /* 沙盒内重复触发不写线上 feedback 账本 */ } }),
    maxToolResultChars: routerMaxToolResultChars(),
    maxToolConcurrency: 4,
    traceContent: 'full',
    maxEventChars: 3_000,
    traceLimits: { maxEvents: 4_000 },
    system: new SystemPrompt({ version: `router-skill-eval.1+${skillsSummary.length}+aa.${(input.autoRosterText ?? '').length}` })
      .add('role', ROUTER_SYSTEM(false), true)
      .add('skills', skillsSummary, false)
      .add('autoAgents', input.autoRosterText ?? '', false),
    middleware: [
      ...(input.autoAgents ? [createAutoAgentCanaryMiddleware(() => input.autoAgents ?? [])] : []),
      createLoopGuardMiddleware({ onTrip: () => {} }),
      gateway.asMiddleware(() => `skill-eval:${input.nameSuffix ?? 'run'}`),
      createReportEnvelopeMiddleware(),
      createCodeAgentContextMiddleware(),
    ],
  });
}
