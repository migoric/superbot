/**
 * steer（立即插话接管）交接材料提取：纯确定性代码，不花一次模型调用。
 * 从被取消/被中止任务的 trace 里捞出：
 * - 已抓取或检索到的来源 URL（排除搜索引擎结果页，最多 25 个）；
 * - 已成功 fetch_webpage 的正文关键摘录（最多 5 段，每段 360 字）；
 * - 已有的部分 finalText（若有）。
 * 配合 HANDOFF 文件一起注入续派上下文，保证「接着已有成果改方向」，而不是从零重搜再烧一轮 token。
 */

export interface SteerMaterial {
  urls: string[];
  excerpts: string[];
  partialFinal: string;
  prevAsk: string;
}

function bbOf(rec: Record<string, unknown>): Record<string, unknown> {
  const spec = rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined;
  return spec?.options?.blackboard ?? {};
}

function extractUrls(text: string, into: Set<string>): void {
  if (!text) return;
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>)\]\\`，。；、]+/g)) {
    let u = m[0].replace(/[.,;:!?]+$/, '');
    try {
      const parsed = new URL(u);
      const host = parsed.hostname.toLowerCase();
      if (/^(www\.)?(bing|google|duckduckgo)\.(com|cn)$/.test(host) && parsed.pathname.startsWith('/search')) continue;
      u = u.slice(0, 300);
      if (into.size < 25) into.add(u);
    } catch {
      // 非法 URL 忽略
    }
  }
}

export function extractSteerMaterial(rec: Record<string, unknown>): SteerMaterial {
  const urls = new Set<string>();
  const excerpts: string[] = [];
  const result = (rec.result ?? {}) as { finalText?: unknown; trace?: { spans?: Array<{ events?: Array<{ name?: string; body?: unknown }> }> } };
  for (const span of result.trace?.spans ?? []) {
    for (const ev of span.events ?? []) {
      const body = (ev.body ?? {}) as Record<string, unknown>;
      if (ev.name === 'tool.input') {
        const raw = typeof body.input === 'string' ? body.input : body.input ? JSON.stringify(body.input) : '';
        extractUrls(raw, urls);
      } else if (ev.name === 'tool.output') {
        const content = typeof body.content === 'string' ? body.content : '';
        if (body.tool === 'fetch_webpage' && body.ok !== false && content.length > 0) {
          const lines = content.split('\n').filter((l) => !l.startsWith('网页：') && !l.startsWith('（缓存提示'));
          const clean = lines.join('\n').replace(/\s+/g, ' ').trim();
          if (clean.length > 30 && excerpts.length < 5) {
            excerpts.push(clean.slice(0, 360));
          }
          extractUrls(content, urls);
        }
      }
    }
  }

  const bb = bbOf(rec);
  const msgs = (rec.spec as { messages?: Array<{ content?: unknown }> } | undefined)?.messages ?? [];
  const firstMsg = msgs.map((m) => (typeof m.content === 'string' ? m.content : '')).find((s) => s.trim()) ?? '';
  const prevAsk = (typeof bb.taskText === 'string' && bb.taskText.trim() ? bb.taskText : firstMsg)
    .split(/\n*\s*【/)[0]!
    .trim()
    .slice(0, 600);
  const partialFinal = typeof result.finalText === 'string' ? result.finalText.trim().slice(0, 1_500) : '';
  return { urls: [...urls], excerpts, partialFinal, prevAsk };
}

export function buildSteerExtraContext(material: SteerMaterial, prevTaskId: string): string {
  const lines = [
    `【用户中途插话接管：上一轮任务 ${prevTaskId} 已按用户要求立即中止并在此交接继续】`,
    '重要纪律：上一轮已经抓取过的网页材料见下方摘录，禁止把已读过的 URL 重新抓一遍或从零重新搜索同一主题；优先直接利用已摘材料写进交付，只对本轮插话新要求里缺失的信息做少量补充检索（遵守预算上限）。',
    `- 上一轮目标：${material.prevAsk || '（见承接上下文）'}`,
  ];
  if (material.urls.length > 0) {
    lines.push('- 上一轮已发现/抓取的来源 URL（可直接引用）：', ...material.urls.slice(0, 15).map((u) => `  · ${u}`));
  }
  if (material.excerpts.length > 0) {
    lines.push('- 已抓取正文关键摘录（直接可用，无需重抓）：', ...material.excerpts.map((e, i) => `  ${i + 1}. ${e}`));
  }
  if (material.partialFinal) {
    lines.push(`- 上一轮已有部分文字产出：${material.partialFinal}`);
  }
  lines.push('请以用户本轮最新插话指令为最高优先级继续执行并交付成品；若插话只是补充要求，保留上一轮有效成果做增改。');
  return lines.join('\n');
}
