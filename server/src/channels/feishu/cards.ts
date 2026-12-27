/**
 * 飞书消息清洗、审批卡片与结果 Markdown 卡片构建（纯函数，无网络/单例副作用）。
 */
import { titleOfRecord } from '../../bots/hive.js';
import { normalizeMarkdownBold } from '../shared/markdown.js';

export function cleanFeishuText(rawText: string, content?: string): string {
  let text = rawText;
  if (content) {
    try {
      const parsed = JSON.parse(content) as { text?: unknown };
      if (typeof parsed.text === 'string') text = parsed.text;
    } catch { /* 非 JSON 直接当纯文本 */ }
  }
  return text.replace(/@_user_\d+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function buildApprovalCard(rec: Record<string, unknown>): Record<string, unknown> {
  const taskId = String(rec.taskId ?? '');
  const title = titleOfRecord(rec).slice(0, 90) || '未命名任务';
  const bb = (rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
  const brief = String(bb.taskText ?? title).replace(/\s+/g, ' ').slice(0, 150);
  const pending = Array.isArray(rec.pendingApprovals) ? rec.pendingApprovals.length : 0;
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: 'SuperBot 待你拍板' } },
    body: {
      elements: [
        { tag: 'markdown', content: `**${title}**\n任务号 \`${taskId.slice(0, 12)}\` · 待批准操作 **${pending}** 项\n${brief}` },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '批准执行' },
          type: 'primary',
          behaviors: [{ type: 'callback', value: { op: 'approve', taskId } }],
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '拒绝本次操作' },
          type: 'danger',
          behaviors: [{ type: 'callback', value: { op: 'reject', taskId } }],
        },
      ],
    },
  };
}

export function buildResolvedCard(title: string, stateText: string, detail: string, template: 'green' | 'red' | 'grey' = 'green'): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template, title: { tag: 'plain_text', content: `SuperBot · ${stateText}` } },
    body: { elements: [{ tag: 'markdown', content: `**${title.slice(0, 90)}**\n${detail.slice(0, 300)}` }] },
  };
}

// ---------------------------------------------------------------- Markdown 结果卡片

const RESULT_CARD_MAX_BYTES = 18_000;
const RESULT_ELEM_MAX_CHARS = 2_800;
const RESULT_MAX_TABLES_PER_ELEM = 3;
const RESULT_MAX_CARDS = 5;

/** 规范化中文加粗（跨通道共用实现，保留飞书命名导出兼容调用方） */
export function normalizeFeishuMarkdown(raw: string): string {
  return normalizeMarkdownBold(raw);
}

/**
 * 飞书 Card 2.0 markdown 对非白名单 HTML 标签（如 <link>、<div>、<at>）可能整卡拒收：
 * 转义代码行内片段以外的裸标签，仅保留换行/分割线/font 与 http(s) 自动链接；同时剥离 NUL 控制符。
 */
export function sanitizeFeishuMarkdown(raw: string): string {
  const parts = raw.replace(/\u0000/g, '').split(/(`+[^`\n]*`+)/g);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part.replace(/<([^>\n]+)>/g, (full, inner: string) => {
        const t = inner.trim();
        if (/^https?:\/\/\S+$/i.test(t)) return full;
        if (/^br\s*\/?$/i.test(t) || /^hr\s*\/?$/i.test(t) || /^font\b[^>]*$/i.test(t) || /^\/font\s*$/i.test(t)) return full;
        return `&lt;${inner.replace(/&/g, '&amp;')}&gt;`;
      });
    })
    .join('');
}

/** 按空行切分 Markdown 块，但保证围栏代码块整体不被切开 */
function splitMarkdownBlocks(text: string): string[] {
  const lines = text.split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const s = buf.join('\n').trim();
    if (s) blocks.push(s);
    buf = [];
  };
  for (const line of lines) {
    const m = line.match(/^\s*(```|~~~)/);
    if (m) {
      if (!fence) fence = m[1]!;
      else if (m[1] === fence) fence = null;
    }
    if (!fence && /^\s*$/.test(line)) {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return blocks;
}

function countTables(text: string): number {
  return (text.match(/^\s*\|?[\s:]*-[\s:|-]*\|[\s:|-]*$/gm) ?? []).length;
}

/** 超大块（如长代码块）按行再切，并给每段补齐开闭围栏，保证每个 markdown 组件语法自洽 */
function hardSplitBlock(block: string): string[] {
  if (block.length <= RESULT_ELEM_MAX_CHARS) return [block];
  const lines = block.split('\n');
  const pieces: string[] = [];
  let cur: string[] = [];
  let curLen = 0;
  let openFence: string | null = null;
  for (const line of lines) {
    const fm = line.match(/^\s*(```|~~~)/);
    const nextFence: string | null = fm ? (openFence ? (fm[1] === openFence ? null : openFence) : fm[1]!) : openFence;
    if (cur.length > 0 && curLen + line.length + 1 > RESULT_ELEM_MAX_CHARS) {
      let part = cur.join('\n');
      if (openFence) part += `\n${openFence}`;
      pieces.push(part);
      cur = openFence ? [`${openFence}`] : [];
      curLen = cur.join('\n').length;
    }
    cur.push(line);
    curLen += line.length + 1;
    openFence = nextFence;
  }
  if (cur.length) pieces.push(cur.join('\n'));
  return pieces;
}

/**
 * 构造任务结果的 Card JSON 2.0 列表（schema 2.0 + markdown 组件）：
 * - 支持标题、加粗、列表、代码高亮、表格、链接；width_mode=fill 撑满聊天宽度；
 * - 控制单 markdown 组件大小与表格数（≤3，避开飞书 4 表上限），按 18KB 安全预算自动分卡；
 * - 最多 5 张卡防刷屏，超出部分给出明确截断说明，绝不静默丢内容。
 */
export function buildResultCards(
  title: string,
  markdown: string,
  template: 'green' | 'red' | 'grey' = 'green',
): Record<string, unknown>[] {
  const clean = sanitizeFeishuMarkdown(normalizeFeishuMarkdown(markdown.trim()));
  const rawBlocks = splitMarkdownBlocks(clean).flatMap(hardSplitBlock);
  const elements: Array<{ tag: 'markdown'; content: string }> = [];
  let buf = '';
  let tables = 0;
  const flushElem = () => {
    if (buf.trim()) elements.push({ tag: 'markdown', content: buf.trim() });
    buf = '';
    tables = 0;
  };
  for (const block of rawBlocks) {
    const t = countTables(block);
    if (buf && (buf.length + block.length + 2 > RESULT_ELEM_MAX_CHARS || tables + t > RESULT_MAX_TABLES_PER_ELEM)) flushElem();
    buf = buf ? `${buf}\n\n${block}` : block;
    tables += t;
  }
  flushElem();
  if (!elements.length) elements.push({ tag: 'markdown', content: '（无正文摘要，请打开 SuperBot 查看详情）' });

  const cards: Record<string, unknown>[] = [];
  let curElems: Array<{ tag: 'markdown'; content: string }> = [];
  let consumed = 0;
  const makeCard = (elems: Array<{ tag: 'markdown'; content: string }>, idx: number) => ({
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill' },
    header: { template, title: { tag: 'plain_text', content: idx === 0 ? title.slice(0, 60) : `${title.slice(0, 50)}（续 ${idx + 1}）` } },
    body: { elements: elems },
  });

  for (const el of elements) {
    if (curElems.length) {
      if (cards.length >= RESULT_MAX_CARDS - 1) {
        const candidate = makeCard([...curElems, el], cards.length);
        if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > RESULT_CARD_MAX_BYTES) break;
      } else {
        const candidate = makeCard([...curElems, el], cards.length);
        if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > RESULT_CARD_MAX_BYTES) {
          cards.push(makeCard(curElems, cards.length));
          curElems = [];
        }
      }
    }
    curElems.push(el);
    consumed += 1;
  }
  if (curElems.length) cards.push(makeCard(curElems, cards.length));
  if (consumed < elements.length && cards.length) {
    const last = cards[cards.length - 1] as { body: { elements: Array<{ tag: string; content: string }> } };
    last.body.elements.push({ tag: 'markdown', content: '> …内容较长已省略后续部分，完整结果请在 Mac 的 SuperBot 中查看。' });
  }
  return cards;
}

export function plainTextFromMarkdown(md: string): string {
  return md
    .replace(/```[a-zA-Z0-9_-]*\n/g, '')
    .replace(/```/g, '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|\n)\s{0,3}#{1,6}\s*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .slice(0, 3_200);
}

