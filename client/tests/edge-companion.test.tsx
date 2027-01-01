import { expect, test } from "nsh/test";
import { open } from "nsh/test";
import { BASE, fakeSuperdesk, waitingRecord, doneRecord, type FakeRecord } from "./harness";
import {
  CARD_GAP,
  CAPSULE_W,
  CAPSULE_H,
  EDGE_MARGIN,
  capsuleRectFor,
  workbenchRectFor,
  dockLayoutFor,
  edgeDockFrameFor,
  estimateCardHeight,
  pickEdgeRunningTasks,
  pickEdgeApprovalTasks,
  approvalSummary,
  runningStepText,
  type Rect,
} from "../features/edge/edge-state";
import { activeMentionRange, filterMentionCandidates, mentionBotInText } from "../features/dispatch/composer/mention-model";
import type { Task } from "../features/core/protocol/task-model";

function runningRecord(id = "task_run_edge", title = "整理本周工作区改动"): FakeRecord {
  return {
    taskId: id,
    status: "running",
    createdAt: Date.now() - 20_000,
    startedAt: Date.now() - 20_000,
    spec: { messages: [{ role: "user", content: title }] },
    result: {
      trace: {
        spans: [
          {
            kind: "run",
            name: "superdesk-router",
            events: [{ time: 1, name: "tool.input", body: { tool: "bash", tool_use_id: "tu_run", input: '{"command":"git status"}' } }],
          },
        ],
      },
    },
  } as unknown as FakeRecord;
}

function fakeTask(partial: Partial<Task> & { id: string; state: Task["state"] }): Task {
  return {
    title: partial.title ?? "示例任务",
    botId: "research",
    steps: [],
    sessions: [],
    tokens: 0,
    cost: 0,
    createdAt: 1000,
    startedAt: 1000,
    finishedAt: null,
    pending: [],
    error: null,
    resultText: null,
    ...partial,
  } as Task;
}

test("右缘布局：胶囊向左展开但右缘锚点不动；工作台贴在胶囊左侧且不越出可视区", () => {
  const vb: Rect = { x: 0, y: 24, width: 1512, height: 930 };
  const collapsed = capsuleRectFor(vb, false);
  const expanded = capsuleRectFor(vb, true);
  const rightAnchor = vb.x + vb.width - EDGE_MARGIN;
  expect(collapsed.x + collapsed.width).toBe(rightAnchor);
  expect(expanded.x + expanded.width).toBe(rightAnchor);
  expect(collapsed.width).toBeLessThan(expanded.width);

  const wb = workbenchRectFor(vb, collapsed);
  expect(wb.x + wb.width).toBeLessThanOrEqual(collapsed.x - CARD_GAP + 0.5);
  expect(wb.y).toBeGreaterThanOrEqual(vb.y);
  expect(wb.y + wb.height).toBeLessThanOrEqual(vb.y + vb.height);

  // 小屏幕 / 副屏偏移（副屏 origin 非 0）也不越界
  const small: Rect = { x: -1440, y: -300, width: 1280, height: 720 };
  const capSmall = capsuleRectFor(small, false);
  const wbSmall = workbenchRectFor(small, capSmall);
  expect(wbSmall.x).toBeGreaterThanOrEqual(small.x);
  expect(wbSmall.x + wbSmall.width).toBeLessThanOrEqual(small.x + small.width);
  expect(wbSmall.y + wbSmall.height).toBeLessThanOrEqual(small.y + small.height);
});

test("右缘任务筛选与审批摘要：忽略已归档/已完成，提取命令原文", () => {
  const list = [
    fakeTask({ id: "a", state: "running" }),
    fakeTask({ id: "b", state: "queued" }),
    fakeTask({ id: "c", state: "needs_approval", pending: [{ id: "t1", tool: "bash", action: "bash", detail: "", command: "npm run build   && npm test" } as any] }),
    fakeTask({ id: "d", state: "done" }),
    fakeTask({ id: "e", state: "running", archived: true }),
  ];
  expect(pickEdgeRunningTasks(list).map((t) => t.id).sort()).toEqual(["a", "b"]);
  expect(pickEdgeApprovalTasks(list).map((t) => t.id)).toEqual(["c"]);
  const info = approvalSummary(list[2]);
  expect(info.title).toBe("npm run build && npm test");
  expect(info.sub).toContain("bash");
});

test("右缘工作台：胶囊在跑/待批读数正确，悬停滑出快捷派活，点 Logo 计数", async () => {
  const { routes } = fakeSuperdesk({ records: [waitingRecord("task_wait_a"), runningRecord()] });
  const app = await open("./edge-harness-app.tsx", { platform: "macos", width: 1280, height: 800, network: routes as any, clipboard: "" });
  try {
    await app.waitFor("id:edge-workbench");
    await app.waitFor("id:edge-approval-badge");
    expect(app.texts()).toContain("1");
    // 工作台开着时悬停胶囊不弹气泡（避免遮挡卡片）；点 Logo 计数
    expect(Math.round(app.layout("id:edge-capsule-body")?.width ?? 0)).toBe(46);
    await app.hover("id:edge-capsule-root");
    await app.wait(80);
    expect(app.shows("id:edge-hover-tip")).toBe(false);
    const mainBefore = app.texts().filter((t) => t === "1").length;
    await app.press("id:edge-logo-btn");
    expect(app.texts().filter((t) => t === "1").length).toBeGreaterThan(mainBefore);

    // 收起工作台后再悬停胶囊：浮出小提示气泡，且胶囊本体恒为 46px
    await app.press("id:edge-close-btn");
    await app.waitFor("id:harness-closed-placeholder");
    await app.hover("id:edge-capsule-root");
    await app.waitFor("id:edge-hover-tip");
    expect(Math.round(app.layout("id:edge-capsule-body")?.width ?? 0)).toBe(46);
    expect(app.shows("id:edge-expand-dispatch-btn")).toBe(false);
  } finally {
    // App 由测试框架自动回收
  }
});

test("右缘工作台：剪贴板默认不附带且不会自动读，点附件按钮后才带附件派活", async () => {
  const { routes } = fakeSuperdesk({ records: [runningRecord()] });
  const app = await open("./edge-harness-app.tsx", {
    platform: "macos", width: 1280, height: 800, network: routes as any, clipboard: "剪贴板里的私密草稿内容",
  });
  await app.waitFor("id:edge-workbench");
  expect(app.shows("id:edge-clipboard-chip")).toBe(false);
  await app.type("id:edge-input", "只派这一句");
  await app.submit("id:edge-input");
  await app.waitFor("id:edge-notice");
  const first = app.requests().find((r) => r.method === "POST" && r.url === `${BASE}/dispatch`);
  const body = JSON.parse(String(first?.body ?? "{}"));
  expect(body.task).toBe("只派这一句");
  expect(body.attachments).toBeUndefined();
});

test("右缘工作台：手动附加剪贴板后带专员与附件派活，主窗口不跳任务", async () => {
  const { routes } = fakeSuperdesk({ records: [runningRecord()] });
  const app = await open("./edge-harness-app.tsx", {
    platform: "macos",
    width: 1280,
    height: 800,
    network: routes as any,
    clipboard: "Error: EADDRINUSE port 8788 already in use",
  });
  await app.waitFor("id:edge-workbench");
  // 专员收进「自动路由 ▾」下拉：点开能看到包含信雅在内的全部专员
  await app.press("id:edge-target-picker");
  await app.waitFor("id:edge-target-translator");
  await app.press("id:edge-target-coder");
  expect(app.shows("id:edge-clipboard-chip")).toBe(false);
  await app.press("id:edge-clipboard-pick");
  await app.waitFor("id:edge-clipboard-chip");
  await app.press("id:edge-clipboard-remove");
  await app.waitFor("id:edge-clipboard-chip", { state: "gone" });
  await app.press("id:edge-clipboard-pick");
  await app.waitFor("id:edge-clipboard-chip");

  await app.type("id:edge-input", "定位一下端口被占用是谁干的");
  await app.submit("id:edge-input");

  await app.waitFor("id:edge-notice");
  await app.waitUntil(() => {
    return app.requests().some((r) => r.method === "POST" && r.url === `${BASE}/dispatch`);
  });
  const dispatchReq = app.requests().find((r) => r.method === "POST" && r.url === `${BASE}/dispatch`);
  const body = JSON.parse(String(dispatchReq?.body ?? "{}"));
  expect(body.task).toBe("定位一下端口被占用是谁干的");
  expect(body.botId).toBe("coder");
  expect(body.source).toBe("edge-companion");
  expect(Array.isArray(body.attachments)).toBe(true);
  expect(body.attachments[0].text).toContain("EADDRINUSE");
  // 草稿清空，且没有触发 onOpenTaskInMain（主窗口未被拉过去）
  await app.waitUntil(() => app.value("id:edge-input") === "");
  expect(app.texts()).toContain("none");
});

test("右缘工作台：卡片内直接批准与拒绝，不打开主窗口详情，批准后卡片从待批消失", async () => {
  const { routes } = fakeSuperdesk({
    records: [
      waitingRecord("task_wait_1", "任务一：发邮件"),
      waitingRecord("task_wait_2", "任务二：点按钮"),
    ],
  });
  const app = await open("./edge-harness-app.tsx", { platform: "macos", width: 1280, height: 800, network: routes as any, clipboard: "" });
  await app.waitFor("id:edge-approve-task_wait_1");
  await app.waitFor("id:edge-reject-task_wait_2");

  await app.press("id:edge-approve-task_wait_1");
  await app.waitFor("id:edge-approve-task_wait_1", { state: "gone" });
  await app.press("id:edge-reject-task_wait_2");
  await app.waitFor("id:edge-reject-task_wait_2", { state: "gone" });

  const approvals = app.requests().filter((r) => r.method === "POST" && r.url.includes("/tasks/") && r.url.endsWith("/approve"));
  expect(approvals.length).toBeGreaterThanOrEqual(2);
  const bodies = approvals.map((r) => JSON.parse(String(r.body ?? "{}")));
  const approvedBody = bodies.find((b) => b.decisions?.tu_click === true);
  const rejectedBody = bodies.find((b) => b.decisions?.tu_click === false);
  expect(approvedBody).toBeTruthy();
  expect(rejectedBody).toBeTruthy();

  // 批准与拒绝全程不跳转主窗口任务（onOpenTaskInMain 未被调用）
  expect(app.texts()).toContain("none");
  await app.press("id:edge-close-btn");
  await app.waitFor("id:harness-closed-placeholder");
});

test("设置 → 通用：右缘常驻助手开关可关闭并持久化到 Storage", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
    network: routes as any,
    storage: { "superbot.edge.enabled": "1" },
  });
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.waitFor("id:settings-tab-general");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-edge-companion-switch");
  await app.press("id:settings-edge-companion-switch");
  await app.waitUntil(() => app.storage()["superbot.edge.enabled"] === "0");
  expect(app.storage()["superbot.edge.enabled"]).toBe("0");
});

test("单常驻窗口几何：开合不移动窗口，形变原点精确指向胶囊中心且卡片与胶囊不重叠", () => {
  const vb: Rect = { x: 0, y: 24, width: 1920, height: 1056 };
  const d = dockLayoutFor(vb);
  // 窗口右缘对齐屏幕右缘留 EDGE_MARGIN
  expect(Math.round(d.window.x + d.window.width)).toBe(vb.x + vb.width - EDGE_MARGIN);
  // 胶囊中心映射到窗口局部坐标：窗口 y + capCenterY
  const capScreenCenterY = d.window.y + d.capCenterY;
  // transformOrigin 相对卡片局部坐标换算回窗口坐标：cardTop + originInCard[1] 应等于 capCenterY
  expect(Math.round(d.cardTop + d.originInCard[1])).toBe(d.capCenterY);
  expect(capScreenCenterY).toBeGreaterThan(vb.y + 100);
  // 卡片右缘与胶囊展开槽位左缘保持 CARD_GAP 间距
  expect(d.slotX - d.cardWidth).toBe(CARD_GAP);
  // 槽位宽度就是胶囊本身宽度，卡片与胶囊间不留多余走廊
  expect(d.slotWidth).toBe(CAPSULE_W);
  // 小屏副屏不越界
  const small = dockLayoutFor({ x: 1920, y: 30, width: 1280, height: 680 });
  expect(small.window.x).toBeGreaterThanOrEqual(1920);
  expect(small.window.y).toBeGreaterThanOrEqual(30);
  expect(small.window.y + small.window.height).toBeLessThanOrEqual(30 + 680);
});

test("右缘工作台：最近完成卡片可一键「追问一句」，带 contextId 走 followup 续派且不留草稿", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await open("./edge-harness-app.tsx", { platform: "macos", width: 1280, height: 800, network: routes as any, clipboard: "" });
  await app.waitFor("id:edge-workbench");
  await app.waitFor("id:edge-followup-task_done");

  // 空闲高度贴合内容（不再有 700px 大黑洞）
  const h = app.layout("id:edge-workbench")?.height ?? 0;
  expect(h).toBeGreaterThan(260);
  expect(h).toBeLessThan(560);

  await app.press("id:edge-followup-task_done");
  await app.waitFor("id:edge-followup-clear");
  await app.type("id:edge-input", "再精简成三条");
  await app.submit("id:edge-input");

  await app.waitFor("id:edge-notice");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url === `${BASE}/dispatch` && String(r.body).includes("再精简成三条")),
  );
  const req = app.requests().find((r) => r.method === "POST" && r.url === `${BASE}/dispatch` && String(r.body).includes("再精简成三条"));
  const body = JSON.parse(String(req?.body ?? "{}"));
  expect(body.source).toBe("followup");
  expect(typeof body.contextId).toBe("string");
  expect(body.contextId.length).toBeGreaterThan(0);
  await app.waitUntil(() => !app.shows("id:edge-followup-clear"));
  expect(app.value("id:edge-input")).toBe("");
});

test("@ 联想纯函数：邮箱里的 @ 不触发，按名字/职责过滤，长名字优先识别文本里的点名", () => {
  expect(activeMentionRange("@", 1)).toEqual({ start: 0, end: 1, query: "" });
  expect(activeMentionRange("帮我看看 @信", 7)?.query).toBe("信");
  expect(activeMentionRange("mail foo@bar.com", 12)).toBeNull();
  expect(activeMentionRange("@知微 已经打空格", 9)).toBeNull();

  const pool = [
    { id: "research", name: "知微", role: "调研分析" },
    { id: "translator", name: "信雅", role: "翻译" },
    { id: "coder", name: "鲁班", role: "写代码" },
  ];
  expect(filterMentionCandidates(pool, "信").map((b) => b.id)).toEqual(["translator"]);
  expect(filterMentionCandidates(pool, "coder")[0]?.id).toBe("coder");
  expect(filterMentionCandidates(pool, "写代码")[0]?.id).toBe("coder");
  expect(mentionBotInText("@知微 帮忙查一下", pool)?.id).toBe("research");
  expect(mentionBotInText("普通一句话", pool)).toBeNull();
});

test("右缘 @ 点名：输入 @ 弹出专员列表，点选填入草稿，回车提交后 dispatch 带对应 botId", async () => {
  const routes = fakeSuperdesk({ records: [] }).routes;
  const app = await open("./edge-harness-app.tsx", { platform: "macos", width: 1280, height: 800, network: routes as any, clipboard: "" });
  try {
    await app.waitFor("id:edge-input");
    expect(app.shows("id:edge-mention-menu")).toBe(false);
    await app.type("id:edge-input", "@");
    await app.waitFor("id:edge-mention-menu");
    expect(app.shows("id:edge-mention-research")).toBe(true);
    expect(app.shows("id:edge-mention-translator")).toBe(true);

    await app.press("id:edge-mention-research");
    await app.waitUntil(() => (app.value("id:edge-input") ?? "").startsWith("@知微"));
    expect(app.value("id:edge-input") ?? "").toBe("@知微 ");
    expect(app.shows("id:edge-mention-menu")).toBe(false);

    await app.type("id:edge-input", "帮我查一下今天的 AI 新闻");
    await app.submit("id:edge-input");
    await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
    const req = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).pop()!;
    const body = JSON.parse(String(req.body)) as { text?: string; task?: string; botId?: string };
    expect(body.botId).toBe("research");
  } finally {
    // 由测试框架回收
  }
});

test("胶囊水滴交互层挂载且不遮挡按钮：点选胶囊按钮仍正常触发动作", async () => {
  const routes = fakeSuperdesk({ records: [] }).routes;
  const app = await open("./edge-harness-app.tsx", { platform: "macos", width: 1280, height: 800, network: routes as any, clipboard: "" });
  await app.waitFor("id:edge-ripple-ring");
  // 点 Logo 触发水滴回弹同时原有打开主窗口回调照常执行（mainOpenedCount 由 0 变 1）
  await app.press("id:edge-logo-btn");
  await app.waitUntil(() => app.texts().includes("1") || app.value("id:harness-main-count") === "1");
});

test("门面头像状态：空闲切回玩偶小憩态，有活在跑则切回专员玩偶", async () => {
  const idleRoutes = fakeSuperdesk({ records: [] }).routes;
  const app = await open("./edge-harness-app.tsx", { platform: "macos", width: 1280, height: 800, network: idleRoutes as any, clipboard: "" });
  await app.waitFor("id:edge-sleep-avatar");
  expect(app.texts()).not.toContain("小憩中 · 有活随时叫醒我");
  expect(app.shows("id:edge-wb-badge-running")).toBe(false);

  const busyRoutes = fakeSuperdesk({ records: [runningRecord()] }).routes;
  const app2 = await open("./edge-harness-app.tsx", { platform: "macos", width: 1280, height: 800, network: busyRoutes as any, clipboard: "" });
  await app2.waitFor("id:edge-running-task_run_edge");
  await app2.waitFor("id:edge-wb-badge-running");
  expect(app2.shows("id:edge-sleep-avatar")).toBe(false);
});

test("正在跑副标题：长参数 URL 清洗为域名，优先人话步骤名", () => {
  const t = fakeTask({
    id: "t1",
    state: "running",
    steps: [
      { id: "s1", label: "搜集资料", state: "done", at: 1, note: null },
      {
        id: "s2",
        label: "网页检索",
        state: "running",
        at: 2,
        note: "https://cn.bing.com/search?q=%22EcoHuman-1%22+OR+%22Slashy%22",
      },
    ] as Task["steps"],
  });
  expect(runningStepText(t)).toBe("网页检索 · cn.bing.com");
  expect(runningStepText(fakeTask({ id: "t2", state: "queued" }))).toBe("排队等待空闲席位");
});

test("高度估算：空闲态紧凑、有任务时增长且不超过上限", () => {
  const idle = estimateCardHeight({ runningCount: 0, approvalCount: 0, doneCount: 0, hasFollowUp: false }, 680);
  const busy = estimateCardHeight({ runningCount: 3, approvalCount: 2, doneCount: 2, hasFollowUp: true }, 680);
  expect(idle).toBeLessThan(420);
  expect(busy).toBeGreaterThan(idle);
  expect(busy).toBeLessThanOrEqual(680);
});

test("右缘窗口折叠时收缩到胶囊槽位且与展开时胶囊屏幕坐标完全一致", () => {
  const vb = { x: 0, y: 30, width: 1920, height: 1050 };
  const expanded = edgeDockFrameFor(vb, true);
  const folded = edgeDockFrameFor(vb, false);

  // 展开时胶囊右边缘贴窗口右边缘；折叠窗口宽只有 128，不再覆盖主窗口右上角大片区域
  expect(expanded.window.width).toBeGreaterThan(400);
  expect(folded.window.width).toBeLessThanOrEqual(128);
  expect(folded.window.x).toBeGreaterThan(expanded.window.x + 300);

  // 折叠/展开两种原生 frame 下，胶囊屏幕坐标分毫不差
  const expCapRight = expanded.window.x + expanded.capsuleLeftInWin + CAPSULE_W;
  const foldCapRight = folded.window.x + folded.capsuleLeftInWin + CAPSULE_W;
  expect(foldCapRight).toBe(expCapRight);
  const expCapTop = expanded.window.y + expanded.capsuleTopInWin;
  const foldCapTop = folded.window.y + folded.capsuleTopInWin;
  expect(foldCapTop).toBe(expCapTop);
  expect(folded.capsuleTopInWin - 8 - 32).toBeGreaterThanOrEqual(0);
  expect(folded.capsuleTopInWin + CAPSULE_H).toBeLessThanOrEqual(folded.window.height);
});
