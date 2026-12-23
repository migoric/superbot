import { expect, test } from "nsh/test";
import {
  doneRecord,
  waitingRecord,
  builtinBots,
  delegatedRecord,
  fakeSuperdesk,
  desktop,
  FakeBot
} from "./harness";
test("桌面：新建 bot 会 POST /bots，写盘后的名单里立刻出现它", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:小研");
  await app.press("id:bot-new");
  await app.waitFor("text:新建 bot");
  await app.type("id:bot-name", "小译");
  await app.type("id:bot-role", "翻译");
  await app.type("id:bot-brief", "把中英文材料互译，保留术语");
  await app.press("role:button[创建]");
  // 弹层里专属的字段标签消失 = 弹层关了（侧栏那个「新建 bot」按钮一直都在，不能拿它判断）
  await app.waitFor("text:它帮你做什么", { state: "gone" });
  await app.waitFor("text:小译");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/bots"));
  expect(req?.body).toContain('"name":"小译"');
  expect(req?.body).toContain('"role":"翻译"');
  expect(req?.body).toContain('"brief":"把中英文材料互译，保留术语"');
});

test("桌面：名字为空时新建表单拦下并提示，不发请求", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:小研");
  await app.press("id:bot-new");
  await app.waitFor("text:新建 bot");
  await app.type("id:bot-brief", "什么都不填先试一下");
  await app.press("role:button[创建]");
  await app.waitFor("text:先给它起个名字");
  expect(app.requests().some((r) => r.method === "POST" && r.url.endsWith("/bots"))).toBe(false);
});

test("桌面：自定义专员的任务归属从 delegate 的 botId 推出来", async () => {
  const bots = [
    ...builtinBots(),
    { id: "bot_x", name: "小译", role: "翻译", brief: "把中英文材料互译", hue: 4, kind: "text" as const, builtin: false },
  ];
  const { routes } = fakeSuperdesk({ records: [doneRecord(), waitingRecord(), delegatedRecord("bot_x")], bots });
  const app = await desktop(routes);
  await app.waitFor("text:把这段英文翻成中文");
  expect(app.texts()).toContain("小译");
  // 点开它：详情里的步骤名带上那位专员，而不是笼统的 delegate
  await app.press("id:task-task_custom");
  await app.waitFor("text:交给小译");
});

test("桌面：命令面板里的「新建 bot…」会打开新建对话框", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:小研");
  await app.press("id:open-palette-side");
  await app.waitFor("id:palette-input");
  await app.type("id:palette-input", "新建");
  await app.press("id:palette-new-bot");
  await app.waitFor("text:它帮你做什么");
  expect(app.shows("id:palette-input")).toBe(false);
});

test("桌面：侧栏「蜂巢」进入专员蜂窝，点小翻出档案，再从档案直接点名派活", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.press("id:nav-hive");
  await app.waitFor("text:TEAM · 团队协作");
  expect(app.shows("id:hive-cell-assistant")).toBe(true);
  expect(app.shows("id:hive-cell-research")).toBe(true);
  expect(app.shows("id:hive-cell-translator")).toBe(true);
  expect(app.shows("id:hive-new-bot")).toBe(true);
  // 点小翻：右侧从「此刻的蜂巢」换成专员档案
  await app.press("id:hive-cell-translator");
  await app.waitFor("id:hive-detail");
  expect(app.texts()).toContain("中英互译");
  expect(app.texts()).toContain("translator");
  expect(app.texts()).toContain("在独立上下文直接产出成品，不改本机");
  // 从档案直接派活：打开快捷派活，带着「点名小翻」
  await app.press("id:hive-dispatch");
  await app.waitFor("id:quick-input");
  expect(app.shows("text:指定交给 小翻")).toBe(true);
});

test("桌面：新建专员可以填「会的本事」，随 /bots 提交并在蜂巢档案里显示", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:小研");
  await app.press("id:bot-new");
  await app.waitFor("text:会的本事");
  await app.type("id:bot-name", "小译");
  await app.type("id:bot-role", "翻译");
  await app.type("id:bot-brief", "把中英文材料互译");
  await app.type("id:bot-skills", "中英互译，保留术语");
  await app.press("role:button[创建]");
  await app.waitFor("text:它帮你做什么", { state: "gone" });
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/bots"));
  expect(req?.body).toContain('"skills":["中英互译","保留术语"]');
  // 蜂巢里多了这位自建专员，点开档案能看到它的本事
  await app.press("id:nav-hive");
  await app.waitFor("text:TEAM · 团队协作");
  await app.press("id:hive-cell-bot_new_5");
  await app.waitFor("id:hive-detail");
  expect(app.texts()).toContain("中英互译");
  expect(app.texts()).toContain("保留术语");
});

test("桌面：蜂巢里点在飞任务直接跳回任务工作区并打开详情", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.press("id:nav-hive");
  await app.waitFor("text:TEAM · 团队协作");
  await app.waitFor("id:hive-task-task_wait");
  await app.press("id:hive-task-task_wait");
  await app.waitFor("text:需要你批准");
  expect(app.shows("text:大概交给")).toBe(false);
  expect(app.shows("id:dispatch")).toBe(true);
});

test("桌面：蜂巢档案显示助手设置与长期规矩，删规矩走 DELETE，编辑设置走 PATCH /bots/:id", async () => {
  const custom: FakeBot = {
    id: "bot_new_5",
    name: "小译",
    role: "翻译",
    brief: "把中英文材料互译",
    hue: 4,
    kind: "text",
    builtin: false,
    agent: "agentia",
    effort: "medium",
    workspace: "",
    rules: [{ id: "rule_1", text: "翻译都保留术语，不要意译", createdAt: 1 }],
  };
  const { routes } = fakeSuperdesk({ bots: [...builtinBots(), custom] });
  const app = await desktop(routes);
  await app.waitFor("text:小研");
  await app.press("id:nav-hive");
  await app.waitFor("text:TEAM · 团队协作");
  await app.press("id:hive-cell-bot_new_5");
  await app.waitFor("id:hive-detail");
  await app.waitFor("text:助手设置");
  expect(app.texts().some((t) => t.includes("Agentia · 推理中"))).toBe(true);
  expect(app.texts()).not.toContain("空间额度");
  expect(app.texts()).toContain("长期规矩");
  expect(app.texts()).toContain("1 条");
  expect(app.texts()).toContain("翻译都保留术语，不要意译");
  // 删掉这条规矩
  await app.press("id:rule-del-rule_1");
  await app.waitFor("id:rules-empty");
  const del = app.requests().find((r) => r.method === "DELETE" && r.url.endsWith("/bots/bot_new_5/rules/rule_1"));
  expect(del !== undefined).toBe(true);
  // 编辑设置：改推理强度与本事的标签，不再提交假的工作区/额度字段
  await app.press("id:bot-edit");
  await app.waitFor("text:编辑专员");
  await app.press("id:bot-effort-high");
  await app.clear("id:bot-skills");
  await app.type("id:bot-skills", "合同审校，术语统一");
  await app.press("role:button[保存]");
  await app.waitFor("text:它帮你做什么", { state: "gone" });
  const patch = app.requests().find((r) => r.method === "PATCH" && r.url.endsWith("/bots/bot_new_5"));
  expect(patch?.body).toContain('"effort":"high"');
  expect(patch?.body).toContain('"skills":["合同审校","术语统一"]');
  expect(patch?.body).not.toContain('"workspace"');
  expect(patch?.body).not.toContain('"quota"');
  await app.waitFor("text:合同审校");
});

test("桌面：助手市场浮层添加内容团 → POST /market/install，蜂巢多出三位专员，组长可以调用成员", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:小研");
  await app.press("id:market-open");
  await app.waitFor("text:MARKET · 助手市场");
  await app.waitFor("id:market-team-content");
  expect(app.texts()).toContain("内容团");
  expect(app.texts()).toContain("组长");
  expect(app.texts()).toContain("小助带队分活");
  // 分段标签：默认在「助手团」，单个助手要切到「单个助手」才显示
  expect(app.shows("id:market-single-meeting")).toBe(false);
  await app.press("id:market-tab-single");
  await app.waitFor("id:market-single-meeting");
  expect(app.shows("id:market-team-content")).toBe(false);
  await app.press("id:market-tab-team");
  await app.waitFor("id:market-team-content");
  await app.press("id:market-install-content");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/market/install"));
  expect(req?.body).toBe(JSON.stringify({ kind: "team", id: "content" }));
  // 装好之后市场里标成「已在蜂巢」
  await app.waitFor("text:已在蜂巢");
  expect(app.shows("id:market-install-content")).toBe(false);
  await app.press("id:market-close");
  await app.waitFor("id:market-team-content", { state: "gone" });
  // 蜂巢里多了小选、小核、小润；组长小选档案里能点「可以调用」跳到成员
  await app.press("id:nav-hive");
  await app.waitFor("text:TEAM · 团队协作");
  expect(app.shows("id:hive-cell-bot_new_5")).toBe(true);
  await app.press("id:hive-cell-bot_new_5");
  await app.waitFor("id:hive-detail");
  expect(app.texts()).toContain("小选");
  expect(app.shows("id:can-call-bot_new_6")).toBe(true);
  expect(app.shows("id:can-call-bot_new_7")).toBe(true);
  await app.press("id:can-call-bot_new_6");
  await app.waitFor("text:事实核查");
  expect(app.texts()).toContain("小核");
});

test("桌面：助手市场有助手团/单个助手分段、搜索，以及「自己建一个」入口", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:小研");
  await app.press("id:market-open");
  await app.waitFor("id:market-team-content");
  expect(app.texts()).toContain("3 个助手");
  // 搜「会议」：助手团里没有，给一句空态；切到单个助手能看到会议纪要
  await app.type("id:market-search", "会议");
  await app.waitFor("text:助手团里没找到「会议」——换个词，或者自己建一个。");
  await app.press("id:market-tab-single");
  await app.waitFor("id:market-single-meeting");
  expect(app.shows("id:market-team-content")).toBe(false);
  // 「没找到想要的？自己建一个」→ 关掉市场、打开新建表单
  await app.press("id:market-create-own");
  await app.waitFor("id:bot-name");
  await app.waitFor("id:market-single-meeting", { state: "gone" });
  await app.press("role:button[取消]");
  await app.waitFor("text:它帮你做什么", { state: "gone" });
  // 新建表单里「去助手市场挑现成的」反过来打开市场，且市场重置回助手团分段
  await app.press("id:bot-new");
  await app.waitFor("id:bot-name");
  await app.press("id:bot-open-market");
  await app.waitFor("id:market-team-content");
  expect(app.shows("id:market-single-meeting")).toBe(false);
});

test("桌面：文本里 @小翻 直接按点名预判，派活时把原句交给 superdesk 识别 @", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.type("id:dispatch", "@小翻 把这句话翻译成英文：今天心情很好");
  await app.waitFor("text:大概交给 小翻");
  await app.press("role:button[派活]");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/dispatch"));
  expect(req?.body).toBe(JSON.stringify({ task: "@小翻 把这句话翻译成英文：今天心情很好", source: "botfloor" }));
  await app.waitFor("text:已交给小翻处理（mock 脚本回复）。");
});

test("桌面：命令面板能切到自动化视图、打开助手市场", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:给李伟回复报价邮件");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-input");
  await app.type("id:palette-input", "自动化");
  await app.waitFor("id:palette-view-automations");
  await app.press("id:palette-view-automations");
  await app.waitFor("text:AUTOMATIONS · 定时任务");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-input");
  await app.type("id:palette-input", "助手市场");
  await app.waitFor("id:palette-market");
  await app.press("id:palette-market");
  await app.waitFor("text:MARKET · 助手市场");
});

test("桌面：内置专员编辑保存只 PATCH 真实生效的 brief/skills/effort/hue，不改名字也不传假工作区", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:nav-hive");
  await app.press("id:nav-hive");
  await app.waitFor("id:hive-cell-research");
  await app.press("id:hive-cell-research");
  await app.waitFor("id:bot-edit");
  await app.press("id:bot-edit");
  await app.waitFor("id:bot-effort-xhigh");
  await app.press("id:bot-effort-xhigh");
  await app.press("role:button[保存]");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "PATCH" && r.url.endsWith("/bots/research")),
  );
  const patch = app.requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/bots/research")).pop();
  const body = JSON.parse(patch?.body ?? "{}") as Record<string, unknown>;
  expect(body.effort).toBe("xhigh");
  expect("name" in body).toBe(false);
  expect("workspace" in body).toBe(false);
  expect("quota" in body).toBe(false);
  await app.waitFor("text:Agentia · 推理极高 · 独立上下文");
});
