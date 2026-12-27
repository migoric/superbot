import { open } from "nsh/test";

/**
 * 测试不再用 app 内置的假数据：网络被 nsh/test 的 network 选项接管，
 * 桩服务按 superdesk 的真实 HTTP 契约（/board、/dispatch、/tasks/:id/approve）应答，
 * 并且记录每个请求——所以这里断言的既是界面，也是「真的打到了哪些端点、带了什么」。
 */

const BASE = "http://127.0.0.1:8788";

interface FakeRecord {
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

function doneRecord(): FakeRecord {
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

function waitingRecord(id = "task_wait", title = "给李伟回复报价邮件"): FakeRecord {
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

interface FakeCoder {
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

function readyClaude(): FakeCoder {
  return { id: "claude", label: "Claude Code", bin: "claude", available: true, version: "2.1.319 (Claude Code)", ready: true };
}

interface FakeBot {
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

function builtinBots(): FakeBot[] {
  return [
    { id: "research", name: "知微", role: "调研分析", brief: "查清楚、做分析、对比。", hue: 2, kind: "text", builtin: true, skills: ["检索", "对比", "分析", "多步推理"] },
    { id: "writer", name: "主笔", role: "写稿整理", brief: "把素材写成成品文本。", hue: 1, kind: "text", builtin: true, skills: ["起草", "润色", "摘要", "邮件"] },
    { id: "ops", name: "妙手", role: "本机操作", brief: "在 Mac 上读界面、点按钮。", hue: 3, kind: "ops", builtin: true, skills: ["读界面", "点击", "填表", "发消息"] },
    { id: "coder", name: "鲁班", role: "写代码", brief: "在项目里写代码、修 bug、重构、跑测试。", hue: 4, kind: "code", builtin: true, skills: ["改代码", "修 bug", "重构", "跑测试"] },
    { id: "translator", name: "信雅", role: "翻译", brief: "中英互译，保留术语和语气。", hue: 5, kind: "text", builtin: true, skills: ["中英互译", "保留术语", "地道表达"] },
  ];
}

interface FakePlan {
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
function fakePlan(task: string, bots: FakeBot[], botId?: string): FakePlan {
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
function codingWaitingRecord(tool = "claude_code", inputExtra: Record<string, unknown> = {}): FakeRecord {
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
function delegatedRecord(botId: string): FakeRecord {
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
function multiRecord(): FakeRecord {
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
const SAMPLE_FINAL = [
  "## 共识",
  "- 轻量派单台先行，审批默认通过，人只处理异常。",
  "## 分歧与取舍",
  "- 信雅坚持派单（路由）与审批（介入点）拆开迭代，知微认可并修正。",
  "## 建议行动",
  "- 先做一键通过 / 驳回 / 追问的最小闭环。",
].join("\n");

function sampleDeliberation(topic: string, seatIds?: string[], allBots?: FakeBot[]): Record<string, unknown> {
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

function fakeSuperdesk(seed?: {
  records?: FakeRecord[];
  bots?: FakeBot[];
  coders?: FakeCoder[];
  automations?: Array<Record<string, unknown>>;
  changes?: Record<string, unknown>;
  diffs?: Record<string, string>;
  codeDefaults?: { engine: string; mode: string; cwd: string };
  notifications?: { enabled: boolean; scope: string };
  remoteNotify?: { enabled: boolean; barkUrl: string; wechatWebhook: string; webhookUrl: string; events: string };
  collab?: {
    workspace?: { name?: string; ownerName?: string; approvalPolicy?: "members" | "owner_only" };
    me?: { id?: string; name?: string; role?: "owner" | "member" | "viewer"; via?: "master" | "loopback" | "member" };
    members?: Array<{ id: string; name: string; role: "owner" | "member" | "viewer"; active?: boolean; spaceId?: string; monthlyTokenLimit?: number | null }>;
    taskRequesters?: Record<string, { id: string; name: string }>;
    taskAssignees?: Record<string, { id: string; name: string }>;
    spaces?: Array<{ id: string; name: string; approvalPolicy?: "members" | "owner_only" }>;
    tokens?: Record<string, { memberId: string }>;
  };
  discoveredCandidates?: Array<Record<string, any>>;
}) {
  const discoveredSeed = seed?.discoveredCandidates ?? [];
  const codeDefaults = { engine: "auto", mode: "edit", cwd: "", ...(seed?.codeDefaults ?? {}) };
  const notifications = { enabled: true, scope: "all", ...(seed?.notifications ?? {}) };
  const remoteNotify = {
    enabled: false,
    barkUrl: "",
    wechatWebhook: "",
    webhookUrl: "",
    events: "attention",
    ...(seed?.remoteNotify ?? {}),
  };
  const changesFixtures: Record<string, unknown> = { ...(seed?.changes ?? {}) };
  const diffFixtures: Record<string, string> = { ...(seed?.diffs ?? {}) };
  const records: FakeRecord[] = seed?.records ?? [doneRecord(), waitingRecord()];
  const botList: FakeBot[] = seed?.bots ?? builtinBots();
  const coderList: FakeCoder[] = seed?.coders ?? [readyClaude()];
  const autoList: Array<Record<string, unknown>> = seed?.automations ?? [];
  const webhookList: Array<Record<string, unknown>> = [];
  let webhookCounter = 0;
  type MemEntry = {
    id?: string;
    key: string;
    value: string;
    tier: string;
    origin: string;
    source: string;
    at: number;
    confidence: number;
    revoked?: boolean;
    kind?: string;
    needConfirm?: boolean;
    isClaim?: boolean;
    supersededBy?: string;
    scope?: { kind: string; id?: string };
  };
  const memoryEntries: MemEntry[] = [];
  const syncBotRulesIntoMemory = () => {
    for (const b of botList) {
      for (const r of b.rules ?? []) {
        const key = `rule:${b.id}:${r.id}`;
        if (!memoryEntries.some((m) => m.key === key)) {
          memoryEntries.push({
            key,
            value: r.text,
            tier: "semantic",
            origin: "user",
            source: key,
            at: r.createdAt ?? 1,
            confidence: 1,
          });
        }
      }
    }
  };
  syncBotRulesIntoMemory();
  const auditEvents: Array<{
    seq: number;
    at: number;
    traceId: string;
    actor: string;
    action: string;
    decision: string;
    detail: Record<string, unknown>;
  }> = [];
  const pushAudit = (action: string, decision = "record", detail: Record<string, unknown> = {}, traceId = "trace_seed") => {
    auditEvents.push({ seq: auditEvents.length + 1, at: 1000 + auditEvents.length, traceId, actor: "human", action, decision, detail });
  };
  pushAudit("启动并完成初始配置", "record", { scope: "system" });
  const marketTeams = [
    {
      id: "content",
      name: "内容团",
      tagline: "选题 → 核查 → 润色：把模糊的念头做成一篇能发的稿",
      bots: [
        { name: "观澜", role: "选题策划", brief: "找选题、定角度、排发布节奏。", hue: 2, skills: ["选题", "角度", "排期"], canCall: ["明鉴", "琢玉"] },
        { name: "明鉴", role: "事实核查", brief: "把稿子里的数字、引文逐一核实。", hue: 3, skills: ["查证", "找来源"] },
        { name: "琢玉", role: "文字润色", brief: "把初稿改顺、改短、改得像人写的。", hue: 1, skills: ["润色", "口语化"] },
      ],
    },
  ];
  const marketSingles = [
    { id: "meeting", name: "会议纪要", role: "会议纪要", tagline: "把记录整理成结论 + 待办", brief: "把会议记录整理成纪要。", hue: 4, skills: ["提炼", "行动项"] },
  ];

  const trustSet = new Set<string>();
  const claudeCwds = new Set<string>();
  const TRUST_PROJECTS = [
    { name: "botfloor", path: "/Users/migor/Documents/development/software/botfloor" },
    { name: "other-app", path: "/tmp/other-app" },
  ];
  const TRUST_CATALOG = [
    { name: "screen_click", label: "点击屏幕元素", description: "在 Mac 前台窗口点击按钮、链接等控件", warning: "开启后，中枢判断要点的位置会直接点下去，不再逐次问你。", level: "L2" },
    { name: "screen_set_text", label: "向输入框写入文本", description: "在 Mac 前台窗口的输入框里填入文字", warning: "开启后，会直接向前台输入框填入模型生成的文字。", level: "L2" },
    { name: "code_agent", label: "编程 Agent 改代码跑命令", description: "按项目目录放权：对勾选目录里的编程任务（Claude Code / Codex / Kimi / DeepSeek 等引擎）自动批准", warning: "开启后，该目录下的 edit 编程任务会直接修改文件并运行 shell 命令（不区分具体编程引擎），不再逐次等你点头。", level: "L2" },
  ];
  const trustPayload = () => {
    const dirs = Array.from(claudeCwds).sort();
    const isOn = (name: string) => (name === "code_agent" ? dirs.length > 0 : trustSet.has(name));
    return {
      autoApprove: TRUST_CATALOG.filter((c) => isOn(c.name)).map((c) => c.name),
      codeCwds: dirs,
      claudeCodeCwds: dirs,
      projects: TRUST_PROJECTS,
      candidates: TRUST_CATALOG.map((c) => ({
        ...c,
        autoApprove: isOn(c.name),
        ...(c.name === "code_agent" ? { cwds: dirs } : {}),
      })),
    };
  };

  const workspace = {
    name: seed?.collab?.workspace?.name ?? "SuperBot 协作空间",
    ownerName: seed?.collab?.workspace?.ownerName ?? "主机负责人",
    approvalPolicy: seed?.collab?.workspace?.approvalPolicy ?? ("owner_only" as const),
  };
  const me = {
    id: seed?.collab?.me?.id ?? "host-owner",
    name: seed?.collab?.me?.name ?? (seed?.collab?.me?.id ? "协作成员" : workspace.ownerName),
    role: seed?.collab?.me?.role ?? "owner",
    via: seed?.collab?.me?.via ?? (seed?.collab?.me?.id ? "member" : "loopback"),
  };
  let memberSeq = 1;
  let noteSeq = 1;
  type FakeSpace = { id: string; name: string; approvalPolicy: "members" | "owner_only"; isDefault: boolean; createdAt: number | null };
  const spaceDefs: FakeSpace[] = [
    { id: "default", name: workspace.name, approvalPolicy: workspace.approvalPolicy, isDefault: true, createdAt: null },
    ...(seed?.collab?.spaces ?? []).map((sp) => ({ id: sp.id, name: sp.name, approvalPolicy: sp.approvalPolicy ?? ("members" as const), isDefault: false, createdAt: 1000 })),
  ];
  let spaceSeq = 1;
  const memberList = (seed?.collab?.members ?? []).map((m) => ({
    id: m.id,
    name: m.name,
    role: m.role,
    active: m.active !== false,
    isHost: false,
    preview: "••••ab12",
    createdAt: 1000,
    lastSeenAt: 2000,
    spaceId: m.spaceId ?? "default",
    monthlyTokenLimit: m.monthlyTokenLimit ?? null,
    usageTokens: 0,
  }));
  const memberTokens = new Map<string, string>();
  for (const [tok, info] of Object.entries(seed?.collab?.tokens ?? {})) memberTokens.set(tok, info.memberId);
  const pushProfiles = new Map<string, { enabled: boolean; events: "attention" | "all"; barkUrl: string; wechatWebhook: string; webhookUrl: string }>();
  const pushTestCalls: Array<{ memberId: string; body: Record<string, unknown> }> = [];
  const memberViews = new Map<string, Map<string, { pinned?: boolean; archived?: boolean }>>();
  const viewMetaFor = (memberId: string, taskId: string) => memberViews.get(memberId)?.get(taskId);
  const withPersonalMeta = <T extends FakeRecord>(r: T, memberId: string): T => {
    if (memberId === "host-owner") return { ...r, archived: r.archived ?? false, pinned: r.pinned ?? false };
    const ov = memberViews.get(memberId)?.get(r.taskId);
    return { ...r, archived: ov?.archived ?? false, pinned: ov?.pinned ?? false };
  };
  let eventSeq = 1;
  let pendingEvents: Array<{ seq: number; type: string; taskId?: string; at: number }> = [];
  const emitCollabEvent = (type = "board", taskId?: string) => {
    eventSeq += 1;
    pendingEvents.push({ seq: eventSeq, type, ...(taskId ? { taskId } : {}), at: Date.now() });
  };
  const publicMembers = () => [
    { id: "host-owner", name: workspace.ownerName, role: "owner", active: true, isHost: true, preview: null, createdAt: null, lastSeenAt: null, spaceId: "default", spaceName: spaceDefs[0].name, monthlyTokenLimit: null, usageTokens: 0 },
    ...memberList.map((m) => ({ ...m, spaceName: spaceDefs.find((sp) => sp.id === (m.spaceId ?? "default"))?.name ?? "默认空间" })),
  ];
  const spaceList = () => spaceDefs.map((sp) => ({ ...sp, memberCount: memberList.filter((m) => (m.spaceId ?? "default") === sp.id).length }));

  type ReqLike = { url?: string; body?: string; headers?: Record<string, string> };
  const reqKey = (request: ReqLike): string => {
    const headers = request?.headers ?? {};
    for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === "x-api-key") return String(v ?? "");
    return "";
  };
  const identityFor = (request: ReqLike) => {
    const key = reqKey(request);
    const memberId = key ? memberTokens.get(key) : undefined;
    const m = memberId ? memberList.find((x) => x.id === memberId) : undefined;
    if (m) {
      return {
        id: m.id,
        name: m.name,
        role: m.role,
        via: "member" as const,
        spaceId: m.spaceId && spaceDefs.some((sp) => sp.id === m.spaceId) ? m.spaceId : "default",
        monthlyTokenLimit: m.monthlyTokenLimit,
        usageTokens: m.usageTokens,
      };
    }
    const meMember = me.id !== "host-owner" ? memberList.find((x) => x.id === me.id) : undefined;
    return {
      id: me.id,
      name: me.id === "host-owner" ? workspace.ownerName : me.name,
      role: me.role,
      via: me.via,
      spaceId: meMember ? (meMember.spaceId ?? "default") : (spaceDefs.some((sp) => sp.id === (me as { spaceId?: string }).spaceId) ? ((me as { spaceId?: string }).spaceId as string) : "default"),
      monthlyTokenLimit: meMember ? meMember.monthlyTokenLimit : (null as number | null),
      usageTokens: meMember ? meMember.usageTokens : 0,
    };
  };
  const spaceOfRequest = (request: ReqLike): string => {
    const id = identityFor(request);
    if (id.via === "member") return id.spaceId;
    const headers = request?.headers ?? {};
    let h = "";
    for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === "x-space-id") h = String(v ?? "").trim();
    if (h && spaceDefs.some((sp) => sp.id === h)) return h;
    const u = new URL(request?.url ?? `${BASE}/`, BASE);
    const q = (u.searchParams.get("spaceId") ?? "").trim();
    if (q && spaceDefs.some((sp) => sp.id === q)) return q;
    return "default";
  };
  const taskSpace = (r: FakeRecord) => r.spaceId ?? "default";
  const usageOfMember = (memberId: string) => memberList.find((m) => m.id === memberId)?.usageTokens ?? 0;
  const limitOfMember = (memberId: string) => memberList.find((m) => m.id === memberId)?.monthlyTokenLimit ?? null;
  const pushDtoFor = (memberId: string) => {
    const cfg = pushProfiles.get(memberId) ?? { enabled: false, events: "attention" as const, barkUrl: "", wechatWebhook: "", webhookUrl: "" };
    const hostOf = (u: string) => { try { return new URL(u).host || null; } catch { return null; } };
    return {
      enabled: cfg.enabled,
      events: cfg.events,
      bark: { configured: Boolean(cfg.barkUrl), host: cfg.barkUrl ? hostOf(cfg.barkUrl) : null },
      wechat: { configured: Boolean(cfg.wechatWebhook), host: cfg.wechatWebhook ? hostOf(cfg.wechatWebhook) : null },
      webhook: { configured: Boolean(cfg.webhookUrl), host: cfg.webhookUrl ? hostOf(cfg.webhookUrl) : null },
    };
  };
  type FakeTaskCollab = {
    taskId: string;
    requesterId: string | null;
    requesterName: string | null;
    assigneeId: string | null;
    assigneeName: string | null;
    version: number;
    notes: Array<{ id: string; memberId: string; authorName: string; text: string; createdAt: number }>;
  };
  const collabByTask = new Map<string, FakeTaskCollab>();
  const ensureCollab = (taskId: string): FakeTaskCollab => {
    let e = collabByTask.get(taskId);
    if (!e) {
      const seededReq = seed?.collab?.taskRequesters?.[taskId];
      const seededAsg = seed?.collab?.taskAssignees?.[taskId];
      e = { taskId, requesterId: seededReq?.id ?? null, requesterName: seededReq?.name ?? null, assigneeId: seededAsg?.id ?? null, assigneeName: seededAsg?.name ?? null, version: 0, notes: [] };
      collabByTask.set(taskId, e);
    }
    return e;
  };
  const taskSummary = (taskId: string) => {
    const e = ensureCollab(taskId);
    return {
      requesterId: e.requesterId,
      requesterName: e.requesterId === "host-owner" ? workspace.ownerName : (memberById(e.requesterId)?.name ?? e.requesterName),
      assigneeId: e.assigneeId,
      assigneeName: e.assigneeId === "host-owner" ? workspace.ownerName : (memberById(e.assigneeId)?.name ?? e.assigneeName),
      version: e.version,
      notesCount: e.notes.length,
    };
  };
  const taskDetail = (taskId: string) => ({ ...taskSummary(taskId), notes: ensureCollab(taskId).notes.slice() });
  const memberById = (id: string | null | undefined) => memberList.find((m) => m.id === id);

  const board = (spaceId = "default", viewerId = "host-owner") => {
    const pool = records.filter((r) => taskSpace(r) === spaceId).map((r) => withPersonalMeta(r, viewerId)).filter((r) => r.archived !== true).map((r) => ({ ...r, collab: taskSummary(r.taskId) }));
    const recent = [...pool].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    return {
      summary: {
        total: pool.length,
        inFlight: 0,
        needsAction: pool.filter((r) => r.status === "suspended").length,
        filteredTotal: pool.length,
      },
      needsAction: pool.filter((r) => r.status === "suspended"),
      recent,
    };
  };

  const savedKeys: { deepseek: { apiKey: string; model: string; baseUrl: string } | null; kimi: { apiKey: string; model: string; baseUrl: string } | null } = {
    deepseek: null,
    kimi: null,
  };
  let remoteAccessEnabled = false;
  const remoteAccessDto = () => ({
    enabled: remoteAccessEnabled,
    listeningHost: remoteAccessEnabled ? "0.0.0.0" : "127.0.0.1",
    port: 8788,
    preview: remoteAccessEnabled ? "••••7890" : null,
    urls: ["http://192.168.31.116:8788", "http://migordeMac-Mini.local:8788"],
    bonjourUrl: "http://migordeMac-Mini.local:8788",
  });
  let savedRouter: { apiKey: string; model: string; baseUrl: string; fallbackModels: string[] } | null = null;
  const routerDto = () => ({
    configured: savedRouter !== null,
    source: savedRouter ? ("saved" as const) : null,
    sourceLabel: savedRouter ? "界面手动保存" : null,
    preview: savedRouter ? maskFakeKey(savedRouter.apiKey) : null,
    baseUrl: savedRouter?.baseUrl ?? "https://api.moonshot.cn/anthropic",
    model: savedRouter?.model ?? "kimi-k2.5",
    fallbackModels: savedRouter?.fallbackModels ?? [],
  });
  const maskFakeKey = (k: string) => (k.length <= 4 ? "••••" : `••••${k.slice(-4)}`);
  const credDto = (id: "deepseek" | "kimi", fallbackModel: string, defaultBase: string) => {
    const s = savedKeys[id];
    return {
      configured: s !== null,
      source: s ? ("saved" as const) : null,
      preview: s ? maskFakeKey(s.apiKey) : null,
      model: s?.model || coderList.find((c) => c.id === id)?.model || fallbackModel,
      baseUrl: s?.baseUrl || defaultBase,
    };
  };
  const credsDto = () => ({
    deepseek: credDto("deepseek", "deepseek-chat", "https://api.deepseek.com"),
    kimi: credDto("kimi", "kimi-k2.5", "https://agent-gw.kimi.com/coding/"),
  });
  const upsertApiCoder = (id: "deepseek" | "kimi", label: string, model: string, ready: boolean) => {
    const idx = coderList.findIndex((c) => c.id === id);
    const next: FakeCoder = { id, label, kind: "api", model, bin: "", available: true, version: model, ready };
    if (idx >= 0) coderList[idx] = next;
    else coderList.push(next);
  };

  let fakeFeishu = {
    enabled: false,
    domain: "feishu",
    appId: "",
    hasSecret: false,
    appSecretPreview: "",
    notifyEnabled: true,
    allowedOpenIds: [] as string[],
    boundCount: 0,
    bindCode: "AB23CD",
    state: "disabled",
    detail: "",
  };
  let fakeFeishuQr = {
    sessionId: null as string | null,
    status: "idle",
    url: "",
    matrix: [] as string[],
    expireAt: 0,
    message: "",
    appId: "",
  };
  const completeFeishuQrScan = () => {
    fakeFeishu = {
      ...fakeFeishu,
      enabled: true,
      appId: "cli_qr_fake_001",
      hasSecret: true,
      appSecretPreview: "••••qrst",
      allowedOpenIds: ["ou_fake_owner"],
      boundCount: 1,
      state: "connected",
      detail: "飞书长连接已就绪",
    };
    fakeFeishuQr = { ...fakeFeishuQr, status: "connected", url: "", matrix: [], appId: "cli_qr_fake_001", message: "扫码创建成功" };
  };
  let fakeTelegramQr = {
    status: "idle",
    url: "",
    matrix: [] as string[],
    expiresAt: 0,
    message: "",
    passwordHint: "",
    passwordAttempts: 0,
  };
  let fakeTelegram = {
    enabled: false,
    notifyEnabled: true,
    state: "disabled",
    detail: "未启用",
    hasSession: false,
    accountLabel: "",
    accountUsername: "",
    accountPhoneTail: "",
    usingCustomCredentials: false,
    customApiId: 0,
    hasCustomApiHash: false,
    customApiHashPreview: "",
    proxyUrl: "",
    proxyNotice: "",
  };
  let lastSubmittedTelegramPassword = "";
  const telegramViewBody = () => ({
    ...fakeTelegram,
    qr: { ...fakeTelegramQr, matrix: [...fakeTelegramQr.matrix] },
  });
  const makeFakeTgMatrix = () => {
    const size = 29;
    const matrix: string[] = [];
    for (let r = 0; r < size; r++) {
      let row = "";
      for (let c = 0; c < size; c++) {
        const finder = (r < 7 && c < 7) || (r < 7 && c >= size - 7) || (r >= size - 7 && c < 7);
        row += finder ? (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4) || (r >= 2 && r <= 4 && c >= size - 5 && c <= size - 3) || (r >= size - 5 && r <= size - 3 && c >= 2 && c <= 4) ? "1" : "0") : ((r * 5 + c * 3) % 7 < 3 ? "1" : "0");
      }
      matrix.push(row);
    }
    return matrix;
  };
  const setTelegramQrPasswordNeeded = (wrongPassword = false) => {
    fakeTelegramQr = {
      ...fakeTelegramQr,
      status: "password",
      passwordHint: "生日四位数",
      passwordAttempts: fakeTelegramQr.passwordAttempts + 1,
      message: wrongPassword ? "两步验证密码不正确，请重新输入" : "该账号开启了两步验证，请输入两步验证密码完成登录",
    };
  };
  const completeTelegramQrScan = () => {
    fakeTelegram = {
      ...fakeTelegram,
      enabled: true,
      state: "connected",
      detail: "已连接，仅响应「收藏夹（Saved Messages）」里的本人消息",
      hasSession: true,
      accountLabel: "小明",
      accountUsername: "@migor_dev",
      accountPhoneTail: "•••8000",
    };
    fakeTelegramQr = { ...fakeTelegramQr, status: "connected", url: "", matrix: [], message: "扫码登录成功，已连接 小明" };
  };
  let fakeTelegramBot = {
    mode: "bot" as "bot" | "account",
    enabled: false,
    hasToken: false,
    botTokenPreview: "",
    notifyEnabled: true,
    streamingEnabled: true,
    allowedUserIds: [] as string[],
    boundCount: 0,
    bindCode: "TG6ABC",
    proxyUrl: "",
    proxyNotice: "",
    state: "disabled",
    detail: "未配置 Bot Token",
    botUsername: "",
  };
  const telegramBotBody = () => ({ ...fakeTelegramBot, allowedUserIds: [...fakeTelegramBot.allowedUserIds], boundCount: fakeTelegramBot.allowedUserIds.length });
  const parseBodyObj = (req: { body?: unknown } | undefined): Record<string, unknown> => {
    const rb = req?.body;
    if (typeof rb === "string" && rb.trim()) return JSON.parse(rb) as Record<string, unknown>;
    return (rb && typeof rb === "object" ? rb : {}) as Record<string, unknown>;
  };
  const bindFakeTelegramBotUser = (userId: string) => {
    if (!fakeTelegramBot.allowedUserIds.includes(userId)) fakeTelegramBot.allowedUserIds = [...fakeTelegramBot.allowedUserIds, userId];
  };
  const fakeBotRoutesMap = {
    [`GET ${BASE}/settings/telegram/bot`]: () => ({ body: telegramBotBody() }),
    [`PATCH ${BASE}/settings/telegram/bot`]: (req?: { body?: unknown }) => {
      const b = parseBodyObj(req);
      if (typeof b.botToken === "string" && b.botToken.trim()) {
        fakeTelegramBot = { ...fakeTelegramBot, hasToken: true, botTokenPreview: `••••${b.botToken.trim().slice(-4)}` };
      }
      fakeTelegramBot = {
        ...fakeTelegramBot,
        ...(typeof b.mode === "string" ? { mode: b.mode as "bot" | "account" } : {}),
        ...(typeof b.enabled === "boolean" ? { enabled: b.enabled } : {}),
        ...(typeof b.notifyEnabled === "boolean" ? { notifyEnabled: b.notifyEnabled } : {}),
        ...(typeof b.streamingEnabled === "boolean" ? { streamingEnabled: b.streamingEnabled } : {}),
        ...(typeof b.proxyUrl === "string" ? { proxyUrl: b.proxyUrl } : {}),
      };
      if (fakeTelegramBot.mode === "bot" && fakeTelegramBot.enabled && fakeTelegramBot.hasToken) {
        fakeTelegramBot = { ...fakeTelegramBot, state: "connected", botUsername: "@superbot_fake_bot", detail: "已连接 Telegram 机器人" };
      } else {
        fakeTelegramBot = { ...fakeTelegramBot, state: "disabled" };
      }
      return { body: telegramBotBody() };
    },
    [`POST ${BASE}/settings/telegram/bot/test`]: (req?: { body?: unknown }) => {
      const b = parseBodyObj(req);
      if (b.botToken || fakeTelegramBot.hasToken) return { body: { ok: true, botName: "@superbot_fake_bot" } };
      return { body: { ok: false, error: "请填写 Bot Token" } };
    },
    [`POST ${BASE}/settings/telegram/bot/bind-code`]: () => {
      fakeTelegramBot = { ...fakeTelegramBot, bindCode: "ZX98TG" };
      return { body: telegramBotBody() };
    },
    [`POST ${BASE}/settings/telegram/bot/unbind`]: (req?: { body?: unknown }) => {
      const b = parseBodyObj(req);
      fakeTelegramBot.allowedUserIds = fakeTelegramBot.allowedUserIds.filter((x) => x !== String(b.userId ?? ""));
      return { body: telegramBotBody() };
    },
  };
  const routes = {
    ...fakeBotRoutesMap,
    [`GET ${BASE}/settings/telegram`]: () => ({ body: telegramViewBody() }),
    [`PATCH ${BASE}/settings/telegram`]: (req: { body?: Record<string, unknown> }) => {
      const rawBody = req?.body as unknown;
      const b = (typeof rawBody === "string" ? JSON.parse(rawBody) : (rawBody ?? {})) as Record<string, unknown>;
      if (b.enabled === false) fakeTelegram = { ...fakeTelegram, enabled: false, state: "disabled" };
      else {
        fakeTelegram = { ...fakeTelegram, ...b } as typeof fakeTelegram;
        if (b.enabled === true && fakeTelegram.hasSession) fakeTelegram = { ...fakeTelegram, state: "connected" };
      }
      if (b.customApiHash) fakeTelegram = { ...fakeTelegram, hasCustomApiHash: true, customApiHashPreview: "••••abcd" };
      if (b.resetCredentials === true) fakeTelegram = { ...fakeTelegram, customApiId: 0, hasCustomApiHash: false, usingCustomCredentials: false, hasSession: false, state: "disabled", enabled: false };
      return { body: telegramViewBody() };
    },
    [`POST ${BASE}/settings/telegram/qr/start`]: () => {
      fakeTelegramQr = {
        ...fakeTelegramQr,
        status: "waiting",
        url: "tg://login?token=FAKE_TELEGRAM_QR",
        matrix: makeFakeTgMatrix(),
        expiresAt: Date.now() + 30_000,
        message: "请用手机 Telegram 扫码授权",
        passwordHint: "",
      };
      return { body: telegramViewBody() };
    },
    [`POST ${BASE}/settings/telegram/qr/password`]: (req: { body?: unknown }) => {
      const pb = (typeof req?.body === "string" ? JSON.parse(req.body) : (req?.body ?? {})) as { password?: string };
      lastSubmittedTelegramPassword = String(pb.password ?? "");
      fakeTelegramQr = { ...fakeTelegramQr, message: "正在校验两步验证密码…" };
      return { body: telegramViewBody() };
    },
    [`POST ${BASE}/settings/telegram/qr/cancel`]: () => {
      fakeTelegramQr = { ...fakeTelegramQr, status: "cancelled", url: "", matrix: [], message: "已取消扫码登录" };
      return { body: telegramViewBody() };
    },
    [`POST ${BASE}/settings/telegram/logout`]: () => {
      fakeTelegram = { ...fakeTelegram, enabled: false, state: "disabled", hasSession: false, accountLabel: "", accountUsername: "", accountPhoneTail: "" };
      fakeTelegramQr = { ...fakeTelegramQr, status: "idle", url: "", matrix: [], message: "已退出登录" };
      return { body: telegramViewBody() };
    },
    [`GET ${BASE}/settings/feishu`]: () => ({ body: { ...fakeFeishu, allowedOpenIds: [...fakeFeishu.allowedOpenIds], boundCount: fakeFeishu.allowedOpenIds.length } }),
    [`PATCH ${BASE}/settings/feishu`]: (req: { body?: Record<string, unknown> }) => {
      const b = req?.body ?? {};
      fakeFeishu = { ...fakeFeishu, ...b } as typeof fakeFeishu;
      if (typeof b.appSecret === "string" && b.appSecret) fakeFeishu = { ...fakeFeishu, hasSecret: true, appSecretPreview: `••••${b.appSecret.slice(-4)}` };
      if (b.enabled === true && fakeFeishu.appId && fakeFeishu.hasSecret) fakeFeishu = { ...fakeFeishu, state: "connected", detail: "飞书长连接已就绪" };
      else if (b.enabled === false) fakeFeishu = { ...fakeFeishu, state: "disabled" };
      return { body: { ...fakeFeishu, allowedOpenIds: [...fakeFeishu.allowedOpenIds], boundCount: fakeFeishu.allowedOpenIds.length } };
    },
    [`POST ${BASE}/settings/feishu/test`]: () => ({ body: { ok: true, botName: "测试飞书机器人" } }),
    [`POST ${BASE}/settings/feishu/bind-code`]: () => {
      fakeFeishu = { ...fakeFeishu, bindCode: "ZX98QW" };
      return { body: { ...fakeFeishu, allowedOpenIds: [...fakeFeishu.allowedOpenIds] } };
    },
    [`POST ${BASE}/settings/feishu/unbind`]: (req: { body?: { openId?: string } }) => {
      fakeFeishu = { ...fakeFeishu, allowedOpenIds: fakeFeishu.allowedOpenIds.filter((x) => x !== req?.body?.openId) };
      return { body: { ...fakeFeishu, allowedOpenIds: [...fakeFeishu.allowedOpenIds], boundCount: fakeFeishu.allowedOpenIds.length } };
    },
    [`POST ${BASE}/settings/feishu/qr/start`]: () => {
      const size = 29;
      const matrix: string[] = [];
      for (let r = 0; r < size; r++) {
        let row = "";
        for (let c = 0; c < size; c++) {
          const finder = (r < 7 && c < 7) || (r < 7 && c >= size - 7) || (r >= size - 7 && c < 7);
          row += finder ? (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4) || (r >= 2 && r <= 4 && c >= size - 5 && c <= size - 3) || (r >= size - 5 && r <= size - 3 && c >= 2 && c <= 4) ? "1" : "0") : ((r * 7 + c * 3) % 5 < 2 ? "1" : "0");
        }
        matrix.push(row);
      }
      fakeFeishuQr = {
        sessionId: "qr_fake_session",
        status: "waiting",
        url: "https://open.feishu.cn/page/launcher?user_code=FAKE-1234",
        matrix,
        expireAt: Date.now() + 600_000,
        message: "请用手机飞书扫码并确认创建",
        appId: "",
      };
      return { body: { ...fakeFeishuQr, matrix: [...fakeFeishuQr.matrix] } };
    },
    [`GET ${BASE}/settings/feishu/qr`]: () => ({ body: { ...fakeFeishuQr, matrix: [...fakeFeishuQr.matrix] } }),
    [`POST ${BASE}/settings/feishu/qr/cancel`]: () => {
      fakeFeishuQr = { ...fakeFeishuQr, status: "cancelled", url: "", matrix: [], message: "已取消扫码创建" };
      return { body: { ...fakeFeishuQr, matrix: [...fakeFeishuQr.matrix] } };
    },
    [`GET ${BASE}/board`]: (request: ReqLike = {}) => {
      const id = identityFor(request);
      const b = board(spaceOfRequest(request), id.id);
      const pool = [...b.recent].sort((x, y) => (y.createdAt ?? 0) - (x.createdAt ?? 0));
      return { body: { ...b, recent: pool.slice(0, 30), hasMore: pool.length > 30 } };
    },
    [`GET ${BASE}/board?*`]: (request: { url?: string }) => {
      const u = new URL(request.url ?? `${BASE}/board`, BASE);
      const limit = Math.max(1, Math.min(100, Number(u.searchParams.get("limit") ?? 30)));
      const offset = Math.max(0, Number(u.searchParams.get("offset") ?? 0));
      const archivedOnly = u.searchParams.get("archived") === "1";
      const q = (u.searchParams.get("q") ?? "").trim().toLowerCase();
      const id = identityFor(request);
      const b = board(spaceOfRequest(request), id.id);
      const basePool = archivedOnly
        ? records.filter((r) => taskSpace(r) === spaceOfRequest(request)).map((r) => withPersonalMeta(r, id.id)).filter((r) => r.archived === true)
        : [...b.recent];
      const pool = basePool
        .filter((r) => {
          if (!q) return true;
          const msgText = (r.spec?.messages ?? []).map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
          return `${r.customTitle ?? ""}\n${msgText}\n${r.result?.finalText ?? ""}`.toLowerCase().includes(q);
        })
        .sort((x, y) => (y.createdAt ?? 0) - (x.createdAt ?? 0));
      return {
        body: {
          ...b,
          needsAction: pool.filter((r) => r.status === "suspended"),
          recent: pool.slice(offset, offset + limit),
          hasMore: pool.length > offset + limit,
        },
      };
    },
    [`GET ${BASE}/tasks/*`]: (request: { url?: string }) => {
      const u = new URL(request.url ?? `${BASE}/tasks/x`, BASE);
      const parts = (u.pathname.split("/tasks/")[1] ?? "").split("/");
      const id = decodeURIComponent(parts[0] ?? "");
      const sub = parts[1];
      if (sub === "changes") return { body: changesFixtures[id] ?? { available: false, files: [] } };
      if (sub === "queue") return { body: { chainId: "chain_1", items: [], pendingCount: 0 } };
      if (sub === "diff") {
        const file = u.searchParams.get("file") ?? "";
        const diff = diffFixtures[`${id}:${file}`];
        if (diff === undefined) return { status: 404, body: { error: "没有该文件的 diff 快照" } };
        return { body: { file, diff } };
      }
      const rec = records.find((r) => r.taskId === id);
      const vid = identityFor(request).id;
      if (!rec || taskSpace(rec) !== spaceOfRequest(request)) return { status: 404, body: { error: "任务不存在" } };
      const merged = withPersonalMeta(rec, vid);
      return { body: { ...merged, collab: taskDetail(id) } };
    },
    [`GET ${BASE}/collab/state`]: (request: ReqLike = {}) => {
      const id = identityFor(request);
      const spaceId = spaceOfRequest(request);
      const usage = id.via === "member" ? usageOfMember(id.id) : 0;
      const limit = id.via === "member" ? limitOfMember(id.id) : null;
      const spaces = id.via === "member" && id.role !== "owner" ? spaceList().filter((sp) => sp.id === spaceId) : spaceList();
      const members = id.via === "member"
        ? publicMembers().filter((m) => m.isHost || (m.spaceId ?? "default") === spaceId)
        : publicMembers();
      return {
        body: {
          workspace: { ...workspace },
          me: { id: id.id, name: id.name, role: id.role, via: id.via, spaceId },
          spaceId,
          spaces,
          myUsage: { month: "2026-12", tokens: usage, cost: 0, limit },
          members,
        },
      };
    },
    [`GET ${BASE}/collab/spaces`]: (request: ReqLike = {}) => ({
      body: { spaces: spaceList(), activeSpaceId: spaceOfRequest(request) },
    }),
    [`POST ${BASE}/collab/spaces`]: (request: ReqLike = {}) => {
      if (identityFor(request).role !== "owner") return { status: 403, body: { error: "该配置与空间管理操作仅限负责人执行" } };
      const body = JSON.parse(request.body ?? "{}") as { name?: string; approvalPolicy?: "members" | "owner_only" };
      const name = (body.name ?? "").trim();
      if (!name) return { status: 400, body: { error: "空间名称不能为空" } };
      if (spaceDefs.some((sp) => sp.name === name)) return { status: 400, body: { error: `空间「${name}」已存在` } };
      const sp: FakeSpace = { id: `sp_fake_${spaceSeq++}`, name, approvalPolicy: body.approvalPolicy ?? "members", isDefault: false, createdAt: Date.now() };
      spaceDefs.push(sp);
      return { status: 201, body: { space: { ...sp, memberCount: 0 } } };
    },
    [`PATCH ${BASE}/collab/spaces/*`]: (request: ReqLike = {}) => {
      if (identityFor(request).role !== "owner") return { status: 403, body: { error: "该配置与空间管理操作仅限负责人执行" } };
      const id = decodeURIComponent(String(request.url ?? "").split("/collab/spaces/")[1] ?? "");
      const sp = spaceDefs.find((x) => x.id === id);
      if (!sp) return { status: 400, body: { error: "空间不存在" } };
      const body = JSON.parse(request.body ?? "{}") as { name?: string; approvalPolicy?: "members" | "owner_only" };
      if (body.name !== undefined) {
        const n = body.name.trim();
        if (!n) return { status: 400, body: { error: "空间名称不能为空" } };
        if (spaceDefs.some((x) => x.id !== id && x.name === n)) return { status: 400, body: { error: `空间「${n}」已存在` } };
        sp.name = n;
        if (sp.isDefault) workspace.name = n;
      }
      if (body.approvalPolicy !== undefined) {
        sp.approvalPolicy = body.approvalPolicy;
        if (sp.isDefault) workspace.approvalPolicy = body.approvalPolicy;
      }
      return { body: { space: { ...sp, memberCount: memberList.filter((m) => (m.spaceId ?? "default") === sp.id).length } } };
    },
    [`DELETE ${BASE}/collab/spaces/*`]: (request: ReqLike = {}) => {
      if (identityFor(request).role !== "owner") return { status: 403, body: { error: "该配置与空间管理操作仅限负责人执行" } };
      const id = decodeURIComponent(String(request.url ?? "").split("/collab/spaces/")[1] ?? "");
      const sp = spaceDefs.find((x) => x.id === id);
      if (!sp) return { status: 400, body: { error: "空间不存在" } };
      if (sp.isDefault) return { status: 400, body: { error: "默认空间不能删除" } };
      if (memberList.some((m) => (m.spaceId ?? "default") === id)) return { status: 400, body: { error: "该空间下还有成员，请先迁出成员再删除" } };
      spaceDefs.splice(spaceDefs.indexOf(sp), 1);
      for (const r of records) if (r.spaceId === id) r.spaceId = "default";
      return { body: { ok: true } };
    },
    [`GET ${BASE}/collab/me/push`]: (request: ReqLike = {}) => ({
      body: { push: pushDtoFor(identityFor(request).id) },
    }),
    [`PATCH ${BASE}/collab/me/push`]: (request: ReqLike = {}) => {
      const memberId = identityFor(request).id;
      const body = JSON.parse(request.body ?? "{}") as { enabled?: boolean; events?: "attention" | "all"; barkUrl?: string; wechatWebhook?: string; webhookUrl?: string };
      const cur = pushProfiles.get(memberId) ?? { enabled: false, events: "attention" as const, barkUrl: "", wechatWebhook: "", webhookUrl: "" };
      if (body.enabled !== undefined) cur.enabled = body.enabled;
      if (body.events !== undefined) cur.events = body.events;
      for (const k of ["barkUrl", "wechatWebhook", "webhookUrl"] as const) {
        if (body[k] !== undefined) {
          const v = body[k]!.trim();
          if (v && !/^https?:\/\//.test(v)) return { status: 400, body: { error: `${k} 必须是 http(s) 链接` } };
          cur[k] = v;
        }
      }
      pushProfiles.set(memberId, cur);
      return { body: { ok: true, push: pushDtoFor(memberId) } };
    },
    [`POST ${BASE}/collab/me/push/test`]: (request: ReqLike = {}) => {
      const memberId = identityFor(request).id;
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      pushTestCalls.push({ memberId, body });
      const cur = pushProfiles.get(memberId) ?? { barkUrl: "", wechatWebhook: "", webhookUrl: "" };
      const bark = typeof body.barkUrl === "string" && body.barkUrl.trim() ? body.barkUrl.trim() : cur.barkUrl;
      if (!bark) return { status: 400, body: { ok: false, error: "请先填写至少一个推送地址再发送测试", results: [] } };
      if (bark.includes("bad")) {
        return { status: 502, body: { ok: false, results: [{ channel: "bark", label: "Bark", ok: false, status: 400, error: "HTTP 400 bad key" }] } };
      }
      return { body: { ok: true, results: [{ channel: "bark", label: "Bark", ok: true, status: 200 }] } };
    },
    [`GET ${BASE}/collab/events`]: () => {
      const batch = { seq: eventSeq, full: false, events: pendingEvents };
      pendingEvents = [];
      return { body: batch };
    },
    [`PATCH ${BASE}/collab/workspace`]: (request: { body?: string }) => {
      if (me.role !== "owner") return { status: 403, body: { error: "该配置与空间管理操作仅限负责人执行" } };
      const body = JSON.parse(request.body ?? "{}") as { name?: string; ownerName?: string; approvalPolicy?: "members" | "owner_only" };
      if (body.name !== undefined) {
        if (!body.name.trim()) return { status: 400, body: { error: "空间名称不能为空" } };
        workspace.name = body.name.trim();
      }
      if (body.ownerName !== undefined) {
        if (!body.ownerName.trim()) return { status: 400, body: { error: "负责人显示名不能为空" } };
        if (memberList.some((m) => m.name === body.ownerName!.trim())) return { status: 400, body: { error: `负责人显示名不能与现有成员「${body.ownerName.trim()}」同名` } };
        workspace.ownerName = body.ownerName.trim();
      }
      if (body.approvalPolicy !== undefined) workspace.approvalPolicy = body.approvalPolicy;
      return { body: { ok: true, workspace: { ...workspace } } };
    },
    [`POST ${BASE}/collab/members`]: (request: { body?: string }) => {
      if (me.role !== "owner") return { status: 403, body: { error: "该配置与空间管理操作仅限负责人执行" } };
      const body = JSON.parse(request.body ?? "{}") as { name?: string; role?: "owner" | "member" | "viewer"; spaceId?: string };
      const name = (body.name ?? "").trim();
      if (!name) return { status: 400, body: { error: "成员名称不能为空" } };
      if (name === workspace.ownerName) return { status: 400, body: { error: "成员名称不能与主机负责人同名" } };
      if (memberList.some((m) => m.name === name)) return { status: 400, body: { error: `已有同名成员「${name}」，请换一个名字以便区分实名记录` } };
      const id = `mb_fake_${memberSeq++}`;
      const token = `sbt_fake_${id}_only_once_token_9f8e7d`;
      const spId = body.spaceId && spaceDefs.some((sp) => sp.id === body.spaceId) ? body.spaceId : "default";
      memberList.push({ id, name, role: body.role ?? "member", active: true, isHost: false, preview: "••••9f8e", createdAt: Date.now(), lastSeenAt: Date.now(), spaceId: spId, monthlyTokenLimit: null, usageTokens: 0 });
      memberTokens.set(token, id);
      return { status: 201, body: { member: { ...memberList.find((m) => m.id === id)! }, token } };
    },
    [`PATCH ${BASE}/collab/members/*`]: (request: { url?: string; body?: string }) => {
      if (me.role !== "owner") return { status: 403, body: { error: "该配置与空间管理操作仅限负责人执行" } };
      const id = String(request.url ?? "").split("/collab/members/")[1]?.split("/")[0] ?? "";
      const m = memberById(decodeURIComponent(id));
      if (!m) return { status: 400, body: { error: "成员不存在" } };
      const body = JSON.parse(request.body ?? "{}") as { role?: "owner" | "member" | "viewer"; active?: boolean; name?: string; spaceId?: string; monthlyTokenLimit?: number | null };
      if (body.name !== undefined) {
        const nextName = body.name.trim();
        if (!nextName) return { status: 400, body: { error: "成员名称不能为空" } };
        if (nextName === workspace.ownerName) return { status: 400, body: { error: "成员名称不能与主机负责人同名" } };
        if (memberList.some((other) => other.id !== m.id && other.name === nextName)) return { status: 400, body: { error: `已有同名成员「${nextName}」，请换一个名字以便区分实名记录` } };
        m.name = nextName;
      }
      if (body.role) m.role = body.role;
      if (typeof body.active === "boolean") m.active = body.active;
      if (body.spaceId !== undefined && spaceDefs.some((sp) => sp.id === body.spaceId)) m.spaceId = body.spaceId;
      if ("monthlyTokenLimit" in body) m.monthlyTokenLimit = body.monthlyTokenLimit ?? null;
      return { body: { member: { ...m } } };
    },
    [`DELETE ${BASE}/collab/members/*`]: (request: { url?: string }) => {
      const id = decodeURIComponent(String(request.url ?? "").split("/collab/members/")[1] ?? "");
      const idx = memberList.findIndex((m) => m.id === id);
      if (idx < 0) return { status: 400, body: { error: "成员不存在" } };
      memberList.splice(idx, 1);
      return { body: { ok: true } };
    },
    [`POST ${BASE}/collab/members/*/rotate`]: (request: { url?: string }) => {
      const id = decodeURIComponent(String(request.url ?? "").split("/collab/members/")[1]?.split("/")[0] ?? "");
      const m = memberById(id);
      if (!m) return { status: 400, body: { error: "成员不存在" } };
      const token = `sbt_fake_rotated_${id}_token_112233`;
      m.preview = "••••2233";
      return { body: { member: { ...m }, token } };
    },
    [`POST ${BASE}/tasks/*/claim`]: (request: { url?: string; body?: string }) => {
      const taskId = decodeURIComponent(String(request.url ?? "").split("/tasks/")[1]?.split("/")[0] ?? "");
      const rec = records.find((r) => r.taskId === taskId);
      if (!rec) return { status: 404, body: { error: "任务不存在" } };
      if (me.role === "viewer") return { status: 403, body: { error: "当前是只读角色，不能修改任务负责人" } };
      const body = JSON.parse(request.body ?? "{}") as { expectedVersion?: number };
      const e = ensureCollab(taskId);
      if (body.expectedVersion !== undefined && body.expectedVersion !== e.version) {
        return { status: 409, body: { error: "任务协作信息已被其他成员更新，请刷新后重试", current: taskSummary(taskId) } };
      }
      const name = me.id === "host-owner" ? workspace.ownerName : me.name;
      if (e.assigneeId !== me.id) {
        e.assigneeId = me.id;
        e.assigneeName = name;
        e.version += 1;
      }
      return { body: { ok: true, collab: taskDetail(taskId) } };
    },
    [`POST ${BASE}/tasks/*/assign`]: (request: { url?: string; body?: string }) => {
      const taskId = decodeURIComponent(String(request.url ?? "").split("/tasks/")[1]?.split("/")[0] ?? "");
      const rec = records.find((r) => r.taskId === taskId);
      if (!rec) return { status: 404, body: { error: "任务不存在" } };
      if (me.role === "viewer") return { status: 403, body: { error: "当前是只读角色，不能指派任务" } };
      const body = JSON.parse(request.body ?? "{}") as { assigneeId?: string | null; expectedVersion?: number };
      const e = ensureCollab(taskId);
      if (body.expectedVersion !== undefined && body.expectedVersion !== e.version) {
        return { status: 409, body: { error: "任务协作信息已被其他成员更新，请刷新后重试", current: taskSummary(taskId) } };
      }
      let targetName: string | null = null;
      if (body.assigneeId) {
        if (body.assigneeId === "host-owner") targetName = workspace.ownerName;
        else {
          const target = memberById(body.assigneeId);
          if (!target || !target.active) return { status: 400, body: { error: "被指派人不存在或已停用" } };
          if ((target.spaceId ?? "default") !== taskSpace(rec)) return { status: 400, body: { error: "该成员不在任务所在的空间，不能跨空间指派" } };
          targetName = target.name;
        }
      }
      if (e.assigneeId !== (body.assigneeId ?? null)) {
        e.assigneeId = body.assigneeId ?? null;
        e.assigneeName = targetName;
        e.version += 1;
      }
      return { body: { ok: true, collab: taskDetail(taskId) } };
    },
    [`POST ${BASE}/tasks/*/notes`]: (request: { url?: string; body?: string }) => {
      const taskId = decodeURIComponent(String(request.url ?? "").split("/tasks/")[1]?.split("/")[0] ?? "");
      const rec = records.find((r) => r.taskId === taskId);
      if (!rec) return { status: 404, body: { error: "任务不存在" } };
      const body = JSON.parse(request.body ?? "{}") as { text?: string };
      const text = (body.text ?? "").trim();
      if (!text || text.length > 1000) return { status: 400, body: { error: "备注长度须在 1 到 1000 字之间" } };
      const e = ensureCollab(taskId);
      e.notes.push({ id: `cn_fake_${noteSeq++}`, memberId: me.id, authorName: me.id === "host-owner" ? workspace.ownerName : me.name, text, createdAt: 1700000000000 + e.notes.length * 1000 });
      e.version += 1;
      return { body: { ok: true, collab: taskDetail(taskId) } };
    },
    [`GET ${BASE}/gateway/policy`]: () => ({
      body: {
        levels: { L0: "只读：自动放行", L1: "草稿/可撤销：自动放行", L2: "对外/花钱：需本人确认", L3: "禁止执行" },
        tools: [
          { name: "screen_snapshot", level: "L0" },
          { name: "screen_click", level: "L2" },
        ],
        trust: trustPayload(),
      },
    }),
    [`POST ${BASE}/gateway/trust`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { tool?: string; enabled?: boolean; cwd?: string };
      const item = TRUST_CATALOG.find((c) => c.name === body.tool);
      if (!item || typeof body.enabled !== "boolean") {
        return { status: 400, body: { error: `工具「${body.tool ?? ""}」不在可放权清单里` } };
      }
      if (item.name === "code_agent") {
        if (typeof body.cwd !== "string" || !body.cwd.startsWith("/")) {
          return { status: 400, body: { error: "编程任务放权必须指定绝对路径项目目录" } };
        }
        if (body.enabled) claudeCwds.add(body.cwd);
        else claudeCwds.delete(body.cwd);
        pushAudit(
          `${body.enabled ? "放权免审批" : "收回放权"}：编程 Agent 目录 ${body.cwd}`,
          body.enabled ? "allow" : "record",
          { tool: item.name, cwd: body.cwd, autoApprove: body.enabled },
        );
      } else {
        if (body.enabled) trustSet.add(item.name);
        else trustSet.delete(item.name);
        pushAudit(
          body.enabled ? `放权免审批：${item.label}` : `收回放权：${item.label}`,
          body.enabled ? "allow" : "record",
          { tool: item.name, autoApprove: body.enabled },
        );
      }
      return { body: { ok: true, trust: trustPayload() } };
    },
    [`GET ${BASE}/audit`]: () => ({
      body: { events: auditEvents, onDisk: auditEvents.length, count: auditEvents.length, record: "audit.jsonl" },
    }),
    [`GET ${BASE}/memory`]: () => ({
      body: {
        entries: memoryEntries.filter((m) => !m.revoked),
        count: memoryEntries.filter((m) => !m.revoked).length,
        pendingCount: memoryEntries.filter((m) => !m.revoked && m.needConfirm).length,
      },
    }),
    [`POST ${BASE}/memory/confirm`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { key?: string };
      const entry = memoryEntries.find((m) => !m.revoked && m.needConfirm && (m.key === body.key || m.id === body.key));
      if (entry) {
        entry.needConfirm = false;
        entry.confidence = Math.max(entry.confidence, 0.85);
      }
      return {
        body: {
          ok: Boolean(entry),
          entries: memoryEntries.filter((m) => !m.revoked),
          count: memoryEntries.filter((m) => !m.revoked).length,
          pendingCount: memoryEntries.filter((m) => !m.revoked && m.needConfirm).length,
        },
      };
    },
    [`POST ${BASE}/memory/reject`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { key?: string };
      const entry = memoryEntries.find((m) => !m.revoked && (m.key === body.key || m.id === body.key));
      if (entry) {
        entry.needConfirm = false;
        entry.revoked = true;
      }
      return {
        body: {
          ok: Boolean(entry),
          entries: memoryEntries.filter((m) => !m.revoked),
          count: memoryEntries.filter((m) => !m.revoked).length,
          pendingCount: memoryEntries.filter((m) => !m.revoked && m.needConfirm).length,
        },
      };
    },
    [`POST ${BASE}/memory/learn`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { text?: string; apply?: boolean };
      const text = (body.text ?? "").trim();
      const apply = body.apply === true;
      if (text) {
        memoryEntries.push({
          key: `pref.learn_${memoryEntries.length + 1}`,
          value: text.slice(0, 40),
          tier: "semantic",
          origin: "inferred",
          source: "ui-learn",
          at: 88001,
          confidence: apply ? 0.9 : 0.7,
          kind: "preference",
          needConfirm: !apply,
        });
      }
      return {
        body: {
          ok: true,
          written: apply ? 1 : 0,
          pending: apply ? 0 : 1,
          entries: memoryEntries.filter((m) => !m.revoked),
          count: memoryEntries.filter((m) => !m.revoked).length,
          pendingCount: memoryEntries.filter((m) => !m.revoked && m.needConfirm).length,
        },
      };
    },
    [`POST ${BASE}/memory/revoke`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { key?: string };
      const key = body.key ?? "";
      const entry = memoryEntries.find((m) => !m.revoked && (m.id === key || m.key === key));
      if (entry) {
        // 与后端一致：传实例 id 只撤销这一条（不误删同 key 其他作用域），传 key 则撤销该 key 下生效项
        if (entry.id && entry.id === key) entry.revoked = true;
        else for (const m of memoryEntries) if (m.key === key) m.revoked = true;
      }
      if (key.startsWith("rule:")) {
        const [, ownerId, ruleId] = key.split(":");
        const owner = botList.find((b) => b.id === ownerId);
        if (owner?.rules) owner.rules = owner.rules.filter((r) => r.id !== ruleId);
      }
      pushAudit(`撤销长期记忆：${entry?.value ?? key}`, "record", { key });
      return { body: { ok: true, entries: memoryEntries } };
    },
    [`GET ${BASE}/bots`]: () => ({
      body: {
        bots: botList.map((b) => ({
          ...b,
          agent: b.agent ?? "agentia",
          effort: b.effort ?? "medium",
          quota: b.quota ?? "auto",
          workspace: b.workspace ?? "",
          canCall: b.canCall ?? [],
          rules: b.rules ?? [],
        })),
      },
    }),
    [`GET ${BASE}/coders`]: () => ({ body: { coders: coderList, credentials: credsDto() } }),
    [`POST ${BASE}/coders/credentials`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { engine?: string; apiKey?: string; model?: string; baseUrl?: string };
      if (body.engine !== "deepseek" && body.engine !== "kimi") {
        return { status: 400, body: { error: "engine 必须是 deepseek 或 kimi" } };
      }
      const id = body.engine;
      const key = (body.apiKey ?? "").trim() || savedKeys[id]?.apiKey || "";
      if (!key) return { status: 400, body: { error: "请填写 API Key 后再保存" } };
      savedKeys[id] = { apiKey: key, model: (body.model ?? "").trim(), baseUrl: (body.baseUrl ?? "").trim() };
      upsertApiCoder(id, id === "deepseek" ? "DeepSeek" : "Kimi Code", savedKeys[id].model || (id === "deepseek" ? "deepseek-chat" : "kimi-k2.5"), true);
      return { status: 200, body: { ok: true, credentials: credsDto(), coders: coderList } };
    },
    [`DELETE ${BASE}/coders/credentials/*`]: (request: { url?: string }) => {
      const id = (request.url ?? "").split("/").pop() === "kimi" ? "kimi" : "deepseek";
      savedKeys[id] = null;
      upsertApiCoder(id, id === "deepseek" ? "DeepSeek" : "Kimi Code", id === "deepseek" ? "deepseek-chat" : "kimi-k2.5", false);
      return { status: 200, body: { ok: true, credentials: credsDto(), coders: coderList } };
    },
    [`POST ${BASE}/bots`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as {
        name?: string;
        role?: string;
        brief?: string;
        hue?: number;
        skills?: string[];
        agent?: string;
        effort?: string;
        quota?: string;
        workspace?: string;
      };
      const dup = botList.find((b) => b.name === body.name);
      if (dup) return { status: 400, body: { error: `已经有一个叫「${body.name}」的 bot` } };
      const bot: FakeBot = {
        id: `bot_new_${botList.length}`,
        name: body.name ?? "",
        role: body.role ?? "自定义",
        brief: body.brief ?? "",
        hue: body.hue ?? 4,
        kind: "text",
        builtin: false,
        ...(body.skills && body.skills.length > 0 ? { skills: body.skills } : {}),
        ...(body.agent ? { agent: body.agent } : {}),
        ...(body.effort ? { effort: body.effort } : {}),
        ...(body.quota ? { quota: body.quota } : {}),
        ...(body.workspace ? { workspace: body.workspace } : {}),
        rules: [],
      };
      botList.push(bot);
      return { status: 201, body: { bot } };
    },
    [`PATCH ${BASE}/bots/*`]: (request: { url?: string; body?: string }) => {
      const id = String(request.url ?? "").split("/bots/")[1]?.split("?")[0] ?? "";
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      const bot = botList.find((b) => b.id === id);
      if (!bot) return { status: 404, body: { error: "专员不存在" } };
      if (bot.builtin) {
        if (body.name !== undefined && body.name !== bot.name) {
          return { status: 400, body: { error: "内置专员名字固定，可改职责、本事与推理强度" } };
        }
        for (const k of ["brief", "hue", "skills", "effort"] as const) {
          if (body[k] !== undefined) (bot as unknown as Record<string, unknown>)[k] = body[k];
        }
      } else {
        Object.assign(bot, body);
      }
      return { body: { bot: { ...bot, rules: bot.rules ?? [] } } };
    },
    [`DELETE ${BASE}/bots/*/rules/*`]: (request: { url?: string }) => {
      const parts = String(request.url ?? "").split("/bots/")[1]?.split("/") ?? [];
      const botId = parts[0] ?? "";
      const ruleId = parts[2] ?? "";
      const bot = botList.find((b) => b.id === botId);
      if (bot?.rules) bot.rules = bot.rules.filter((r) => r.id !== ruleId);
      const m = memoryEntries.find((x) => x.key === `rule:${botId}:${ruleId}`);
      if (m) m.revoked = true;
      return { body: { ok: true } };
    },
    [`POST ${BASE}/bots/*/rules`]: (request: { url?: string; body?: string }) => {
      const botId = decodeURIComponent(String(request.url ?? "").split("/bots/")[1]?.split("/")[0] ?? "");
      const bot = botList.find((b) => b.id === botId);
      if (!bot) return { status: 404, body: { error: "专员不存在" } };
      const body = JSON.parse(request.body ?? "{}") as { text?: string };
      const text = (body.text ?? "").trim();
      if (text.length < 3) return { status: 400, body: { error: "规矩太短了" } };
      bot.rules = bot.rules ?? [];
      const existing = bot.rules.find((r) => r.text === text);
      const rule = existing ?? { id: `rule_${bot.rules.length + 1}`, text, createdAt: Date.now() };
      if (!existing) bot.rules.push(rule);
      return { status: 201, body: { rule } };
    },
    [`DELETE ${BASE}/bots/*`]: (request: { url?: string }) => {
      const rest = String(request.url ?? "").split("/bots/")[1] ?? "";
      if (rest.includes("/rules/")) {
        const [botIdRaw, , ruleId] = rest.split("/");
        const bot = botList.find((b) => b.id === decodeURIComponent(botIdRaw ?? ""));
        if (bot?.rules) bot.rules = bot.rules.filter((r) => r.id !== ruleId);
        return { body: { ok: true } };
      }
      const id = decodeURIComponent(rest.split("?")[0] ?? "");
      const bot = botList.find((b) => b.id === id);
      if (!bot) return { status: 404, body: { error: "专员不存在" } };
      if (bot.builtin) return { status: 400, body: { error: "内置专员不能删除" } };
      botList.splice(botList.indexOf(bot), 1);
      return { body: { ok: true, id } };
    },
    [`GET ${BASE}/market`]: () => ({
      body: {
        teams: marketTeams.map((t) => ({ ...t, installed: t.bots.every((b) => botList.some((x) => x.name === b.name)) })),
        singles: marketSingles.map((sg) => ({ ...sg, installed: botList.some((x) => x.name === sg.name) })),
      },
    }),
    [`POST ${BASE}/market/install`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { kind?: string; id?: string };
      const members =
        body.kind === "team"
          ? marketTeams.find((t) => t.id === body.id)?.bots ?? []
          : marketSingles.filter((sg) => sg.id === body.id);
      if (members.length === 0) return { status: 404, body: { error: "市场里没有这个助手" } };
      if (members.every((m) => botList.some((b) => b.name === m.name))) return { status: 400, body: { error: "已经在蜂巢里了" } };
      const created: FakeBot[] = [];
      for (const m of members) {
        if (botList.some((b) => b.name === m.name)) continue;
        const bot: FakeBot = {
          id: `bot_new_${botList.length}`,
          name: m.name,
          role: m.role,
          brief: m.brief,
          hue: m.hue ?? 4,
          kind: "text",
          builtin: false,
          skills: m.skills,
          agent: "agentia",
          effort: "medium",
          rules: [],
        };
        botList.push(bot);
        created.push(bot);
      }
      const lead = created.find((b) => b.name === members[0].name);
      const canCall = (members[0] as { canCall?: string[] }).canCall;
      if (lead && canCall && canCall.length > 0) {
        lead.canCall = canCall
          .map((n) => botList.find((b) => b.name === n)?.id)
          .filter((x): x is string => Boolean(x));
      }
      return { status: 201, body: { bots: created, skipped: [] } };
    },
    [`GET ${BASE}/webhooks`]: () => ({ body: { webhooks: webhookList } }),
    [`POST ${BASE}/webhooks`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { name?: string; task?: string; botId?: string | null };
      if (!body.name || !body.task) return { status: 400, body: { error: "名称和任务不能为空" } };
      webhookCounter += 1;
      const webhook = {
        id: `wh_fake_${webhookCounter}`,
        name: body.name,
        task: body.task,
        botId: body.botId ?? null,
        enabled: true,
        tokenPreview: "••••9999",
        createdAt: 60000,
        lastTriggeredAt: null,
        lastTaskId: null,
        triggerCount: 0,
        path: `/hooks/wh_fake_${webhookCounter}`,
      };
      webhookList.unshift(webhook);
      return { status: 201, body: { webhook, token: `whk_fake_complete_secret_${webhookCounter}_9999` } };
    },
    [`POST ${BASE}/webhooks/*/rotate`]: (request: { url?: string }) => {
      const id = String(request.url ?? "").split("/webhooks/")[1]?.split("/")[0] ?? "";
      const webhook = webhookList.find((w) => w.id === id);
      if (!webhook) return { status: 404, body: { error: "不存在" } };
      return { body: { webhook, token: `whk_fake_rotated_secret_${id}_8888` } };
    },
    [`PATCH ${BASE}/webhooks/*`]: (request: { url?: string; body?: string }) => {
      const id = String(request.url ?? "").split("/webhooks/")[1]?.split("?")[0] ?? "";
      const webhook = webhookList.find((w) => w.id === id);
      if (!webhook) return { status: 404, body: { error: "不存在" } };
      Object.assign(webhook, JSON.parse(request.body ?? "{}"));
      return { body: { webhook } };
    },
    [`DELETE ${BASE}/webhooks/*`]: (request: { url?: string }) => {
      const id = String(request.url ?? "").split("/webhooks/")[1]?.split("?")[0] ?? "";
      const index = webhookList.findIndex((w) => w.id === id);
      if (index >= 0) webhookList.splice(index, 1);
      return { body: { ok: true } };
    },
    [`GET ${BASE}/automations`]: () => ({ body: { automations: autoList } }),
    [`POST ${BASE}/automations`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as {
        text?: string;
        title?: string;
        botId?: string | null;
        precheck?: Record<string, unknown>;
        schedule?: { freq: string; hour?: number; minute?: number; intervalMinutes?: number; runAt?: number };
      };
      if (body.schedule) {
        const s = body.schedule;
        const hm = `${String(s.hour ?? 0).padStart(2, "0")}:${String(s.minute ?? 0).padStart(2, "0")}`;
        const human =
          s.freq === "interval"
            ? `每 ${s.intervalMinutes ?? 60} 分钟`
            : s.freq === "once"
              ? "单次提醒"
              : s.freq === "weekly"
                ? `每周 ${hm}`
                : `每天 ${hm}`;
        const auto = {
          id: `auto_${autoList.length}`,
          title: body.title ?? "",
          botId: body.botId ?? null,
          schedule: s,
          human,
          enabled: true,
          createdAt: 50000 + autoList.length,
          lastRunAt: null,
          lastTaskId: null,
          nextRunAt: Date.now() + 3600_000,
          runs: [],
          ...(body.precheck ? { precheck: body.precheck } : {}),
        };
        autoList.push(auto);
        return { status: 201, body: { automation: auto } };
      }
      const text = (body.text ?? "").trim();
      const head = text.match(/^(每天|每日|每周[一二三四五六日天])/);
      const tm = text.match(/(?:早上|上午|下午|晚上)?\s*(\d{1,2})\s*(?:点|:|：)\s*(\d{1,2})?/);
      if (!head || !tm) return { status: 400, body: { error: "没听出时间：试着说「每天早上 9 点，把昨天的工作区改动汇总成几句话发给我」" } };
      const hour = Number(tm[1]);
      const minute = tm[2] ? Number(tm[2]) : 0;
      const human = `${head[1]} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
      const cut = (tm.index ?? 0) + tm[0].length;
      const title = text.slice(cut).replace(/^[，,。：:\s]+/, "");
      const auto = {
        id: `auto_${autoList.length}`,
        title,
        botId: null,
        schedule: { freq: "daily", hour, minute },
        human,
        enabled: true,
        createdAt: 50000 + autoList.length,
        lastRunAt: null,
        lastTaskId: null,
        nextRunAt: Date.now() + 3600_000,
      };
      autoList.push(auto);
      return { status: 201, body: { automation: auto } };
    },
    [`POST ${BASE}/automations/*/run`]: (request: { url?: string }) => {
      const id = String(request.url ?? "").split("/automations/")[1]?.split("/")[0] ?? "";
      const auto = autoList.find((a) => a.id === id);
      if (!auto) return { status: 404, body: { error: "自动化不存在" } };
      const rec = waitingRecord(`task_auto_${records.length}`, String(auto.title));
      rec.status = "succeeded";
      delete rec.pendingApprovals;
      rec.result = { finalText: `主笔已经写好（mock）：${String(auto.title)}` };
      rec.createdAt = 40000 + records.length;
      records.push(rec);
      const ce = ensureCollab(rec.taskId);
      ce.requesterId = me.id;
      ce.requesterName = me.id === "host-owner" ? workspace.ownerName : me.name;
      auto.lastRunAt = 60000;
      auto.lastTaskId = rec.taskId;
      return { status: 202, body: { taskId: rec.taskId, automation: auto } };
    },
    [`POST ${BASE}/automations/*/toggle`]: (request: { url?: string; body?: string }) => {
      const id = String(request.url ?? "").split("/automations/")[1]?.split("/")[0] ?? "";
      const body = JSON.parse(request.body ?? "{}") as { enabled?: boolean };
      const auto = autoList.find((a) => a.id === id);
      if (!auto) return { status: 404, body: { error: "自动化不存在" } };
      auto.enabled = typeof body.enabled === "boolean" ? body.enabled : !auto.enabled;
      return { body: { automation: auto } };
    },
    [`DELETE ${BASE}/automations/*`]: (request: { url?: string }) => {
      const id = String(request.url ?? "").split("/automations/")[1] ?? "";
      const i = autoList.findIndex((a) => a.id === id);
      if (i >= 0) autoList.splice(i, 1);
      return { body: { ok: true } };
    },
    [`GET ${BASE}/hive`]: () => {
      const titleOf = (r: FakeRecord) => {
        const first = r.spec?.messages?.[0]?.content;
        return typeof first === "string" ? first : r.taskId;
      };
      const tokens = records.reduce(
        (n, r) => n + (r.usageTotal?.inputTokens ?? 0) + (r.usageTotal?.outputTokens ?? 0),
        0,
      );
      const cost = records.reduce((n, r) => n + (r.usageTotal?.costEstimate ?? 0), 0);
      const toolsOf = (b: FakeBot) =>
        b.id === "ops"
          ? ["screen_snapshot", "screen_click", "screen_set_text"]
          : b.id === "coder"
            ? ["code_agent"]
            : b.id === "research"
              ? ["researcher"]
              : b.id === "writer"
                ? ["writer"]
                : b.id === "translator"
                  ? ["translator"]
                  : ["delegate"];
      const router = {
        id: "assistant",
        name: "中枢",
        role: "统一入口",
        brief: "听一句话派活，拆给最合适的专员，再把结果汇总成一段回复。",
        hue: 5,
        kind: "router",
        builtin: true,
        skills: ["听懂意图", "分工调度", "汇总成稿"],
        tools: ["researcher", "writer", "translator", "delegate", "screen_*", "code_agent"],
        trust: "router",
        agent: "agentia",
        effort: "high",
        quota: "space",
        workspace: "",
        canCall: botList.map((b) => b.id),
        rules: [],
        status: "idle",
        currentTaskId: null,
        currentTitle: null,
        activeCount: 0,
        stats: { total: 0, done: 0, failed: 0, tokens: 0, cost: 0 },
      };
      const cells = botList.map((b) => ({
        id: b.id,
        name: b.name,
        role: b.role,
        brief: b.brief,
        hue: b.hue,
        kind: b.kind,
        builtin: b.builtin,
        skills: b.skills ?? [b.role],
        tools: toolsOf(b),
        trust: b.kind === "ops" || b.kind === "code" ? "approval" : "auto",
        agent: b.agent ?? "agentia",
        effort: b.effort ?? "medium",
        quota: b.quota ?? "auto",
        workspace: b.workspace ?? "",
        canCall: b.canCall ?? [],
        rules: b.rules ?? [],
        status: "idle",
        currentTaskId: null,
        currentTitle: null,
        activeCount: 0,
        stats: { total: 0, done: 0, failed: 0, tokens: 0, cost: 0 },
      }));
      return {
        body: {
          summary: {
            total: records.length,
            inFlight: 0,
            needsAction: records.filter((r) => r.status === "suspended").length,
            tokensTotal: tokens,
            costTotal: cost,
            working: 0,
            waiting: 0,
            idle: cells.length,
          },
          bots: [router, ...cells],
          recent: records.slice(-3).map((r) => ({ taskId: r.taskId, title: titleOf(r), status: r.status })),
        },
      };
    },
    [`POST ${BASE}/route`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { task?: string; botId?: string; deliberate?: boolean; botIds?: string[] };
      const p = fakePlan(body.task ?? "", botList, body.botId);
      if (body.deliberate === true || /圆桌|头脑风暴|辩论一下/.test(body.task ?? "")) {
        const wanted = body.botIds && body.botIds.length >= 2 ? body.botIds : ["research", "writer", "translator"];
        const seats = wanted
          .map((id) => botList.find((b) => b.id === id))
          .filter((b): b is FakeBot => Boolean(b))
          .filter((b) => b.kind === "text" || !b.kind);
        p.intent = "deliberate";
        p.steps = seats.map((b) => ({ botId: b.id, name: b.name, role: b.role, action: "上桌探讨", needsApproval: false }));
        p.approvals = 0;
        p.summary = "圆桌探讨 · 3 位专员交锋 · 最后中枢定稿";
        return { body: p };
      }
      const dup = records.find(
        (r) =>
          r.status === "suspended" &&
          typeof r.spec?.messages?.[0]?.content === "string" &&
          (r.spec?.messages?.[0]?.content as string).trim() === (body.task ?? "").trim(),
      );
      if (dup && p.intent !== "rule" && p.intent !== "automate") {
        p.duplicateOf = {
          taskId: dup.taskId,
          title: String(dup.spec?.messages?.[0]?.content ?? ""),
          status: "suspended",
        };
      }
      if (!body.deliberate && p.intent !== "rule" && /靠不靠谱|要不要|值不值得/.test(body.task ?? "")) {
        const ids = ["research", "writer", "translator"];
        p.deliberateSuggestion = {
          botIds: ids,
          names: ids.map((id) => botList.find((b) => b.id === id)?.name ?? id),
          reason: "这题有取舍，适合先交锋一轮",
        };
      }
      return { body: p };
    },
    [`GET ${BASE}/suggestions`]: () => ({
      body: {
        templates: [
          { id: "research", label: "调研对比", prompt: "帮我对比一下 MCP 和 A2A 的差异，给出结论和三条建议", botIds: ["research"] },
          { id: "multi", label: "调研成稿", prompt: "帮我调研 NSH 的动效写法，再整理成一份周报", botIds: ["research", "writer"] },
          { id: "swarm", label: "并行调研", prompt: "同时帮我查一下 MCP 和 A2A 两个方向，并行对比后给我结论", botIds: ["research"] },
          { id: "translate", label: "翻译润色", prompt: "把下面这段话翻译成英文并润色", botIds: ["translator"] },
          { id: "rule", label: "记一条规矩", prompt: "以后翻译都保留术语，不要意译", botIds: ["translator"] },
          { id: "automate", label: "定时自动化", prompt: "每天早上 9 点，把昨天的工作区改动汇总成几句话发给我", botIds: ["assistant"] },
        ],
        recent: [...records]
          .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
          .slice(0, 4)
          .map((r) => ({
            taskId: r.taskId,
            title: typeof r.spec?.messages?.[0]?.content === "string" ? (r.spec?.messages?.[0]?.content as string) : r.taskId,
            status: r.status,
          })),
      },
    }),
    [`POST ${BASE}/dispatch`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as {
        task?: string;
        botId?: string;
        deliberate?: boolean;
        botIds?: string[];
        contextId?: string;
        source?: string;
      };
      const ident = identityFor(request as ReqLike);
      const reqSpace = spaceOfRequest(request as ReqLike);
      if (ident.via === "member" && ident.monthlyTokenLimit !== null && ident.usageTokens >= ident.monthlyTokenLimit) {
        return { status: 429, body: { error: `本月模型额度已用完（已用 ${ident.usageTokens} / 上限 ${ident.monthlyTokenLimit} tokens），请联系负责人调整额度` } };
      }
      const task = body.task ?? "";
      const id = `task_new_${records.length}`;
      const beforeCount = records.length;
      const finish = (res: { status: number; body: Record<string, unknown> }) => {
        for (let i = beforeCount; i < records.length; i++) {
          if (body.contextId) records[i].contextId = body.contextId;
          records[i].source = body.source ?? "botfloor";
          records[i].spaceId = reqSpace;
          const entry = ensureCollab(records[i].taskId);
          entry.requesterId = ident.id;
          entry.requesterName = ident.id === "host-owner" ? workspace.ownerName : ident.name;
        }
        if (res.status === 202) {
          pushAudit(`派活：${task.slice(0, 60)}`, "record", { ...(body.contextId ? { contextId: body.contextId } : {}) }, id);
        }
        return res;
      };
      // 听出定时但没听出几点：与真后端一致返回 400 防呆，不默认按 9 点
      const autoStart = task.match(/^(每天|每日|每周[一二三四五六日天]|每个工作日)/);
      if (autoStart && !task.match(/(?:早上|上午|下午|晚上)?\s*\d{1,2}\s*点/)) {
        return finish({ status: 400, body: { error: "听出了定时，但没听出几点执行。补个时间（比如「早上 9 点」）我再建，不会默认按 9 点。" } });
      }
      if (body.deliberate === true || /圆桌|头脑风暴|辩论一下/.test(task)) {
        const rec: FakeRecord = {
          taskId: id,
          status: "succeeded",
          createdAt: 30000 + records.length,
          startedAt: 30000 + records.length,
          finishedAt: 51000 + records.length,
          spec: { messages: [{ role: "user", content: task }] },
          result: { finalText: SAMPLE_FINAL },
          deliberation: sampleDeliberation(task, body.botIds, botList),
        };
        records.push(rec);
        return finish({ status: 202, body: { taskId: id, status: "succeeded", accepted: true, deliberate: true } });
      }
      const rec = waitingRecord(id, task);
      rec.createdAt = 30000 + records.length;
      rec.startedAt = rec.createdAt;
      // 规矩：记到信雅 / 被 @ 的专员名下，回一句确认
      const ruleText = task
        .replace(/^@[^\s，,：:]+[\s，,：:]*/, "")
        .match(/^(?:以后|今后|往后|记住|请记住)[，,：:\s]*(.+)$/)?.[1];
      if (ruleText) {
        const at = task.match(/^@([^\s，,：:]+)/);
        const owner = (at ? botList.find((b) => b.name === at[1]) : undefined) ?? botList.find((b) => b.id === "translator") ?? botList[0];
        owner.rules = [...(owner.rules ?? []), { id: `rule_${(owner.rules ?? []).length + 1}`, text: ruleText, createdAt: 70000 }];
        syncBotRulesIntoMemory();
        rec.status = "succeeded";
        delete rec.pendingApprovals;
        rec.result = { finalText: `记下了：${ruleText}。以后每次开工都会带上这条规矩。` };
        records.push(rec);
        return finish({ status: 202, body: { taskId: id, status: "succeeded", accepted: true, rule: { botId: owner.id, name: owner.name, text: ruleText } } });
      }
      // 自动化：听出时间就建一条，回一句确认
      const autoHead = task.match(/^(每天|每日|每周[一二三四五六日天])/);
      if (autoHead) {
        const tm = task.match(/(?:早上|上午|下午|晚上)?\s*(\d{1,2})\s*点/);
        const hour = tm ? Number(tm[1]) : 9;
        const human = `${autoHead[1]} ${String(hour).padStart(2, "0")}:00`;
        const cut = tm ? (tm.index ?? 0) + tm[0].length : autoHead[1].length;
        const title = task.slice(cut).replace(/^[，,。：:\s]+/, "");
        const auto = {
          id: `auto_${autoList.length}`,
          title,
          botId: null,
          schedule: { freq: "daily", hour, minute: 0 },
          human,
          enabled: true,
          createdAt: 50000 + autoList.length,
          lastRunAt: null,
          lastTaskId: null,
          nextRunAt: Date.now() + 3600_000,
        };
        autoList.push(auto);
        rec.status = "succeeded";
        delete rec.pendingApprovals;
        rec.result = { finalText: `好，已建好自动化：${human} —— ${title}。到点我会自己开工。` };
        records.push(rec);
        return finish({ status: 202, body: { taskId: id, status: "succeeded", accepted: true, automation: auto } });
      }
      // 文本里 @ 某位专员：当成点名（任务直接完成，finalText 说明交给谁）
      const at = task.match(/^@([^\s，,：:]+)/);
      if (at) {
        const named = botList.find((b) => b.name === at[1] || b.id === at[1]);
        if (named) {
          rec.status = "succeeded";
          delete rec.pendingApprovals;
          rec.result = { finalText: `已交给${named.name}处理（mock 脚本回复）。` };
          records.push(rec);
          return finish({ status: 202, body: { taskId: id, status: "succeeded", accepted: true, botId: named.id } });
        }
      }
      records.push(rec);
      return finish({ status: 202, body: { taskId: rec.taskId, status: "queued", accepted: true } });
    },
    [`POST ${BASE}/tasks/*/approve`]: (request: { url?: string; body?: string }) => {
      const id = String(request.url ?? "").split("/tasks/")[1]?.split("/")[0] ?? "";
      if (me.role === "viewer") return { status: 403, body: { error: "只读成员不能审批任务" } };
      if (workspace.approvalPolicy === "owner_only" && me.role !== "owner") return { status: 403, body: { error: "当前空间设置为「仅负责人可审批」，请联系负责人拍板" } };
      const e = ensureCollab(id);
      if (me.role === "member" && e.requesterId === me.id) return { status: 403, body: { error: "发起人不能审批自己派出的任务，请交由其他成员或负责人复核" } };
      const body = JSON.parse(request.body ?? "{}") as { decisions?: Record<string, boolean>; reason?: string };
      const reason = body.reason ?? "";
      const rec = records.find((r) => r.taskId === id);
      if (rec) {
        rec.status = "succeeded";
        rec.finishedAt = 25000;
        delete rec.pendingApprovals;
        rec.result = {
          ...(rec.result ?? {}),
          finalText: reason ? `已按你的修改意见退回重新规划：${reason}` : "已在 Mac 上完成操作。",
        };
      }
      pushAudit(reason ? `拒绝并附意见：${reason}` : "批准操作", reason ? "deny" : "allow", reason ? { reason } : {}, id);
      return { body: { taskId: id, status: "succeeded" } };
    },
    [`PATCH ${BASE}/automations/*`]: (request: { url?: string; body?: string }) => {
      const u = new URL(request.url ?? `${BASE}/automations/x`, BASE);
      const id = u.pathname.split("/automations/")[1] ?? "";
      const auto = autoList.find((a) => a.id === id) as Record<string, unknown> | undefined;
      if (!auto) return { status: 404, body: { error: "自动化不存在" } };
      const body = JSON.parse(request.body ?? "{}") as {
        title?: string;
        botId?: string | null;
        enabled?: boolean;
        precheck?: Record<string, unknown> | null;
        schedule?: { freq: string; hour?: number; minute?: number; intervalMinutes?: number };
      };
      if (body.title !== undefined) auto.title = body.title;
      if (body.precheck !== undefined) {
        if (body.precheck === null) delete auto.precheck;
        else auto.precheck = body.precheck;
      }
      if (body.botId !== undefined) auto.botId = body.botId;
      if (typeof body.enabled === "boolean") auto.enabled = body.enabled;
      if (body.schedule) {
        auto.schedule = body.schedule;
        const s = body.schedule;
        const hm = `${String(s.hour ?? 0).padStart(2, "0")}:${String(s.minute ?? 0).padStart(2, "0")}`;
        auto.human = s.freq === "interval" ? `每 ${s.intervalMinutes ?? 60} 分钟` : s.freq === "weekly" ? `每周 ${hm}` : `每天 ${hm}`;
      }
      return { body: { automation: auto } };
    },
    [`POST ${BASE}/tasks/*/feedback`]: () => ({ body: { ok: true } }),
    [`GET ${BASE}/skills`]: () => ({
      body: {
        skills: [
          {
            id: "sk_1", name: "先给结论再列依据", description: "所有分析类交付先写三行结论再给推理过程。",
            status: "active", ownerBots: ["research"], triggers: ["调研", "对比"], createdAt: 1, updatedAt: 2,
            latestVersion: 2, liveVersion: 2,
            versions: [{ version: 2, at: 2, note: "初版", sourceTaskIds: ["task_done"], distilledBy: "llm", chars: 120 }],
            stats: { uses: 7, praises: 3, criticisms: 1 },
          },
        ],
        catalog: [],
      },
    }),
    [`GET ${BASE}/feedback`]: () => ({
      body: { events: [], summary7d: { totals: { up: 5, down: 1 }, byBot: [] }, summaryAll: { totals: { up: 5, down: 1 }, byBot: [] } },
    }),
    [`POST ${BASE}/tasks/*/steer`]: (request: { url?: string; body?: string }) => {
      const id = String(request.url ?? "").split("/tasks/")[1]?.split("/")[0] ?? "";
      const body = JSON.parse(request.body ?? "{}") as { text?: string; mode?: "steer" | "queue" };
      const rec = records.find((r) => r.taskId === id);
      if (!rec) return { status: 404, body: { error: "任务不存在" } };
      if (body.mode === "steer") {
        const nextId = `task_steer_${records.length + 1}`;
        records.unshift({
          ...doneRecord(),
          taskId: nextId,
          status: "queued",
          createdAt: Date.now(),
          spec: { messages: [{ role: "user", content: body.text ?? "" }] },
        });
        return { status: 200, body: { ok: true, dispatched: true, taskId: nextId, mode: "steer" } };
      }
      return { status: 200, body: { ok: true, dispatched: false, queued: true, queueId: "q_1", mode: "queue" } };
    },
    [`GET ${BASE}/tasks/*/queue`]: () => ({ body: { chainId: "chain_1", items: [], pendingCount: 0 } }),
    [`POST ${BASE}/tasks/*/queue/cancel`]: () => ({ body: { ok: true } }),
    [`POST ${BASE}/tasks/*/cancel`]: (request: { url?: string }) => {
      const id = String(request.url ?? "").split("/tasks/")[1]?.split("/")[0] ?? "";
      const rec = records.find((r) => r.taskId === id);
      if (me.role === "viewer") return { status: 403, body: { error: "当前是只读角色，不能取消任务" } };
      if (!rec) return { status: 404, body: { error: "任务不存在" } };
      rec.status = "cancelled";
      rec.finishedAt = 26000;
      rec.error = "任务已取消";
      delete rec.pendingApprovals;
      return { body: { taskId: id, status: "cancelled" } };
    },
    [`POST ${BASE}/tasks/*/export`]: (request: { url?: string }) => {
      const id = String(request.url ?? "").split("/tasks/")[1]?.split("/")[0] ?? "";
      return { body: { path: `/tmp/SuperBot-exports/${id}-mock.md`, filename: `${id}-mock.md`, markdown: `# ${id}\n\n导出成品` } };
    },
    [`POST ${BASE}/backup`]: () => ({
      body: {
        path: "/tmp/SuperBot-exports/SuperBot-backup-mock.tar.gz",
        filename: "SuperBot-backup-mock.tar.gz",
        files: ["tasks.jsonl", "settings.json", "rules.json"],
        skippedSecrets: ["router-config.json", "coder-keys.json", "remote-access.json"],
      },
    }),
    [`POST ${BASE}/tasks/*/meta`]: (request: ReqLike = {}) => {
      const id = String(request.url ?? "").split("/tasks/")[1]?.split("/")[0] ?? "";
      const rec = records.find((r) => r.taskId === id);
      const ident = identityFor(request);
      if (!rec || taskSpace(rec) !== spaceOfRequest(request)) return { status: 404, body: { error: "任务不存在" } };
      const body = JSON.parse(request.body ?? "{}") as { title?: string; archived?: boolean; pinned?: boolean };
      if (ident.role === "viewer") return { status: 403, body: { error: "当前是只读角色，不能修改任务状态或归档" } };
      if (typeof body.title === "string" && body.title.trim()) rec.customTitle = body.title.trim();
      if (ident.id === "host-owner") {
        if (typeof body.archived === "boolean") rec.archived = body.archived;
        if (typeof body.pinned === "boolean") rec.pinned = body.pinned;
        const merged = withPersonalMeta(rec, ident.id);
        return { body: { ok: true, meta: { customTitle: rec.customTitle, archived: merged.archived ?? false, pinned: merged.pinned ?? false } } };
      }
      let mv = memberViews.get(ident.id);
      if (!mv) { mv = new Map(); memberViews.set(ident.id, mv); }
      const cur = mv.get(id) ?? {};
      if (typeof body.archived === "boolean") cur.archived = body.archived;
      if (typeof body.pinned === "boolean") cur.pinned = body.pinned;
      mv.set(id, cur);
      const merged = withPersonalMeta(rec, ident.id);
      return { body: { ok: true, meta: { customTitle: rec.customTitle, archived: merged.archived ?? false, pinned: merged.pinned ?? false } } };
    },
    [`GET ${BASE}/projects`]: () => ({
      body: {
        projects: [
          { name: "botfloor", path: "/Users/migor/Documents/development/software/botfloor" },
          { name: "superdesk", path: "/Users/migor/Documents/development/software/superdesk" },
        ],
      },
    }),
    [`GET ${BASE}/settings/remote-access`]: () => ({ body: { remoteAccess: remoteAccessDto() } }),
    [`GET ${BASE}/mcp/servers`]: () => ({
      body: {
        servers: [],
        reverse: { enabled: false, url: `${BASE}/mcp`, exposedTools: [], configJson: "{}" },
      },
    }),

    [`POST ${BASE}/settings/remote-access`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { enabled?: boolean; rotateKey?: boolean };
      remoteAccessEnabled = body.enabled === true;
      return {
        body: {
          remoteAccess: remoteAccessDto(),
          apiKey: remoteAccessEnabled ? "sbp_fake_pairing_key_1234567890" : "",
          requiresRebind: true,
        },
      };
    },
    [`GET ${BASE}/settings/router`]: () => ({ body: { router: routerDto() } }),
    [`PATCH ${BASE}/settings/router`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as {
        apiKey?: string;
        model?: string;
        baseUrl?: string;
        fallbackModels?: string[];
        test?: boolean;
      };
      const apiKey = body.apiKey?.trim() || savedRouter?.apiKey || "";
      const model = body.model?.trim() || savedRouter?.model || "kimi-k2.5";
      if (!apiKey) return { status: 400, body: { error: "请填写主模型 API Key" } };
      // 模拟真实模型探测：失败时旧配置逐字保留，界面仍显示旧脱敏尾号。
      if (body.test === true && (/bad|fail/i.test(apiKey) || /bad|fail/i.test(model))) {
        return { status: 400, body: { error: "模型连接测试失败（HTTP 401）：invalid api key" } };
      }
      savedRouter = {
        apiKey,
        model,
        baseUrl: body.baseUrl?.trim() || savedRouter?.baseUrl || "https://api.moonshot.cn/anthropic",
        fallbackModels: body.fallbackModels ?? savedRouter?.fallbackModels ?? [],
      };
      return { body: { router: routerDto() } };
    },
    [`DELETE ${BASE}/settings/router`]: () => {
      savedRouter = null;
      return { body: { router: routerDto() } };
    },
    [`GET ${BASE}/settings/router/discover`]: () => ({ body: { candidates: discoveredSeed } }),
    [`POST ${BASE}/settings/router/apply-discovered`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { candidateId?: string; model?: string };
      const d = discoveredSeed.find((c) => c.id === body.candidateId);
      if (!d || d.usableForRouter === false) return { status: 400, body: { error: "该来源不是可直接用于主模型的 Anthropic 兼容接口" } };
      savedRouter = {
        apiKey: `fake-internal-key-${d.id}`,
        model: body.model || String(d.model || "kimi-k2.5"),
        baseUrl: String(d.baseUrl || "https://api.anthropic.com"),
        fallbackModels: Array.isArray(d.fallbackModels) ? d.fallbackModels : [],
      };
      return { body: { router: routerDto() } };
    },
    [`POST ${BASE}/settings/router/models`]: () => ({ body: { models: ["model-alpha", "model-beta"] } }),
    [`GET ${BASE}/settings/code-defaults`]: () => ({ body: { codeDefaults: { ...codeDefaults } } }),
    [`PATCH ${BASE}/settings/code-defaults`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as Partial<{ engine: string; mode: string; cwd: string }>;
      if (body.engine !== undefined && !["auto", "claude", "codex", "kimi", "deepseek"].includes(body.engine)) {
        return { status: 400, body: { error: "非法引擎" } };
      }
      if (body.mode !== undefined && body.mode !== "edit" && body.mode !== "plan") {
        return { status: 400, body: { error: "非法模式" } };
      }
      if (body.cwd !== undefined && typeof body.cwd !== "string") {
        return { status: 400, body: { error: "cwd 必须是字符串" } };
      }
      if (body.engine !== undefined) codeDefaults.engine = body.engine;
      if (body.mode !== undefined) codeDefaults.mode = body.mode;
      if (body.cwd !== undefined) codeDefaults.cwd = body.cwd;
      return { body: { codeDefaults: { ...codeDefaults } } };
    },
    [`GET ${BASE}/settings`]: () => ({
      body: { codeDefaults: { ...codeDefaults }, notifications: { ...notifications }, remoteNotify: { ...remoteNotify } },
    }),
    [`PATCH ${BASE}/settings`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as {
        notifications?: Partial<{ enabled: boolean; scope: string }>;
        remoteNotify?: Partial<typeof remoteNotify>;
      };
      if (body.notifications !== undefined) {
        const n = body.notifications;
        if (n.enabled !== undefined && typeof n.enabled !== "boolean") {
          return { status: 400, body: { error: "enabled 必须是布尔值" } };
        }
        if (n.scope !== undefined && !["all", "approval", "attention"].includes(n.scope)) {
          return { status: 400, body: { error: "非法提醒范围" } };
        }
        if (n.enabled !== undefined) notifications.enabled = n.enabled;
        if (n.scope !== undefined) notifications.scope = n.scope;
      }
      if (body.remoteNotify !== undefined) {
        const r = body.remoteNotify;
        for (const k of ["barkUrl", "wechatWebhook", "webhookUrl"] as const) {
          const v = r[k];
          if (v !== undefined) {
            if (typeof v !== "string" || (v.trim() !== "" && !/^https?:\/\//.test(v.trim()))) {
              return { status: 400, body: { error: `${k} 必须是 http(s) 地址` } };
            }
          }
        }
        if (r.events !== undefined && r.events !== "attention" && r.events !== "all") {
          return { status: 400, body: { error: "非法推送时机" } };
        }
        if (typeof r.enabled === "boolean") remoteNotify.enabled = r.enabled;
        if (r.barkUrl !== undefined) remoteNotify.barkUrl = r.barkUrl.trim();
        if (r.wechatWebhook !== undefined) remoteNotify.wechatWebhook = r.wechatWebhook.trim();
        if (r.webhookUrl !== undefined) remoteNotify.webhookUrl = r.webhookUrl.trim();
        if (r.events !== undefined) remoteNotify.events = r.events;
      }
      return {
        body: { codeDefaults: { ...codeDefaults }, notifications: { ...notifications }, remoteNotify: { ...remoteNotify } },
      };
    },
    [`POST ${BASE}/settings/notifications/test-remote`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { remoteNotify?: Partial<typeof remoteNotify> };
      const draft = { ...remoteNotify, ...(body.remoteNotify ?? {}) };
      const results: Array<{ channel: string; label: string; ok: boolean; status: number; error?: string }> = [];
      if (draft.barkUrl) {
        const bad = draft.barkUrl.includes("bad");
        results.push(bad ? { channel: "bark", label: "Bark", ok: false, status: 400, error: "HTTP 400 bad key" } : { channel: "bark", label: "Bark", ok: true, status: 200 });
      }
      if (draft.webhookUrl) results.push({ channel: "webhook", label: "Webhook", ok: true, status: 200 });
      if (draft.wechatWebhook) results.push({ channel: "wechat", label: "企业微信", ok: true, status: 200 });
      if (results.length === 0) {
        return { status: 400, body: { ok: false, results: [], error: "还没有填写任何推送地址" } };
      }
      return { body: { ok: results.every((r) => r.ok), results } };
    },
    [`POST ${BASE}/context/file`]: (request: { body?: string }) => {
      if (me.role !== "owner") return { status: 403, body: { error: "读取 Mac 本机路径附件仅限负责人使用；成员可直接粘贴文本或用文件选择器读取本机文件" } };
      const body = JSON.parse(request.body ?? "{}") as { path?: string };
      const path = body.path ?? "";
      if (path.endsWith(".env") || path.includes("id_rsa")) {
        return { status: 400, body: { error: "拒绝读取敏感凭据文件" } };
      }
      if (!path.startsWith("/")) {
        return { status: 400, body: { error: "只支持绝对路径" } };
      }
      const name = path.split("/").pop() ?? "file.txt";
      const content = `文件正文：MOCK_ATTACH_TOKEN_123（来自 ${name}）`;
      return { body: { name, path, chars: content.length, content } };
    },
    [`POST ${BASE}/memory`]: (request: { body?: string }) => {
      const body = JSON.parse(request.body ?? "{}") as { text?: string; topic?: string };
      const text = (body.text ?? "").trim();
      if (!text) return { status: 400, body: { error: "内容不能为空" } };
      if (text.includes("sk-") || text.includes("身份证")) {
        return { status: 400, body: { error: "未写入：敏感信息默认不存" } };
      }
      const topic = (body.topic ?? text.slice(0, 24)).trim();
      const key = `fact:${topic}`;
      const existing = memoryEntries.find((m) => m.key === key);
      if (existing) {
        existing.value = text;
        existing.revoked = false;
        existing.at = 88000;
      } else {
        memoryEntries.push({ key, value: text, tier: "profile", origin: "user", source: "ui-memory", at: 88000, confidence: 0.95 });
      }
      pushAudit(`记下长期记忆：${text.slice(0, 40)}`, "record", { key });
      return { body: { ok: true, key, entries: memoryEntries.filter((m) => !m.revoked), count: memoryEntries.filter((m) => !m.revoked).length } };
    },
  };

  const getLastTelegramPassword = () => lastSubmittedTelegramPassword;
  const setTelegramProxyNotice = (text: string) => { fakeTelegram = { ...fakeTelegram, proxyNotice: text }; };
  return { routes, records, botList, autoList, changesFixtures, diffFixtures, codeDefaults, notifications, remoteNotify, memoryEntries, emitCollabEvent, pushProfiles, pushTestCalls, viewMetaFor, spaceList, memberTokens, memberList, completeFeishuQrScan, completeTelegramQrScan, setTelegramQrPasswordNeeded, setTelegramProxyNotice, bindFakeTelegramBotUser, getLastTelegramPassword };
}

function desktop(network: any) {
  return open("../App.tsx", { platform: "macos", width: 1180, height: 760, network });
}

function phone(network: any, clipboard?: string) {
  return open("../App.tsx", { platform: "ios", width: 390, height: 844, network, ...(clipboard !== undefined ? { clipboard } : {}) });
}

// ------------------------------------------------------------------ 桌面


function roundtableSeed(): FakeRecord {
  return {
    taskId: "rt_seed",
    status: "succeeded",
    createdAt: 90000,
    startedAt: 90000,
    finishedAt: 91000,
    spec: { messages: [{ role: "user", content: "派单和审批要不要拆成两个迭代？" }] },
    result: { finalText: SAMPLE_FINAL },
    deliberation: sampleDeliberation("派单和审批要不要拆成两个迭代？"),
  };
}

export {
  BASE,
  doneRecord,
  waitingRecord,
  readyClaude,
  builtinBots,
  fakePlan,
  codingWaitingRecord,
  delegatedRecord,
  multiRecord,
  SAMPLE_FINAL,
  sampleDeliberation,
  fakeSuperdesk,
  desktop,
  phone,
  roundtableSeed
};

export type {
  FakeRecord,
  FakeCoder,
  FakeBot,
  FakePlan
};
