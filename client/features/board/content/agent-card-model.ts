/**
 * 受控的 Agent 生成式卡片协议（P2-3 白名单路线）：
 * - 模型只能在结果里写 ```agent-card 围栏 JSON 声明「方案拍板卡」；
 * - 严格白名单校验组件类型、字段长度、选项数量与唯一 id；不支持的类型、越界或非法字段一律拒绝渲染（不执行任何代码/URL）；
 * - 唯一支持的动作是「按所选方案继续交代」，由渲染层调用既有 `continueTask` 走后端权限与任务校验。
 */

export interface AgentDecisionOption {
  id: string;
  label: string;
  detail?: string;
  prompt: string;
  botId?: string;
}

export interface AgentDecisionCard {
  type: "decision";
  title: string;
  summary?: string;
  options: AgentDecisionOption[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function validateAgentCard(raw: unknown): AgentDecisionCard | null {
  if (!isPlainObject(raw)) return null;
  if (raw.type !== "decision") return null;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title || title.length > 80) return null;
  let summary: string | undefined;
  if (raw.summary !== undefined) {
    if (typeof raw.summary !== "string" || raw.summary.length > 400) return null;
    summary = raw.summary.trim() || undefined;
  }
  if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > 4) return null;
  const seenIds = new Set<string>();
  const options: AgentDecisionOption[] = [];
  for (const o of raw.options) {
    if (!isPlainObject(o)) return null;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    const label = typeof o.label === "string" ? o.label.trim() : "";
    const prompt = typeof o.prompt === "string" ? o.prompt.trim() : "";
    if (!/^[a-zA-Z0-9_-]{1,24}$/.test(id) || seenIds.has(id)) return null;
    if (!label || label.length > 32 || !prompt || prompt.length > 300) return null;
    let detail: string | undefined;
    if (o.detail !== undefined) {
      if (typeof o.detail !== "string" || o.detail.length > 140) return null;
      detail = o.detail.trim() || undefined;
    }
    let botId: string | undefined;
    if (o.botId !== undefined) {
      if (typeof o.botId !== "string" || !/^[a-zA-Z0-9_-]{1,40}$/.test(o.botId)) return null;
      botId = o.botId;
    }
    seenIds.add(id);
    options.push({ id, label, prompt, ...(detail ? { detail } : {}), ...(botId ? { botId } : {}) });
  }
  return { type: "decision", title, ...(summary ? { summary } : {}), options };
}

export function parseAgentCards(markdown: string | null | undefined): AgentDecisionCard[] {
  if (!markdown || !markdown.includes("```agent-card")) return [];
  const out: AgentDecisionCard[] = [];
  const re = /```agent-card[ \t]*\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null && out.length < 2) {
    const body = (m[1] ?? "").trim();
    if (!body) continue;
    try {
      const spec = validateAgentCard(JSON.parse(body));
      if (spec) out.push(spec);
    } catch {
      // 非法 JSON 忽略，正文 Markdown 仍照常显示
    }
  }
  return out;
}
