/**
 * 交付验收的「证据包」与调研零结果/全失败硬拦截。
 *
 * 背景：原先 verifyDelivery 只拿到 toolNames（知道调过 researcher / fetch_webpage），
 * 复核模型看不到工具真实返回了什么。于是网页 404、搜索 0 结果之后，一份措辞流利的
 * 总结仍可能被「调过工具 + 像模像样」放行。这里从 trace 的 tool.input / tool.output
 * 事件配对提取真实返回摘要与来源，并给出确定性的 grounding 判据。
 */

export interface GroundingSignals {
  webFetchCalls: number;
  webFetchOk: number;
  webFetchFailed: number;
  searchCalls: number;
  searchEmpty: number;
  materialReadOk: number;
}

export interface EvidenceItem {
  tool: string;
  ok: boolean;
  inputSummary: string;
  outputSummary: string;
}

export interface EvidencePack {
  text: string;
  sources: string[];
  grounding: GroundingSignals;
  items: number;
}

interface RawEvent {
  time: number;
  order: number;
  name: string;
  body: Record<string, unknown>;
}

const EVIDENCE_TOOLS = new Set([
  'researcher',
  'delegate',
  'writer',
  'fetch_webpage',
  'find_files',
  'search_text',
  'read_text_file',
  'git_changes',
  'list_directory',
  'code_agent',
  'bash',
]);

function parseMaybeJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const s = raw.trim();
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('"') && s.endsWith('"')) || (s.startsWith('[') && s.endsWith(']'))) {
    try {
      return JSON.parse(s) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

function inputObject(raw: unknown): Record<string, unknown> {
  const v = parseMaybeJson(raw);
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function textOfTraceContent(raw: unknown): string {
  const v = parseMaybeJson(raw);
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') {
    const blocks = (v as { content?: unknown }).content;
    if (Array.isArray(blocks)) {
      const texts = blocks
        .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
        .filter(Boolean);
      if (texts.length > 0) return texts.join('\n');
    }
    try {
      return JSON.stringify(v);
    } catch {
      return String(raw ?? '');
    }
  }
  return raw === undefined || raw === null ? '' : String(raw);
}

function compactOneLine(s: string, max: number): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function inputSummaryOf(tool: string, input: Record<string, unknown>, rawFallback: string): string {
  if (Object.keys(input).length === 0) return compactOneLine(rawFallback, 160);
  if (tool === 'bash') return compactOneLine(String(input.command ?? ''), 220);
  if (tool === 'fetch_webpage') return compactOneLine(String(input.url ?? ''), 220);
  if (tool === 'find_files' || tool === 'search_text') {
    return compactOneLine(`${String(input.pattern ?? '')} @ ${String(input.path ?? '~')}`, 200);
  }
  if (tool === 'read_text_file' || tool === 'list_directory') {
    return compactOneLine(`${String(input.path ?? '')}${input.offset !== undefined ? `:${String(input.offset)}` : ''}`, 200);
  }
  if (tool === 'git_changes') return compactOneLine(`${String(input.cwd ?? '')} (近 ${String(input.days ?? 1)} 天)`, 200);
  if (tool === 'researcher') return compactOneLine(String(input.question ?? ''), 180);
  if (tool === 'delegate') return compactOneLine(`botId=${String(input.botId ?? '')} ${String(input.task ?? '')}`, 180);
  if (tool === 'code_agent') return compactOneLine(`${String(input.cwd ?? '')} ${String(input.task ?? '')}`, 200);
  return compactOneLine(JSON.stringify(input), 180);
}

function isWebFailure(item: { ok: boolean; output: string }): boolean {
  if (!item.ok) return true;
  return /（HTTP [45]\d\d）|HTTP [45]\d\d\b|抓取失败|网页内容为空/.test(item.output.slice(0, 600));
}

function isSearchEmpty(item: { ok: boolean; output: string }): boolean {
  if (!item.ok) return false;
  const out = item.output.trim();
  if (!out) return true;
  return out.includes('没有找到匹配');
}

/** 从 trace 事件构建复核证据包与 grounding 统计 */
export function buildEvidencePack(result: unknown): EvidencePack {
  const trace = (result as { trace?: { spans?: Array<{ events?: Array<Record<string, unknown>> }> } } | undefined)?.trace;
  const events: RawEvent[] = [];
  let order = 0;
  for (const span of trace?.spans ?? []) {
    for (const e of span?.events ?? []) {
      const body = (e?.body && typeof e.body === 'object' ? e.body : {}) as Record<string, unknown>;
      events.push({ time: Number(e?.time ?? 0), order: order++, name: String(e?.name ?? ''), body });
    }
  }
  events.sort((a, b) => a.time - b.time || a.order - b.order);

  const inputsById = new Map<string, { tool: string; input: Record<string, unknown>; raw: string }>();
  const items: EvidenceItem[] = [];
  const sources = new Set<string>();
  const grounding: GroundingSignals = {
    webFetchCalls: 0,
    webFetchOk: 0,
    webFetchFailed: 0,
    searchCalls: 0,
    searchEmpty: 0,
    materialReadOk: 0,
  };

  for (const ev of events) {
    if (ev.name === 'tool.input') {
      const tool = String(ev.body.tool ?? '');
      if (!EVIDENCE_TOOLS.has(tool)) continue;
      const id = String(ev.body.tool_use_id ?? '');
      const raw = typeof ev.body.input === 'string' ? ev.body.input : JSON.stringify(ev.body.input ?? {});
      const input = inputObject(ev.body.input);
      if (id) inputsById.set(id, { tool, input, raw });
      if (tool === 'fetch_webpage' && typeof input.url === 'string') sources.add(input.url.slice(0, 200));
      if ((tool === 'read_text_file' || tool === 'search_text' || tool === 'git_changes') && typeof input.path === 'string') {
        sources.add(input.path.slice(0, 200));
      } else if ((tool === 'search_text' || tool === 'git_changes' || tool === 'code_agent') && typeof input.cwd === 'string') {
        sources.add(input.cwd.slice(0, 200));
      }
      continue;
    }
    if (ev.name !== 'tool.output') continue;
    const tool = String(ev.body.tool ?? '');
    if (!EVIDENCE_TOOLS.has(tool)) continue;
    const id = String(ev.body.tool_use_id ?? '');
    const known = id ? inputsById.get(id) : undefined;
    const ok = ev.body.ok !== false;
    const output = textOfTraceContent(ev.body.content);
    const inSummary = known ? inputSummaryOf(tool, known.input, known.raw) : '';

    if (tool === 'fetch_webpage') {
      grounding.webFetchCalls++;
      if (isWebFailure({ ok, output })) grounding.webFetchFailed++;
      else grounding.webFetchOk++;
    } else if (tool === 'find_files' || tool === 'search_text') {
      grounding.searchCalls++;
      if (isSearchEmpty({ ok, output })) grounding.searchEmpty++;
    } else if ((tool === 'read_text_file' || tool === 'git_changes') && ok && output.trim().length > 0) {
      grounding.materialReadOk++;
    }

    const cap =
      tool === 'researcher' || tool === 'delegate'
        ? 1_400
        : tool === 'code_agent'
          ? 1_000
          : tool === 'bash'
            ? 360
            : tool === 'fetch_webpage'
              ? 900
              : 700;
    items.push({
      tool: known?.tool ?? tool,
      ok,
      inputSummary: inSummary,
      outputSummary: output.length > cap ? `${output.slice(0, cap)}…` : output,
    });
  }

  // 预算 10,000 字符：优先保留子代理报告与最新检索证据；超出时从头尾各留一部分，标出省略条数
  const lines = items.map((it, i) => {
    const head = `${i + 1}. [${it.tool}] ${it.ok ? '成功' : '失败'}${it.inputSummary ? ` 入参: ${it.inputSummary}` : ''}`;
    return `${head}\n   返回: ${it.outputSummary || '（空返回）'}`;
  });
  let body = lines.join('\n\n');
  if (body.length > 10_000) {
    const headLines = lines.slice(0, Math.max(2, Math.floor(lines.length * 0.3)));
    const tailLines = lines.slice(Math.max(headLines.length, lines.length - 8));
    body = [...headLines, `…（中间省略 ${lines.length - headLines.length - tailLines.length} 条工具返回）…`, ...tailLines].join('\n\n');
    if (body.length > 10_000) body = `${body.slice(0, 10_000)}…`;
  }

  const text =
    items.length === 0
      ? '（本轮 trace 中没有可摘录的工具返回记录）'
      : `${body}\n\n注：以上摘录受长度上限截断，未摘录部分不代表现实中不存在；若交付正文出现具体数字/引文，重点核对上方返回或子代理报告是否支撑。`;
  return { text, sources: [...sources].slice(0, 20), grounding, items: items.length };
}

const FAILURE_DISCLOSURE_RE =
  /抓取失败|抓取未成功|无法访问|未能获取|未能读取|无法读取|没有找到|未找到|检索不到|搜索不到|未能核实|无法核实|未经核实|未搜到|连接失败|网络错误|HTTP\s*[45]\d\d|404\b|403\b|超时未能/;

/**
 * 调研零结果 / 全失败硬判据：
 * 只有当「工具证据明确显示网页全抓失败 / 搜索全空且无其它材料读取成功」，且「交付正文没有如实披露失败」时才报错。
 * 模型如实写「网页抓取失败、未能获取」属于诚实交付，不判 issues_found。
 */
export function researchGroundingIssues(grounding: GroundingSignals | undefined, finalText: string): string[] {
  if (!grounding) return [];
  const text = finalText.trim();
  if (!text || FAILURE_DISCLOSURE_RE.test(text)) return [];
  const issues: string[] = [];
  if (grounding.webFetchCalls > 0 && grounding.webFetchOk === 0 && grounding.webFetchFailed === grounding.webFetchCalls) {
    issues.push(`证据核验：本轮 ${grounding.webFetchCalls} 次网页抓取全部失败/返回 HTTP 错误，但交付正文未披露抓取失败，关键事实缺乏已核实来源`);
  }
  if (
    grounding.searchCalls >= 2 &&
    grounding.searchEmpty === grounding.searchCalls &&
    grounding.materialReadOk === 0
  ) {
    issues.push(`证据核验：本轮 ${grounding.searchCalls} 次文件/内容检索全部无匹配且未读到任何材料，正文若给出具体文件位置或内容结论则缺乏检索依据`);
  }
  return issues;
}
