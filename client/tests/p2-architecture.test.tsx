import { expect, test } from "nsh/test";
import { extractMentionDoc, pruneMentionBotIds } from "../features/dispatch/composer/mention-model";
import { parseAgentCards } from "../features/board/content/agent-card-model";
import { buildDelegationTopology } from "../features/board/topology/topology-model";
import type { AgentSession } from "../features/core/protocol/task-model";
import { desktop, fakeSuperdesk, doneRecord, multiRecord, type FakeRecord } from "./harness";

test("纯模型：extractMentionDoc 提取真实 botIds 并把提及写成 @名字", () => {
  const doc = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "麻烦 " },
          { type: "mention", attrs: { id: "coder", label: "鲁班" } },
          { type: "text", text: " 看下代码，再请 " },
          { type: "mention", attrs: { id: "writer", label: "主笔" } },
          { type: "text", text: " 写总结（再提一次 " },
          { type: "mention", attrs: { id: "coder", label: "鲁班" } },
          { type: "text", text: "）" },
        ],
      },
      { type: "paragraph", content: [{ type: "text", text: "第二行\uFFFC收尾" }] },
    ],
  };
  const out = extractMentionDoc(doc);
  expect(out.botIds).toEqual(["coder", "writer"]);
  expect(out.text).toBe("麻烦 @鲁班 看下代码，再请 @主笔 写总结（再提一次 @鲁班）\n第二行收尾");
});

test("纯模型：pruneMentionBotIds 只保留草稿里仍在的 @ 提及且不匹配半截前缀", () => {
  const picks = [
    { botId: "coder", name: "鲁班" },
    { botId: "writer", name: "主笔" },
  ];
  expect(pruneMentionBotIds("请 @鲁班 看看", picks)).toEqual(["coder"]);
  expect(pruneMentionBotIds("请 @鲁班大师 看看", picks)).toEqual([]);
  expect(pruneMentionBotIds("@主笔 先写，@鲁班 后看", picks)).toEqual(["coder", "writer"]);
  expect(pruneMentionBotIds("", picks)).toEqual([]);
});

test("白名单协议：parseAgentCards 严格拒绝非白名单类型、越界字段、重复选项与非法 JSON", () => {
  const good = {
    type: "decision",
    title: "选一个发布节奏",
    summary: "两个方案都可以",
    options: [
      { id: "a", label: "先灰度 10%", detail: "稳一点", prompt: "按 10% 灰度方案继续写发布单", botId: "coder" },
      { id: "b", label: "直接全量", prompt: "按全量方案继续写发布单" },
    ],
  };
  const md = `前言\n\n\`\`\`agent-card\n${JSON.stringify(good)}\n\`\`\`\n\n结尾`;
  const cards = parseAgentCards(md);
  expect(cards.length).toBe(1);
  expect(cards[0]!.options[0]!.botId).toBe("coder");

  expect(parseAgentCards(`\`\`\`agent-card\n${JSON.stringify({ ...good, type: "exec", command: "rm -rf /" })}\n\`\`\``)).toEqual([]);
  expect(parseAgentCards(`\`\`\`agent-card\n${JSON.stringify({ ...good, options: [good.options[0]] })}\n\`\`\``)).toEqual([]);
  expect(parseAgentCards(`\`\`\`agent-card\n${JSON.stringify({ ...good, options: [good.options[0], good.options[0]] })}\n\`\`\``)).toEqual([]);
  expect(parseAgentCards("```agent-card\n{ broken json\n```")).toEqual([]);
  // 最多渲染 2 张，防刷屏
  const three = md + `\n\`\`\`agent-card\n${JSON.stringify(good)}\n\`\`\`\n\`\`\`agent-card\n${JSON.stringify(good)}\n\`\`\``;
  expect(parseAgentCards(three).length).toBe(2);
});

test("拓扑布局：无会话不显示；有会话时节点不重叠且连线端点合法", () => {
  expect(buildDelegationTopology({ botId: "assistant", sessions: [] }, [], 700).show).toBe(false);
  const oneOps: AgentSession[] = [{ id: "o1", botId: "ops", kind: "ops", state: "done", at: 1, ask: null, report: null, entries: [] }];
  expect(buildDelegationTopology({ botId: "assistant", sessions: oneOps }, [], 700).show).toBe(false);

  const sessions: AgentSession[] = Array.from({ length: 5 }, (_, i) => ({
    id: `s${i}`,
    botId: i % 2 === 0 ? "research" : "writer",
    kind: "delegate",
    state: i === 0 ? "running" : "done",
    at: i,
    ask: `子任务 ${i}`,
    report: null,
    entries: [],
  }));
  for (const w of [700, 420]) {
    const g = buildDelegationTopology({ botId: "assistant", sessions }, [{ id: "research", name: "知微" } as any], w);
    expect(g.show).toBe(true);
    expect(g.nodes.length).toBe(6);
    expect(g.edges.length).toBe(5);
    for (let i = 0; i < g.nodes.length; i++) {
      const a = g.nodes[i]!;
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.x + a.w).toBeLessThanOrEqual(g.width);
      for (let j = i + 1; j < g.nodes.length; j++) {
        const b = g.nodes[j]!;
        const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
        expect(overlap).toBe(false);
      }
    }
    for (const e of g.edges) {
      expect(g.nodes.some((n) => n.id === e.fromId)).toBe(true);
      expect(g.nodes.some((n) => n.id === e.toId)).toBe(true);
      // 分支曲线 x 单调限制在根卡右缘与子卡左缘之间的走廊内，不穿卡也不出界
      expect(e.x2).toBeGreaterThan(e.x1);
      const rootRight = g.nodes[0]!.x + g.nodes[0]!.w;
      const minCardX = Math.min(...g.nodes.slice(1).map((n) => n.x));
      expect(e.x1).toBeGreaterThanOrEqual(rootRight);
      expect(e.x2).toBeLessThanOrEqual(minCardX);
    }
    // 星型总线：所有子卡同一列，汇流排位于根卡与子卡之间的走廊内
    const root = g.nodes[0]!;
    const agents = g.nodes.slice(1);
    expect(g.trunk).not.toBeNull();
    expect(g.trunk!.spineX).toBeGreaterThanOrEqual(root.x + root.w);
    expect(g.trunk!.spineX).toBeLessThanOrEqual(agents[0]!.x);
    for (const n of agents) expect(n.x).toBe(agents[0]!.x);
  }

  // 委派聚在前、内置工具组垫底且不与「中枢」重名；根节点状态跟随任务真实状态而非写死已完成
  const mixed: AgentSession[] = [
    sessions[0]!,
    { id: "tools", botId: "assistant", kind: "tool", state: "done", at: 2, ask: null, report: null, entries: [{ id: "t1", label: "读取文件", state: "done", at: 2, note: null, ask: null, output: null }] },
    sessions[1]!,
  ];
  const mg = buildDelegationTopology({ botId: "assistant", state: "running", sessions: mixed }, [], 680);
  expect(mg.nodes[1]!.kind === "agent" && mg.nodes[2]!.kind === "agent" && mg.nodes[3]!.id === "tools").toBe(true);
  expect(mg.nodes[3]!.name).toBe("内置工具");
  expect(mg.nodes[0]!.state).toBe("running");
  const capped = buildDelegationTopology({ botId: "assistant", sessions }, [], 680, 3);
  expect(capped.nodes.length).toBe(4);
  expect(capped.overflow).toBe(2);
});

test("协作备注 RichEditor：输入 @ 弹出候选、点选生成专员胶囊、提交备注回写 @名字 且清空编辑器、Backspace 原子删除", async () => {
  const rec = { ...doneRecord(), taskId: "task_note_re", status: "succeeded" } as FakeRecord;
  const { routes } = fakeSuperdesk({ records: [rec], collab: { me: { id: "mb_me", name: "我", role: "viewer" } } });
  const app = await desktop(routes);
  await app.waitFor("id:task-note-input");

  await app.type("id:task-note-input", "请 @");
  await app.waitFor("id:mention-editor-menu");
  await app.press("id:mention-editor-item-coder");
  await app.wait(120);
  expect(app.shows("id:mention-editor-menu")).toBe(false);
  expect(app.texts().some((t) => t.includes("@鲁班"))).toBe(true);
  expect(app.enabled("id:task-note-submit")).toBe(true);

  await app.press("id:task-note-submit");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/tasks/task_note_re/notes")));
  const noteReq = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/tasks/task_note_re/notes"));
  expect(String(noteReq?.body ?? "")).toContain("@鲁班");
  await app.wait(200);
  // 提交后外部清空受控同步进 RichEditor
  expect(app.enabled("id:task-note-submit")).toBe(false);

  // 再插入一次提及，测 Backspace 原子删除（先退格删空格再退格整块删原子节点）
  await app.type("id:task-note-input", "@");
  await app.waitFor("id:mention-editor-menu");
  await app.press("id:mention-editor-item-writer");
  await app.wait(120);
  expect(app.texts().some((t) => t.includes("@主笔"))).toBe(true);
  await app.keyboard.press("backspace");
  await app.keyboard.press("backspace");
  await app.wait(150);
  expect(app.texts().some((t) => t.includes("@主笔"))).toBe(false);
});

test("主派活框 @ 候选点选后把结构化 botIds 传给 /route 与 /dispatch", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:dispatch");

  await app.type("id:dispatch", "@");
  await app.waitFor("id:composer-mention-coder");
  await app.press("id:composer-mention-coder");
  await app.wait(80);
  await app.type("id:dispatch", "把这块代码改好并补一句说明");
  // previewRouteSoon 防抖 180ms；CI 并发负载下固定 sleep 不可靠，轮询到带 botIds 的 /route 到达
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url.endsWith("/route") && String(r.body ?? "").includes('"botIds":["coder"]'))
  );

  const routeReqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/route"));
  expect(routeReqs.some((r) => String(r.body ?? "").includes('"botIds":["coder"]'))).toBe(true);

  await app.submit("id:dispatch");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  const disp = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).at(-1);
  expect(String(disp?.body ?? "")).toContain('"botIds":["coder"]');
  expect(String(disp?.body ?? "")).toContain('"botId":"coder"');
});

test("结果中的受控方案拍板卡：合法块渲染可交互卡片，点选项后带上下文走 continueTask 续派；非法块不渲染", async () => {
  const good = {
    type: "decision",
    title: "接下来怎么处理？",
    summary: "选一个方案继续",
    options: [
      { id: "p1", label: "方案甲先落地", detail: "风险小", prompt: "按方案甲继续执行落地" },
      { id: "p2", label: "方案乙再验证", prompt: "按方案乙先跑一轮验证" },
    ],
  };
  const evil = { ...good, title: "危险动作" };
  const rec = {
    ...doneRecord(),
    taskId: "task_agentcard",
    result: {
      finalText: `分析完毕，请拍板。\n\n\`\`\`agent-card\n${JSON.stringify(good)}\n\`\`\`\n\n\`\`\`agent-card\n${JSON.stringify({ ...evil, type: "shell" })}\n\`\`\``,
      trace: { spans: [] },
    },
  } as unknown as FakeRecord;
  const { routes } = fakeSuperdesk({ records: [rec] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_agentcard");
  await app.press("id:task-task_agentcard");
  await app.waitFor("id:agent-decision-card-0");
  // 第二张非法 shell 卡被拒，只渲染 1 张合法卡
  expect(app.shows("id:agent-decision-card-1")).toBe(false);
  expect(app.shows("id:agent-card-0-opt-p1")).toBe(true);

  await app.press("id:agent-card-0-opt-p1");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch") && String(r.body ?? "").includes("按方案甲继续执行落地")),
  );
  const req = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).at(-1);
  expect(String(req?.body ?? "")).toContain("task_agentcard");
});

test("多专员委派拓扑在详情页实渲染并画出专员节点", async () => {
  const { routes } = fakeSuperdesk({ records: [multiRecord() as FakeRecord] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_multi");
  await app.press("id:task-task_multi");
  await app.waitFor("id:delegation-topology");
  expect(app.shows("id:topology-node-root")).toBe(true);
  expect(app.texts().some((t) => t === "知微")).toBe(true);
});

test("协作拓扑：派发给 10+ 个会话时默认折叠超出的会话，展开后全部渲染且内置工具排末尾", async () => {
  const events: Record<string, unknown>[] = [];
  const pushCall = (i: number, tool: string, input: Record<string, unknown>, out: string) => {
    events.push({ time: i * 10, name: "tool.input", body: { tool, tool_use_id: `tu_${i}`, input: JSON.stringify(input) } });
    events.push({ time: i * 10 + 5, name: "tool.output", body: { tool, tool_use_id: `tu_${i}`, ok: true, content: out } });
  };
  for (let i = 0; i < 11; i++) {
    if (i === 2) pushCall(100, "web_search", { query: "ns h" }, "ok");
    pushCall(i, "delegate", { botId: i % 2 === 0 ? "research" : "writer", task: `第 ${i} 个子任务` }, "done");
  }
  const rec = {
    ...doneRecord(),
    taskId: "task_topo_many",
    status: "succeeded",
    spec: { messages: [{ role: "user", content: "并行派发 11 个调研与写作子任务" }] },
    result: { finalText: "全部完成", trace: { spans: [{ kind: "llm.turn", name: "deepseek", events }] } },
  } as unknown as FakeRecord;
  const { routes } = fakeSuperdesk({ records: [rec] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_topo_many");
  await app.press("id:task-task_topo_many");
  await app.waitFor("id:delegation-topology");
  // 共 12 段会话，默认只展示 8 段且委派排在前面（内置工具被排到第 9 段故折叠）
  await app.waitFor("text:8 / 12 个会话");
  expect(app.shows("id:delegation-topology-expand")).toBe(true);
  expect(app.shows("id:topology-node-session:router-tools")).toBe(false);
  await app.press("id:delegation-topology-expand");
  await app.waitFor("id:topology-node-session:router-tools");
  expect(app.texts()).toContain("内置工具");
  expect(app.texts()).toContain("收起");
  await app.press("id:delegation-topology-expand");
  await app.waitFor("id:topology-node-session:router-tools", { state: "gone" });
});
