/**
 * 客户端测试夹具（纯数据构造器）：从 harness.ts 拆出，fakeSuperdesk 与各测试共用。
 * 只包含记录/专员/圆桌样例的纯构造函数，不持有任何网络或界面状态。
 */
export const BASE = "http://127.0.0.1:8788";

export interface FakeRecord {
  taskId: string;
  status: string;
  createdAt?: number;
  startedAt?: number;
  finishedAt?: number;
  spec?: {
    messages?: Array<{ role?: string; content?: unknown }>;
    options?: { blackboard?: Record<string, unknown> };
  };
  quiet?: boolean;
  taskSource?: string;
  taskText?: string;
  codeOpts?: Record<string, unknown>;
  pendingApprovals?: string[];
  result?: {
    finalText?: string;
    error?: string;
    trace?: unknown;
    verification?: { status: string; issues?: string[]; notes?: string; revised?: boolean; criteria?: string[] };
  };
  usageTotal?: Record<string, number>;
  deliberation?: Record<string, unknown>;
  contextId?: string;
  source?: string;
  acceptanceCriteria?: string[];
  deliveryLevel?: "L0" | "L1" | "L2";
  customTitle?: string;
  archived?: boolean;
  pinned?: boolean;
  spaceId?: string;
  error?: unknown;
  liveSteps?: Array<{ id: string; tool: string; title: string; detail?: string; status: string; startedAt: number }>;
}

export function doneRecord(): FakeRecord {
  return {
    taskId: "task_done",
    status: "succeeded",
    createdAt: 1000,
    startedAt: 1000,
    finishedAt: 6000,
    spec: { messages: [{ role: "user", content: "帮我打开邮件写一封测试邮件" }] },
    result: {
      finalText: "已在 Mac 上完成操作。",
      trace: {
        spans: [
          {
            kind: "run",
            name: "superdesk-router",
            events: [
              { time: 1, name: "tool.input", body: { tool: "screen_snapshot", tool_use_id: "tu_snap", input: "{}" } },
              { time: 2, name: "tool.output", body: { tool: "screen_snapshot", tool_use_id: "tu_snap", ok: true } },
              {
                time: 3,
                name: "tool.input",
                body: {
                  tool: "screen_click",
                  tool_use_id: "tu_click",
                  input: JSON.stringify({ id: "e02", why: "打开写邮件按钮" }),
                },
              },
              { time: 4, name: "approval.decided", body: { tool: "screen_click", tool_use_id: "tu_click", approved: true } },
              { time: 5, name: "tool.output", body: { tool: "screen_click", tool_use_id: "tu_click", ok: true } },
            ],
          },
        ],
      },
    },
    usageTotal: { inputTokens: 36, outputTokens: 24, costEstimate: 0.00078 },
  };
}

export function waitingRecord(id = "task_wait", title = "给李伟回复报价邮件"): FakeRecord {
  return {
    taskId: id,
    status: "suspended",
    createdAt: 20000,
    startedAt: 20000,
    spec: {
      messages: [
        { role: "user", content: title },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu_snap", name: "screen_snapshot", input: {} },
          ],
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_click",
              name: "screen_click",
              input: { id: "e02", why: "打开写邮件按钮（需用户批准）" },
            },
          ],
        },
      ],
    },
    pendingApprovals: ["tu_click"],
    result: {
      trace: {
        spans: [
          {
            kind: "run",
            name: "superdesk-router",
            events: [
              { time: 1, name: "tool.input", body: { tool: "screen_snapshot", tool_use_id: "tu_snap", input: "{}" } },
              { time: 2, name: "tool.output", body: { tool: "screen_snapshot", tool_use_id: "tu_snap", ok: true } },
              // 挂起的 screen_click 只有 approval.requested，没有 tool.input（那要批准后才执行）；
              // 动作和原因要从 spec.messages 里的那条 tool_use 翻出来
              { time: 3, name: "approval.requested", body: { tool_use_ids: ["tu_click"], tools: ["screen_click"] } },
            ],
          },
        ],
      },
    },
    usageTotal: { inputTokens: 24, outputTokens: 16 },
  };
}

export interface FakeCoder {
  id: string;
  label: string;
  kind?: "cli" | "api";
  model?: string;
  bin: string;
  available: boolean;
  version: string | null;
  ready: boolean;
  note?: string;
}

export function readyClaude(): FakeCoder {
  return { id: "claude", label: "Claude Code", bin: "claude", available: true, version: "2.1.319 (Claude Code)", ready: true };
}

export interface FakeBot {
  id: string;
  name: string;
  role: string;
  brief: string;
  hue: number;
  kind: "text" | "ops" | "code";
  builtin: boolean;
  skills?: string[];
  agent?: string;
  effort?: string;
  quota?: string;
  workspace?: string;
  canCall?: string[];
  rules?: Array<{ id: string; text: string; createdAt?: number }>;
}

export function builtinBots(): FakeBot[] {
  return [
    { id: "research", name: "知微", role: "调研分析", brief: "查清楚、做分析、对比。", hue: 2, kind: "text", builtin: true, skills: ["检索", "对比", "分析", "多步推理"] },
    { id: "writer", name: "主笔", role: "写稿整理", brief: "把素材写成成品文本。", hue: 1, kind: "text", builtin: true, skills: ["起草", "润色", "摘要", "邮件"] },
    { id: "ops", name: "妙手", role: "本机操作", brief: "在 Mac 上读界面、点按钮。", hue: 3, kind: "ops", builtin: true, skills: ["读界面", "点击", "填表", "发消息"] },
    { id: "coder", name: "鲁班", role: "写代码", brief: "在项目里写代码、修 bug、重构、跑测试。", hue: 4, kind: "code", builtin: true, skills: ["改代码", "修 bug", "重构", "跑测试"] },
    { id: "translator", name: "信雅", role: "翻译", brief: "中英互译，保留术语和语气。", hue: 5, kind: "text", builtin: true, skills: ["中英互译", "保留术语", "地道表达"] },
  ];
}

export interface FakePlan {
  task: string;
  intent: string;
  steps: Array<{ botId: string; name: string; role: string; action: string; needsApproval: boolean }>;
  approvals: number;
  summary: string;
  heuristic: boolean;
  rule?: { botId: string; name: string; text: string };
  automation?: { human: string; task: string; schedule: { freq: string; hour: number; minute: number } };
  duplicateOf?: { taskId: string; title: string; status: string };
  deliberateSuggestion?: { botIds: string[]; names: string[]; reason: string };
}

/** 桩 /route：和 superdesk 的规则同构的简化预判（翻译 / 调研成稿 / 并行调研 / 点名 / 规矩 / 自动化） */
export function fakePlan(task: string, bots: FakeBot[], botId?: string): FakePlan {
  const find = (id: string) => bots.find((b) => b.id === id) ?? bots[0];
  const step = (bot: FakeBot, action?: string, needsApproval?: boolean) => ({
    botId: bot.id,
    name: bot.name,
    role: bot.role,
    action: action ?? `按「${bot.role}」的职责在独立上下文里产出成品`,
    needsApproval: needsApproval ?? (bot.kind === "ops" || bot.kind === "code"),
  });
  const plan = (intent: string, steps: ReturnType<typeof step>[]): FakePlan => {
    const approvals = steps.filter((x) => x.needsApproval).length;
    const summary =
      steps.length === 1
        ? `${steps[0].name} · ${steps[0].role}${approvals > 0 ? " · 需要你批准" : ""}`
        : `${steps.map((x) => x.name).join(" → ")} · ${steps.length} 段专员会话${approvals > 0 ? ` · ${approvals} 次批准` : ""}`;
    return { task, intent, steps, approvals, summary, heuristic: true };
  };
  const text = task.trim();
  // 「以后……」→ 记成长期规矩
  const ruleText = text
    .replace(/^@[^\s，,：:]+[\s，,：:]*/, "")
    .match(/^(?:以后|今后|往后|记住|请记住)[，,：:\s]*(.+)$/)?.[1];
  if (ruleText) {
    const at = text.match(/^@([^\s，,：:]+)/);
    const named = at ? bots.find((b) => b.name === at[1]) : undefined;
    const owner = named ?? (/翻译|译文|译成/.test(text) ? find("translator") : find("research"));
    return {
      task,
      intent: "rule",
      steps: [{ botId: owner.id, name: owner.name, role: owner.role, action: "记成长期规矩，以后每次开工都带上", needsApproval: false }],
      approvals: 0,
      summary: `记成 ${owner.name} 的长期规矩`,
      heuristic: true,
      rule: { botId: owner.id, name: owner.name, text: ruleText },
    };
  }
  // 「每天 / 每周X + 时间……」→ 定时自动化
  const autoHead = text.match(/^(每天|每日|每(?:周|星期)[一二三四五六日天])/);
  if (autoHead) {
    const tm = text.match(/(?:早上|上午|下午|晚上)?\s*(\d{1,2})\s*点/);
    const hour = tm ? Number(tm[1]) : 9;
    const human = `${autoHead[1]} ${String(hour).padStart(2, "0")}:00`;
    const cut = tm ? (tm.index ?? 0) + tm[0].length : autoHead[1].length;
    const taskText = text.slice(cut).replace(/^[，,。：:\s]+/, "");
    return {
      task,
      intent: "automate",
      steps: [{ botId: "assistant", name: "中枢", role: "自动化", action: `${human} 到点自动开工`, needsApproval: false }],
      approvals: 0,
      summary: `${human} 自动开工 · ${taskText}`,
      heuristic: true,
      automation: { human, task: taskText, schedule: { freq: "daily", hour, minute: 0 } },
    };
  }
  // 文本里 @ 某位专员
  const atHead = text.match(/^@([^\s，,：:]+)/);
  if (atHead) {
    const b = bots.find((x) => x.name === atHead[1] || x.id === atHead[1]);
    if (b) return plan("direct", [step(b, `按你的要求直接交给${b.name}`)]);
  }
  if (botId && botId !== "assistant") {
    const b = bots.find((x) => x.id === botId);
    if (b) return plan("direct", [step(b, `按你的要求直接交给${b.name}`)]);
  }
  if (/翻译|译文|译成|译为|英译中|中译英|translate/i.test(text)) return plan("translate", [step(find("translator"))]);
  const isResearch = /查|调研|分析|对比|研究|了解|搜/.test(text);
  const isWrite = /写|整理|润色|起草|周报|日报|摘要|稿|文案|总结|汇总/.test(text);
  if (isResearch && /并行|同时|分别|两路|双线|一起/.test(text)) {
    return plan("swarm", [
      step(find("research"), "并行查一路：列事实、给结论", false),
      step(find("research"), "并行查另一路：交叉验证、指出差异", false),
    ]);
  }
  if (isResearch && isWrite) return plan("multi", [step(find("research"), undefined, false), step(find("writer"), undefined, false)]);
  if (/打开|点击|点开|填写|发送|邮件|窗口|截图/.test(text)) return plan("ops", [step(find("ops"))]);
  if (/代码|bug|修复|报错|重构|脚本|函数|接口|组件|编译|测试|仓库|repo|coding/i.test(text)) return plan("coding", [step(find("coder"))]);
  if (isWrite) return plan("writer", [step(find("writer"))]);
  return plan("research", [step(find("research"))]);
}

/** 一条挂起等批准的 coding 任务：鲁班 → code_agent（或旧 claude_code）工具。真实挂起记录 trace 里只有 approval.requested */
export function codingWaitingRecord(tool = "claude_code", inputExtra: Record<string, unknown> = {}): FakeRecord {
  return {
    taskId: "task_code",
    status: "suspended",
    createdAt: 25000,
    startedAt: 25000,
    spec: {
      messages: [
        { role: "user", content: "在 botfloor 里修复状态栏计数不更新的 bug" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_code",
              name: tool,
              input: {
                cwd: "/Users/migor/Documents/development/software/botfloor",
                task: "修复状态栏计数不更新的 bug，并跑一遍 nsh test",
                mode: "edit",
                ...inputExtra,
              },
            },
          ],
        },
      ],
    },
    pendingApprovals: ["tu_code"],
    result: {
      trace: {
        spans: [
          {
            kind: "run",
            name: "superdesk-router",
            events: [
              { time: 1, name: "approval.requested", body: { tool_use_ids: ["tu_code"], tools: [tool] } },
            ],
          },
        ],
      },
    },
    usageTotal: { inputTokens: 20, outputTokens: 10 },
  };
}

/** 一条由自定义专员 delegate 执行的任务：归属要从 tool.input 的 botId 推出来 */
export function delegatedRecord(botId: string): FakeRecord {
  return {
    taskId: "task_custom",
    status: "succeeded",
    createdAt: 1500,
    startedAt: 1500,
    finishedAt: 4000,
    spec: { messages: [{ role: "user", content: "把这段英文翻成中文" }] },
    result: {
      finalText: "译文：交付完成。",
      trace: {
        spans: [
          {
            kind: "run",
            name: "superdesk-router",
            events: [
              {
                time: 1,
                name: "tool.input",
                body: { tool: "delegate", tool_use_id: "tu_del", input: JSON.stringify({ botId, task: "翻译这段英文" }) },
              },
              { time: 2, name: "tool.output", body: { tool: "delegate", tool_use_id: "tu_del", ok: true } },
            ],
          },
          { kind: "capability", name: "delegate", attributes: { subagent: "delegate" }, events: [] },
        ],
      },
    },
    usageTotal: { inputTokens: 30, outputTokens: 20 },
  };
}

/** 一次派活里两位专员各开一段会话：Router → researcher → writer → 汇总（真实落盘的 trace 形状：spec.messages 只有用户那句） */
export function multiRecord(): FakeRecord {
  return {
    taskId: "task_multi",
    status: "succeeded",
    createdAt: 4000,
    startedAt: 4000,
    finishedAt: 9000,
    spec: { messages: [{ role: "user", content: "调研 NSH 动效再整理成周报" }] },
    result: {
      finalText: "先让知微查了一遍，又交给主笔整理成稿。",
      trace: {
        spans: [
          { kind: "run", name: "superdesk-router", events: [] },
          {
            kind: "llm.turn",
            name: "claude-opus-5",
            events: [
              {
                time: 10,
                name: "tool.input",
                body: { tool: "researcher", tool_use_id: "tu_research", input: JSON.stringify({ question: "调研 NSH 动效再整理成周报" }) },
              },
              {
                time: 20,
                name: "tool.output",
                body: { tool: "researcher", tool_use_id: "tu_research", ok: true, content: "关键事实：NSH 动效靠 createMotion；建议：进入用 ease-out。" },
              },
            ],
          },
          { kind: "capability", name: "researcher", attributes: { subagent: "researcher" }, events: [] },
          {
            kind: "llm.turn",
            name: "claude-opus-5",
            events: [
              {
                time: 30,
                name: "tool.input",
                body: { tool: "writer", tool_use_id: "tu_writer", input: JSON.stringify({ brief: "把调研整理成周报" }) },
              },
              {
                time: 40,
                name: "tool.output",
                body: { tool: "writer", tool_use_id: "tu_writer", ok: true, content: "周报成稿：本周三条进展。" },
              },
            ],
          },
          { kind: "capability", name: "writer", attributes: { subagent: "writer" }, events: [] },
        ],
      },
    },
    usageTotal: { inputTokens: 60, outputTokens: 40, costEstimate: 0.0012 },
  };
}

/** 一个会随请求变化的假 superdesk：批准/拒绝让挂起任务变成完成，派活新增一条挂起任务，/bots 支持新建。 */
export const SAMPLE_FINAL = [
  "## 共识",
  "- 轻量派单台先行，审批默认通过，人只处理异常。",
  "## 分歧与取舍",
  "- 信雅坚持派单（路由）与审批（介入点）拆开迭代，知微认可并修正。",
  "## 建议行动",
  "- 先做一键通过 / 驳回 / 追问的最小闭环。",
].join("\n");

export function sampleDeliberation(topic: string, seatIds?: string[], allBots?: FakeBot[]): Record<string, unknown> {
  const mk = (id: string, round: number, phase: string, botId: string, name: string, role: string, hue: number, text: string) => ({
    id, round, phase, botId, name, role, hue, ask: topic, text, state: "done", at: 30000, finishedAt: 36000,
  });
  const wanted = seatIds && seatIds.length >= 2 ? seatIds : ["research", "writer", "translator"];
  const seats = wanted
    .map((id) => (allBots ?? builtinBots()).find((b) => b.id === id))
    .filter((b): b is FakeBot => Boolean(b))
    .map((b, i) => ({ botId: b.id, name: b.name, role: b.role, hue: b.hue || i + 1 }));
  return {
    id: "rt_test_1",
    topic,
    status: "succeeded",
    roundsPlanned: 3,
    critiqueRounds: 1,
    currentRound: 3,
    participants: seats,
    rounds: [
      {
        index: 1, phase: "propose", title: "独立提案", subtitle: "各自独立判断，先不互相带偏",
        speeches: seats.map((s, i) =>
          mk(`s1_${s.botId}`, 1, "propose", s.botId, s.name, s.role, s.hue, `${s.name}的提案${i + 1}：独立提案观点（先做任务派单与审批台，产出可追踪）。`),
        ),
      },
      {
        index: 2, phase: "critique", title: "交叉质询", subtitle: "看到彼此发言后点名挑错、回应质疑、修正立场",
        speeches: seats.map((s, i) =>
          mk(`s2_${s.botId}`, 2, "critique", s.botId, s.name, s.role, s.hue, `${s.name}的质询${i + 1}：交叉质询回应与反驳（接受部分修正、指出对方论据缺口）。`),
        ),
      },
      {
        index: 3, phase: "synthesize", title: "中枢定稿", subtitle: "收敛共识，摆清未决分歧，给出下一步",
        speeches: [mk("s7", 3, "synthesize", "assistant", "中枢", "统筹定稿", 5, SAMPLE_FINAL)],
      },
    ],
    finalText: SAMPLE_FINAL,
    createdAt: 30000,
    updatedAt: 51000,
  };
}
