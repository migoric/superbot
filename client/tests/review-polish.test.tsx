import { expect, test } from "nsh/test";
import { desktop, doneRecord, fakeSuperdesk } from "./harness";

function runningRec(taskId: string, text: string) {
  return {
    taskId,
    status: "running",
    createdAt: Date.now() - 5000,
    spec: { messages: [{ role: "user", content: text }] },
  };
}

test("桌面：此刻点任务直接切到任务工作区并选中目标；桌面返回后收起详情不自动重开第一条", async () => {
  // waitingRecord 类的高优先级排在第一位，若走错「兜底第一条」会打开别的任务
  const first = {
    taskId: "task_approval_first",
    status: "suspended",
    suspendedReason: "approval",
    createdAt: Date.now() - 9000,
    pendingApprovals: ["tu_snap"],
    spec: {
      messages: [
        { role: "user", content: "排第一的待审批任务" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_snap", name: "screen_click", input: { id: "e1", why: "点按钮" } }] },
      ],
    },
  };
  const r = runningRec("task_alpha", "正在推进的阿尔法任务");
  const { routes } = fakeSuperdesk({ records: [first, r] });
  const app = await desktop(routes);
  await app.waitFor("id:nav-now");
  await app.press("id:nav-now");
  await app.waitFor("id:now-task-task_alpha");

  await app.press("id:now-task-task_alpha");
  await app.waitFor("id:back-to-now");
  // 详情短编号 SB-ALPH 只可能来自目标任务 task_alpha，而不是排第一的 task_approval_first
  expect(app.texts()).toContain("SB-ALPH");
  expect(app.texts()).not.toContain("SB-APPR");

  await app.press("id:back-to-now");
  await app.waitFor("id:back-to-now", { state: "gone" });
  expect(app.shows("id:back-to-now")).toBe(false);

  // 再主动点任务列表里另一条仍能正常打开
  await app.press("id:task-task_alpha");
  await app.waitFor("id:back-to-now");
  expect(app.texts()).toContain("SB-ALPH");
});

test("桌面：此刻展示今日完成汇总与静默标签，并能一键只看已完成", async () => {
  const quietDone = {
    ...doneRecord(),
    taskId: "task_quiet_now",
    taskText: "每日晨报静默汇总",
    quiet: true,
    taskSource: "automation",
    deliveryLevel: "L0" as const,
    finishedAt: Date.now(),
    createdAt: Date.now(),
    spec: { messages: [{ role: "user", content: "每日晨报静默汇总" }] },
  };
  const { routes } = fakeSuperdesk({ records: [quietDone] });
  const app = await desktop(routes);
  await app.waitFor("id:nav-now");
  await app.press("id:nav-now");
  await app.waitFor("id:now-view-done-tasks");
  expect(app.texts().some((t) => t.includes("今日已完成 1 件") && t.includes("静默产出 1 件"))).toBe(true);
  expect(app.texts()).toContain("静默");

  await app.press("id:now-view-done-tasks");
  await app.waitFor("id:task-task_quiet_now");
});

test("桌面：自动化拆分为定时与 Webhook 两段；治理页默认只展开权限放权分区并支持切换", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:nav-automations");
  await app.press("id:nav-automations");
  await app.waitFor("id:automation-input");
  expect(app.shows("id:webhook-panel")).toBe(false);

  await app.press("id:automations-seg-webhook");
  await app.waitFor("id:webhook-panel");
  expect(app.shows("id:automation-input")).toBe(false);

  await app.press("id:nav-governance");
  await app.waitFor("id:gov-gateway");
  // 默认只展开「权限放权」，不再铺满全部大长页，且卡片不再有手写数字编号
  expect(app.shows("id:gov-memory")).toBe(false);
  expect(app.shows("id:gov-view-all")).toBe(false);
  expect(app.texts()).not.toContain("01");
  expect(app.texts()).not.toContain("02");
  expect(app.texts()).toContain("治理");

  await app.press("id:gov-view-memory");
  await app.waitFor("id:gov-memory");
  expect(app.shows("id:gov-gateway")).toBe(false);

  await app.press("id:gov-view-trust");
  await app.waitFor("id:gov-gateway");
  expect(app.shows("id:gov-memory")).toBe(false);

  await app.press("id:gov-view-audit");
  await app.waitFor("id:gov-audit");
  await app.waitFor("id:data-backup-create");
  expect(app.shows("id:gov-gateway")).toBe(false);
});

test("桌面：非负责人打开设置能看到只读模型页签且看不到密钥编辑框", async () => {
  const { routes } = fakeSuperdesk({
    records: [doneRecord()],
    collab: {
      workspace: { approvalPolicy: "members" },
      me: { id: "mb_chen", name: "小陈", role: "member" },
      members: [
        { id: "mb_chen", name: "小陈", role: "member" },
        { id: "mb_lin", name: "小李", role: "member" },
      ],
    },
  });
  const app = await desktop(routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.waitFor("id:settings-panel");
  expect(app.shows("id:settings-tab-code")).toBe(false);
  await app.waitFor("id:settings-tab-model");
  await app.press("id:settings-tab-model");
  await app.waitFor("id:model-member-readonly");
  expect(app.shows("id:router-key-input")).toBe(false);
  await app.press("id:settings-close");
  await app.waitFor("id:settings-panel", { state: "gone" });
});

test("桌面：审批顺手放权支持「仅 30 分钟免批」，只发一次放权请求且带 ttlMinutes=30", async () => {
  const coding = {
    taskId: "task_code",
    status: "suspended",
    suspendedReason: "approval",
    createdAt: Date.now(),
    pendingApprovals: ["tu_code"],
    spec: {
      messages: [
        { role: "user", content: "帮我改项目代码" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_code", name: "code_agent", input: { engine: "kimi", mode: "edit", cwd: "/Users/migor/proj", task: "改代码" } }] },
      ],
    },
  };
  const { routes } = fakeSuperdesk({ records: [coding as never] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_code");
  await app.press("id:task-task_code");
  await app.waitFor("id:approval-quick-trust");
  await app.press("id:approval-quick-trust");
  await app.waitFor("id:approval-quick-trust-confirm-30m");
  await app.press("id:approval-quick-trust-confirm-30m");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url.endsWith("/gateway/trust") && (r.body ?? "").includes('"ttlMinutes":30')),
  );
  expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/approve")).length).toBe(0);
});

test("桌面：详情菜单「编辑后重派」把原始 taskText 填回输入框且不自动发送新任务", async () => {
  const original = "原始完整要求：把这段季度总结润色成正式的商务邮件，保留数据表格";
  const base = {
    ...doneRecord(),
    taskId: "task_edit_redispatch",
    customTitle: "改过的短标题",
    taskText: original,
    spec: {
      messages: [{ role: "user", content: original }],
      options: { blackboard: { taskText: original, botId: "writer" } },
    },
  };
  const { routes } = fakeSuperdesk({ records: [base] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_edit_redispatch");
  await app.press("id:task-task_edit_redispatch");
  await app.waitFor("id:task-more");
  const before = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).length;

  await app.press("id:task-more");
  await app.waitFor("id:more-redispatch-edit");
  await app.press("id:more-redispatch-edit");
  await app.waitUntil(() => app.value("id:dispatch") === original);
  expect(app.value("id:dispatch")).toBe(original);
  expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).length).toBe(before);
});
