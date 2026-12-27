import { type BotDto, type CodeOptsDto, type ContentBlock, type DeliberationViewDto, type DeliveryVerificationDto, type RuleDto, type TaskCollabSummaryDto, type TaskRecord, type TraceEvent, type TraceSpan } from "../api/client";

export type TaskState = "queued" | "running" | "needs_approval" | "done" | "failed";
export type StepState = "pending" | "running" | "done" | "blocked" | "skipped" | "failed";
export type Connection = "connecting" | "online" | "offline";

export interface Step {
  id: string;
  label: string;
  state: StepState;
  /** trace 里这一刻的时间戳（毫秒）；没有事件时间的旧记录 / 推导步骤为 null */
  at: number | null;
  /** 步骤下的一行等宽小注（机器信息：项目目录、模式）；没有就 null */
  note: string | null;
}

/** 一条等待人拍板的工具调用：approve / reject 时按 id 回传决定 */
export interface Approval {
  id: string;
  tool: string;
  action: string;
  detail: string;
  /** 会跑本机命令的审批（bash / 编程 CLI）：完整未截断命令原文，不混入模型写的 why */
  command?: string;
  cwd?: string;
  /** 非 shell 类的原始参数原文（如 screen_set_text 的完整写入内容），绝不截断 */
  rawText?: string;
  rawTextLabel?: string;
  /** 模型自己写的 why（只作参考说明，审批决策以原始参数为准） */
  why?: string;
  /** 本轮执行链里已读取过外部网页内容：高危动作需额外提示核对原始参数 */
  externalContentSeen?: boolean;
}

/** 会话模式里一次审批的状态：谁批的、等了多久（来自 trace 的 approval.decided） */
export interface ApprovalTrace {
  state: "pending" | "approved" | "rejected";
  by: string | null;
  waitedMs?: number;
}

/** 一个专员会话里的一步（本机操作的一步 / Claude Code 的一次调用 / 未知工具） */
export interface SessionEntry {
  id: string;
  label: string;
  state: StepState;
  at: number | null;
  note: string | null;
  /** 交办给 Claude Code 的任务或本机操作的 why（原文） */
  ask: string | null;
  output: string | null;
  command?: string;
  cwd?: string;
  approval?: ApprovalTrace;
}

export type SessionKind = "ops" | "coder" | "delegate" | "tool";

/**
 * 一次「多 agent 会话」里某个专员的独立会话：
 * - delegate：Router 派给知微/主笔/自建专员（@SubAgent，独立上下文）——交办 + 回报；
 * - ops：妙手在 Mac 上的一串本机操作（每一步带审批状态与输出）；
 * - coder：鲁班把你的活交给本机 Claude Code（交办 + 命令 + 输出）；
 * - tool：其它工具调用（原样归到主会话名下）。
 * 主会话（中枢 / Router）本身不在这里：用户派活 + 中枢的最终回复在 Task 上。
 */
export interface AgentSession {
  id: string;
  botId: string;
  kind: SessionKind;
  state: StepState;
  at: number | null;
  ask: string | null;
  report: string | null;
  entries: SessionEntry[];
}

export interface Task {
  id: string;
  title: string;
  botId: string;
  state: TaskState;
  steps: Step[];
  /** 这次派活里各专员开的会话（按开始时间）；没有专员参与时是空数组 */
  sessions: AgentSession[];
  tokens: number;
  cost: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  pending: Approval[];
  error: string | null;
  resultText: string | null;
  deliberation?: DeliberationViewDto;
  contextId?: string;
  source?: string;
  customTitle?: string;
  archived?: boolean;
  pinned?: boolean;
  cancelled?: boolean;
  collab?: TaskCollabSummaryDto;
  acceptanceCriteria?: string[];
  deliveryLevel?: "L0" | "L1" | "L2";
  /** L0 静默任务标记（不弹横幅不远程推送） */
  quiet?: boolean;
  /** 细分来源（如 automation 定时触发） */
  taskSource?: string;
  verification?: DeliveryVerificationDto;
  /** 用户原始任务文本（不含注入块），供重派/展示使用 */
  taskText?: string;
  codeOpts?: CodeOptsDto;
  suspendedReason?: string | null;
  wakeAt?: number | null;
}

export interface Bot {
  id: string;
  name: string;
  role: string;
  /** 身份色，1–5 对应主题的 chart-1…chart-5 */
  hue: number;
  /** 它的活会动到 bot 之外的世界（本机界面 / 项目代码），要人批准 */
  acts?: boolean;
  /** 一句话职责（来自 superdesk 的 BotDef） */
  brief?: string;
  /** superdesk 内置的专员；用户新建的为 false */
  builtin?: boolean;
  kind?: "text" | "ops" | "code" | "router";
  /** 擅长的事（短标签，来自 BotDef.skills） */
  skills?: string[];
  /** 智能体 / 推理强度 / 额度来源 / 工作区 / 可以调用（对照 Mira 的助手设置） */
  agent?: "agentia" | "claude-code" | "local" | "default";
  effort?: "low" | "medium" | "high" | "xhigh";
  quota?: "auto" | "space";
  workspace?: string;
  canCall?: string[];
  /** 长期规矩（用户说「以后……」沉淀下来的） */
  rules?: RuleDto[];
}

export type FilterId = "all" | "approval" | "running" | "done" | "archived";
export type BotMood = "idle" | "working" | "waiting" | "failed";

export const STATE_META: Record<TaskState, { label: string; dot: string }> = {
  queued: { label: "排队中", dot: "bg-idle" },
  running: { label: "进行中", dot: "bg-running" },
  needs_approval: { label: "待批准", dot: "bg-approval" },
  done: { label: "已完成", dot: "bg-done" },
  failed: { label: "失败", dot: "bg-failed" },
};

/**
 * bot 名单来自 superdesk 的 GET /bots（内置 research / writer / ops / coder + 用户新建的专员）。
 * 这里只剩一个本地条目：中枢 = Router 自己直接回答时任务的归属，不是独立能力。
 */
export function fromDto(d: BotDto): Bot {
  return {
    id: d.id,
    name: d.name,
    role: d.role,
    brief: d.brief,
    hue: d.hue,
    builtin: d.builtin === true,
    kind: d.kind,
    skills: d.skills ?? [],
    agent: d.agent ?? "agentia",
    effort: d.effort ?? "medium",
    quota: d.quota ?? "space",
    workspace: d.workspace ?? "",
    canCall: d.canCall ?? [],
    rules: d.rules ?? [],
    // 妙手（ops）动界面，鲁班（code）动项目代码——都要人批准；鲁班实际调的是本机 Claude Code
    acts: d.kind === "ops" || d.kind === "code",
  };
}

export const ROUTER_BOT: Bot = { id: "assistant", name: "中枢", role: "统一入口", hue: 5, kind: "router", builtin: true };
export function isCodingTool(tool: string): boolean {
  return tool === "code_agent" || tool === "claude_code";
}

/** 输入参数对应的引擎显示名（auto / 未填返回「编程 Agent」） */
export function codingEngineName(tool: string, input: Record<string, unknown>): string {
  if (tool === "claude_code") return "Claude Code";
  switch (input.engine) {
    case "claude": return "Claude Code";
    case "codex": return "Codex";
    case "kimi": return "Kimi Code";
    case "deepseek": return "DeepSeek";
    case "dsh": return "DeepSeek Harness";
    default: return "编程 Agent";
  }
}

/** 侧栏编程不可用时的提示文案（一行安静的话）；只要有任一款编程引擎就绪就不提示 */
// ---------------------------------------------------------------- 记录翻译

export function parseInput(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw) as unknown;
      return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  return {};
}

/** 追问会把【承接上下文…】拼进首条 user 消息；展示与再派生标题时只取用户本轮要求的首行。 */
/** 列表与详情主标题最大字符数：完整指令放到详情「任务原文」折叠块展示 */
export const TASK_TITLE_MAX_CHARS = 28;

export function cleanTaskTitle(raw: string): string {
  const main = raw.split(/\n*\s*【承接上下文：/)[0] ?? "";
  const firstLine = main
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean) ?? "";
  if (!firstLine) return "";
  // 去掉开头的 @专员 点名前缀（由谁接的活由头像与专员名表达，避免标题都是 @某某 开头）
  const withoutMention = firstLine.replace(/^(?:@[^\s@]+\s+)+/, "").trim() || firstLine;
  // 本身已经简短（≤28 字）的指令原样保留自然措辞（如「帮我写周报」「以后翻译保留术语，不要意译」）
  if (withoutMention.length <= TASK_TITLE_MAX_CHARS) return withoutMention;
  // 长指令：优先提取「…」/“…”里的明确主题（如「请写一篇笔记，主题是「本地优先」…」）
  const quoted = withoutMention.match(/[「“]([^」”]{4,32})[」”]/)?.[1]?.trim();
  let candidate = quoted ?? withoutMention;
  // 去掉客套前缀与格式约束从句（保留「不要意译」这类语义规矩，只切「不要使用…」「要求…」等交付约束）
  candidate = candidate.replace(/^(?:请帮我|请帮忙|麻烦你|麻烦|请|帮我|帮忙)\s*/, "") || candidate;
  const cut = candidate.match(/^([\s\S]{6,}?)[，,。；;]\s*(?:要求|需要|注意|格式|约束|必须|不要使|请勿|篇幅|字数|输出|包含)/);
  if (cut?.[1]) candidate = cut[1].trim();
  candidate = candidate.replace(/[。．.]+$/, "").trim() || withoutMention;
  return candidate.length > TASK_TITLE_MAX_CHARS ? `${candidate.slice(0, TASK_TITLE_MAX_CHARS - 1)}…` : candidate;
}

/** 用户完整任务原文（去掉注入的承接上下文后缀），供详情「任务原文」折叠块展示 */
export function originalPromptOf(rec: TaskRecord): string {
  const direct = rec.taskText ?? rec.spec?.options?.blackboard?.taskText;
  if (typeof direct === "string" && direct.trim()) return direct.split(/\n*\s*【承接上下文：/)[0]!.trim();
  for (const m of rec.spec?.messages ?? []) {
    if (m.role === "user" && typeof m.content === "string" && m.content.trim()) {
      return m.content.split(/\n*\s*【承接上下文：/)[0]!.trim();
    }
  }
  return "";
}

export function titleOf(rec: TaskRecord): string {
  for (const m of rec.spec?.messages ?? []) {
    if (m.role === "user" && typeof m.content === "string" && m.content.trim()) {
      const cleaned = cleanTaskTitle(m.content);
      if (cleaned) return cleaned;
    }
  }
  return "（没有描述的任务）";
}

export function toolUsesOf(rec: TaskRecord): Record<string, { tool: string; input: Record<string, unknown> }> {
  const out: Record<string, { tool: string; input: Record<string, unknown> }> = {};
  for (const m of rec.spec?.messages ?? []) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content as ContentBlock[]) {
      if (block && block.type === "tool_use" && typeof block.id === "string") {
        out[block.id] = { tool: String(block.name ?? "tool"), input: parseInput(block.input) };
      }
    }
  }
  return out;
}

/** 项目目录的展示短名：磁盘目录还叫 botfloor 时，界面与审批文案也显示 SuperBot */
export function projectName(cwd: unknown): string {
  const parts = String(cwd ?? "")
    .split("/")
    .filter(Boolean);
  const last = parts.length > 0 ? parts[parts.length - 1] : "项目";
  return last === "botfloor" ? "SuperBot" : last;
}

export function toolStepLabel(tool: string, input: Record<string, unknown>, botList: Bot[] = []): string {
  if (tool === "screen_snapshot") return "读取当前界面";
  if (isCodingTool(tool)) {
    const proj = projectName(input.cwd);
    const plan = input.mode === "plan";
    if (tool === "claude_code") return plan ? `用 Claude Code 看 ${proj}` : `用 Claude Code 改 ${proj}`;
    const name = codingEngineName(tool, input);
    if (name === "编程 Agent") return plan ? `让编程 Agent 看 ${proj}` : `让编程 Agent 改 ${proj}`;
    return plan ? `用 ${name} 看 ${proj}` : `用 ${name} 改 ${proj}`;
  }
  if (tool === "screen_click") return `点击 ${String(input.id ?? "元素")}`;
  if (tool === "screen_set_text") return `填写 ${String(input.id ?? "输入框")}`;
  if (tool === "bash") {
    const cmd = String(input.command ?? "").trim().replace(/\s+/g, " ");
    return cmd ? `执行命令 ${cmd.slice(0, 42)}${cmd.length > 42 ? "…" : ""}` : "执行 bash 命令";
  }
  if (tool === "find_files") return `查找文件「${String(input.pattern ?? "")}」`;
  if (tool === "search_text") return `搜索内容「${String(input.pattern ?? "")}」`;
  if (tool === "read_text_file") {
    const p = String(input.path ?? "");
    return `读取 ${p.split("/").filter(Boolean).slice(-2).join("/") || p || "文件"}`;
  }
  if (tool === "researcher") return "派给知微调研";
  if (tool === "writer") return "派给主笔写稿";
  if (tool === "translator") return "派给信雅翻译";
  if (tool === "delegate") {
    const b = botList.find((x) => x.id === String(input.botId ?? ""));
    return b ? `交给${b.name}` : "派给助手";
  }
  return tool;
}

export function approvalAction(tool: string, input: Record<string, unknown>): string {
  if (isCodingTool(tool)) {
    const proj = projectName(input.cwd);
    const plan = input.mode === "plan";
    if (tool === "claude_code") return plan ? `用你的 Claude Code 只读分析 ${proj}` : `用你的 Claude Code 改 ${proj}`;
    const name = codingEngineName(tool, input);
    if (name === "编程 Agent") return plan ? `让编程 Agent 只读分析 ${proj}` : `让编程 Agent 在 ${proj} 改代码跑命令`;
    return plan ? `用 ${name} 只读分析 ${proj}` : `用 ${name} 在 ${proj} 改代码跑命令`;
  }
  if (tool === "screen_click") return `点击元素 ${String(input.id ?? "")}`.trim();
  if (tool === "screen_set_text") return `写入 ${String(input.id ?? "输入框")}`;
  if (tool === "bash") return "在本机执行一条 bash 命令（可能修改文件或运行程序）";
  return tool;
}

export function approvalDetail(tool: string, input: Record<string, unknown>): string {
  if (isCodingTool(tool)) {
    const task = typeof input.task === "string" ? input.task : "";
    const mode = input.mode === "plan" ? "只读分析，不改文件" : "可改文件、跑命令";
    const engineText =
      tool === "claude_code"
        ? "Claude Code"
        : codingEngineName(tool, input) === "编程 Agent"
          ? "自动选择已就绪引擎"
          : codingEngineName(tool, input);
    return `${task} · ${mode} · 引擎：${engineText} · ${String(input.cwd ?? "")}`;
  }
  const why = typeof input.why === "string" ? input.why : "";
  if (tool === "bash") {
    const rawCmd = typeof input.command === "string" ? input.command.trim() : "";
    const cmd = rawCmd.length > 300 ? `${rawCmd.slice(0, 300)}…` : rawCmd;
    const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : "家目录";
    return `${why ? `${why} · ` : ""}命令：${cmd || "（空）"} · 目录：${cwd}`;
  }
  if (tool === "screen_set_text" && typeof input.value === "string") {
    return why ? `${why} · 内容「${input.value}」` : `内容「${input.value}」`;
  }
  return why;
}

/** 步骤下的等宽小注：只给机器信息（项目目录 / 分析还是可写），其余步骤留空不凑字 */
export function stepNote(tool: string, input: Record<string, unknown>): string | null {
  if (!isCodingTool(tool)) return null;
  const mode = input.mode === "plan" ? "只读分析" : "可改文件、跑命令";
  const cwd = typeof input.cwd === "string" ? input.cwd : "";
  const base = cwd ? `${mode} · ${cwd}` : mode;
  if (tool === "claude_code") return base;
  const name = codingEngineName(tool, input);
  return `${name === "编程 Agent" ? "自动选引擎" : name} · ${base}`;
}

/**
 * 编程任务在审批卡/时间线上展示的命令预览：
 * - 旧 claude_code / 指定 Claude：拼与后端一致的 claude CLI 命令；
 * - 指定 Codex：拼 codex exec 真实沙箱命令；
 * - Kimi / DeepSeek / 自动：返回 null（API 引擎不是单条 shell 命令，不编假 $ 命令，详情看 detail/stepNote 里的模式与目录）。
 */
export function codingCommand(tool: string, input: Record<string, unknown>): { command: string; cwd: string } | null {
  const task = typeof input.task === "string" ? input.task : "";
  const cwd = typeof input.cwd === "string" ? input.cwd : "";
  const plan = input.mode === "plan";
  const engine = tool === "claude_code" ? "claude" : input.engine;
  if (engine === "claude") {
    const flags = plan ? "--permission-mode plan" : "--dangerously-skip-permissions";
    return { command: `claude -p "${task}" --output-format json ${flags}`, cwd };
  }
  if (engine === "codex") {
    const sandbox = plan ? "read-only" : "workspace-write --full-auto";
    return { command: `codex exec --sandbox ${sandbox} --cd "${cwd}" "${task}"`, cwd };
  }
  if (engine === "dsh") {
    return { command: `dsh headless --permission-mode ${plan ? "read-only" : "workspace-write"} --approval-policy never "${task}"`, cwd };
  }
  return null;
}

export function stateOf(status: string): TaskState {
  if (status === "queued") return "queued";
  if (status === "running") return "running";
  if (status === "suspended") return "needs_approval";
  if (status === "succeeded") return "done";
  if (status === "failed" || status === "cancelled") return "failed";
  return "running";
}

export function errorOf(rec: TaskRecord): string | null {
  if (rec.status !== "failed" && rec.status !== "cancelled") return null;
  const raw = rec.error ?? rec.result?.error;
  if (typeof raw === "string" && raw) return raw;
  if (raw && typeof raw === "object") {
    const msg = (raw as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
    try {
      return JSON.stringify(raw);
    } catch {
      return "任务失败";
    }
  }
  return rec.status === "cancelled" ? "任务已取消" : "任务失败，本地服务未返回具体原因";
}

export interface Derived {
  steps: Step[];
  pending: Approval[];
  botId: string;
}

export function derive(rec: TaskRecord, botList: Bot[] = []): Derived {
  const spans: TraceSpan[] = rec.result?.trace?.spans ?? [];
  const events: TraceEvent[] = [];
  // 这次派活里实际动手的专员：只有一位 → 任务归他；多位（知微查、主笔写…）→ 归主会话中枢统筹
  const workers = new Set<string>();
  const noteWorker = (tool: string, input: Record<string, unknown>) => {
    if (tool.startsWith("screen_")) workers.add("ops");
    else if (isCodingTool(tool)) workers.add("coder");
    else if (tool === "researcher") workers.add("research");
    else if (tool === "writer") workers.add("writer");
    else if (tool === "translator") workers.add("translator");
    else if (tool === "delegate") workers.add(typeof input.botId === "string" && input.botId ? input.botId : "assistant");
  };

  for (const span of spans) {
    const sub = span.attributes?.subagent;
    if (typeof sub === "string") {
      if (/writ/i.test(sub)) workers.add("writer");
      else if (/research/i.test(sub)) workers.add("research");
      else if (/translat/i.test(sub)) workers.add("translator");
    }
    for (const ev of span.events ?? []) events.push(ev);
  }
  // 按时间排一遍；缺失时间或同一毫秒的保持 span 里的原顺序
  events.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));

  const steps: Step[] = [];
  const byId: Record<string, Step> = {};
  const inputs: Record<string, { tool: string; input: Record<string, unknown> }> = {};
  const declared = toolUsesOf(rec);
  // 挂起的记录 trace 里可能只有 approval.requested（没有 tool.input）：归属和步骤要从 spec 里的 tool_use 补判
  for (const d of Object.values(declared)) noteWorker(d.tool, d.input);

  const ensure = (id: string, tool: string, input: Record<string, unknown>): Step => {
    let step = byId[id];
    if (!step) {
      step = { id, label: toolStepLabel(tool, input, botList), state: "running", at: null, note: stepNote(tool, input) };
      byId[id] = step;
      steps.push(step);
      inputs[id] = { tool, input };
    }
    return step;
  };

  for (const ev of events) {
    const body = (ev.body ?? {}) as Record<string, unknown>;
    const at = typeof ev.time === "number" ? ev.time : null;
    if (ev.name === "tool.input") {
      const tool = String(body.tool ?? "");
      const id = String(body.tool_use_id ?? "");
      if (!id) continue;
      const parsed = parseInput(body.input);
      // delegate 是通用专员入口：真正干活的是 input.botId 指向的那位自定义 bot
      noteWorker(tool, parsed);
      const st = ensure(id, tool, parsed);
      st.state = "running";
      if (at !== null) st.at = at;
    } else if (ev.name === "approval.requested") {
      const ids = Array.isArray(body.tool_use_ids) ? (body.tool_use_ids as string[]) : [];
      for (const id of ids) {
        const step = byId[id];
        if (step) {
          step.state = "blocked";
          if (step.at === null && at !== null) step.at = at;
        }
      }
    } else if (ev.name === "approval.decided") {
      const step = byId[String(body.tool_use_id ?? "")];
      if (step) step.state = body.approved === false ? "skipped" : "running";
    } else if (ev.name === "tool.output") {
      const step = byId[String(body.tool_use_id ?? "")];
      // 拒绝审批是「已跳过」，工具真跑失败是「失败」—— 别混成一个状态
      if (step) step.state = body.ok === false ? "failed" : "done";
    }
  }

  // 本轮是否接触过外部网页/外部来源内容（含子代理内部的 fetch_webpage 工具事件）
  const externalContentSeen =
    /^(web|email|forward|mail|wechat)/i.test(String(rec.source ?? "")) ||
    events.some((ev) => ev.name === "tool.input" && String((ev.body as Record<string, unknown> | undefined)?.tool ?? "") === "fetch_webpage") ||
    Object.values(declared).some((d) => d.tool === "fetch_webpage");

  // 挂起的审批：id 来自 pendingApprovals；入参优先取 spec 里完整 tool_use（trace tool.input 超 2000 字会被 JSON 截断成 {}），trace 补齐缺失键
  const pending: Approval[] = [];
  for (const id of rec.pendingApprovals ?? []) {
    const fromTrace = inputs[id];
    const fromSpec = declared[id];
    const known =
      fromSpec && fromTrace
        ? { tool: fromSpec.tool || fromTrace.tool, input: { ...fromTrace.input, ...fromSpec.input } }
        : (fromSpec ?? fromTrace ?? { tool: "操作", input: {} });
    noteWorker(known.tool, known.input);
    const approval: Approval = {
      id,
      tool: known.tool,
      action: approvalAction(known.tool, known.input),
      detail: approvalDetail(known.tool, known.input),
    };
    if (typeof known.input.why === "string" && known.input.why.trim()) approval.why = known.input.why.trim();
    if (externalContentSeen) approval.externalContentSeen = true;
    if (known.tool === "bash" && typeof known.input.command === "string") {
      approval.command = known.input.command;
      approval.rawText = known.input.command;
      approval.rawTextLabel = "要执行的命令原文";
    }
    if (known.tool === "screen_set_text" && typeof known.input.value === "string") {
      approval.rawText = known.input.value;
      approval.rawTextLabel = "要写入输入框的完整内容";
    }
    if (isCodingTool(known.tool)) {
      const c = codingCommand(known.tool, known.input);
      if (c) {
        approval.command = c.command;
        approval.cwd = c.cwd;
      }
    }
    // code_agent 在 engine=kimi/deepseek/auto 时 codingCommand 返回 null，也要把精确 cwd 带出来给「顺手放权」
    if (!approval.cwd && typeof known.input.cwd === "string" && known.input.cwd.trim()) {
      approval.cwd = known.input.cwd.trim();
    }
    pending.push(approval);
    // 挂起但 trace 里还没有这条 tool.input 时，补一步在时间线上
    const existing = byId[id];
    if (existing) {
      existing.state = "blocked";
    } else {
      const step: Step = {
        id,
        label: toolStepLabel(known.tool, known.input, botList),
        state: "blocked",
        at: rec.createdAt ?? null,
        note: stepNote(known.tool, known.input),
      };
      byId[id] = step;
      steps.push(step);
    }
  }

  const ids = [...workers];
  const botId = ids.length === 1 ? ids[0] : "assistant";
  return { steps, pending, botId };
}
// ---------------------------------------------------------------- 多 agent 会话

export interface RawCall {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  at: number | null;
  resultText: string | null;
  resultError: boolean;
  output: string | null;
  ok: boolean | null;
  decided: { approved: boolean; by: string | null; waitedMs?: number } | null;
  sawInput: boolean;
}

export function textOfBlocks(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object") {
      const b = part as { type?: unknown; text?: unknown };
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

export function sessionStateOf(entries: { state: StepState }[]): StepState {
  if (entries.some((e) => e.state === "blocked")) return "blocked";
  if (entries.some((e) => e.state === "running")) return "running";
  if (entries.some((e) => e.state === "failed")) return "failed";
  if (entries.length > 0 && entries.every((e) => e.state === "done" || e.state === "skipped")) return "done";
  return "pending";
}

/**
 * 把一次派活拆成多段 agent 会话：
 * - Router 的工具调用顺序以 trace 的 tool.input 为准（非挂起记录里 spec.messages 往往只有用户那句）；
 * - 挂起记录的 trace 可能只有 approval.requested，工具名和入参从 spec.messages 的 tool_use 补；
 * - tool_result（spec.messages）与 tool.output（trace）互为补充，审批状态取 pendingApprovals / trace / approvals。
 * 产出按第一次出现的时间排好；中枢的主会话（用户那句 + 最终回复）留在 Task 上，不在这里。
 */
export function buildSessions(rec: TaskRecord, steps: Step[], botList: Bot[] = []): AgentSession[] {
  const stepById: Record<string, Step> = {};
  for (const s of steps) stepById[s.id] = s;
  const raws: Record<string, RawCall> = {};
  const order: string[] = [];

  const ensure = (id: string, tool: string, input: Record<string, unknown>): RawCall => {
    let r = raws[id];
    if (!r) {
      r = { id, tool: tool || "tool", input, at: null, resultText: null, resultError: false, output: null, ok: null, decided: null, sawInput: false };
      raws[id] = r;
      order.push(id);
      return r;
    }
    if (tool && tool !== "tool" && (r.tool === "tool" || !r.tool)) r.tool = tool;
    if (Object.keys(r.input).length === 0 && Object.keys(input).length > 0) r.input = input;
    return r;
  };

  // 1) spec.messages：tool_use 给出挂起时也拿得到的工具名/入参，tool_result 给出文字回报
  for (const m of rec.spec?.messages ?? []) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content as ContentBlock[]) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_use" && typeof block.id === "string") {
        ensure(block.id, String(block.name ?? "tool"), parseInput(block.input));
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const r = ensure(block.tool_use_id, "tool", {});
        r.resultText = textOfBlocks(block.content);
        r.resultError = block.is_error === true;
      }
    }
  }

  // 2) trace：tool.input 定顺序/时间/入参，approval.* 定审批经过，tool.output 定输出
  for (const span of rec.result?.trace?.spans ?? []) {
    for (const ev of span.events ?? []) {
      const body = (ev.body ?? {}) as Record<string, unknown>;
      const at = typeof ev.time === "number" ? ev.time : null;
      if (ev.name === "tool.input") {
        const id = String(body.tool_use_id ?? "");
        if (!id) continue;
        const r = ensure(id, String(body.tool ?? "tool"), parseInput(body.input));
        r.sawInput = true;
        if (r.at === null && at !== null) r.at = at;
      } else if (ev.name === "approval.requested") {
        const ids = Array.isArray(body.tool_use_ids) ? (body.tool_use_ids as string[]) : [];
        for (const id of ids) {
          const r = ensure(id, "tool", {});
          if (r.at === null && at !== null) r.at = at;
        }
      } else if (ev.name === "approval.decided") {
        const id = String(body.tool_use_id ?? "");
        if (!id) continue;
        const r = ensure(id, "tool", {});
        r.decided = {
          approved: body.approved !== false,
          by: typeof body.decidedBy === "string" ? body.decidedBy : null,
          waitedMs: typeof body.waitedMs === "number" ? body.waitedMs : undefined,
        };
      } else if (ev.name === "tool.output") {
        const id = String(body.tool_use_id ?? "");
        if (!id) continue;
        const r = ensure(id, String(body.tool ?? "tool"), {});
        if (typeof body.content === "string") r.output = body.content;
        else if (body.content !== undefined) r.output = textOfBlocks(body.content);
        r.ok = body.ok !== false;
      }
    }
  }

  const sessions: AgentSession[] = [];
  let ops: AgentSession | null = null;
  let coder: AgentSession | null = null;
  let generic: AgentSession | null = null;

  // 按首次出现时间排序（无时间的排最后，同一时间或都缺时间保持发现顺序），保证会话与组内步骤都按时间推进
  const sortedIds = order
    .map((id, idx) => ({ id, idx }))
    .sort((a, b) => {
      const ta = raws[a.id].at ?? Number.POSITIVE_INFINITY;
      const tb = raws[b.id].at ?? Number.POSITIVE_INFINITY;
      return ta !== tb ? ta - tb : a.idx - b.idx;
    })
    .map((x) => x.id);

  for (const id of sortedIds) {
    const r = raws[id];
    const step = stepById[id];
    const failed = r.resultError || r.ok === false;
    const hasOutput = r.resultText !== null || r.output !== null;
    const state: StepState = step?.state ?? (failed ? "failed" : hasOutput ? "done" : "running");
    const approval: ApprovalTrace | undefined = rec.pendingApprovals?.includes(id)
      ? { state: "pending", by: null }
      : r.decided
        ? { state: r.decided.approved ? "approved" : "rejected", by: r.decided.by, waitedMs: r.decided.waitedMs }
        : rec.approvals?.[id]
          ? { state: rec.approvals[id]?.approved === false ? "rejected" : "approved", by: rec.approvals[id]?.decidedBy ?? null }
          : undefined;
    const output = r.resultText ?? r.output ?? null;
    const entry = (): SessionEntry => ({
      id,
      label: step?.label ?? toolStepLabel(r.tool, r.input, botList),
      state,
      at: r.at,
      note: step?.note ?? (typeof r.input.why === "string" && r.input.why ? r.input.why : null),
      ask: null,
      output,
      approval,
    });

    if (r.tool.startsWith("screen_")) {
      if (!ops) {
        ops = { id: "session:ops", botId: "ops", kind: "ops", state: "running", at: r.at, ask: null, report: null, entries: [] };
        sessions.push(ops);
      }
      ops.entries.push(entry());
      if (ops.at === null) ops.at = r.at;
    } else if (isCodingTool(r.tool)) {
      if (!coder) {
        coder = { id: "session:coder", botId: "coder", kind: "coder", state: "running", at: r.at, ask: null, report: null, entries: [] };
        sessions.push(coder);
      }
      const c = codingCommand(r.tool, r.input);
      const e = entry();
      if (c) {
        e.command = c.command;
        e.cwd = c.cwd;
      }
      e.ask = typeof r.input.task === "string" ? r.input.task : null;
      coder.entries.push(e);
      if (coder.ask === null && e.ask) coder.ask = e.ask;
      if (coder.at === null) coder.at = r.at;
    } else if (r.tool === "researcher" || r.tool === "writer" || r.tool === "translator" || r.tool === "delegate") {
      const botId =
        r.tool === "delegate"
          ? String(r.input.botId ?? "") || "assistant"
          : r.tool === "researcher"
            ? "research"
            : r.tool === "translator"
              ? "translator"
              : "writer";
      const ask =
        r.tool === "delegate"
          ? String(r.input.task ?? "")
          : r.tool === "researcher"
            ? String(r.input.question ?? "")
            : r.tool === "translator"
              ? String(r.input.text ?? "")
              : String(r.input.brief ?? "");
      sessions.push({
        id: `session:${id}`,
        botId,
        kind: "delegate",
        state: failed ? "failed" : output !== null || state === "done" ? "done" : state,
        at: r.at,
        ask: ask || null,
        report: output,
        entries: [],
      });
    } else {
      if (!generic) {
        generic = { id: "session:router-tools", botId: "assistant", kind: "tool", state: "running", at: r.at, ask: null, report: null, entries: [] };
        sessions.push(generic);
      }
      generic.entries.push(entry());
      if (generic.at === null) generic.at = r.at;
    }
  }

  for (const s of sessions) {
    if (s.kind !== "delegate") s.state = sessionStateOf(s.entries);
  }
  return sessions;
}

export function liveStepsOf(rec: TaskRecord): Step[] {
  return (rec.liveSteps ?? []).map((s) => ({
    id: `live:${s.id}`,
    label: s.title || s.tool,
    state:
      s.status === "running"
        ? "running"
        : s.status === "failed"
          ? "failed"
          : s.status === "done"
            ? "done"
            : "pending",
    at: s.startedAt ?? null,
    note: s.detail && s.detail.trim() ? s.detail.slice(0, 120) : null,
  }));
}

export function toTask(rec: TaskRecord, botList: Bot[] = []): Task {
  const d = derive(rec, botList);
  const usage = rec.usageTotal ?? {};
  const tokens =
    (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheCreationTokens ?? 0);
  // timer 时间挂起（睡眠）不是等人审批：不映射成 needs_approval，避免空审批卡和「待你拍板」角标误打扰
  const timerSleeping = rec.status === "suspended" && rec.suspendedReason === "timer";
  const state: TaskState = timerSleeping ? "queued" : stateOf(rec.status);
  const live = liveStepsOf(rec);
  const steps = d.steps.length === 0 && live.length > 0 ? live : d.steps;
  const custom = rec.customTitle?.trim();
  return {
    id: rec.taskId,
    title: custom ? custom : titleOf(rec),
    customTitle: rec.customTitle,
    archived: rec.archived === true,
    pinned: rec.pinned === true,
    cancelled: rec.status === "cancelled",
    botId: d.botId,
    state,
    steps,
    sessions: buildSessions(rec, steps, botList),
    tokens,
    cost: usage.costEstimate ?? 0,
    createdAt: rec.createdAt ?? Date.now(),
    startedAt: rec.startedAt ?? null,
    finishedAt: rec.finishedAt ?? null,
    pending: state === "needs_approval" ? d.pending : [],
    error: errorOf(rec),
    resultText: state === "done" && typeof rec.result?.finalText === "string" ? rec.result.finalText : null,
    acceptanceCriteria: rec.acceptanceCriteria,
    deliveryLevel: rec.deliveryLevel,
    verification: rec.result?.verification,
    taskText: originalPromptOf(rec) || undefined,
    codeOpts: rec.codeOpts ?? rec.spec?.options?.blackboard?.codeOpts,
    deliberation: rec.deliberation,
    contextId: rec.contextId,
    source: rec.source,
    quiet: rec.quiet === true,
    taskSource: rec.taskSource ?? rec.source,
    suspendedReason: rec.suspendedReason ?? null,
    wakeAt: rec.wakeAt ?? null,
    collab: rec.collab,
  };
}

export function progressOf(task: Task): number {
  if (task.steps.length === 0) return task.state === "done" ? 100 : 0;
  const settled = task.steps.filter((s) => s.state === "done" || s.state === "skipped" || s.state === "failed").length;
  return Math.round((settled / task.steps.length) * 100);
}

export function squash(s: string): string {
  return s
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s[-•]\s/g, " · ")
    .trim();
}

/** 把「Anthropic 请求失败: {"error":{...}}」里的 message 提出来，不在界面上甩原始 JSON */
export function cleanErrorText(raw: string | null): string {
  if (!raw) return "";
  const s = squash(raw);
  const decorate = (text: string, kind = ""): string => {
    const probe = `${text} ${kind}`;
    if (/Request not allowed|HTTP 403|permission_error/i.test(probe)) {
      const cleaned = text.replace(/\s*·?\s*Request not allowed/ig, "").trim();
      const hint = "模型网关额度或权限受限；已自动尝试备用模型，仍失败请检查网关套餐或调整 AGENTIA_MODEL";
      return cleaned ? `${cleaned} — ${hint}` : hint;
    }
    if (/HTTP 401|authentication_error|invalid x-api-key|Invalid API key/i.test(probe)) {
      return `${text} — 密钥无效或未填写访问密钥，请检查模型密钥或「设置 → 通用 → 访问密钥」`;
    }
    if (/HTTP 429|rate_limit_error/i.test(probe)) {
      return `${text} — 触发模型限流，请稍后重试`;
    }
    return text;
  };
  const brace = s.indexOf("{");
  if (brace >= 0) {
    const head = s.slice(0, brace).replace(/[:：\s]+$/, "");
    try {
      const parsed = JSON.parse(s.slice(brace)) as {
        error?: { type?: string; message?: string } | string;
        type?: string;
        message?: string;
      };
      const errObj = typeof parsed.error === "object" && parsed.error ? parsed.error : undefined;
      const inner =
        errObj && typeof errObj.message === "string"
          ? errObj.message
          : typeof parsed.error === "string"
            ? parsed.error
            : parsed.message;
      const kind = errObj?.type ?? (typeof parsed.type === "string" ? parsed.type : "");
      if (inner) return decorate(head ? `${head} · ${inner}` : inner, kind);
    } catch {
      // 截断过的非完整 JSON 则退回压缩后的单行
    }
  }
  return decorate(s);
}

/** 列表行第二行：这条任务在干什么 / 干成了什么 / 为什么卡住，一眼扫完 */
export function summaryOf(task: Task): string {
  if (task.suspendedReason === "timer") {
    const hm = task.wakeAt ? new Date(task.wakeAt).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" }) : "";
    return hm ? `睡眠中 · 预计 ${hm} 唤醒` : "睡眠中 · 等待到点唤醒";
  }
  if (task.state === "needs_approval") return task.pending[0]?.action ?? "等你批准";
  if (task.state === "queued") return "排队中";
  if (task.state === "running") {
    const cur = [...task.steps].reverse().find((s) => s.state === "running" || s.state === "blocked");
    if (!cur) return "正在思考与分派…";
    const note = cur.note ? squash(cur.note) : "";
    return note ? `${cur.label} · ${note.slice(0, 32)}` : cur.label;
  }
  if (task.state === "failed") return cleanErrorText(task.error) || "执行失败";
  return squash(task.resultText ?? "") || "已完成";
}

/** Tokens 的千分位：52 → 52，12,480 → 12,480 */
export function formatTokens(n: number): string {
  return n.toLocaleString("en-US");
}

/**
 * 任务的人类可读编号：task_1cc43654-b0bd-… → SB-1CC4（Linear 式短号）。
 * 取 task_ 之后的前 4 个字母数字，大写；列表行尾和详情文档条都用它。
 */
export function taskCode(id: string): string {
  const raw = id.replace(/^task[_-]?/i, "").replace(/[^a-zA-Z0-9]/g, "");
  const head = raw.slice(0, 4).toUpperCase();
  return `SB-${head || "0000"}`;
}

/** 时间点 → 「14:02」（本地时区，24 小时制） */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 时长（毫秒）→ 用时文案，和 elapsed 同一套刻度 */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}


/** 只读 plan 交付且正文非空时，可一键切到 edit 模式沿用上下文执行计划 */
export function canExecutePlan(t: Task): boolean {
  return t.state === "done" && !t.cancelled && t.codeOpts?.mode === "plan" && !!t.resultText?.trim();
}
