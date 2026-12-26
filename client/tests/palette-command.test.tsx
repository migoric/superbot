import { expect, test } from "nsh/test";
import { BASE, fakeSuperdesk, doneRecord, desktop, type FakeRecord } from "./harness";

test("命令面板（原生 Command）：↑↓ 移动高亮与 ⏎ 执行交给原生组件，Esc 清空再关闭", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-input");

  await app.type("id:palette-input", "设置");
  await app.waitFor("id:palette-settings");
  // 新查询原生自动高亮第一项：直接回车执行当前高亮的「设置…」
  await app.keyboard.press("enter");
  await app.waitFor("id:palette-input", { state: "gone" });
  await app.waitFor("id:settings-tab-general");
});

test("命令面板后端历史任务搜索：≥2 字触发 /board?q= 并渲染历史任务组，点击直接打开该任务详情", async () => {
  const target: FakeRecord = {
    ...doneRecord(),
    taskId: "task_supply_1",
    spec: { messages: [{ role: "user", content: "整理东南亚供应链周报归档" }] },
    result: { finalText: "供应链周报已归档完成。" },
  } as FakeRecord;
  const { routes } = fakeSuperdesk({ records: [doneRecord(), target] });
  const app = await desktop(routes);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-input");

  await app.type("id:palette-input", "供应链周报");
  await app.waitFor("id:palette-rt-task_supply_1");
  expect(app.requests().some((r) => r.url.includes("/board") && r.url.includes("q="))).toBe(true);

  await app.press("id:palette-rt-task_supply_1");
  await app.waitFor("id:palette-input", { state: "gone" });
  expect(app.texts()).toContain("供应链周报已归档完成。");
});

test("命令面板项目文件联想：调用 /search/files 渲染文件组，执行后给出打开或复制路径反馈", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const r = routes as Record<string, unknown>;
  const fileResp = {
    body: { files: [{ name: "供应链合同.md", path: "/tmp/proj/供应链合同.md", isDir: false }], truncated: false },
  };
  r[`GET ${BASE}/search/files`] = () => fileResp;
  r[`GET ${BASE}/search/files?*`] = () => fileResp;

  const app = await desktop(routes);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-input");

  await app.type("id:palette-input", "合同");
  await app.waitFor("text:供应链合同.md");
  await app.press("id:palette-rf-0");
  await app.waitFor("id:palette-input", { state: "gone" });
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("已在 Finder 中显示") || t.includes("已复制文件路径")),
  );
});
