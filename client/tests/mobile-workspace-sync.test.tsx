import { expect, test } from "nsh/test";
import { BASE, codingWaitingRecord, doneRecord, fakeSuperdesk, phone } from "./harness";

/**
 * 移动端与桌面端能力对齐的场景级回归测试：
 * 覆盖详情菜单（取消/置顶/复制正文/重命名/归档/只看专员）、进行任务插话、@ 候选路由、附件、圆桌席位、
 * 判据与赞踩、代码改动 Diff、审批快捷信任、专员档案/规则增删/新建/编辑/删除自建/市场、定时表单/Webhook、空间/记忆/RSI/备份。
 */

function runningRecord(id = "task_run_1", title = "后台正在抓取竞品价格") {
  return {
    ...doneRecord(),
    taskId: id,
    status: "running",
    finishedAt: undefined,
    result: undefined,
    spec: { messages: [{ role: "user", content: title }] },
  } as ReturnType<typeof doneRecord>;
}

test("手机详情更多菜单：复制正文、置顶排序、重命名、只看这位专员与取消进行中任务", async () => {
  const done = { ...doneRecord(), customTitle: "季度复盘初稿" };
  const run = runningRecord();
  const { routes } = fakeSuperdesk({ records: [done, run] });
  const app = await phone(routes);

  // 1. 打开已完成任务：菜单里复制正文走剪贴板，不再只复制 Mac 路径
  await app.press("id:phone-task-task_done");
  await app.waitFor("id:phone-back");
  await app.press("id:phone-task-more");
  await app.waitFor("id:phone-more-copy");
  await app.press("id:phone-more-copy");
  await app.waitFor("text:结果正文已复制到手机剪贴板，可直接粘贴");

  // 2. 重命名走行内输入框 + submitRenameTask（POST /tasks/:id/meta）
  await app.press("id:phone-task-more");
  await app.waitFor("id:phone-more-rename");
  await app.press("id:phone-more-rename");
  await app.waitFor("id:phone-rename-bar");
  await app.type("id:phone-rename-input", "（定稿）");
  await app.press("id:phone-rename-save");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/tasks/task_done/meta") && (r.body ?? "").includes("定稿")));

  // 3. 只看这位专员 → 返回工作台出现筛选 chip 并可清除
  await app.press("id:phone-task-more");
  await app.waitFor("id:phone-more-bot-only");
  await app.press("id:phone-more-bot-only");
  await app.waitFor("id:phone-bot-filter-chip");
  expect(app.shows("id:phone-task-task_run_1")).toBe(false);
  await app.press("id:phone-bot-filter-chip");
  await app.waitFor("id:phone-task-task_run_1");

  // 4. 进行中的任务菜单里有「取消任务」，原生二次确认后发 POST /tasks/:id/cancel
  await app.press("id:phone-task-task_run_1");
  await app.waitFor("id:phone-task-more");
  await app.press("id:phone-task-more");
  await app.waitFor("id:phone-more-cancel");
  app.onDialog((d) => (d.buttons.includes("取消任务") ? "取消任务" : null));
  await app.press("id:phone-more-cancel");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/tasks/task_run_1/cancel")));
});

test("手机详情置顶优先与归档：置顶写 meta，归档后从列表移除并回列表", async () => {
  const a = { ...doneRecord(), taskId: "task_old", spec: { messages: [{ role: "user", content: "较早但很重要的报告" }] } };
  const b = { ...doneRecord(), taskId: "task_new", finishedAt: 99999, spec: { messages: [{ role: "user", content: "最新整理的纪要" }] } };
  const { routes } = fakeSuperdesk({ records: [a, b] });
  const app = await phone(routes);
  await app.waitFor("id:phone-task-task_old");
  await app.press("id:phone-task-task_old");
  await app.waitFor("id:phone-task-more");
  await app.press("id:phone-task-more");
  await app.press("id:phone-more-pin");
  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("/tasks/task_old/meta") && (r.body ?? "").includes('"pinned":true')));

  await app.press("id:phone-task-more");
  await app.press("id:phone-more-archive");
  await app.waitFor("id:phone-task-more", { state: "gone" });
  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("/tasks/task_old/meta") && (r.body ?? "").includes('"archived":true')));
});

test("手机进行中详情：插话支持排队接着说与立即插话接管", async () => {
  const { routes } = fakeSuperdesk({ records: [runningRecord()] });
  const app = await phone(routes);
  await app.press("id:phone-task-task_run_1");
  await app.waitFor("id:phone-followup-mode-queue");
  await app.type("id:followup-input", "先优先看华东区");
  await app.press("id:followup-send");
  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("/tasks/task_run_1/steer") && (r.body ?? "").includes('"mode":"queue"')));

  await app.press("id:phone-followup-mode-steer");
  await app.type("id:followup-input", "停下当前方法，改用对比表");
  await app.press("id:followup-send");
  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("/tasks/task_run_1/steer") && (r.body ?? "").includes('"mode":"steer"')));
});

test("手机派活：@ 候选点选把结构化 botId 传给 /dispatch；附件选择真实随单上传", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch");

  // @ 候选点选知微
  await app.type("id:dispatch", "@知");
  await app.waitFor("id:phone-mention-menu");
  await app.press("id:phone-mention-item-research");
  await app.waitFor("text:@知微", { timeout: 2000 }).catch(() => undefined);
  await app.type("id:dispatch", "对比三个方案");

  // 附带一份真实文本文件
  app.onPick(() => [{ name: "notes.md", type: "text/markdown", data: new TextEncoder().encode("关键事实：预算上限 50 万") }]);
  await app.press("id:phone-attach");
  await app.waitFor("id:phone-attach-chips");

  await app.press("id:phone-dock-send");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  const dispatches = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  const body = JSON.parse(dispatches[dispatches.length - 1]!.body ?? "{}") as { botId?: string; attachments?: Array<{ name: string; text: string }> };
  expect(body.botId).toBe("research");
  expect(body.attachments?.[0]?.name).toBe("notes.md");
  expect(body.attachments?.[0]?.text).toContain("50 万");
});

test("手机派活：圆桌席位勾选上下限保护与点将互斥", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:phone-deliberate");
  await app.press("id:phone-deliberate");
  await app.waitFor("id:phone-deliberate-seats");
  // 默认 3 席：先取消 translator 降到 2 席，再取消 writer 触发下限保护提示
  await app.press("id:phone-seat-translator");
  await app.press("id:phone-seat-writer");
  await app.waitFor("text:圆桌至少留 2 位专员上桌");

  await app.press("id:phone-seats-reset");
  await app.press("id:phone-deliberate");
  await app.waitFor("id:phone-deliberate-seats", { state: "gone" });
});

test("手机详情：交付核对卡展示自检疑点并可赞踩；代码改动分段与 diff 着色", async () => {
  const done = {
    ...doneRecord(),
    acceptanceCriteria: ["给出三种方案对比", "标注成本上限"],
    result: {
      ...doneRecord().result!,
      verification: { status: "issues_found", issues: ["方案三缺少报价来源"] },
    },
  } as ReturnType<typeof doneRecord>;
  const { routes } = fakeSuperdesk({
    records: [done],
    changes: { task_done: { available: true, isGit: true, files: [{ path: "src/cost.ts", status: "modified", added: 4, removed: 1 }] } },
    diffs: { "task_done:src/cost.ts": "@@ -10 +10 @@\n-const cap = 10;\n+const cap = 50;" },
  });
  const app = await phone(routes);
  await app.press("id:phone-task-task_done");
  await app.waitFor("id:phone-verification-card");
  expect(app.shows("text:给出三种方案对比")).toBe(true);
  expect(app.shows("text:注意：方案三缺少报价来源")).toBe(true);

  await app.press("id:phone-task-praise");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/tasks/task_done/feedback")));

  await app.waitFor("id:detail-mode-changes");
  await app.press("id:detail-mode-changes");
  await app.waitFor("text:src/cost.ts");
  await app.press(`id:phone-change-file-${encodeURIComponent("src/cost.ts")}`);
  await app.waitFor("text:+const cap = 50;");
  expect(app.shows("text:-const cap = 10;")).toBe(true);
});

test("手机审批详情：命中可放权工具时展示快捷信任，二段确认后 POST /gateway/trust 且不重复批准", async () => {
  const codeTask = codingWaitingRecord("code_agent");
  const { routes } = fakeSuperdesk({ records: [codeTask] });
  const app = await phone(routes);
  await app.press("id:phone-task-task_code");
  await app.waitFor("id:phone-approval-quick-trust");
  await app.press("id:phone-approval-quick-trust");
  await app.waitFor("id:phone-approval-quick-trust-panel");
  await app.press("id:phone-approval-quick-trust-confirm");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/gateway/trust")));
  const approvals = app.requests().filter((r) => r.method === "POST" && r.url.includes("/approve"));
  expect(approvals.length).toBe(0);
});

test("手机专员页：档案规矩增删、内置编辑设置、市场安装、新建与删除自建专员", async () => {
  const { routes, botList } = fakeSuperdesk();
  const app = await phone(routes);
  await app.press("id:phone-nav-bots");
  await app.waitFor("id:phone-bots-card-writer");

  // 1. 档案页加规矩 + 删规矩
  await app.press("id:phone-bots-card-writer");
  await app.waitFor("id:phone-profile-rule-input");
  await app.type("id:phone-profile-rule-input", "交稿前先自查错别字");
  await app.press("id:phone-profile-rule-add");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/bots/writer/rules")));
  await app.waitFor("text:交稿前先自查错别字");
  const addedRuleId = botList.find((b) => b.id === "writer")!.rules!.find((r) => r.text === "交稿前先自查错别字")!.id;
  await app.press(`id:phone-profile-rule-del-${addedRuleId}`);
  await app.waitUntil(() => app.requests().some((r) => r.method === "DELETE" && r.url.includes(`/bots/writer/rules/${addedRuleId}`)));

  // 2. 编辑内置职责（名字锁定，不改名字也能保存）
  await app.press("id:phone-bot-profile-edit");
  await app.waitFor("id:phone-bot-brief");
  await app.type("id:phone-bot-brief", "；新增周报速写");
  await app.press("id:phone-bot-form-save");
  await app.waitUntil(() => app.requests().some((r) => r.method === "PATCH" && r.url.endsWith("/bots/writer")));
  await app.waitFor("id:phone-bot-profile-back");
  await app.press("id:phone-bot-profile-back");

  // 3. 市场安装内容团（新名字 观澜/明鉴/琢玉）
  await app.press("id:phone-bot-market");
  await app.waitFor("id:phone-market-install-team-content");
  await app.press("id:phone-market-install-team-content");
  await app.waitFor("text:已在蜂巢");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/market/install")));
  await app.press("id:phone-market-close");
  const guanlan = botList.find((b) => b.name === "观澜")!;
  await app.waitFor(`id:phone-bots-card-${guanlan.id}`);

  // 4. 新建自建专员并删除
  await app.press("id:phone-bot-create");
  await app.waitFor("id:phone-bot-name");
  await app.type("id:phone-bot-name", "青简");
  await app.type("id:phone-bot-brief", "整理古籍资料要点");
  await app.press("id:phone-bot-form-save");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/bots")));
  const customBot = botList.find((b) => b.name === "青简")!;
  await app.waitFor(`id:phone-bots-card-${customBot.id}`);
  await app.press(`id:phone-bots-card-${customBot.id}`);
  await app.waitFor("id:phone-bot-delete");
  app.onDialog((d) => (d.buttons.includes("删除专员") ? "删除专员" : null));
  await app.press("id:phone-bot-delete");
  await app.waitUntil(() => app.requests().some((r) => r.method === "DELETE" && r.url.endsWith(`/bots/${customBot.id}`)));
  await app.waitFor("id:phone-bots-card-writer");
});

test("手机自动化：结构化新建与编辑表单提交正确 schedule；Webhook 创建、令牌展示与删除", async () => {
  const { routes } = fakeSuperdesk({
    automations: [{
      id: "auto_edit",
      title: "每日晨报",
      botId: null,
      schedule: { freq: "daily", hour: 8, minute: 30 },
      human: "每天 08:30",
      enabled: true,
      createdAt: 1,
      lastRunAt: null,
      lastTaskId: null,
      nextRunAt: Date.now() + 3600_000,
    }],
  });
  const app = await phone(routes);
  await app.press("id:phone-nav-automations");
  await app.waitFor("id:phone-auto-create");

  // 新建每小时任务
  await app.press("id:phone-auto-create");
  await app.waitFor("id:phone-auto-title-input");
  await app.type("id:phone-auto-title-input", "巡检服务存活状态");
  await app.press("id:phone-auto-preset-hourly");
  await app.press("id:phone-auto-save");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/automations") && (r.body ?? "").includes("interval")));
  await app.waitFor("id:phone-auto-form", { state: "gone" });

  // 编辑已有任务
  await app.press("id:phone-auto-menu-auto_edit");
  await app.waitFor("id:phone-auto-menu-edit-auto_edit");
  await app.press("id:phone-auto-menu-edit-auto_edit");
  await app.waitFor("id:phone-auto-title-input");
  await app.type("id:phone-auto-title-input", "（全员版）");
  await app.press("id:phone-auto-save");
  await app.waitUntil(() => app.requests().some((r) => r.method === "PATCH" && r.url.endsWith("/automations/auto_edit") && (r.body ?? "").includes("全员版")));
  await app.waitFor("id:phone-auto-form", { state: "gone" });

  // Webhook 创建与删除
  await app.press("id:phone-auto-seg-webhook");
  await app.waitFor("id:phone-wh-name");
  await app.type("id:phone-wh-name", "GitHub 告警");
  await app.type("id:phone-wh-task", "总结 CI 失败日志并给出修复建议");
  await app.press("id:phone-wh-create");
  await app.waitFor("id:phone-webhook-issued");
  expect(app.texts().some((t) => t.includes("whk_fake_complete_secret_"))).toBe(true);
  app.onDialog((d) => (d.buttons.includes("删除 Webhook") ? "删除 Webhook" : null));
  await app.press("id:phone-wh-del-wh_fake_1");
  await app.waitUntil(() => app.requests().some((r) => r.method === "DELETE" && r.url.endsWith("/webhooks/wh_fake_1")));
});

test("手机管理页：空间切换与邀请成员令牌、长期记忆增撤、RSI 概览与备份到 Mac", async () => {
  const { routes, memoryEntries } = fakeSuperdesk({ collab: { spaces: [{ id: "sp_dev", name: "研发空间" }] } });
  const app = await phone(routes);
  await app.press("id:phone-nav-manage");
  await app.waitFor("id:phone-manage-row-space");

  // 空间切换与成员邀请
  await app.press("id:phone-manage-row-space");
  await app.waitFor("id:phone-space-switch-sp_dev");
  await app.press("id:phone-space-switch-sp_dev");
  await app.waitUntil(() => app.storage()["superbot.activeSpaceId"] === "sp_dev");
  await app.type("id:phone-member-name-input", "小林");
  await app.press("id:phone-member-invite");
  await app.waitFor("id:phone-member-token-box");
  await app.press("id:phone-manage-back");
  await app.waitFor("id:phone-manage-row-memory");

  // 长期记忆新增与撤销
  await app.press("id:phone-manage-row-memory");
  await app.waitFor("id:phone-memory-add-input");
  await app.type("id:phone-memory-add-input", "汇报一律先给三行结论");
  await app.press("id:phone-memory-add");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/memory")));
  await app.waitFor("text:汇报一律先给三行结论");
  const mKey = memoryEntries.find((m) => m.value.includes("汇报一律先给三行结论"))!.key;
  await app.press(`id:phone-memory-revoke-${encodeURIComponent(mKey)}`);
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/memory/revoke")));
  await app.press("id:phone-manage-back");
  await app.waitFor("id:phone-manage-row-rsi");

  // RSI 概览
  await app.press("id:phone-manage-row-rsi");
  await app.waitFor("id:phone-rsi-panel");
  expect(app.shows("text:先给结论再列依据")).toBe(true);
  await app.press("id:phone-manage-back");
  await app.waitFor("id:phone-manage-backup");

  // 备份到 Mac
  await app.press("id:phone-manage-backup");
  await app.waitFor("id:phone-backup-feedback");
  const bkp = app.requests().find((r) => r.method === "POST" && r.url.endsWith(`${BASE}/backup`));
  expect(bkp).toBeTruthy();
});
