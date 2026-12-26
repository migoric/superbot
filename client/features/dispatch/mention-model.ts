import type { RichNodeJSON } from "nsh/base";

/**
 * @ 专员提及的纯数据模型（与具体输入组件解耦，可单测）：
 * - `extractMentionDoc` 从 RichEditor 文档 JSON 提取「纯文本（提及写成 @名字）」与真实 `botIds`（按出现顺序去重）；
 * - `pruneMentionBotIds` 把普通输入框里通过候选弹窗点选过的 botId 与当前草稿对齐（名字还在文中才保留）；
 * - `mentionTextOf` 给文档里一段 inline 序列生成纯文本。
 */

export interface MentionPick {
  botId: string;
  name: string;
}

function inlineTextOf(nodes: readonly RichNodeJSON[], collectId: (id: string) => void): string {
  let out = "";
  for (const n of nodes) {
    if (n.type === "text") {
      out += (n.text ?? "").replace(/￼/g, "");
    } else if (n.type === "mention") {
      const id = String(n.attrs?.id ?? "").trim();
      const label = String(n.attrs?.label ?? "").trim() || id;
      if (id) collectId(id);
      if (label) out += `@${label}`;
    } else if (n.content) {
      out += inlineTextOf(n.content, collectId);
    }
  }
  return out;
}

export function extractMentionDoc(doc: RichNodeJSON): { text: string; botIds: string[] } {
  const botIds: string[] = [];
  const seen = new Set<string>();
  const collectId = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      botIds.push(id);
    }
  };
  const lines: string[] = [];
  for (const block of doc.content ?? []) {
    if (block.type === "text") lines.push(inlineTextOf([block], collectId));
    else lines.push(inlineTextOf(block.content ?? [], collectId));
  }
  return { text: lines.join("\n"), botIds };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 只保留当前草稿里仍然存在的已选提及（避免用户删掉 @文字 后 botId 残留） */
export function pruneMentionBotIds(draft: string, picks: readonly MentionPick[]): string[] {
  if (!draft || picks.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of picks) {
    if (!p.botId || seen.has(p.botId)) continue;
    const byName = p.name ? new RegExp(`(?:^|[\\s，,：:（(、])@${escapeRe(p.name)}(?=$|[\\s，,。.：:（）()、!！?？;；])`).test(draft) : false;
    const byId = p.botId && p.botId !== p.name ? new RegExp(`(?:^|[\\s，,：:（(、])@${escapeRe(p.botId)}(?=$|[\\s，,。.：:（）()、!！?？;；])`).test(draft) : false;
    if (byName || byId) {
      seen.add(p.botId);
      out.push(p.botId);
    }
  }
  return out;
}

/** 光标前 @token 范围与候选过滤：派活输入框、RichEditor 联想与右缘工作台共用 */
export interface MentionRange {
  /** `@` 字符在文本中的下标 */
  start: number;
  /** 光标位置（不包含光标右侧文本） */
  end: number;
  query: string;
}

/** 光标前正在输入的 @token（排除 email / URL 里的 @）；没有则返回 null */

export function activeMentionRange(text: string, caret: number): MentionRange | null {
  const c = Math.max(0, Math.min(text.length, Math.floor(caret)));
  let i = c;
  while (i > 0) {
    const ch = text[i - 1]!;
    if (ch === "@") {
      const prev = i >= 2 ? text[i - 2]! : "";
      if (prev && !/[\s，,：:（(、]/.test(prev)) return null;
      const query = text.slice(i, c);
      if (/[\s@，,：:（）()]/.test(query)) return null;
      return { start: i - 1, end: c, query };
    }
    if (/[\s，,：:（(、]/.test(ch)) return null;
    if (c - i >= 24) return null;
    i--;
  }
  return null;
}

/** 按名字 / id / 职责过滤 @ 候选专员（前缀匹配优先；query 为空返回全部前 limit 个） */

export function filterMentionCandidates<T extends { id: string; name: string; role?: string }>(
  bots: readonly T[],
  query: string,
  limit = 8,
): T[] {
  const q = query.trim().toLowerCase();
  const rankOf = (b: T): number => {
    const n = b.name.toLowerCase();
    const id = b.id.toLowerCase();
    if (!q) return 0;
    if (n.startsWith(q)) return 0;
    if (n.includes(q)) return 1;
    if (id.startsWith(q)) return 2;
    if (id.includes(q)) return 3;
    if ((b.role ?? "").toLowerCase().includes(q)) return 4;
    return -1;
  };
  return bots
    .map((b, idx) => ({ b, r: rankOf(b), idx }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.idx - b.idx)
    .slice(0, limit)
    .map((x) => x.b);
}

/** 文本里 @ 了哪位专员（按名字或 id，长名字优先） */

export function mentionBotInText<T extends { id: string; name: string }>(
  text: string,
  bots: readonly T[],
): T | null {
  const sorted = [...bots].sort((a, b) => b.name.length - a.name.length);
  for (const b of sorted) {
    if (text.includes(`@${b.name}`) || (b.id && text.includes(`@${b.id}`))) return b;
  }
  return null;
}
