import { expect, test } from "nsh/test";
import { BASE, desktop, fakeSuperdesk } from "./harness";

test("桌面：外部 Webhook 可创建、一次性展示令牌、复制调用示例、暂停、轮换和删除", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:nav-automations");
  await app.press("id:nav-automations");
  await app.waitFor("id:automations-seg-webhook");
  await app.press("id:automations-seg-webhook");
  await app.waitFor("id:webhook-panel");

  await app.press("id:webhook-create");
  await app.waitFor("text:请填写名称和收到事件后要执行的任务");
  expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/webhooks")).length).toBe(0);

  await app.type("id:webhook-name-input", "CI 失败分析");
  await app.type("id:webhook-task-input", "提炼失败原因并给出三条修复建议");
  await app.press("id:webhook-bot-research");
  await app.press("id:webhook-create");
  await app.waitFor("id:webhook-issued-token-card");
  expect(app.texts()).toContain("whk_fake_complete_secret_1_9999");
  expect(app.texts().some((t) => t.includes("POST /hooks/wh_fake_1"))).toBe(true);

  await app.press("id:webhook-copy-curl");
  await app.waitFor("text:调用示例已复制（内含完整 token，请只发给可信接收方）。");

  await app.press("id:webhook-toggle-wh_fake_1");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "PATCH" && r.url.endsWith("/webhooks/wh_fake_1") && (r.body ?? "").includes('"enabled":false')),
  );

  await app.press("id:webhook-rotate-wh_fake_1");
  await app.waitFor("text:whk_fake_rotated_secret_wh_fake_1_8888");
  expect(app.texts().some((t) => t.includes("whk_fake_complete_secret_1_9999"))).toBe(false);

  await app.press("id:webhook-delete-wh_fake_1");
  await app.waitFor("id:webhook-row-wh_fake_1", { state: "gone" });
  expect(app.requests().some((r) => r.method === "DELETE" && r.url === `${BASE}/webhooks/wh_fake_1`)).toBe(true);
});
