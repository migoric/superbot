import { expect, test } from "nsh/test";
import { desktop, fakeSuperdesk } from "./harness";

const seedSkipAuto = {
  id: "auto_skip",
  title: "工作区有改动才汇总",
  human: "每 30 分钟",
  enabled: true,
  botId: null,
  schedule: { freq: "interval", hour: 0, minute: 0, intervalMinutes: 30 },
  nextRunAt: Date.now() + 3600_000,
  lastRunAt: 1700000001000,
  lastTaskId: "task_done",
  consecutiveFailures: 0,
  needsAttention: false,
  precheck: { type: "command", command: 'test -n "$(git status --porcelain)"' },
  runs: [
    {
      at: 1700000001000,
      trigger: "auto",
      status: "skipped",
      settled: true,
      skipReason: "预检条件未满足（退出码 1），已跳过模型派活",
    },
    { taskId: "task_done", at: 1700000000000, trigger: "auto", status: "succeeded", settled: true },
  ],
};

test("桌面：预检跳过的运行记录展示 0 模型 token 且不可点击跳转，卡片带零模型预检徽标", async () => {
  const { routes } = fakeSuperdesk({ automations: [seedSkipAuto] });
  const app = await desktop(routes);
  await app.waitFor("id:nav-automations");
  await app.press("id:nav-automations");
  await app.waitFor("id:automation-precheck-badge-auto_skip");
  const texts = app.texts().join("\n");
  expect(texts.includes("零模型预检")).toBe(true);
  expect(texts.includes("手动跑不预检")).toBe(true);

  await app.press("id:automation-runs-auto_skip");
  await app.waitFor("id:automation-run-skipped-0");
  expect(app.shows("id:automation-run-item-0")).toBe(false);
  expect(app.shows("id:automation-run-item-1")).toBe(true);
  const t2 = app.texts().join("\n");
  expect(t2.includes("0 模型 token")).toBe(true);
  expect(t2.includes("预检条件未满足")).toBe(true);
});

test("桌面：自定义排期可配置网页变化预检创建、编辑清空预检传 null，空命令有校验提示", async () => {
  const { routes } = fakeSuperdesk({ automations: [seedSkipAuto] });
  const app = await desktop(routes);
  await app.waitFor("id:nav-automations");
  await app.press("id:nav-automations");
  await app.waitFor("id:automation-advanced-toggle");
  await app.press("id:automation-advanced-toggle");
  await app.waitFor("id:automation-title-input");

  // 1) 新建 url_change 预检，并等保存请求彻底完成、面板关闭
  await app.type("id:automation-title-input", "文档有更新才总结");
  await app.press("id:automation-precheck-type-url_change");
  await app.waitFor("id:automation-precheck-input");
  await app.type("id:automation-precheck-input", "https://example.com/changelog");
  await app.press("id:automation-save-structured");
  await app.waitFor("text:保存中…", { state: "gone" });
  await app.waitFor("id:automation-save-structured", { state: "gone" });

  const createReq = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/automations")).pop();
  const createBody = JSON.parse(createReq?.body ?? "{}") as { precheck?: { type: string; url?: string } };
  expect(createBody.precheck?.type).toBe("url_change");
  expect(createBody.precheck?.url).toBe("https://example.com/changelog");
  expect(app.shows("text:文档有更新才总结")).toBe(true);

  // 2) 命令预检为空时本地拦截不发请求（等待明确错误文案出现再断言）
  await app.press("id:automation-advanced-toggle");
  await app.waitFor("id:automation-title-input");
  await app.type("id:automation-title-input", "空命令预检测试");
  await app.press("id:automation-precheck-type-command");
  expect(
    app.texts().includes("预检在内核只读 bash 沙箱里执行（禁写盘/禁联网），退出码 0 才派活；手动「立即跑一次」不经过预检。"),
  ).toBe(true);
  const postsBefore = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/automations")).length;
  await app.press("id:automation-save-structured");
  await app.waitFor("text:预检命令不能为空；不需要预检请把类型切回「无预检」");
  const postsAfter = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/automations")).length;
  expect(postsAfter).toBe(postsBefore);

  // 3) 编辑已有任务清空预检 → PATCH precheck:null，等 PATCH 完成面板关闭后再断言
  await app.press("id:automation-edit-auto_skip");
  await app.waitFor("id:automation-precheck-input");
  await app.press("id:automation-precheck-type-none");
  await app.press("id:automation-save-structured");
  await app.waitFor("id:automation-save-structured", { state: "gone" });
  const patchReq = app.requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/automations/auto_skip")).pop();
  expect(patchReq !== undefined).toBe(true);
  const patchBody = JSON.parse(patchReq?.body ?? "{}") as { precheck?: unknown };
  expect("precheck" in patchBody).toBe(true);
  expect(patchBody.precheck).toBeNull();
});
