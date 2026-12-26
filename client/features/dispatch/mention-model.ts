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
