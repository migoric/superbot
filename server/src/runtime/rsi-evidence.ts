/**
 * RSI 与运行证据链（全部基于 agentia 公开导出 API）：
 * - metricsSink 单例：进程内聚合 run/能力/模型指标与直方图分位（基数自动封顶）；
 * - runSummary / costByCapability / buildRunReport / mergeRunReports：从 trace 纯函数派生行为摘要与单次成本归因；
 * - harvestTraceSkeleton：把失败 trace 的主循环回合转成可粘贴进 defineEval 的骨架字面量（诚实标注占位文本，不冒充成品）。
 */
import {
  metricsSink,
  runSummary,
  costByCapability,
  buildRunReport,
  mergeRunReports,
  struggleSignals,
  type Trace,
  type MetricsSink,
  type RunSummary,
  type CapabilityCost,
  type RunReport,
} from '@migor/agentia';

let sharedMetrics: MetricsSink | null = null;

export function sharedMetricsSink(): MetricsSink {
  if (!sharedMetrics) sharedMetrics = metricsSink({ maxCapabilities: 300, maxModels: 80 });
  return sharedMetrics;
}

export interface TaskInsightsDto {
  traceId: string;
  summary: RunSummary;
  struggle: ReturnType<typeof struggleSignals>;
  capabilityCosts: CapabilityCost[];
  capabilities: Array<{
    capability: string;
    calls: number;
    errors: number;
    totalMs: number;
    maxMs: number;
    tokensTotal: number | null;
    costUsd: number | null;
  }>;
  models: Array<{ model: string; turns: number; tokensTotal: number; costUsd: number | null; unpricedTurns: number }>;
  scores: Array<{ name: string; value: number; source?: string; comment?: string }>;
}

/** 提取一条 trace 根 span 上由 attachScore 写入的评分 */
export function scoresOfTrace(trace: Trace | undefined): TaskInsightsDto['scores'] {
  if (!trace || !Array.isArray(trace.spans)) return [];
  const rootIds = new Set(trace.spans.filter((s) => s.spanId === trace.rootSpanId || s.parentSpanId == null).map((s) => s.spanId));
  const out: TaskInsightsDto['scores'] = [];
  for (const s of trace.spans) {
    if (!rootIds.has(s.spanId)) continue;
    for (const ev of s.events ?? []) {
      if (ev.name !== 'score' || !ev.body || typeof ev.body !== 'object') continue;
      const b = ev.body as { name?: unknown; value?: unknown; source?: unknown; comment?: unknown };
      if (typeof b.name === 'string' && typeof b.value === 'number') {
        out.push({
          name: b.name,
          value: b.value,
          ...(typeof b.source === 'string' ? { source: b.source } : {}),
          ...(typeof b.comment === 'string' ? { comment: b.comment } : {}),
        });
      }
    }
  }
  return out.slice(-12);
}

/** 单任务运行归因（供任务详情「运行归因」面板） */
export function buildTaskInsights(trace: Trace): TaskInsightsDto {
  const report: RunReport = buildRunReport(trace);
  return {
    traceId: trace.traceId,
    summary: runSummary(trace),
    struggle: struggleSignals(trace),
    capabilityCosts: costByCapability(trace),
    capabilities: report.capabilities.slice(0, 15).map((c) => ({
      capability: c.capability,
      calls: c.calls,
      errors: c.errors,
      totalMs: Math.round(c.durationMs.total),
      maxMs: Math.round(c.durationMs.max),
      tokensTotal: c.tokensTotal,
      costUsd: c.costUsd,
    })),
    models: report.models.map((m) => ({
      model: m.model,
      turns: m.turns,
      tokensTotal: m.tokensTotal,
      costUsd: m.costUsd,
      unpricedTurns: m.unpricedTurns,
    })),
    scores: scoresOfTrace(trace),
  };
}

/** 汇总多条任务 trace 的跨 run 归因（mergeRunReports 自动按 traceId 去重） */
export function buildAggregateInsights(traces: Trace[]) {
  const reports = traces.map((t) => buildRunReport(t));
  const merged = mergeRunReports(reports);
  const snap = sharedMetricsSink().snapshot();
  return {
    runs: merged.runs,
    traceId: merged.traceId,
    unpricedModels: merged.unpricedModels,
    usageMissingModels: merged.usageMissingModels,
    metricsSummary: {
      deliveredRuns: snap.runs,
      failedRuns: snap.failed,
      latencyP50: Math.round(snap.latencyP50),
      latencyP95: Math.round(snap.latencyP95),
      tokens: snap.tokens,
      costUsd: Number(snap.costUsd.toFixed(4)),
      scores: snap.scores,
    },
    capabilities: merged.capabilities.slice(0, 20).map((c) => ({
      capability: c.capability,
      calls: c.calls,
      errors: c.errors,
      errorRate: c.calls > 0 ? Number((c.errors / c.calls).toFixed(3)) : 0,
      totalMs: Math.round(c.durationMs.total),
      p50Ms: Math.round(c.durationMs.p50),
      p95Ms: Math.round(c.durationMs.p95),
      costUsd: c.costUsd,
      tokensTotal: c.tokensTotal,
    })),
    models: merged.models.slice(0, 10).map((m) => ({
      model: m.model,
      turns: m.turns,
      tokensTotal: m.tokensTotal,
      costUsd: m.costUsd,
      unpricedTurns: m.unpricedTurns,
    })),
  };
}

function tsLiteral(v: unknown): string {
  return JSON.stringify(v ?? null).replace(/</g, '\\u003c');
}

/**
 * 把单条 trace 转成 defineEval 用例骨架（TS 字面量字符串，供下载/复制后人工核对进测试）。
 * 纪律（对齐 agentia harvest 的边界）：
 * - 只重建直属 run 根的 llm.turn；没有 output.text 时 text 块写占位符并如实标注；
 * - expect 预填的是「原 trace 实际发生的工具序列」——注释明确提示「发生过 ≠ 应该发生，须人工核对」；
 * - 脚本模型响应补 usage 四字段，避免回放时预算/成本记账为 0。
 */
export function harvestTraceSkeleton(trace: Trace, opts: { caseName?: string; taskPrompt?: string } = {}): string {
  const root = trace.spans.find((s) => s.spanId === trace.rootSpanId) ?? trace.spans.find((s) => s.parentSpanId == null) ?? trace.spans[0];
  const rootId = root?.spanId;
  const turns = trace.spans
    .filter((s) => s.kind === 'llm.turn' && (rootId === undefined || s.parentSpanId === rootId))
    .sort((a, b) => a.startedAt - b.startedAt);
  const steps: string[] = [];
  for (const turn of turns) {
    const toolInputs = (turn.events ?? []).filter((e) => e.name === 'tool.input');
    const textAttr = (turn.attributes as Record<string, unknown> | undefined)?.['output.text'];
    const text = typeof textAttr === 'string' && textAttr ? textAttr : '[harvest] assistant 文本未入 trace（未开 traceContent）';
    const content: Array<Record<string, unknown>> = [];
    if (toolInputs.length === 0 || (typeof textAttr === 'string' && textAttr)) {
      content.push({ type: 'text', text });
    }
    for (const ev of toolInputs) {
      const body = ev.body as { tool?: unknown; tool_use_id?: unknown; input?: unknown } | undefined;
      let input: unknown = {};
      if (typeof body?.input === 'string') {
        try { input = JSON.parse(body.input); } catch { input = { _raw: body.input }; }
      } else if (body?.input && typeof body.input === 'object') {
        input = body.input;
      }
      content.push({
        type: 'tool_use',
        id: typeof body?.tool_use_id === 'string' ? body.tool_use_id : `tu_${steps.length}`,
        name: String(body?.tool ?? 'unknown'),
        input,
      });
    }
    const u = (turn.usage ?? {}) as unknown as Record<string, number>;
    steps.push(JSON.stringify({
      id: `msg_harvest_${steps.length}`,
      type: 'message',
      role: 'assistant',
      model: 'harvest-script',
      content,
      stop_sequence: null,
      stop_reason: toolInputs.length > 0 ? 'tool_use' : 'end_turn',
      usage: {
        input_tokens: Number(u.inputTokens ?? 0) || 1,
        output_tokens: Number(u.outputTokens ?? 0) || 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    }));
  }
  const actualTools = trace.spans
    .filter((s) => s.kind === 'llm.turn' && (rootId === undefined || s.parentSpanId === rootId))
    .flatMap((s) => (s.events ?? []).filter((e) => e.name === 'tool.output').map((e) => String((e.body as { tool?: unknown })?.tool ?? '')));

  return [
    `// harvest 骨架（traceId=${trace.traceId}）：这是脚手架，不是成品——提交 CI 前请人工核对断言与占位文本`,
    `// 注意：预填 expect 抄录自原 trace 的实际工具序列（发生过 ≠ 应该发生）`,
    `{`,
    `  name: ${tsLiteral(opts.caseName ?? `harvest-${trace.traceId.slice(0, 8)}`)},`,
    `  input: ${tsLiteral(opts.taskPrompt ?? '请补充原始用户输入（trace 缺省不记录原始输入）')},`,
    `  client: scriptedClient(${steps.length ? steps.map((s) => `\n      ${s}`).join(',') + '\n    ' : ''} as never),`,
    `},`,
    `// 对应 expect 参考（搬进 defineEval({ expect })）：`,
    `// assert.deepEqual(actualToolSequence, ${tsLiteral(actualTools)});`,
  ].join('\n');
}
