import { expect, test } from "nsh/test";
import {
  BASE,
  doneRecord,
  multiRecord,
  fakeSuperdesk,
  desktop,
  FakeRecord
} from "./harness";
test("桌面：看板来自 GET /board，挂起任务带着真实的审批动作", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.waitFor("text:点击元素 e02");
  expect(app.texts()).toContain("打开写邮件按钮（需用户批准）");
  expect(app.texts()).toContain("帮我打开邮件写一封测试邮件");
  expect(app.texts()).toContain("小操");
  const req = app.requests().find((r) => r.method === "GET" && r.url.endsWith("/board"));
  expect(req !== undefined).toBe(true);
});

test("桌面：批准会 POST /tasks/:id/approve，任务随即变成已完成", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:需要你批准");
  await app.press("role:button[批准]");
  await app.waitFor("text:需要你批准", { state: "gone" });
  await app.waitFor("text:已在 Mac 上完成操作。");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/approve"));
  expect(req?.url).toBe(`${BASE}/tasks/task_wait/approve`);
  expect(req?.body).toContain('"tu_click":true');
  expect(req?.body).toContain('"decidedBy":"mac"');
});

test("桌面：拒绝回传 false，界面跟着看板更新", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:需要你批准");
  await app.press("role:button[拒绝]");
  await app.waitFor("text:需要你批准", { state: "gone" });
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/approve"));
  expect(req?.body).toContain('"tu_click":false');
});

test("桌面：派活 POST /dispatch，新任务出现在列表并被选中", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.type("id:dispatch", "帮我写一封周报");
  await app.press("role:button[派活]");
  await app.waitFor("text:帮我写一封周报");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(req?.body).toBe(JSON.stringify({ task: "帮我写一封周报", source: "botfloor" }));
  // 新任务挂着审批，详情自动切到它
  await app.waitFor("text:需要你批准");
});

test("桌面：输入时按 Router 的规则预判交给谁", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.type("id:dispatch", "帮我整理这周的周报");
  await app.waitFor("text:大概交给 小墨");
  await app.type("id:dispatch", "帮我打开邮件写一封测试邮件");
  await app.waitFor("text:大概交给 小操");
});

test("桌面：⌘2 只看待批准，已完成的任务被滤掉", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:帮我打开邮件写一封测试邮件");
  await app.keyboard.press("mod+2");
  expect(app.shows("text:帮我打开邮件写一封测试邮件")).toBe(false);
  expect(app.shows("text:给李伟回复报价邮件")).toBe(true);
});

test("桌面：右键任务行可以直接批准", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:需要你批准");
  await app.rightClick("id:task-task_wait");
  await app.press("role:menuitem[批准]");
  await app.waitFor("text:需要你批准", { state: "gone" });
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/approve"));
  expect(req !== undefined).toBe(true);
});

test("桌面：superdesk 连不上时如实显示未连接，不假装有数据", async () => {
  const app = await desktop({ [`GET ${BASE}/board`]: { error: "offline" } });
  await app.waitFor("text:未连接本地服务（http://127.0.0.1:8788）");
  expect(app.texts()).toContain("这里还没有任务");
});

test("桌面：工具栏搜索按内容过滤列表，清除后恢复", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.waitFor("text:帮我打开邮件写一封测试邮件");
  await app.type("id:search", "报价");
  await app.waitFor("text:1 个结果");
  expect(app.shows("text:帮我打开邮件写一封测试邮件")).toBe(false);
  await app.press("id:search-clear");
  await app.waitFor("text:2 个任务");
  await app.waitFor("text:帮我打开邮件写一封测试邮件");
});

test("桌面：⌘F 聚焦搜索框，直接敲键盘就能过滤", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.keyboard.press("mod+f");
  for (const ch of "mac") await app.keyboard.press(ch);
  // 只有已完成那条的结果里有 Mac：留着它，等审批的那条被滤掉
  await app.waitFor("text:1 个结果");
  expect(app.shows("text:给李伟回复报价邮件")).toBe(false);
  expect(app.shows("text:帮我打开邮件写一封测试邮件")).toBe(true);
});

test("桌面：搜索不到时给出空状态，不发请求、不清空数据", async () => {
  const { routes, records } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.type("id:search", "完全不存在的词");
  await app.waitFor("text:没有匹配的任务");
  expect(app.shows("text:换个关键词，或者清空搜索")).toBe(true);
  expect(records.length).toBe(2);
});

test("桌面：失败任务给出 /login 指引，再派一次会 POST /dispatch 重新交给 Router", async () => {
  const failed: FakeRecord = {
    taskId: "task_fail",
    status: "failed",
    createdAt: 3000,
    startedAt: 3000,
    finishedAt: 4000,
    spec: { messages: [{ role: "user", content: "在 botfloor 里修个 bug" }] },
    result: { error: "Claude Code 没有完成：本机 Claude Code 还没登录：终端运行 claude 后 /login" },
    usageTotal: { inputTokens: 10, outputTokens: 0 },
  };
  const { routes } = fakeSuperdesk({ records: [failed] });
  const app = await desktop(routes);
  await app.waitFor("text:失败原因");
  await app.waitFor("text:在终端运行 claude 并 /login 后，再派一次这个任务");
  await app.press("id:retry-task");
  await app.waitFor("text:需要你批准");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(req?.body).toBe(JSON.stringify({ task: "在 botfloor 里修个 bug", source: "botfloor" }));
});

test("桌面：⌘K 打开命令面板，输入过滤，回车/点选切换视图", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-input");
  await app.waitFor("text:派活…");
  await app.type("id:palette-input", "待批准");
  // 只剩匹配的命令：待批准视图还在，派活被滤掉
  expect(app.shows("id:palette-view-approval")).toBe(true);
  expect(app.shows("id:palette-dispatch")).toBe(false);
  await app.press("id:palette-view-approval");
  await app.waitFor("id:palette-input", { state: "gone" });
  // 切到待批准：已完成的那条被滤掉
  expect(app.shows("text:帮我打开邮件写一封测试邮件")).toBe(false);
  expect(app.shows("text:给李伟回复报价邮件")).toBe(true);
});

test("桌面：会话模式把一次派活展开成多段 agent 会话（小研、小墨各自独立上下文）", async () => {
  const { routes } = fakeSuperdesk({ records: [multiRecord()] });
  const app = await desktop(routes);
  await app.waitFor("text:调研 NSH 动效再整理成周报");
  // 默认是文档（步骤里只有两条 delegating 步骤），多位专员一起干的任务归小助统筹
  await app.waitFor("text:派给小研调研");
  expect(app.texts()).toContain("统一入口");
  await app.press("id:detail-mode-session");
  await app.waitFor("text:周报成稿：本周三条进展。");
  expect(app.shows("text:2 位专员 · 2 段专员会话")).toBe(true);
  expect(app.texts()).toContain("独立会话");
  expect(app.texts()).toContain("交给它的活");
  expect(app.texts()).toContain("关键事实：NSH 动效靠 createMotion；建议：进入用 ease-out。");
  expect(app.texts()).toContain("先让小研查了一遍，又交给小墨整理成稿。");
  // 会话里的独立会话卡不混进文档模式
  await app.press("id:detail-mode-doc");
  await app.waitFor("text:结果");
  expect(app.shows("text:周报成稿：本周三条进展。")).toBe(false);
});

test("桌面：会话模式里挂起的本机操作可以就地批准，POST /approve 带上 decidedBy=mac", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.press("id:task-task_wait");
  await app.press("id:detail-mode-session");
  await app.waitFor("text:打开写邮件按钮（需用户批准）");
  expect(app.texts()).toContain("本机操作");
  expect(app.texts()).toContain("读取当前界面");
  await app.press("role:button[批准]");
  await app.waitFor("text:需要你批准", { state: "gone" });
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/approve"));
  expect(req?.url).toBe(`${BASE}/tasks/task_wait/approve`);
  expect(req?.body).toContain('"tu_click":true');
  expect(req?.body).toContain('"decidedBy":"mac"');
  await app.waitFor("text:已在 Mac 上完成操作。");
});

test("桌面：派活卡摊开多步预计分工，点名小翻后收成一行，派活带上 botId", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.type("id:dispatch", "帮我调研 NSH 的动效写法，再整理成一份周报");
  await app.waitFor("id:composer-plan");
  expect(app.texts()).toContain("预计分工");
  expect(app.texts()).toContain("小研");
  expect(app.texts()).toContain("小墨");
  expect(app.texts()).toContain("顺次");
  expect(app.texts()).toContain("无需批准");
  // 点名：打开名单选小翻
  await app.press("id:composer-target");
  await app.waitFor("id:composer-picker");
  await app.press("id:composer-pick-translator");
  await app.waitFor("id:composer-target-chip");
  expect(app.shows("text:点名交给 小翻")).toBe(true);
  await app.waitFor("id:composer-plan", { state: "gone" });
  expect(app.shows("text:按点名的来：小翻")).toBe(true);
  await app.press("role:button[派活]");
  await app.waitFor("text:帮我调研 NSH 的动效写法，再整理成一份周报");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(req?.body).toBe(
    JSON.stringify({
      task: "帮我调研 NSH 的动效写法，再整理成一份周报",
      source: "botfloor",
      botId: "translator",
    }),
  );
});

test("桌面：详情页「接着交代」带着 contextId 续派，不再从零开始", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:task-task_done");
  await app.press("id:task-task_done");
  await app.waitFor("id:followup-input");
  await app.wheel("id:detail-scroll", { y: 1600 });
  await app.type("id:followup-input", "把结论再压缩成一句话");
  await app.press("id:followup-send");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  const reqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  const last = JSON.parse(reqs[reqs.length - 1]?.body ?? "{}") as { task?: string; contextId?: string; source?: string };
  expect(last.task).toBe("把结论再压缩成一句话");
  expect(last.contextId).toBe("task_done");
  expect(last.source).toBe("followup");
});

test("桌面：审批卡支持「附修改意见退回」，拒绝原因随 approve 回传并落审计", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:reject-reason-toggle");
  await app.press("id:reject-reason-toggle");
  await app.waitFor("id:reject-reason-input");
  await app.type("id:reject-reason-input", "先存草稿别直接发出去");
  await app.press("id:reject-with-reason");
  await app.waitFor("text:已按你的修改意见退回重新规划：先存草稿别直接发出去");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/approve"));
  expect(req?.body).toContain('"reason":"先存草稿别直接发出去"');
  expect(req?.body).toContain('"tu_click":false');
});

test("桌面：任务超过 30 条时「加载更早的任务」按 offset 拉下一页并去重合并", async () => {
  const many = Array.from({ length: 35 }, (_, i) => {
    const rec = doneRecord();
    rec.taskId = `task_p_${i}`;
    rec.createdAt = 1000 + i * 1000;
    rec.spec = { messages: [{ role: "user", content: `第 ${i} 条任务` }] };
    return rec;
  });
  const { routes } = fakeSuperdesk({ records: many });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_p_34");
  expect(app.shows("id:task-task_p_0")).toBe(false);
  await app.waitFor("id:load-more-tasks");
  await app.press("id:load-more-tasks");
  await app.waitFor("id:task-task_p_0");
  await app.waitFor("id:load-more-tasks", { state: "gone" });
  const paged = app.requests().find((r) => r.method === "GET" && r.url.includes("/board?") && r.url.includes("offset=30"));
  expect(paged !== undefined).toBe(true);
});

test("桌面：快速来回切侧栏视图，旧页面元素不残留", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:nav-hive");
  await app.press("id:nav-hive");
  await app.press("id:nav-automations");
  await app.press("id:nav-governance");
  await app.waitFor("id:gov-gateway");
  expect(app.shows("text:TEAM · 团队协作")).toBe(false);
  expect(app.shows("id:automation-input")).toBe(false);
  await app.press("id:nav-hive");
  await app.waitFor("text:TEAM · 团队协作");
  expect(app.shows("id:gov-gateway")).toBe(false);
});

test("桌面：运行中显示实时步骤，详情页取消与右键菜单取消都会 POST /cancel 并稳定为已取消", async () => {
  const r1: FakeRecord = {
    taskId: "task_run_a",
    status: "running",
    createdAt: 9000,
    startedAt: 9000,
    spec: { messages: [{ role: "user", content: "用 Kimi 改 botfloor 登录页" }] },
    liveSteps: [
      { id: "s1", tool: "code_agent", title: "用 Kimi 改 botfloor", detail: "src/login.ts", status: "running", startedAt: 9100 },
    ],
  };
  const r2: FakeRecord = {
    taskId: "task_run_b",
    status: "running",
    createdAt: 8000,
    startedAt: 8000,
    spec: { messages: [{ role: "user", content: "后台长任务乙" }] },
  };
  const { routes } = fakeSuperdesk({ records: [r1, r2] });
  const app = await desktop(routes);

  await app.waitFor("id:task-task_run_a");
  await app.press("id:task-task_run_a");
  await app.waitFor("text:用 Kimi 改 botfloor");
  await app.waitFor("id:task-cancel-detail");
  await app.press("id:task-cancel-detail");
  await app.press("id:task-task_run_a");
  await app.waitFor("id:cancelled-block");
  const cancelsA = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/tasks/task_run_a/cancel"));
  expect(cancelsA.length).toBe(1);
  expect(app.shows("id:task-cancel-detail")).toBe(false);

  await app.rightClick("id:task-task_run_b");
  await app.press("role:menuitem[取消任务]");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url.endsWith("/tasks/task_run_b/cancel")),
  );
});

test("桌面：右键可置顶、重命名（写 customTitle）与归档，归档筛选能重新看到归档任务", async () => {
  const a: FakeRecord = {
    taskId: "task_meta_a",
    status: "succeeded",
    createdAt: 10000,
    finishedAt: 11000,
    spec: { messages: [{ role: "user", content: "整理季度销售数字" }] },
    result: { finalText: "季度销售数字已整理完毕" },
  };
  const b: FakeRecord = {
    taskId: "task_meta_b",
    status: "succeeded",
    createdAt: 9000,
    finishedAt: 9500,
    spec: { messages: [{ role: "user", content: "备份下载目录照片" }] },
    result: { finalText: "下载目录照片已备份" },
  };
  const { routes } = fakeSuperdesk({ records: [a, b] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_meta_a");
  await app.waitFor("id:task-task_meta_b");

  await app.rightClick("id:task-task_meta_a");
  await app.press("role:menuitem[置顶]");
  await app.waitUntil(() =>
    app.requests().some(
      (r) => r.method === "POST" && r.url.endsWith("/tasks/task_meta_a/meta") && (r.body ?? "").includes('"pinned":true'),
    ),
  );
  await app.waitFor("text:置顶");

  await app.rightClick("id:task-task_meta_a");
  await app.press("role:menuitem[重命名]");
  await app.waitFor("id:task-rename-input");
  await app.clear("id:task-rename-input");
  await app.type("id:task-rename-input", "季度复盘终稿");
  await app.press("id:task-rename-save");
  await app.waitFor("text:季度复盘终稿");
  await app.waitFor("id:task-rename-input", { state: "gone" });
  expect(
    app.requests().some(
      (r) =>
        r.method === "POST" &&
        r.url.endsWith("/tasks/task_meta_a/meta") &&
        (r.body ?? "").includes('"title":"季度复盘终稿"'),
    ),
  ).toBe(true);

  await app.rightClick("id:task-task_meta_b");
  await app.waitFor("id:menu-archive-task_meta_b");
  await app.press("id:menu-archive-task_meta_b");
  await app.waitFor("id:task-task_meta_b", { state: "gone" });
  expect(
    app.requests().some(
      (r) =>
        r.method === "POST" &&
        r.url.endsWith("/tasks/task_meta_b/meta") &&
        (r.body ?? "").includes('"archived":true'),
    ),
  ).toBe(true);

  await app.press("id:filter-archived");
  await app.waitFor("id:task-task_meta_b");
});

test("桌面：搜索框输入关键词后会去服务端拉 /board?q= 全文结果", async () => {
  const hidden: FakeRecord = {
    taskId: "task_search_hit",
    status: "succeeded",
    createdAt: 500,
    finishedAt: 900,
    customTitle: "蓝莓季度归档报告",
    spec: { messages: [{ role: "user", content: "蓝莓季度归档报告" }] },
    result: { finalText: "蓝莓季度归档报告已生成" },
  };
  // 默认 board 只放 doneRecord，但 q 查询时能搜到 hidden —— 通过种子放进 records 再搜索 unique 词验证 q 请求与展示
  const { routes } = fakeSuperdesk({ records: [doneRecord(), hidden] });
  const app = await desktop(routes);
  await app.waitFor("id:search");
  await app.type("id:search", "蓝莓季度");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "GET" && r.url.includes("/board?") && r.url.includes("q=")),
  );
  await app.waitFor("text:蓝莓季度归档报告");
});

test("桌面：派活框粘贴文件路径生成附件随任务发送，非文本文件如实提示，成功后清空附件", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:dispatch");

  await app.paste("id:dispatch", { uris: ["file:///Users/migor/Documents/notes.md"] });
  await app.waitFor("id:composer-attachment-chips");
  expect(app.texts().some((t) => t.includes("notes.md"))).toBe(true);

  // 选择器选进 png 图片：如实提示不支持，不塞进附件
  app.onPick(() => [{ name: "shot.png", type: "image/png", data: new Uint8Array([137, 80, 78, 71]) }]);
  await app.press("id:composer-attach");
  await app.waitFor("id:composer-attachment-error");
  expect(app.texts().some((t) => t.includes("不是文本类文件"))).toBe(true);

  await app.type("id:dispatch", "结合我附的笔记写一份摘要");
  await app.press("role:button[派活]");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  const req = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).pop();
  const body = JSON.parse(req?.body ?? "{}") as { attachments?: Array<{ name: string; text: string }> };
  expect(body.attachments?.length).toBe(1);
  expect(body.attachments?.[0]?.name).toBe("notes.md");
  expect(body.attachments?.[0]?.text).toContain("MOCK_ATTACH_TOKEN_123");
  await app.waitFor("id:composer-attachment-chips", { state: "gone" });
});

test("桌面：失败任务 403 显示人话指引，两段式确认一键批量归档且不碰成功任务", async () => {
  const mkFailed = (id: string, at: number): FakeRecord => ({
    taskId: id,
    status: "failed",
    createdAt: at,
    startedAt: at,
    finishedAt: at + 500,
    spec: { messages: [{ role: "user", content: `失败任务 ${id}` }] },
    result: { error: 'Anthropic 请求失败（HTTP 403）: {"error":{"message":"Request not allowed"}}' },
    usageTotal: { inputTokens: 10, outputTokens: 0 },
  });
  const fake = fakeSuperdesk({
    records: [mkFailed("task_fail_a", 3000), mkFailed("task_fail_b", 3100), mkFailed("task_fail_c", 3200), doneRecord()],
  });
  const app = await desktop(fake.routes);
  await app.waitFor("id:archive-failed-btn");
  expect(app.texts().some((t) => t.includes("归档 3 条失败"))).toBe(true);

  await app.press("id:task-task_fail_a");
  await app.waitUntil(() => app.texts().some((t) => t.includes("模型网关额度或权限受限")), { timeout: 5000 }).catch(async () => {
    await app.waitFor("text:模型网关额度或权限受限");
  });

  await app.press("id:archive-failed-btn");
  await app.waitFor("text:确认归档 3 条失败？");
  // 两段式第一步不能真的归档
  expect(fake.records.filter((r) => r.archived === true).length).toBe(0);

  await app.press("id:archive-failed-btn");
  await app.waitUntil(
    () =>
      fake.records.filter((r) => r.archived === true).length === 3 &&
      !app.shows("id:archive-failed-btn"),
  );
  const done = fake.records.find((r) => r.taskId === "task_done");
  expect(done?.archived ?? false).toBe(false);
});

test("桌面：「此刻」与「全部任务」动线互通", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:nav-now");
  await app.press("id:nav-now");
  await app.waitFor("id:now-open-all-tasks");
  await app.press("id:now-open-all-tasks");
  await app.waitFor("id:task-task_done");
});

test("桌面：任务列表与右侧详情随窗口宽窄自适应伸缩并居中", async () => {
  const r = doneRecord();
  r.spec = {
    messages: [{
      role: "user",
      content: "把昨天的工作区改动汇总成几句话发给我\n\n【承接上下文：同一话题此前的交代与已交付结果】\n用户此前：旧问题\n已交付：旧结果",
    }],
  };
  const { routes } = fakeSuperdesk({ records: [r] });
  const app = await desktop(routes);
  await app.waitFor("id:detail-column");
  expect(app.texts()).toContain("把昨天的工作区改动汇总成几句话发给我");
  expect(app.texts().some((t) => t.includes("【承接上下文"))).toBe(false);

  const pane0 = app.layout("id:inspector-pane")!;
  const left0 = app.layout("id:task-list-pane")!;
  const col0 = app.layout("id:detail-column")!;
  expect(left0.width).toBeGreaterThanOrEqual(300);
  expect(left0.width).toBeLessThanOrEqual(360);
  expect(col0.width).toBeGreaterThan(pane0.width - 70);

  await app.setViewport(1800, 1000);
  const pane1 = app.layout("id:inspector-pane")!;
  const left1 = app.layout("id:task-list-pane")!;
  const col1 = app.layout("id:detail-column")!;
  expect(Math.round(left1.width)).toBe(360);
  expect(col1.width).toBeGreaterThan(950);
  const marginL = col1.x - pane1.x;
  const marginR = pane1.x + pane1.width - (col1.x + col1.width);
  expect(Math.abs(marginL - marginR)).toBeLessThanOrEqual(2);

  await app.setViewport(960, 580);
  const pane2 = app.layout("id:inspector-pane")!;
  const left2 = app.layout("id:task-list-pane")!;
  const col2 = app.layout("id:detail-column")!;
  expect(Math.round(left2.width)).toBe(284);
  expect(col2.width).toBeGreaterThan(left2.width + 150);
  expect(col2.width).toBeGreaterThan(pane2.width - 40);
});

test("桌面：已完成任务展示交付验收卡片（判据、自检结论与输出分级）", async () => {
  const done: FakeRecord = {
    ...doneRecord(),
    taskId: "task_verify",
    acceptanceCriteria: ["覆盖两个方案的取舍", "给出明确建议"],
    deliveryLevel: "L2",
    result: {
      finalText: "建议先用方案 A 验证需求。",
      verification: { status: "passed", issues: [], notes: "核对无误", revised: true },
    },
  };
  const { routes } = fakeSuperdesk({ records: [done] });
  const app = await desktop(routes);
  await app.waitFor("text:交付验收");
  const texts = app.texts();
  expect(texts).toContain("✅ 已复核并自动修订");
  expect(texts).toContain("· L2 主动提醒");
  expect(texts.some((t) => t.includes("覆盖两个方案的取舍"))).toBe(true);
});

test("桌面：自检有疑点的任务明确展示疑点列表与 L1 标识", async () => {
  const done: FakeRecord = {
    ...doneRecord(),
    taskId: "task_issues",
    acceptanceCriteria: ["控制在 20 字以内"],
    deliveryLevel: "L1",
    result: {
      finalText: "这是一段明显超过字数限制的长篇大论，内容很多。",
      verification: { status: "issues_found", issues: ["字数要求「20 字以内」"], notes: "未自动改写含副作用任务" },
    },
  };
  const { routes } = fakeSuperdesk({ records: [done] });
  const app = await desktop(routes);
  await app.waitFor("text:交付验收");
  const texts = app.texts();
  expect(texts).toContain("⚠️ 有疑点待你确认");
  expect(texts).toContain("· L1 看板更新");
  expect(texts).toContain("⚠️ 字数要求「20 字以内」");
});


test("桌面：plan 只读方案交付显示「按此计划执行」，点击后以 edit 模式带原 cwd/contextId 派活", async () => {
  const planDone: FakeRecord = {
    taskId: "task_plan_only",
    status: "succeeded",
    createdAt: 5000,
    startedAt: 5000,
    finishedAt: 8000,
    contextId: "chain_plan_exec",
    codeOpts: { engine: "claude", mode: "plan", cwd: "/repo/proj" },
    spec: {
      messages: [{ role: "user", content: "给登录模块出个修复方案" }],
      options: {
        blackboard: {
          taskText: "给登录模块出个修复方案",
          contextId: "chain_plan_exec",
          codeOpts: { engine: "claude", mode: "plan", cwd: "/repo/proj" },
        },
      },
    },
    result: { finalText: "修复方案：1. 在 src/login.ts 增加空值校验；2. 补两条单元测试。" },
  };
  const { routes } = fakeSuperdesk({ records: [planDone] });
  const app = await desktop(routes);
  await app.waitFor("id:execute-plan-button");
  await app.press("id:execute-plan-button");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  const body = JSON.parse(String(req?.body ?? "{}")) as {
    task?: string;
    botId?: string;
    contextId?: string;
    codeOpts?: { engine?: string; mode?: string; cwd?: string };
  };
  expect(body.codeOpts?.mode).toBe("edit");
  expect(body.codeOpts?.engine).toBe("claude");
  expect(body.codeOpts?.cwd).toBe("/repo/proj");
  expect(body.contextId).toBe("chain_plan_exec");
  expect(body.botId).toBe("coder");
  expect(body.task?.includes("原始需求：给登录模块出个修复方案")).toBe(true);
});

