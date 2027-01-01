/**
 * 首尾双向保留截断（纯函数，UTF-16 代理对安全）：
 * 长任务原文或长交付物的关键约束/结尾问题常出现在**末尾**，纯头部 `.slice(0, N)` 会把它们切掉。
 * 按 headRatio 保留开头、其余保留结尾，中间用省略标记连接，总长度不超过 maxChars（含标记）。
 */
export function sliceHeadTail(text: string, maxChars: number, headRatio = 0.6): string {
  const limit = Math.max(40, Math.floor(maxChars));
  if (text.length <= limit) return text;
  const marker = '\n…（中段省略）…\n';
  const budget = limit - marker.length;
  let headEnd = Math.floor(budget * Math.min(0.85, Math.max(0.15, headRatio)));
  let tailStart = text.length - (budget - headEnd);
  // 避免把 emoji / 代理对从中间劈开
  if (headEnd > 0) {
    const code = text.charCodeAt(headEnd - 1);
    if (code >= 0xd800 && code <= 0xdbff) headEnd -= 1;
  }
  if (tailStart > 0 && tailStart < text.length) {
    const code = text.charCodeAt(tailStart);
    if (code >= 0xdc00 && code <= 0xdfff) tailStart += 1;
  }
  if (tailStart < headEnd) tailStart = headEnd;
  return `${text.slice(0, headEnd)}${marker}${text.slice(tailStart)}`;
}
