import { expect, test } from "nsh/test";
import {
  BASE,
  doneRecord,
  waitingRecord,
  builtinBots,
  fakeSuperdesk,
  desktop,
  roundtableSeed,
  FakeRecord
} from "./harness";
test("桌面：⇧⌘Space 唤起快捷派活，起手式填空 + 实时预判分工，⏎ 直接派活", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.keyboard.press("shift+mod+space");
  await app.waitFor("id:quick-input");
  await app.waitFor("text:起手式");
  await app.press("id:quick-tpl-multi");
  // /route 预判：知微 → 主笔，两步、无需批准
  await app.waitFor("text:预计分工");
  expect(app.texts()).toContain("知微");
  expect(app.texts()).toContain("主笔");
  await app.waitFor("text:无需批准");
  await app.press("id:quick-send");
  await app.waitFor("id:quick-input", { state: "gone" });
  await app.waitFor("text:帮我调研 NSH 的动效写法，再整理成一份周报");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(req?.body).toBe(JSON.stringify({ task: "帮我调研 NSH 的动效写法，再整理成一份周报", source: "botfloor-quick" }));
});

test("桌面：自动化视图一句话建定时任务，可暂停、立即跑一次、删除", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.press("id:nav-automations");
  await app.waitFor("id:automations-seg-schedule");
  await app.waitFor("id:automation-empty");
  await app.type("id:automation-input", "每天早上 9 点，把昨天的工作区改动汇总成几句话发给我");
  // 建前预览：一句话被 /route 听成「做什么 / 运行时间 / 交给谁」，核对再建
  await app.waitFor("id:automation-preview");
  expect(app.texts()).toContain("做什么");
  expect(app.texts()).toContain("运行时间");
  expect(app.texts()).toContain("交给谁");
  expect(app.texts()).toContain("每天 09:00");
  await app.press("id:automation-create");
  await app.waitFor("id:automation-auto_0");
  await app.waitFor("id:automation-preview", { state: "gone" });
  const created = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/automations"));
  expect(created?.body).toBe(JSON.stringify({ text: "每天早上 9 点，把昨天的工作区改动汇总成几句话发给我" }));
  expect(app.texts()).toContain("把昨天的工作区改动汇总成几句话发给我");
  expect(app.texts()).toContain("每天 09:00");
  expect(app.texts()).toContain("中枢自动分工");
  // 暂停
  await app.press("id:automation-toggle-auto_0");
  await app.waitFor("text:已暂停");
  const toggle = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/automations/auto_0/toggle"));
  expect(toggle?.body).toBe(JSON.stringify({ enabled: false }));
  // 立即跑一次：跳回任务工作区并选中新任务
  await app.press("id:automation-run-auto_0");
  await app.waitFor("text:主笔已经写好（mock）：把昨天的工作区改动汇总成几句话发给我");
  expect(app.shows("id:dispatch")).toBe(true);
  const run = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/automations/auto_0/run"));
  expect(run !== undefined).toBe(true);
  // 回到自动化列表删除
  await app.press("id:nav-automations");
  await app.waitFor("id:automation-auto_0");
  await app.press("id:automation-delete-auto_0");
  await app.waitFor("text:确认删除");
  expect(app.requests().some((r) => r.method === "DELETE")).toBe(false);
  await app.press("id:automation-delete-auto_0");
  await app.waitFor("id:automation-empty");
  const del = app.requests().find((r) => r.method === "DELETE" && r.url.endsWith("/automations/auto_0"));
  expect(del !== undefined).toBe(true);
});

test("桌面：自动化听不出时间时把服务端的说明红字显示，不假装建好了", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.press("id:nav-automations");
  await app.waitFor("id:automation-empty");
  await app.type("id:automation-input", "有空的时候帮我整理一下周报");
  await app.press("id:automation-create");
  await app.waitFor("id:automation-error");
  expect(app.texts()).toContain("没听出时间：试着说「每天早上 9 点，把昨天的工作区改动汇总成几句话发给我」");
  expect(app.shows("id:automation-auto_0")).toBe(false);
});

test("桌面：快捷派活说「以后……」显示长期规矩提示、按钮变「记下」，派活后记进信雅的档案", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.keyboard.press("shift+mod+space");
  await app.waitFor("id:quick-input");
  await app.type("id:quick-input", "以后翻译都保留术语，不要意译");
  await app.waitFor("id:quick-plan-rule");
  expect(app.texts()).toContain("记成 信雅 的规矩");
  expect(app.texts()).toContain("以后每次开工都带上 · 翻译都保留术语，不要意译");
  expect(app.texts()).toContain("记下");
  await app.press("id:quick-send");
  await app.waitFor("id:quick-input", { state: "gone" });
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(req?.body).toBe(JSON.stringify({ task: "以后翻译都保留术语，不要意译", source: "botfloor-quick" }));
  await app.waitFor("text:以后翻译都保留术语，不要意译");
  // 蜂巢里信雅的档案多了一条长期规矩
  await app.press("id:nav-hive");
  await app.waitFor("text:全部专员");
  await app.press("id:hive-cell-translator");
  await app.waitFor("id:hive-detail");
  await app.waitFor("text:翻译都保留术语，不要意译");
  expect(app.texts()).toContain("1 条");
});

test("桌面：快捷派活说「每天早上 9 点……」显示定时自动化提示、按钮变「建自动化」，建好后出现在自动化视图", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.keyboard.press("shift+mod+space");
  await app.waitFor("id:quick-input");
  await app.type("id:quick-input", "每天早上 9 点，把昨天的工作区改动汇总成几句话发给我");
  await app.waitFor("id:quick-plan-automate");
  expect(app.texts()).toContain("定时自动化");
  expect(app.texts()).toContain("每天 09:00 自动开工");
  expect(app.texts()).toContain("建自动化");
  await app.press("id:quick-send");
  await app.waitFor("id:quick-input", { state: "gone" });
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(req?.body).toBe(
    JSON.stringify({ task: "每天早上 9 点，把昨天的工作区改动汇总成几句话发给我", source: "botfloor-quick" }),
  );
  await app.press("id:nav-automations");
  await app.waitFor("id:automation-auto_0");
  expect(app.texts()).toContain("每天 09:00");
});

test("桌面：派活卡把「以后……」和「每天早上 9 点……」收成一行，重复任务给出查重提示", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  // 规矩
  await app.type("id:dispatch", "以后翻译都保留术语，不要意译");
  await app.waitFor("id:composer-special");
  expect(app.texts()).toContain("记成 信雅 的长期规矩");
  expect(app.texts()).toContain("以后每次开工都带上");
  expect(app.texts()).toContain("记下");
  await app.press("role:button[记下]");
  await app.waitFor("text:以后翻译都保留术语，不要意译");
  // 自动化
  await app.type("id:dispatch", "每天早上 9 点，把昨天的工作区改动汇总成几句话发给我");
  await app.waitFor("text:定时自动化 · 每天 09:00");
  expect(app.texts()).toContain("把昨天的工作区改动汇总成几句话发给我 · 到点自己开工");
  expect(app.texts()).toContain("建自动化");
  await app.press("role:button[建自动化]");
  await app.waitFor("text:好，已建好自动化：每天 09:00 —— 把昨天的工作区改动汇总成几句话发给我。到点我会自己开工。");
  const dispatched = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(dispatched.at(-1)?.body).toBe(
    JSON.stringify({ task: "每天早上 9 点，把昨天的工作区改动汇总成几句话发给我", source: "botfloor" }),
  );
  // 查重：和挂起的「给李伟回复报价邮件」一模一样
  await app.type("id:dispatch", "给李伟回复报价邮件");
  await app.waitFor("id:composer-dup");
  expect(app.texts()).toContain("和正在跑的「给李伟回复报价邮件」很像 · 可能重复开工");
});

test("桌面：打开「圆桌」开关后预判多位上桌专员，派发带 deliberate 并展示分轮交锋与中枢定稿", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:composer-deliberate");
  await app.press("id:composer-deliberate");
  await app.waitFor("text:交锋后中枢定稿");
  await app.type("id:dispatch", "个人 AI 工作台先做审批台还是同事圈");
  await app.press("role:button[开圆桌]");
  await app.waitFor("id:delib-panel");
  expect(app.texts().some((t) => t.includes("知微的提案1"))).toBe(true);
  expect(app.texts().some((t) => t.includes("信雅的质询3"))).toBe(true);
  expect(app.texts()).toContain("共识");
  expect(app.texts()).toContain("分歧与取舍");
  expect(app.texts()).toContain("建议行动");
  expect(app.texts()).not.toContain("## 共识");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(req?.body).toContain('"deliberate":true');
  // 派完圆桌开关自动复位，下一次普通派活不会误开圆桌
  await app.type("id:dispatch", "帮我写一句周报");
  await app.waitFor("role:button[派活]");
});

test("桌面：直接说「圆桌探讨」关键词也会自动触发，并在详情里摆出点名反驳的发言原文", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:dispatch");
  await app.type("id:dispatch", "圆桌探讨一下：先做审批台还是同事圈");
  await app.press("role:button[开圆桌]");
  await app.waitFor("id:delib-panel");
  expect(app.texts().some((t) => t.includes("信雅的质询3"))).toBe(true);
  expect(app.texts()).toContain("圆桌探讨");
  expect(app.texts()).toContain("各自独立判断，先不互相带偏");
  await app.press("id:delib-copy");
  await app.waitFor("text:已复制");
});

test("桌面：自选上桌席位限制 2–5 位且排除本机/代码专员，预览与派活都带上所选 botIds", async () => {
  const { routes } = fakeSuperdesk({
    bots: [
      ...builtinBots(),
      { id: "bot_ops_copy", name: "小核", role: "事实核查", brief: "核查事实与数据。", hue: 4, kind: "text", builtin: false },
    ],
  });
  const app = await desktop(routes);
  await app.waitFor("id:composer-deliberate");
  await app.press("id:composer-deliberate");
  await app.press("id:composer-deliberate-seats-toggle");
  await app.waitFor("id:composer-deliberate-seats");
  expect(app.shows("id:composer-seat-ops")).toBe(false);
  expect(app.shows("id:composer-seat-coder")).toBe(false);
  // 取消信雅：知微/主笔/自建小核上场前先只留 2 人时测试下限保护
  await app.press("id:composer-seat-translator");
  await app.waitFor("text:勾选上桌专员（2–5 位 · 已选 2 位）");
  // 2 位时再取消其中 1 位会被拦下并给出提示
  await app.press("id:composer-seat-research");
  await app.waitFor("text:圆桌至少留 2 位专员上桌");
  // 加选自建专员小核，再补回信雅（共 3 位：知微、主笔、小核）
  await app.press("id:composer-seat-bot_ops_copy");
  await app.waitFor("text:勾选上桌专员（2–5 位 · 已选 3 位）");
  await app.type("id:dispatch", "团队该先做深还是铺宽？");
  await app.waitFor("text:交锋后中枢定稿");
  await app.press("role:button[开圆桌]");
  await app.waitFor("id:delib-panel");
  const reqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  const last = JSON.parse(reqs[reqs.length - 1]?.body ?? "{}") as { botIds?: string[]; deliberate?: boolean };
  expect(last.deliberate).toBe(true);
  expect(last.botIds).toEqual(["research", "writer", "bot_ops_copy"]);
  expect(app.texts().some((t) => t.includes("小核的提案"))).toBe(true);
  expect(app.texts().some((t) => t.includes("信雅的提案"))).toBe(false);
  // 自选席位在派完后保留，可一键恢复默认三席
  await app.press("id:composer-deliberate");
  await app.waitFor("text:已选 3 席");
  if (!app.shows("id:composer-deliberate-seats")) {
    await app.press("id:composer-deliberate-seats-toggle");
  }
  await app.waitFor("id:composer-deliberate-seats-reset");
  await app.press("id:composer-deliberate-seats-reset");
  await app.waitFor("text:选席位");
  expect(app.shows("id:composer-deliberate-seats-reset")).toBe(false);
});

test("桌面：开着圆桌开关说「以后……」会自动让位给规矩，按钮显示「记下」", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:composer-deliberate");
  await app.press("id:composer-deliberate");
  await app.type("id:dispatch", "以后翻译都保留术语");
  await app.waitFor("role:button[记下]");
  expect(app.shows("id:composer-special")).toBe(true);
  await app.press("role:button[记下]");
  await app.waitFor("text:记下了：翻译都保留术语。以后每次开工都会带上这条规矩。");
});

test("桌面：定时没听出几点时把服务端 400 原因摆在派活框上方，连接不误判离线", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:dispatch");
  await app.type("id:dispatch", "每天早上整理一下桌面文件");
  await app.waitFor("role:button[建自动化]");
  await app.press("role:button[建自动化]");
  await app.waitFor("id:dispatch-error");
  expect(app.texts().some((t) => t.includes("没听出几点执行"))).toBe(true);
  expect(app.shows(`text:未连接本地服务（${BASE}）`)).toBe(false);
});

test("桌面：圆桌定稿卡可「按建议行动派活」与「再辩一轮」，都带 contextId 与原席位", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord(), waitingRecord(), roundtableSeed()] });
  const app = await desktop(routes);
  await app.waitFor("id:task-rt_seed");
  await app.press("id:task-rt_seed");
  await app.waitFor("id:delib-dispatch-actions");
  await app.wheel("id:detail-scroll", { y: 2200 });
  await app.press("id:delib-dispatch-actions");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  let reqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  const first = JSON.parse(reqs[reqs.length - 1]?.body ?? "{}") as { task?: string; contextId?: string; source?: string };
  expect(first.task ?? "").toContain("先做一键通过");
  expect(first.contextId).toBe("rt_seed");
  expect(first.source).toBe("followup");

  await app.press("id:task-rt_seed");
  await app.waitFor("id:delib-debate-more");
  await app.wheel("id:detail-scroll", { y: 2200 });
  await app.press("id:delib-debate-more");
  await app.waitUntil(() => {
    const rs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
    if (rs.length < 2) return false;
    const last = JSON.parse(rs[rs.length - 1]?.body ?? "{}") as { source?: string };
    return last.source === "roundtable-more";
  });
  reqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  const second = JSON.parse(reqs[reqs.length - 1]?.body ?? "{}") as {
    deliberate?: boolean;
    botIds?: string[];
    contextId?: string;
  };
  expect(second.deliberate).toBe(true);
  expect(second.botIds).toEqual(["research", "writer", "translator"]);
  expect(second.contextId).toBe("rt_seed");
});

test("桌面：定时卡片点「上次结果」清掉筛选直达原任务详情", async () => {
  const autoTask: FakeRecord = {
    ...doneRecord(),
    taskId: "task_auto_1",
    createdAt: 50000,
    source: "automation",
    spec: { messages: [{ role: "user", content: "汇总今天的客户邮件" }] },
    result: { finalText: "今日邮件汇总已完成（共 3 封）。" },
  };
  const { routes } = fakeSuperdesk({
    records: [doneRecord(), autoTask, waitingRecord()],
    automations: [
      {
        id: "auto_seed",
        title: "晨报汇总",
        botId: null,
        schedule: { freq: "daily", hour: 9, minute: 0 },
        human: "每天 09:00",
        enabled: true,
        createdAt: 1,
        lastRunAt: 55000,
        lastTaskId: "task_auto_1",
        lastStatus: "succeeded",
        nextRunAt: Date.now() + 3600_000,
      },
    ],
  });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_done");
  await app.keyboard.press("mod+2");
  await app.press("id:nav-automations");
  await app.waitFor("id:automation-last-auto_seed");
  await app.press("id:automation-last-auto_seed");
  await app.waitFor("text:今日邮件汇总已完成（共 3 封）。");
  expect(app.shows("id:task-task_auto_1")).toBe(true);
});

test("桌面：自动化结构化创建（interval）与再次编辑（回填不出 undefined），并展示运行记录与异常提示", async () => {
  const seedAuto = {
    id: "auto_seed",
    title: "每晚汇总工作区改动",
    human: "每天 21:00",
    enabled: false,
    botId: "research",
    schedule: { freq: "daily", hour: 21, minute: 0 },
    nextRunAt: null,
    lastRunAt: 1700000000000,
    lastTaskId: "task_done",
    consecutiveFailures: 3,
    needsAttention: true,
    missedCount: 2,
    runs: [{ taskId: "task_done", at: 1700000000000, trigger: "auto", status: "succeeded", settled: true }],
  };
  const { routes } = fakeSuperdesk({ automations: [seedAuto] });
  const app = await desktop(routes);
  await app.waitFor("id:nav-automations");
  await app.press("id:nav-automations");

  await app.waitFor("id:automation-runs-auto_seed");
  expect(app.texts().some((t) => t.includes("自动暂停") || t.includes("连续失败"))).toBe(true);
  await app.press("id:automation-runs-auto_seed");
  await app.waitFor("id:automation-run-item-0");

  await app.press("id:automation-advanced-toggle");
  await app.waitFor("id:automation-title-input");
  await app.type("id:automation-title-input", "汇总每日代码改动");
  await app.press("id:automation-preset-every30");
  await app.press("id:automation-bot-research");
  await app.press("id:automation-save-structured");
  await app.waitFor("id:automation-auto_1");
  const createReq = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/automations")).pop();
  const createBody = JSON.parse(createReq?.body ?? "{}") as {
    title?: string;
    botId?: string;
    schedule?: { freq?: string; intervalMinutes?: number };
  };
  expect(createBody.title).toBe("汇总每日代码改动");
  expect(createBody.botId).toBe("research");
  expect(createBody.schedule?.freq).toBe("interval");
  expect(createBody.schedule?.intervalMinutes).toBe(30);

  // 再编辑刚创建的 interval 任务：标题回填正确，改标题后走 PATCH
  await app.press("id:automation-edit-auto_1");
  await app.waitFor("id:automation-title-input");
  await app.clear("id:automation-title-input");
  await app.type("id:automation-title-input", "每半小时汇总代码改动");
  await app.press("id:automation-save-structured");
  await app.waitFor("text:每半小时汇总代码改动");
  const patchReq = app.requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/automations/auto_1")).pop();
  expect(patchReq !== undefined).toBe(true);
  const patchBody = JSON.parse(patchReq?.body ?? "{}") as { title?: string; schedule?: { freq?: string } };
  expect(patchBody.title).toBe("每半小时汇总代码改动");
  expect(patchBody.schedule?.freq).toBe("interval");
});

test("桌面：圆桌权衡建议可一键采纳，按推荐席位开圆桌派活", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:dispatch");
  await app.type("id:dispatch", "这个方案到底靠不靠谱要不要推进");
  await app.waitFor("id:composer-deliberate-suggest");
  await app.press("id:composer-deliberate-accept");
  await app.waitFor("id:composer-deliberate-suggest", { state: "gone" });
  await app.waitFor("id:composer-deliberate-seats-toggle");

  await app.press("role:button[开圆桌]");
  await app.waitUntil(() =>
    app.requests().some(
      (r) => r.method === "POST" && r.url.endsWith("/dispatch") && (r.body ?? "").includes('"deliberate":true'),
    ),
  );
  const req = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).pop();
  const body = JSON.parse(req?.body ?? "{}") as { botIds?: string[]; deliberate?: boolean };
  expect(body.deliberate).toBe(true);
  expect(body.botIds).toEqual(["research", "writer", "translator"]);
});

test("桌面：快捷浮层支持点名专员、切换圆桌席位与附文件", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:quick-open-top");
  await app.press("id:quick-open-top");
  await app.waitFor("id:quick-input");

  await app.press("id:quick-target-pick");
  await app.waitFor("id:quick-picker");
  await app.press("id:quick-pick-translator");
  await app.waitFor("id:quick-picker", { state: "gone" });
  await app.type("id:quick-input", "把这段话润色翻译");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url.endsWith("/route") && (r.body ?? "").includes('"botId":"translator"')),
  );

  await app.press("id:quick-deliberate");
  await app.waitFor("id:quick-seats-toggle");
  await app.press("id:quick-seats-toggle");
  await app.waitFor("id:quick-seats-panel");
  await app.press("id:quick-seat-writer");
  await app.waitFor("text:勾选上桌专员（2–5 位 · 已选 2 位）");
  await app.press("id:quick-seats-reset");
  await app.waitFor("text:勾选上桌专员（2–5 位 · 已选 3 位）");

  await app.paste("id:quick-input", { uris: ["file:///tmp/quick-brief.md"] });
  await app.waitFor("id:quick-attachment-chips");
  await app.press("id:quick-close");
  await app.waitFor("id:quick-input", { state: "gone" });
});
