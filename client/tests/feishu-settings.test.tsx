import { expect, test } from "nsh/test";
import { fakeSuperdesk, desktop } from "./harness";

test("飞书设置卡片：掩码配置、测试连接、保存启用后显示已连接与绑定口令轮换", async () => {
  const fake = fakeSuperdesk();
  const app = await desktop(fake.routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-feishu-card");
  await app.waitFor("id:feishu-bind-code");
  expect(app.texts()).toContain("AB23CD");

  await app.type("id:feishu-app-id", "cli_ui_test_123");
  await app.type("id:feishu-app-secret", "sec_ui_abcdef");

  await app.press("id:feishu-test");
  await app.waitUntil(() => app.texts().some((t) => t.includes("连接测试通过")));
  expect(app.texts().some((t) => t.includes("测试飞书机器人"))).toBe(true);

  await app.press("id:feishu-enabled");
  await app.waitUntil(() => app.texts().includes("已连接"));

  await app.press("id:feishu-rotate-bind");
  await app.waitUntil(() => app.texts().includes("ZX98QW"));
});

test("飞书扫码一键接入：生成二维码画布，扫码确认后自动回填并绑定本人，可取消面板", async () => {
  const fake = fakeSuperdesk();
  const app = await desktop(fake.routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-feishu-card");

  await app.press("id:feishu-qr-start");
  await app.waitFor("id:feishu-qr-canvas");
  expect(app.texts()).toContain("请用手机飞书扫码并确认创建");

  // 取消扫码会收起二维码面板
  await app.press("id:feishu-qr-cancel");
  await app.waitUntil(() => app.texts().every((t) => t !== "请用手机飞书扫码并确认创建"));

  // 重新发起并完成扫码
  await app.press("id:feishu-qr-start");
  await app.waitFor("id:feishu-qr-canvas");
  fake.completeFeishuQrScan();
  await app.waitUntil(() => app.texts().includes("已连接飞书并绑定本人账号"));

  await app.press("id:feishu-qr-done");
  await app.waitUntil(() => app.texts().some((t) => t.includes("…_owner")));
  expect(app.texts().some((t) => t.includes("飞书接入成功"))).toBe(true);
});
