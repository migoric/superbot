import { expect, test } from "nsh/test";
import {
  BASE,
  doneRecord,
  builtinBots,
  multiRecord,
  fakeSuperdesk,
  phone,
  roundtableSeed
} from "./harness";
test("手机：列表里挂着审批的卡片直接带批准按钮，点了就打 /approve", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  expect(app.texts()).toContain("点击元素 e02 · 打开写邮件按钮（需用户批准）");
  await app.press("role:button[批准]");
  await app.waitFor("text:点击元素 e02 · 打开写邮件按钮（需用户批准）", { state: "gone" });
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/approve"));
  expect(req?.url).toBe(`${BASE}/tasks/task_wait/approve`);
  expect(req?.body).toContain('"tu_click":true');
  expect(req?.body).toContain('"decidedBy":"phone"');
});

test("手机：点卡片进整页详情，返回回到列表", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  expect(app.shows("id:phone-back")).toBe(false);
  await app.press("id:phone-task-task_wait");
  await app.waitFor("id:phone-back");
  await app.waitFor("text:需要你批准");
  expect(app.texts()).toContain("读取当前界面");
  await app.press("id:phone-back");
  await app.waitFor("id:phone-back", { state: "gone" });
  expect(app.shows("text:全部")).toBe(true);
});

test("手机：底部派活栏 POST /dispatch，新任务出现在列表", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch");
  await app.type("id:dispatch", "帮我查清楚 NSH 文档写了什么");
  await app.press("role:button[派活]");
  await app.waitFor("text:帮我查清楚 NSH 文档写了什么");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(req?.body).toBe(JSON.stringify({ task: "帮我查清楚 NSH 文档写了什么", source: "botfloor" }));
});

test("手机：连不上时显示未连接和空状态", async () => {
  const app = await phone({ [`GET ${BASE}/board`]: { error: "offline" } });
  await app.waitFor("id:phone-offline-banner");
  expect(app.texts().some((t) => t.includes("未连接本地服务（http://127.0.0.1:8788）"))).toBe(true);
  expect(app.texts()).toContain("连不上本地服务");
});

test("手机：会话模式在详情里显示专员会话与回报", async () => {
  const { routes } = fakeSuperdesk({ records: [multiRecord()] });
  const app = await phone(routes);
  await app.waitFor("text:调研 NSH 动效再整理成周报");
  await app.press("id:phone-task-task_multi");
  await app.waitFor("id:phone-back");
  await app.press("id:detail-mode-session");
  await app.waitFor("text:周报成稿：本周三条进展。");
  expect(app.shows("text:2 位专员 · 2 段专员会话")).toBe(true);
  expect(app.texts()).toContain("独立会话");
  await app.press("id:detail-mode-doc");
  await app.waitFor("text:步骤");
});

test("手机：头部「快捷派活」打开浮层，一句话实时分工并 POST /dispatch（source=botfloor-quick）", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.press("id:phone-quick");
  await app.waitFor("id:quick-input");
  await app.type("id:quick-input", "把这句话翻译成英文：今天心情很好");
  await app.waitFor("text:预计分工");
  expect(app.shows("text:信雅")).toBe(true);
  await app.press("id:quick-send");
  await app.waitFor("id:quick-input", { state: "gone" });
  await app.waitFor("text:把这句话翻译成英文：今天心情很好");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(req?.body).toBe(JSON.stringify({ task: "把这句话翻译成英文：今天心情很好", source: "botfloor-quick" }));
});

test("手机：输入「以后……」显示长期规矩提示，输入「每天早上 9 点……」显示定时自动化", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch");
  await app.type("id:dispatch", "以后翻译都保留术语");
  await app.waitFor("id:phone-special");
  expect(app.texts()).toContain("记成 信雅 的长期规矩 · 以后每次开工都带上");
  await app.press("role:button[派活]");
  // 派出成功后 Dock 自动收回圆「+」，再次点按展开
  await app.waitFor("id:dispatch", { state: "gone" });
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch");
  await app.type("id:dispatch", "每天早上 9 点，把昨天的工作区改动汇总成几句话发给我");
  await app.waitFor("text:定时自动化 · 每天 09:00 到点自己开工");
});

test("手机：管理页能删专员规矩和定时任务，底部双 Tab 切换自如", async () => {
  const bots = builtinBots().map((b) =>
    b.id === "translator" ? { ...b, rules: [{ id: "rule_1", text: "翻译保留术语不要意译", createdAt: 1 }] } : b,
  );
  const { routes } = fakeSuperdesk({
    bots,
    automations: [
      {
        id: "auto_m",
        title: "晨报汇总",
        botId: null,
        schedule: { freq: "daily", hour: 9, minute: 0 },
        human: "每天 09:00",
        enabled: true,
        createdAt: 1,
        lastRunAt: null,
        lastTaskId: null,
        nextRunAt: Date.now() + 3600_000,
      },
    ],
  });
  const app = await phone(routes);
  await app.waitFor("id:phone-nav-manage");
  await app.press("id:phone-nav-manage");
  await app.waitFor("id:phone-manage-row-bots");
  await app.press("id:phone-manage-row-bots");
  await app.waitFor("id:phone-bot-rules-translator");
  await app.press("id:phone-bot-rules-translator");
  await app.waitFor("id:phone-rule-del-rule_1");
  await app.press("id:phone-rule-del-rule_1");
  await app.waitFor("text:翻译保留术语不要意译", { state: "gone" });
  expect(app.requests().some((r) => r.method === "DELETE" && r.url.endsWith("/bots/translator/rules/rule_1"))).toBe(true);

  await app.press("id:phone-manage-back");
  await app.waitFor("id:phone-manage-row-auto");
  await app.press("id:phone-manage-row-auto");
  await app.waitFor("id:phone-auto-del-auto_m");

  // 原生二次确认：第一次选「取消」不删；第二次选「删除」才发 DELETE
  app.onDialog(() => null);
  await app.press("id:phone-auto-del-auto_m");
  expect(app.shows("id:phone-auto-del-auto_m")).toBe(true);
  expect(app.requests().some((r) => r.method === "DELETE" && r.url.endsWith("/automations/auto_m"))).toBe(false);

  app.onDialog((d) => (d.buttons.includes("删除") ? "删除" : null));
  await app.press("id:phone-auto-del-auto_m");
  await app.waitFor("id:phone-auto-del-auto_m", { state: "gone" });
  expect(app.requests().some((r) => r.method === "DELETE" && r.url.endsWith("/automations/auto_m"))).toBe(true);
});

test("应用更名：手机顶栏显示 SuperBot，不再显示旧名 BotFloor", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.waitFor("id:phone-quick");
  expect(app.texts()).toContain("SuperBot");
  expect(app.texts()).not.toContain("BotFloor");
});

test("手机：管理页权限记录里可二次确认开启工具免审批", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.waitFor("id:phone-nav-manage");
  await app.press("id:phone-nav-manage");
  await app.waitFor("id:phone-manage-row-gov");
  await app.press("id:phone-manage-row-gov");
  await app.wheel("id:phone-manage-scroll", { y: 700 });
  await app.waitFor("id:phone-trust-toggle-screen_click");
  await app.press("id:phone-trust-toggle-screen_click");
  await app.waitFor("id:phone-trust-confirm-screen_click");
  expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/gateway/trust")).length).toBe(0);
  await app.press("id:phone-trust-confirm-screen_click");
  await app.waitFor("text:1 项已放权");
  const reqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/gateway/trust"));
  expect(reqs.length).toBe(1);
  expect(reqs[0]?.body).toBe(JSON.stringify({ tool: "screen_click", enabled: true }));
});

test("手机：圆桌详情走完整圆桌面板不裸显 Markdown，底部可接着交代", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord(), roundtableSeed()] });
  const app = await phone(routes);
  await app.waitFor("id:phone-task-rt_seed");
  await app.press("id:phone-task-rt_seed");
  await app.waitFor("id:delib-panel");
  expect(app.texts()).not.toContain("## 共识");
  await app.waitFor("id:followup-input");
  await app.type("id:followup-input", "把未决分歧浓缩成一句人话");
  await app.press("id:followup-send");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  const reqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  const last = JSON.parse(reqs[reqs.length - 1]?.body ?? "{}") as { contextId?: string; source?: string };
  expect(last.contextId).toBe("rt_seed");
  expect(last.source).toBe("followup");
});

test("手机：派活栏「圆桌」开关派活带上 deliberate", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:phone-deliberate");
  await app.press("id:phone-deliberate");
  await app.type("id:dispatch", "新品首发该先内测还是直接公测？");
  await app.press("role:button[派活]");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  const reqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  const last = JSON.parse(reqs[reqs.length - 1]?.body ?? "{}") as { deliberate?: boolean; task?: string };
  expect(last.deliberate).toBe(true);
  expect(last.task).toBe("新品首发该先内测还是直接公测？");
});

test("手机：连接页先测试 Mac 地址与密钥，失败不改地址，成功保存配对", async () => {
  const fake = fakeSuperdesk();
  const LAN = "http://192.168.31.116:8788";
  const mirror = Object.fromEntries(Object.entries(fake.routes).map(([key, value]) => [key.split(BASE).join(LAN), value]));
  const app = await phone({ ...fake.routes, ...mirror });
  await app.waitFor("id:phone-connection-open");
  await app.press("id:phone-connection-open");
  await app.waitFor("id:phone-connection-panel");

  await app.clear("id:phone-api-base-input");
  await app.type("id:phone-api-base-input", "http://192.168.31.200:8788");
  await app.type("id:phone-api-key-input", "sbp_wrong_key");
  await app.press("id:phone-connection-save");
  await app.waitFor("id:phone-connection-feedback");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("未连接：")));
  expect(app.texts().some((t) => t.includes("已连接 http://192.168.31.200"))).toBe(false);

  await app.clear("id:phone-api-base-input");
  await app.type("id:phone-api-base-input", LAN);
  await app.clear("id:phone-api-key-input");
  await app.type("id:phone-api-key-input", "sbp_correct_pair_key");
  await app.press("id:phone-connection-save");
  await app.waitFor(`text:已连接 ${LAN}，地址和密钥已保存在这台手机。`);

  // 恢复默认地址，避免同一测试进程后续用例继承局域网地址。
  await app.clear("id:phone-api-base-input");
  await app.type("id:phone-api-base-input", BASE);
  await app.clear("id:phone-api-key-input");
  await app.press("id:phone-connection-save");
  await app.waitFor(`text:已连接 ${BASE}，地址和密钥已保存在这台手机。`);
});

test("手机新交互：圆「+」展开非模态扇形与免打字速派，点速派一键派出后可收回单条 Dock", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.waitFor("id:phone-task-task_wait");
  // 默认收起态：只有单条玻璃 Dock，没有底部输入条
  expect(app.shows("id:dispatch")).toBe(false);

  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch");
  await app.waitFor("id:phone-fan-type");
  await app.waitFor("id:phone-fan-team");
  await app.waitFor("id:phone-quick-intent-1");

  // 非模态：扇形展开时背景审批卡依然在屏可见
  expect(app.shows("id:phone-task-task_wait")).toBe(true);

  await app.press("id:phone-quick-intent-1");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  const req = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).pop();
  expect(req?.body).toContain("待批准");
});

test("手机新交互：扇形切「点将」不弹键盘，点选玩偶组队后以真实 botIds 派活", async () => {
  const { routes } = fakeSuperdesk();
  const app = await phone(routes);
  await app.waitFor("id:phone-dock-plus");
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:phone-fan-team");
  await app.press("id:phone-fan-team");
  await app.waitFor("id:phone-casting-card");

  await app.press("id:phone-cast-research");
  await app.press("id:phone-cast-writer");
  await app.waitFor("text:接力：知微 → 主笔");

  // 在底部唯一 Input 输入交代，派出后请求体携带结构化 botIds
  await app.type("id:dispatch", "查一下本周进展并写成简报");
  await app.press("id:phone-dock-send");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  const req = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).pop();
  const body = JSON.parse(req?.body ?? "{}") as { botIds?: string[]; deliberate?: boolean };
  expect(body.botIds).toEqual(["research", "writer"]);
  expect(body.deliberate).toBeUndefined();
});

test("手机新交互：底部四 Tab 切换专员网格、自动化与管理分组，点将卡在无展开时隐藏", async () => {
  const { routes } = fakeSuperdesk({
    automations: [
      {
        id: "auto_nav",
        title: "每日晨报",
        botId: null,
        schedule: { freq: "daily", hour: 9, minute: 0 },
        human: "每天 09:00",
        enabled: true,
        createdAt: 1,
        lastRunAt: null,
        lastTaskId: null,
        nextRunAt: Date.now() + 3600_000,
      },
    ],
  });
  const app = await phone(routes);
  await app.waitFor("id:phone-nav-bots");
  await app.press("id:phone-nav-bots");
  await app.waitFor("id:phone-bots-card-coder");
  await app.press("id:phone-bots-card-coder");
  await app.waitFor("id:phone-bot-profile-dispatch");
  await app.press("id:phone-bot-profile-dispatch");
  await app.waitFor("id:dispatch");

  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch", { state: "gone" });
  await app.press("id:phone-nav-automations");
  await app.waitFor("id:phone-auto-toggle-auto_nav");

  await app.press("id:phone-nav-manage");
  await app.waitFor("id:phone-manage-row-conn");
  await app.press("id:phone-manage-row-conn");
  await app.waitFor("id:phone-connection-panel");
  await app.press("id:phone-manage-back");
  await app.waitFor("id:phone-manage-row-bots");

  await app.press("id:phone-nav-tasks");
  await app.waitFor("id:phone-task-task_wait");
});
