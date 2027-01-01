/**
 * 2026-12-26 Review 未改 P1 项的专项回归测试：
 * - 治理 4 分区与失败重试（加载失败不伪装成空数据）
 * - 任务短标题 + 详情「任务原文」折叠块 + 搜索仍命中完整指令
 * - 左栏专员筛选脚小标签/选中态、任务页快捷派活轻入口与结果区按钮精简
 * - 成员邀请配对串一键粘贴入空间、手机点 + 展开交互
 */
import { expect, test } from "nsh/test";
import { BASE, doneRecord, fakeSuperdesk, phone, desktop } from "./harness";
import { formatMemberInviteText, parsePairingText } from "../features/core/connection/pairing";
import { matchesTaskSearch, taskSearchHaystack } from "../features/core/protocol/board-filter";
import { toTask } from "../features/core/protocol/task-model";
import type { TaskRecord } from "../features/core/api/client";

test("P1 邀请配对串：成员令牌与地址打包后 parsePairingText 一次解析还原", () => {
  const text = formatMemberInviteText({
    base: "http://192.168.31.116:8788/",
    token: "sbt_AbCdEfGhIjKlMnOpQrStUvWx123456",
    spaceName: "研发空间",
    roleLabel: "成员",
  });
  expect(text).toContain("研发空间");
  expect(text).toContain("http://192.168.31.116:8788");
  expect(parsePairingText(text)).toEqual({ base: "http://192.168.31.116:8788", key: "sbt_AbCdEfGhIjKlMnOpQrStUvWx123456" });
});

test("P1 邀请解析补充：无地址仅有成员令牌时 parsePairingText 返回 null，完整配对优先用 访问密钥 标签", () => {
  // 没有 URL 无法确定 Mac 服务地址，配对串必须带地址才算有效（避免误连）
  expect(parsePairingText("成员令牌（粘贴到 访问密钥）：sbt_xyzabc123456")).toBeNull();
  const both = parsePairingText("http://192.168.1.8:8788\n成员令牌：sbt_tokenA123456\n访问密钥：sbp_main999999");
  expect(both?.base).toBe("http://192.168.1.8:8788");
  expect(both?.key.startsWith("sbp_") || both?.key.startsWith("sbt_")).toBe(true);
});

test("P1 短标题不丢全文搜索：长指令超出短标题范围的词仍能被本地搜索命中", () => {
  const prompt = "请整理本周团队例会纪要，把遗留事项列成表格。要求包含架构重构排期与预算审批节点";
  const rec = doneRecord();
  rec.taskText = prompt;
  rec.spec = { messages: [{ role: "user", content: prompt }] } as never;
  const t = toTask(rec as unknown as TaskRecord);
  expect(t.title.length).toBeLessThanOrEqual(28);
  expect(taskSearchHaystack(t)).toContain("预算审批节点");
  expect(matchesTaskSearch(t, "预算审批节点")).toBe(true);
});

test("P1 桌面治理：加载失败显示可重试错误而非空态，恢复后重试成功", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const routes = { ...fake.routes } as Record<string, unknown>;
  const memKey = `GET ${BASE}/memory`;
  const goodMem = routes[memKey];
  let failMem = true;
  routes[memKey] = (req: unknown) => {
    if (failMem) return { status: 500, body: { error: "模拟记忆库读取异常" } };
    return (goodMem as (r: unknown) => unknown)(req);
  };
  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.waitFor("id:gov-load-error");
  expect(app.texts().some((t) => t.includes("加载失败"))).toBe(true);

  await app.press("id:gov-view-memory");
  await app.waitFor("id:memory-load-error");
  expect(app.shows("id:memory-load-retry")).toBe(true);
  expect(app.texts()).not.toContain("没有符合条件的记忆。可以直接记一条规矩，或点右上角「从一段经验提炼规矩」。");

  failMem = false;
  await app.press("id:memory-load-retry");
  await app.waitFor("id:memory-load-error", { state: "gone" });
  await app.waitFor("id:gov-load-error", { state: "gone" });
  await app.waitFor("id:gov-memory");
});

test("P1 桌面详情：短标题不撑满首屏、任务原文默认折叠可展开，左栏筛选脚带标签与头像", async () => {
  const prompt = "请写一篇约500字的笔记，主题是「本地优先 AI 工具的交互设计原则」。要求包含 3 个二级标题、若干加粗要点，不要使用任何工具，直接成稿。";
  const rec = doneRecord();
  rec.taskText = prompt;
  rec.spec = { messages: [{ role: "user", content: prompt }] } as never;
  const { routes } = fakeSuperdesk({ records: [rec] });
  const app = await desktop(routes);

  // 左栏底部专员筛选脚：小标签、取消筛选与头像按钮
  await app.waitFor("text:按专员筛选");
  await app.press("id:roster-filter-coder");
  await app.waitFor("id:roster-filter-clear");
  await app.press("id:roster-filter-clear");
  await app.waitFor("id:task-task_done");
  await app.press("id:task-task_done");
  await app.waitFor("id:task-original-prompt-toggle");
  expect(app.shows("id:task-original-prompt-text")).toBe(false);
  expect(app.texts().some((t) => t.includes("要求包含 3 个二级标题"))).toBe(false);

  await app.press("id:task-original-prompt-toggle");
  await app.waitFor("id:task-original-prompt-text");
  expect(app.texts()).toContain(prompt);

  // 结果区：无「分享文本」重复按钮，点「要改进」展开分工说明提示
  expect(app.shows("id:share-task-text")).toBe(false);
  await app.press("id:task-criticize-btn");
  await app.waitFor("id:task-feedback-note-hint");
});

test("桌面顶栏快捷派活跨页面保持同一形态（不再任务页图标/其他页文字），均可打开快捷浮层", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:quick-open-top");
  expect(app.texts()).toContain("快捷派活");
  await app.press("id:nav-hive");
  await app.waitFor("id:quick-open-top");
  expect(app.texts()).toContain("快捷派活");
  await app.press("id:quick-open-top");
  await app.waitFor("id:quick-input");
});

test("P1 手机成员邀请串：在连接页一键粘贴即识别地址与 sbt_ 令牌并给出角色反馈", async () => {
  const invite = formatMemberInviteText({
    base: BASE,
    token: "sbt_memberToken1234567890",
    spaceName: "默认空间",
    roleLabel: "成员",
  });
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await phone(routes, invite);
  await app.waitFor("id:phone-nav-manage");
  await app.press("id:phone-nav-manage");
  await app.waitFor("id:phone-manage-row-conn");
  await app.press("id:phone-manage-row-conn");
  await app.waitFor("id:phone-pair-paste");
  await app.press("id:phone-pair-paste");
  await app.waitFor("id:phone-connection-feedback");
  await app.waitUntil(() => app.texts().some((t) => t.includes("接入协作空间") || t.includes("已凭成员令牌接入")));
  expect(app.storage()["superbot.apiKey"]).toBe("sbt_memberToken1234567890");
});

test("P1 手机点 + 展开与点将切换互不干扰，收起同时收起输入面板", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await phone(routes);
  await app.waitFor("id:phone-dock-plus");
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch");
  await app.waitFor("id:phone-fan-type");
  await app.waitFor("id:phone-fan-team");

  await app.press("id:phone-fan-team");
  await app.waitFor("id:phone-casting-card");

  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch", { state: "gone" });
  expect(app.shows("id:phone-casting-card")).toBe(false);
});
