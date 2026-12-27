import { expect, test } from "nsh/test";
import type { TaskRecord, TraceEvent } from "../features/core/api/client";
import {
  buildSessions,
  cleanErrorText,
  codingCommand,
  codingEngineName,
  derive,
  errorOf,
  formatClock,
  formatDuration,
  formatTokens,
  fromDto,
  isCodingTool,
  liveStepsOf,
  parseInput,
  progressOf,
  projectName,
  sessionStateOf,
  squash,
  stateOf,
  stepNote,
  summaryOf,
  taskCode,
  textOfBlocks,
  titleOf,
  toTask,
  toolStepLabel,
  approvalAction,
  approvalDetail,
} from "../features/core/protocol/task-model";
import type { Bot, Step, StepState } from "../features/core/protocol/task-model";

function rec(partial: Partial<TaskRecord> & { taskId: string }): TaskRecord {
  return { status: "running", createdAt: 1700000000000, ...partial };
}

function spanEvents(events: TraceEvent[]) {
  return { result: { trace: { spans: [{ events }] } } };
}

const customBot: Bot = {
  id: "bot_custom",
  name: "小财",
  role: "财报专员",
  hue: 2,
  kind: "text",
};

// ---------------------------------------------------------------- 基础解析与文案

test("纯模型：fromDto 补齐默认值并按 kind 判断 acts（ops/code 需批准）", () => {
  const ops = fromDto({ id: "ops", name: "妙手", role: "操作", hue: 3, kind: "ops" } as never);
  expect(ops.acts).toBe(true);
  expect(ops.agent).toBe("agentia");
  expect(ops.effort).toBe("medium");
  expect(ops.quota).toBe("space");
  expect(ops.workspace).toBe("");
  expect(ops.skills).toEqual([]);
  expect(ops.canCall).toEqual([]);
  expect(ops.rules).toEqual([]);
  expect(ops.builtin).toBe(false);

  const code = fromDto({ id: "coder", name: "鲁班", role: "编程", hue: 4, kind: "code", builtin: true } as never);
  expect(code.acts).toBe(true);
  expect(code.builtin).toBe(true);

  const text = fromDto({ id: "w", name: "主笔", role: "写作", hue: 1, kind: "text" } as never);
  expect(text.acts).toBe(false);
});

test("纯模型：parseInput 兼容 JSON 字符串、非法 JSON 与非对象输入", () => {
  expect(parseInput('{"cwd":"/a","mode":"plan"}')).toEqual({ cwd: "/a", mode: "plan" });
  expect(parseInput("{bad json")).toEqual({});
  expect(parseInput("null")).toEqual({});
  expect(parseInput("123")).toEqual({});
  expect(parseInput('"str"')).toEqual({});
  const obj = { a: 1 };
  expect(parseInput(obj)).toBe(obj);
  expect(parseInput(null)).toEqual({});
  expect(parseInput(undefined)).toEqual({});
  expect(parseInput(42)).toEqual({});
});

test("纯模型：projectName 把磁盘目录 botfloor 统一显示为 SuperBot", () => {
  expect(projectName("/Users/migor/Documents/botfloor")).toBe("SuperBot");
  expect(projectName("/Users/migor/code/superdesk")).toBe("superdesk");
  expect(projectName("")).toBe("项目");
  expect(projectName(null)).toBe("项目");
  expect(projectName("/")).toBe("项目");
});

test("纯模型：titleOf 取第一条非空 user 文本，缺失时给兜底文案", () => {
  expect(titleOf(rec({ taskId: "t1", spec: { messages: [{ role: "assistant", content: "hi" }, { role: "user", content: "  写周报  " }] } }))).toBe("写周报");
  expect(titleOf(rec({ taskId: "t2", spec: { messages: [{ role: "user", content: "   " }, { role: "user", content: [{ type: "text", text: "块" }] }] } }))).toBe("（没有描述的任务）");
  expect(titleOf(rec({ taskId: "t3" }))).toBe("（没有描述的任务）");
});

test("纯模型：titleOf 剥掉追问拼接的承接上下文块并只取首行", () => {
  const withCtx = rec({
    taskId: "tc1",
    spec: {
      messages: [{
        role: "user",
        content: "把昨天的工作区改动汇总成几句话发给我\n\n【承接上下文：同一话题此前的交代与已交付结果，供理解指代与在此基础上继续；本轮只执行上面的新要求】\n用户此前：旧要求\n已交付：旧结果",
      }],
    },
  });
  expect(titleOf(withCtx)).toBe("把昨天的工作区改动汇总成几句话发给我");
  expect(titleOf(rec({ taskId: "tc2", spec: { messages: [{ role: "user", content: "第一行是标题\n第二行补充说明很长" }] } }))).toBe("第一行是标题");
  const longTitle = "很".repeat(150);
  expect(titleOf(rec({ taskId: "tc3", spec: { messages: [{ role: "user", content: longTitle }] } })).length).toBe(28);
  // 长指令自动提取「…」主题做短标题，完整约束放详情「任务原文」
  const longPrompt = "请写一篇约500字的笔记，主题是「本地优先 AI 工具的交互设计原则」。要求包含 3 个二级标题、若干加粗要点，不要使用任何工具。";
  const longRec = rec({ taskId: "tc4", spec: { messages: [{ role: "user", content: longPrompt }] } });
  expect(titleOf(longRec)).toBe("本地优先 AI 工具的交互设计原则");
  expect(toTask(longRec).taskText).toBe(longPrompt);
  expect(titleOf(rec({ taskId: "tc5", spec: { messages: [{ role: "user", content: "@知微 请帮我调研三个向量数据库的差异，要求给出对比表格和最终推荐，字数不限" }] } }))).toBe("调研三个向量数据库的差异");
});

test("纯模型：isCodingTool 与 codingEngineName 覆盖 claude_code 与四引擎映射", () => {
  expect(isCodingTool("code_agent")).toBe(true);
  expect(isCodingTool("claude_code")).toBe(true);
  expect(isCodingTool("screen_click")).toBe(false);

  expect(codingEngineName("claude_code", {})).toBe("Claude Code");
  expect(codingEngineName("code_agent", { engine: "claude" })).toBe("Claude Code");
  expect(codingEngineName("code_agent", { engine: "codex" })).toBe("Codex");
  expect(codingEngineName("code_agent", { engine: "kimi" })).toBe("Kimi Code");
  expect(codingEngineName("code_agent", { engine: "deepseek" })).toBe("DeepSeek");
  expect(codingEngineName("code_agent", { engine: "auto" })).toBe("编程 Agent");
  expect(codingEngineName("code_agent", {})).toBe("编程 Agent");
});

test("纯模型：toolStepLabel / approvalAction 区分引擎、只读模式与 delegate 注入名单", () => {
  expect(toolStepLabel("screen_snapshot", {})).toBe("读取当前界面");
  expect(toolStepLabel("code_agent", { engine: "kimi", mode: "plan", cwd: "/x/botfloor" })).toBe("用 Kimi Code 看 SuperBot");
  expect(toolStepLabel("code_agent", { engine: "codex", cwd: "/x/proj" })).toBe("用 Codex 改 proj");
  expect(toolStepLabel("code_agent", { mode: "plan", cwd: "/x/proj" })).toBe("让编程 Agent 看 proj");
  expect(toolStepLabel("code_agent", { cwd: "/x/proj" })).toBe("让编程 Agent 改 proj");
  expect(toolStepLabel("delegate", { botId: "bot_custom" }, [customBot])).toBe("交给小财");
  expect(toolStepLabel("delegate", { botId: "bot_missing" }, [customBot])).toBe("派给助手");
  expect(toolStepLabel("unknown_tool", {})).toBe("unknown_tool");

  expect(approvalAction("code_agent", { engine: "deepseek", cwd: "/x/proj" })).toBe("用 DeepSeek 在 proj 改代码跑命令");
  expect(approvalAction("code_agent", { engine: "codex", mode: "plan", cwd: "/x/proj" })).toBe("用 Codex 只读分析 proj");
  expect(approvalAction("claude_code", { mode: "plan", cwd: "/x/proj" })).toBe("用你的 Claude Code 只读分析 proj");
  expect(approvalAction("code_agent", { cwd: "/x/proj" })).toBe("让编程 Agent 在 proj 改代码跑命令");
  expect(approvalAction("screen_click", { id: "e09" })).toBe("点击元素 e09");
});

test("纯模型：approvalDetail 与 stepNote 如实描述模式、引擎与目录", () => {
  expect(approvalDetail("code_agent", { task: "修 bug", engine: "kimi", cwd: "/p" })).toBe("修 bug · 可改文件、跑命令 · 引擎：Kimi Code · /p");
  expect(approvalDetail("code_agent", { task: "分析", mode: "plan", cwd: "/p" })).toBe("分析 · 只读分析，不改文件 · 引擎：自动选择已就绪引擎 · /p");
  expect(approvalDetail("screen_set_text", { value: "你好", why: "发邮件" })).toBe("发邮件 · 内容「你好」");
  expect(approvalDetail("screen_set_text", { value: "你好" })).toBe("内容「你好」");
  expect(approvalDetail("screen_click", { why: "打开按钮" })).toBe("打开按钮");

  expect(stepNote("read_file", {})).toBeNull();
  expect(stepNote("claude_code", { mode: "plan", cwd: "/p" })).toBe("只读分析 · /p");
  expect(stepNote("code_agent", { engine: "codex", cwd: "/p" })).toBe("Codex · 可改文件、跑命令 · /p");
  expect(stepNote("code_agent", {})).toBe("自动选引擎 · 可改文件、跑命令");
});

test("纯模型：codingCommand 只对真实 CLI 引擎拼命令，Kimi/DeepSeek/auto 不伪造 $ 命令", () => {
  const claude = codingCommand("code_agent", { engine: "claude", task: "修 a.ts", cwd: "/p" });
  expect(claude).toEqual({ command: 'claude -p "修 a.ts" --output-format json --dangerously-skip-permissions', cwd: "/p" });
  const claudePlan = codingCommand("claude_code", { task: "看代码", mode: "plan", cwd: "/p" });
  expect(claudePlan?.command).toContain("--permission-mode plan");

  expect(codingCommand("code_agent", { engine: "codex", task: "实现", cwd: "/p", mode: "plan" })?.command).toBe('codex exec --sandbox read-only --cd "/p" "实现"');
  expect(codingCommand("code_agent", { engine: "codex", task: "实现", cwd: "/p" })?.command).toBe('codex exec --sandbox workspace-write --full-auto --cd "/p" "实现"');

  expect(codingCommand("code_agent", { engine: "kimi", task: "x", cwd: "/p" })).toBeNull();
  expect(codingCommand("code_agent", { engine: "deepseek", task: "x", cwd: "/p" })).toBeNull();
  expect(codingCommand("code_agent", { engine: "auto", task: "x", cwd: "/p" })).toBeNull();
});

// ---------------------------------------------------------------- 状态与错误

test("纯模型：stateOf 映射后端状态，cancelled 归入 failed 由 cancelled 标记区分", () => {
  expect(stateOf("queued")).toBe("queued");
  expect(stateOf("running")).toBe("running");
  expect(stateOf("suspended")).toBe("needs_approval");
  expect(stateOf("succeeded")).toBe("done");
  expect(stateOf("failed")).toBe("failed");
  expect(stateOf("cancelled")).toBe("failed");
  expect(stateOf("unknown")).toBe("running");
});

test("纯模型：errorOf 提取字符串/对象 message/JSON，取消与失败兜底分开", () => {
  expect(errorOf(rec({ taskId: "t", status: "succeeded", error: "x" }))).toBeNull();
  expect(errorOf(rec({ taskId: "t", status: "failed", error: "直接错误" }))).toBe("直接错误");
  expect(errorOf(rec({ taskId: "t", status: "failed", result: { error: { message: "嵌套错误" } } }))).toBe("嵌套错误");
  expect(errorOf(rec({ taskId: "t", status: "failed", error: { code: 500 } }))).toBe('{"code":500}');
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expect(errorOf(rec({ taskId: "t", status: "failed", error: circular }))).toBe("任务失败");
  expect(errorOf(rec({ taskId: "t", status: "cancelled" }))).toBe("任务已取消");
  expect(errorOf(rec({ taskId: "t", status: "failed" }))).toBe("任务失败，本地服务未返回具体原因");
});

test("纯模型：cleanErrorText 拆解模型网关 JSON 并给人话，401/403/429 各自准确提示", () => {
  const e401 = cleanErrorText('Anthropic 请求失败: {"error":{"type":"authentication_error","message":"invalid x-api-key"}}');
  expect(e401).toContain("invalid x-api-key");
  expect(e401).not.toContain('{"error"');
  expect(e401).toContain("密钥无效或未填写访问密钥");
  expect(e401).toContain("设置 → 通用 → 访问密钥");

  const e403 = cleanErrorText('请求失败: {"error":{"message":"Request not allowed"}}');
  expect(e403).not.toContain("Request not allowed");
  expect(e403).toContain("模型网关额度或权限受限");
  expect(e403).toContain("AGENTIA_MODEL");
  expect(cleanErrorText("Request not allowed")).not.toMatch(/^\s*—/); // 清洗后不剩光秃秃的前导破折号
  expect(cleanErrorText('{"error":{"type":"authentication_error","message":"凭据被拒绝"}}')).toContain("密钥无效");

  const e403Http = cleanErrorText("HTTP 403 forbidden");
  expect(e403Http).toContain("模型网关额度或权限受限");

  const e429 = cleanErrorText('{"error":{"message":"Too many requests","type":"rate_limit_error"}}');
  expect(e429).toContain("Too many requests");
  expect(e429).toContain("触发模型限流，请稍后重试");

  // 截断的非完整 JSON：退回压缩单行，不抛异常
  const cut = cleanErrorText('Anthropic 请求失败: {"error":{"message":"断了');
  expect(cut).toBe('Anthropic 请求失败: {"error":{"message":"断了');

  expect(cleanErrorText("## 标题\n**加粗** 和 `code`")).toBe("标题 加粗 和 code");
  expect(cleanErrorText(null)).toBe("");
  expect(cleanErrorText("")).toBe("");
});

// ---------------------------------------------------------------- derive：步骤、审批与归属

test("纯模型：derive 按时间排序 trace 事件，拒绝审批记 skipped 与真跑失败 failed 分开", () => {
  const r = rec({
    taskId: "task_a",
    status: "succeeded",
    ...spanEvents([
      { name: "tool.output", time: 400, body: { tool_use_id: "t3", ok: false } },
      { name: "approval.decided", time: 300, body: { tool_use_id: "t2", approved: false } },
      { name: "approval.requested", time: 200, body: { tool_use_ids: ["t2"] } },
      {
        name: "tool.input",
        time: 100,
        body: { tool_use_id: "t2", tool: "screen_click", input: { id: "e1" } },
      },
      {
        name: "tool.input",
        time: 50,
        body: { tool_use_id: "t3", tool: "code_agent", input: { engine: "kimi", task: "跑", cwd: "/p" } },
      },
    ]),
  });
  const d = derive(r);
  expect(d.steps.map((s) => s.id)).toEqual(["t3", "t2"]);
  expect(d.steps[1].state).toBe("skipped"); // 被拒绝的审批：已跳过
  expect(d.steps[0].state).toBe("failed"); // 工具输出 ok:false：真失败
  expect(d.steps[0].at).toBe(50);
});

test("纯模型：derive 专员归属——单人干活归该专员，多人协作归中枢 assistant", () => {
  const single = derive(rec({ taskId: "t", ...spanEvents([{ name: "tool.input", body: { tool_use_id: "a", tool: "researcher", input: {} } }]) }));
  expect(single.botId).toBe("research");

  const custom = derive(rec({ taskId: "t", ...spanEvents([{ name: "tool.input", body: { tool_use_id: "a", tool: "delegate", input: { botId: "bot_custom" } } }]) }));
  expect(custom.botId).toBe("bot_custom");

  const multi = derive(
    rec({
      taskId: "t",
      ...spanEvents([
        { name: "tool.input", time: 1, body: { tool_use_id: "a", tool: "screen_click", input: {} } },
        { name: "tool.input", time: 2, body: { tool_use_id: "b", tool: "code_agent", input: {} } },
      ]),
    }),
  );
  expect(multi.botId).toBe("assistant"); // ops + coder 两位

  // 挂起记录 trace 里没有 tool.input，靠 spec.messages 的 tool_use 补判归属与 pending
  const suspended = rec({
    taskId: "task_s",
    status: "suspended",
    spec: { messages: [{ role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "code_agent", input: { engine: "kimi", task: "改", cwd: "/proj/superbot" } }] }] },
    pendingApprovals: ["tu1"],
  });
  const sd = derive(suspended);
  expect(sd.botId).toBe("coder");
  expect(sd.pending).toHaveLength(1);
  expect(sd.pending[0].cwd).toBe("/proj/superbot");
  expect(sd.pending[0].command).toBeUndefined(); // kimi 不伪造命令，但保留 cwd 供顺手放权
  expect(sd.steps).toHaveLength(1);
  expect(sd.steps[0].state).toBe("blocked");

  // 完全未知的 pending id：回退工具名「操作」，步骤时间取 createdAt
  const unknownPending = derive(rec({ taskId: "u", status: "suspended", pendingApprovals: ["ghost"] }));
  expect(unknownPending.pending[0].tool).toBe("操作");
  expect(unknownPending.steps[0].at).toBe(1700000000000);
});

// ---------------------------------------------------------------- 多 Agent 会话

test("纯模型：sessionStateOf 优先级 blocked > running > failed > done > pending", () => {
  const st = (s: StepState): { state: StepState } => ({ state: s });
  expect(sessionStateOf([st("done"), st("blocked"), st("failed")])).toBe("blocked");
  expect(sessionStateOf([st("failed"), st("running")])).toBe("running");
  expect(sessionStateOf([st("done"), st("failed")])).toBe("failed");
  expect(sessionStateOf([st("done"), st("skipped")])).toBe("done");
  expect(sessionStateOf([st("pending")])).toBe("pending");
  expect(sessionStateOf([])).toBe("pending");
});

test("纯模型：buildSessions 按时间排序并把本机操作/编程归并、委派独立、其余归主工具会话", () => {
  const r = rec({
    taskId: "task_mix",
    status: "succeeded",
    ...spanEvents([
      { name: "tool.input", time: 30, body: { tool_use_id: "s3", tool: "researcher", input: { question: "调研竞品" } } },
      { name: "tool.output", time: 35, body: { tool_use_id: "s3", content: "调研结论", ok: true } },
      { name: "tool.input", time: 10, body: { tool_use_id: "s1", tool: "screen_click", input: { id: "e1" } } },
      { name: "tool.input", time: 20, body: { tool_use_id: "s2", tool: "code_agent", input: { engine: "codex", task: "修登录", cwd: "/repo" } } },
      { name: "tool.output", time: 22, body: { tool_use_id: "s2", content: "改好了", ok: true } },
      { name: "tool.input", time: 40, body: { tool_use_id: "s4", tool: "screen_set_text", input: { id: "e2", value: "hi" } } },
      { name: "tool.input", time: 50, body: { tool_use_id: "s5", tool: "http_get", input: {} } },
    ]),
  });
  const sessions = buildSessions(r, derive(r).steps);
  const kinds = sessions.map((s) => s.kind);
  expect(kinds).toEqual(["ops", "coder", "delegate", "tool"]);

  const opsFirst = sessions[0];
  expect(opsFirst.botId).toBe("ops");
  expect(opsFirst.entries.map((e) => e.id)).toEqual(["s1", "s4"]); // 两次本机操作并入同一个 ops 会话且按时间排

  const coder = sessions[1];
  expect(coder.id).toBe("session:coder");
  expect(coder.ask).toBe("修登录");
  expect(coder.state).toBe("done");
  expect(coder.entries[0].command).toBe('codex exec --sandbox workspace-write --full-auto --cd "/repo" "修登录"');
  expect(coder.entries[0].output).toBe("改好了");

  const del = sessions[2];
  expect(del.botId).toBe("research");
  expect(del.ask).toBe("调研竞品");
  expect(del.report).toBe("调研结论");
  expect(del.state).toBe("done");
  expect(del.entries).toEqual([]);
});

test("纯模型：buildSessions 审批状态优先级 pending > trace 决定 > rec.approvals，输出互补", () => {
  const r = rec({
    taskId: "task_ap",
    status: "suspended",
    spec: {
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "screen_click", input: { id: "e1" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c2", content: [{ type: "text", text: "spec 回报" }, { type: "tool_use", id: "x" }] }] },
      ],
    },
    pendingApprovals: ["c1"],
    approvals: { c1: { approved: true, decidedBy: "旧记录" }, c2: { approved: false, decidedBy: "migor" } },
    ...spanEvents([
      { name: "tool.input", time: 1, body: { tool_use_id: "c2", tool: "screen_click", input: { id: "e2" } } },
      { name: "approval.decided", time: 2, body: { tool_use_id: "c2", approved: true, decidedBy: "trace人", waitedMs: 1500 } },
      { name: "tool.output", time: 3, body: { tool_use_id: "c2", ok: false, content: "trace 报错" } },
    ]),
  });
  const sessions = buildSessions(r, derive(r).steps);
  expect(sessions).toHaveLength(1);
  const ops = sessions[0];
  expect(ops.state).toBe("blocked");
  const e1 = ops.entries.find((e) => e.id === "c1")!;
  const e2 = ops.entries.find((e) => e.id === "c2")!;
  expect(e1.approval).toEqual({ state: "pending", by: null });
  // spec tool_result 优先于 trace output（r.resultText ?? r.output），failed 判定仍看 ok:false
  expect(e2.output).toBe("spec 回报");
  expect(e2.state).toBe("failed");
  expect(e2.approval).toEqual({ state: "approved", by: "trace人", waitedMs: 1500 });
});

test("纯模型：textOfBlocks 拼接文本块、忽略非文本块", () => {
  expect(textOfBlocks("直接文本")).toBe("直接文本");
  expect(textOfBlocks([{ type: "text", text: "一" }, { type: "tool_use", id: "1" }, { type: "text", text: "二" }])).toBe("一\n二");
  expect(textOfBlocks([{ type: "image" }])).toBeNull();
  expect(textOfBlocks([])).toBeNull();
  expect(textOfBlocks(123)).toBeNull();
});

// ---------------------------------------------------------------- toTask / liveSteps / summary / 格式化

test("纯模型：toTask 无 trace 步骤时才回退 liveSteps，token 汇总与终态 resultText 约束正确", () => {
  const r = rec({
    taskId: "task_1cc43654-b0bd",
    status: "failed",
    customTitle: "  自定义标题  ",
    archived: true,
    pinned: true,
    spec: { messages: [{ role: "user", content: "原标题" }] },
    result: { finalText: "失败任务不该展示成成果", error: "HTTP 429" },
    usageTotal: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheCreationTokens: 30, costEstimate: 0.25 } as never,
    liveSteps: [
      { id: "l1", tool: "read_file", title: "读文件", detail: "x".repeat(150), status: "done", startedAt: 10 },
      { id: "l2", tool: "write_file", title: "", detail: "  ", status: "weird", startedAt: 20 },
    ],
  });
  const t = toTask(r);
  expect(t.steps.map((s) => s.id)).toEqual(["live:l1", "live:l2"]);
  expect(t.steps[0].state).toBe("done");
  expect(t.steps[0].note).toHaveLength(120);
  expect(t.steps[1].label).toBe("write_file"); // 空 title 回退 tool 名
  expect(t.steps[1].state).toBe("pending"); // 未知状态归 pending
  expect(t.steps[1].note).toBeNull(); // 空白 detail 不展示
  expect(t.tokens).toBe(200);
  expect(t.cost).toBe(0.25);
  expect(t.title).toBe("自定义标题");
  expect(t.state).toBe("failed");
  expect(t.resultText).toBeNull();
  expect(t.archived).toBe(true);
  expect(t.pinned).toBe(true);

  // trace 已有步骤时，不用 liveSteps 覆盖
  const withTrace = toTask({
    ...r,
    status: "succeeded",
    result: { finalText: "完成", ...spanEvents([{ name: "tool.input", body: { tool_use_id: "real1", tool: "writer", input: {} } }]).result },
  });
  expect(withTrace.steps.map((s) => s.id)).toEqual(["real1"]);
  expect(withTrace.resultText).toBe("完成");

  // 非挂起状态不暴露 pending 审批按钮
  const notSuspended = toTask(rec({ taskId: "t", status: "running", pendingApprovals: ["p1"] }));
  expect(notSuspended.pending).toEqual([]);

  const cancelled = toTask(rec({ taskId: "c", status: "cancelled" }));
  expect(cancelled.cancelled).toBe(true);
  expect(cancelled.state).toBe("failed");
});

test("纯模型：progressOf / summaryOf 各状态摘要准确且不超长", () => {
  const base = toTask(rec({ taskId: "t", status: "succeeded", result: { finalText: "## 搞定了\n**很好**" } }));
  expect(base.steps).toHaveLength(0);
  expect(progressOf(base)).toBe(100);
  expect(summaryOf(base)).toBe("搞定了 很好");

  const running = toTask(rec({ taskId: "t", status: "running", ...spanEvents([{ name: "tool.input", body: { tool_use_id: "a", tool: "code_agent", input: { engine: "claude", task: "x", cwd: "/p" } } }]) }));
  expect(progressOf(running)).toBe(0);
  expect(summaryOf(running)).toBe(`${running.steps[0].label} · ${(running.steps[0].note ?? "").slice(0, 32)}`);

  const runningNoSteps = toTask(rec({ taskId: "t", status: "running" }));
  expect(summaryOf(runningNoSteps)).toBe("正在思考与分派…");

  const queued = toTask(rec({ taskId: "t", status: "queued" }));
  expect(summaryOf(queued)).toBe("排队中");

  const appr = toTask(rec({ taskId: "t", status: "suspended", pendingApprovals: ["p"] }));
  expect(summaryOf(appr)).toBe(appr.pending[0].action);

  const failed = toTask(rec({ taskId: "t", status: "failed", error: "HTTP 401" }));
  expect(summaryOf(failed)).toContain("密钥无效");
});

test("纯模型：taskCode / formatTokens / formatClock / formatDuration 边界", () => {
  expect(taskCode("task_1cc43654-b0bd-xyz")).toBe("SB-1CC4");
  expect(taskCode("TASK_ab12cd")).toBe("SB-AB12");
  expect(taskCode("___")).toBe("SB-0000");

  expect(formatTokens(0)).toBe("0");
  expect(formatTokens(12480)).toBe("12,480");
  expect(formatTokens(1234567)).toBe("1,234,567");

  expect(formatClock(new Date(2026, 11, 23, 9, 5).getTime())).toBe("09:05");
  expect(formatClock(new Date(2026, 11, 23, 23, 59).getTime())).toBe("23:59");

  expect(formatDuration(0)).toBe("0s");
  expect(formatDuration(-500)).toBe("0s");
  expect(formatDuration(59_400)).toBe("59s");
  expect(formatDuration(65_000)).toBe("1m 05s");
  expect(formatDuration(3_600_000)).toBe("1h 00m");
  expect(formatDuration(3_661_000)).toBe("1h 01m");
  expect(formatDuration(90_000_000)).toBe("1d 1h");

  expect(squash("  a\n\n- b\n• c  ")).toBe("a · b · c");
});

test("纯模型：任务视图映射验收判据、自检结果与输出门控等级", () => {
  const t = toTask(rec({
    taskId: "t_gate",
    status: "succeeded",
    acceptanceCriteria: ["覆盖方案对比", "给出建议"],
    deliveryLevel: "L0",
    result: {
      finalText: "建议先小范围验证。",
      verification: { status: "passed", mode: "model+rules", issues: [], revised: true, checkedAt: 123 },
    },
  }));
  expect(t.acceptanceCriteria).toEqual(["覆盖方案对比", "给出建议"]);
  expect(t.deliveryLevel).toBe("L0");
  expect(t.verification?.status).toBe("passed");
  expect(t.verification?.revised).toBe(true);
});

test("纯模型：toTask 透出静默标记与细分来源供「此刻」汇总展示", () => {
  const t = toTask(rec({
    taskId: "t_quiet",
    status: "succeeded",
    quiet: true,
    taskSource: "automation",
  } as Parameters<typeof rec>[0]));
  expect(t.quiet).toBe(true);
  expect(t.taskSource).toBe("automation");
});
