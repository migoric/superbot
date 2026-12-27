/**
 * 跨 IM 通道共用的 Markdown 规范化与分条（飞书 Card、Telegram MTProto、Telegram Bot 均复用）。
 */

function isMdPunct(ch: string | undefined): boolean {
  return !!ch && /[\p{P}\p{S}]/u.test(ch);
}
function isMdSpace(ch: string | undefined): boolean {
  return !!ch && /\s/.test(ch);
}

/**
 * 修复 LLM 中文输出在飞书 / CommonMark 下闭合失败的加粗（官方文档建议加粗前后留空格）：
 * - `**说明：**正文`（`**` 左标点右汉字）→ `**说明**：正文`（尾部标点移到粗体外）；
 * - `**说明： **正文`（闭合符前空格）→ `**说明**：正文`；
 * - `这是**（重点）**后文`（开侧左文字右标点）→ `这是 **（重点）** 后文`；
 * - `****重点****` 四个星号 → `**重点**`；独立 `__粗体__` → `**粗体**`（避免下划线词内限制）。
 */
function normalizeBoldInLine(line: string): string {
  let s = line.replace(/\*{4,}([^*\n]+?)\*{4,}/g, '**$1**');
  s = s.replace(/(^|[^A-Za-z0-9_\\])__([^_\n]+?)__(?![A-Za-z0-9_])/g, '$1**$2**');

  const re = /\*\*([^\n*]+?)\*\*/g;
  let out = '';
  let last = 0;
  for (const m of s.matchAll(re)) {
    const idx = m.index ?? 0;
    const full = m[0];
    const inner = m[1] ?? '';
    const mm = /^(\s*)(.*?)(\s*)$/.exec(inner);
    if (!mm) continue;
    let core = mm[2] ?? '';
    let trail = mm[3] ?? '';
    let lead = mm[1] ?? '';
    if (!core) continue;

    const prevCh = idx > 0 ? s[idx - 1] : undefined;
    const endPos = idx + full.length;
    const nextCh = endPos < s.length ? s[endPos] : undefined;

    let punctMoved = '';
    const pm = /([：:。，、；;]+)$/.exec(core);
    if (pm && !isMdSpace(nextCh)) {
      core = core.slice(0, core.length - pm[1].length);
      punctMoved = pm[1];
    }
    if (!core) {
      out += s.slice(last, idx) + full;
      last = endPos;
      continue;
    }

    let trailOut = punctMoved + trail;
    let leadOut = lead;

    const afterOpen = core[0];
    const beforeOpen = leadOut ? leadOut[leadOut.length - 1] : prevCh;
    if (isMdPunct(afterOpen) && beforeOpen && !isMdSpace(beforeOpen) && !isMdPunct(beforeOpen)) {
      leadOut = ' ' + leadOut;
    }

    const afterClose = trailOut ? trailOut[0] : nextCh;
    if (afterClose && !isMdSpace(afterClose) && isMdPunct(core[core.length - 1]) && !isMdPunct(afterClose)) {
      trailOut += ' ';
    }

    out += s.slice(last, idx) + leadOut + '**' + core + '**' + trailOut;
    last = endPos;
  }
  out += s.slice(last);
  return out;
}

/** 仅对非代码区域做中文加粗规范化（围栏代码块与行内代码保持原文） */
export function normalizeMarkdownBold(raw: string): string {
  const lines = raw.split('\n');
  let fence: string | null = null;
  return lines
    .map((line) => {
      const fm = line.match(/^\s*(```|~~~)/);
      if (fm) {
        const mark = fm[1]!;
        if (!fence) fence = mark;
        else if (mark === fence) fence = null;
        return line;
      }
      if (fence) return line;
      return line
        .split(/(`+[^`\n]*`+)/g)
        .map((part, i) => (i % 2 === 1 ? part : normalizeBoldInLine(part)))
        .join('');
    })
    .join('\n');
}

/**
 * 对已规范化的 Markdown 按行切条：优先不截断行；跨条代码围栏自动闭合并在下一条重开。
 * 输入长度不超过 maxChars 时原样返回单条数组。
 */
export function chunkMarkdownLines(normalizedText: string, maxChars: number): string[] {
  const text = normalizedText;
  if (text.length <= maxChars) return [text];
  const lines = text.split('\n');
  const chunks: string[] = [];
  let cur: string[] = [];
  let curLen = 0;
  let inFence = false;
  let fenceHeader = '';

  const flush = () => {
    if (cur.length === 0) return;
    const body = cur.join('\n');
    chunks.push(inFence ? `${body}\n\`\`\`` : body);
    cur = inFence && fenceHeader ? [fenceHeader] : [];
    curLen = cur.length ? cur[0]!.length + 1 : 0;
  };

  for (const line of lines) {
    const isFenceLine = /^\s*```/.test(line);
    const nextFenceState: boolean = isFenceLine ? !inFence : inFence;
    if (isFenceLine) {
      if (!inFence) fenceHeader = line.trim().slice(0, 30);
      else fenceHeader = '';
    }

    if (line.length > maxChars) {
      flush();
      let rest = line;
      while (rest.length > maxChars) {
        chunks.push(rest.slice(0, maxChars));
        rest = rest.slice(maxChars);
      }
      if (rest.length) {
        cur = [rest];
        curLen = rest.length + 1;
      }
      inFence = nextFenceState;
      continue;
    }

    const projected = curLen + line.length + 1;
    if (projected > maxChars && cur.length > 0) flush();
    cur.push(line);
    curLen += line.length + 1;
    inFence = nextFenceState;
  }
  if (cur.length > 0) {
    const body = cur.join('\n');
    chunks.push(inFence ? `${body}\n\`\`\`` : body);
  }
  return chunks.filter((c) => c.trim().length > 0);
}

/** 对长结果统一截断分条数，超出在最后一条追加提示文案 */
export function limitChunks(chunks: string[], maxCount: number, suffix: string): string[] {
  const limited = chunks.slice(0, maxCount);
  if (chunks.length > maxCount && limited.length > 0) {
    limited[limited.length - 1] += suffix;
  }
  return limited;
}
