/**
 * Telegram 全渠道文本与流式预览格式化（个人账号 Markdown / Bot API HTML / 纯文本降级 / 流式草稿预览）。
 */
import { normalizeMarkdownBold, chunkMarkdownLines } from '../shared/markdown.js';

export const TG_CHUNK_LIMIT = 3_600;
export const TG_MAX_RESULT_CHUNKS = 5;

/** teleproto 内置 MarkdownParser 只识别双符号 **粗体** / __斜体__ / ~~删除线~~、`行内码`、```代码块``` 和 [文字](url)，不识别 # 标题 */
export function normalizeTelegramMarkdown(raw: string): string {
  const normalizedBold = normalizeMarkdownBold(raw);
  const lines = normalizedBold.split('\n');
  let fence: string | null = null;
  const out: string[] = [];
  for (let line of lines) {
    const fm = line.match(/^\s*(```|~~~)/);
    if (fm) {
      const mark = fm[1]!;
      if (fence === mark) fence = null;
      else if (fence === null) fence = mark;
      out.push(line);
      continue;
    }
    if (fence !== null) {
      out.push(line);
      continue;
    }
    const hm = line.match(/^(\s{0,3})#{1,6}\s+(.+?)\s*#*\s*$/);
    if (hm) {
      const inner = hm[2]!.replace(/\*\*/g, '');
      line = `${hm[1]}**${inner}**`;
    }
    out.push(line);
  }
  return out.join('\n');
}

export function plainTextForTelegram(md: string): string {
  return md
    .replace(/```[a-zA-Z0-9_-]*\n/g, '')
    .replace(/```/g, '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1（$2）')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|\n)\s{0,3}#{1,6}\s*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

export function chunkTelegramMarkdown(raw: string, maxChars = TG_CHUNK_LIMIT): string[] {
  return chunkMarkdownLines(normalizeTelegramMarkdown(raw), maxChars);
}

// ---------------------------------------------------------------- HTML 格式化与分条

export function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inlineHtml(line: string): string {
  let s = escHtml(line);
  const codes: string[] = [];
  s = s.replace(/`([^`]+)`/g, (_, code: string) => {
    codes.push(`<code>${code}</code>`);
    return `\u0000C${codes.length - 1}\u0000`;
  });
  const hm = s.match(/^(\s{0,3})#{1,6}\s+(.+?)\s*#*\s*$/);
  if (hm) s = `${hm[1]}<b>${hm[2]!.replace(/\*\*/g, '')}</b>`;
  s = s.replace(/\*\*([^*]+?)\*\*/g, '<b>$1</b>');
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, url: string) => {
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return label;
      return `<a href="${u.toString()}">${label}</a>`;
    } catch {
      return label;
    }
  });
  s = s.replace(/\u0000C(\d+)\u0000/g, (_, i: string) => codes[Number(i)] ?? '');
  return s;
}

export function markdownToTelegramBotHtml(raw: string): string {
  const normalized = normalizeMarkdownBold(raw);
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let out = '';
  let last = 0;
  for (const m of normalized.matchAll(fenceRe)) {
    const idx = m.index ?? 0;
    const before = normalized.slice(last, idx).split('\n').map(inlineHtml).join('\n');
    out += before;
    const codeBody = m[2]!.replace(/\n$/, '');
    out += `<pre>${escHtml(codeBody)}</pre>`;
    last = idx + m[0].length;
  }
  out += normalized.slice(last).split('\n').map(inlineHtml).join('\n');
  return out;
}

/** 分条：按行优先切，保持围栏闭合；每条再单独转 HTML 保证标签成对 */
export function chunkTelegramBotMessages(raw: string, maxChars = 3_800): string[] {
  return chunkMarkdownLines(normalizeMarkdownBold(raw), maxChars).map(markdownToTelegramBotHtml);
}

export function plainStreamPreview(raw: string, maxChars = 3_600): string {
  const cleaned = raw
    .replace(/```[a-zA-Z0-9_-]*\n/g, '')
    .replace(/```/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|\n)\s{0,3}#{1,6}\s*/g, '$1')
    .trimEnd();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

export function streamPreviewFor(phase: string, streamText: string, opts?: { forNativeDraft?: boolean; maxChars?: number }): string {
  if (streamText && streamText.trim()) {
    return plainStreamPreview(streamText, opts?.maxChars ?? 3_600);
  }
  if (phase === 'tool') return '🔧 正在调用工具…';
  // 原生 sendMessageDraft 传空字符串会显示官方「Thinking…」占位气泡
  if (opts?.forNativeDraft) return '';
  return '⏳ 正在思考…';
}
