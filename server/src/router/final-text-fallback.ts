/**
 * 交付正文兜底：父路由调用子代理后若模型偶发返回空 finalText（end_turn 但正文为空），
 * 从最近一次成功的子代理 tool.output 取正文回填，避免用户看到空白交付气泡。
 * 只认 trace 里真实带 subagent 属性的 capability span 对应的工具输出，绝不拿 bash/网页抓取原文冒充交付。
 */
export function subagentFallbackFinalText(result: Record<string, unknown>): string {
  const trace = result.trace as
    | { spans?: Array<{ name?: string; kind?: string; attributes?: Record<string, unknown>; events?: Array<{ name?: string; body?: unknown }> }> }
    | undefined;
  const spans = trace?.spans;
  if (!Array.isArray(spans)) return '';
  const subTools = new Set(spans.filter((s) => s.kind === 'capability' && typeof s.attributes?.subagent === 'string').map((s) => String(s.name ?? '')));
  if (subTools.size === 0) return '';
  let fallback = '';
  for (const sp of spans) {
    for (const ev of sp.events ?? []) {
      if (ev.name !== 'tool.output' || !ev.body || typeof ev.body !== 'object') continue;
      const b = ev.body as { tool?: unknown; ok?: unknown; content?: unknown };
      if (b.ok !== true || !subTools.has(String(b.tool ?? '')) || typeof b.content !== 'string') continue;
      if (b.content.trim()) fallback = b.content;
    }
  }
  return fallback;
}
