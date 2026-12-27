import { expect, test } from "nsh/test";
import { fakeSuperdesk, desktop } from "./harness";

test("Telegram Bot Token 模式默认展示：测试连接、保存启用、绑定口令轮换与模式切换", async () => {
  const fake = fakeSuperdesk();
  const app = await desktop(fake.routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-telegram-card");

  // 默认展示 Bot Token 模式，不显示个人账号扫码按钮
  await app.waitFor("id:telegram-bot-section");
  await app.waitFor("id:telegram-bot-token");
  expect(app.texts()).not.toContain("Telegram 助手");

  // 粘贴 Token 并测试连接
  await app.type("id:telegram-bot-token", "123456789:TestFakeTokenABCDEFGH123456");
  await app.press("id:telegram-bot-test");
  await app.waitUntil(() => app.texts().some((t) => t.includes("连接测试通过")));
  expect(app.texts().some((t) => t.includes("@superbot_fake_bot"))).toBe(true);

  // 点击「保存并连接」真正启用连接并显示已连接 + 机器人名
  await app.press("id:telegram-bot-save");
  await app.waitUntil(() => app.texts().some((t) => t.includes("已连接 Telegram 机器人")));
  expect(app.texts()).toContain("已连接");

  // 绑定口令轮换
  await app.press("id:telegram-bot-rotate-bind");
  await app.waitUntil(() => app.texts().includes("ZX98TG"));

  // 绑定成员展示与解绑（点保存后视图从 PATCH 响应带回绑定列表）
  fake.bindFakeTelegramBotUser("555001");
  await app.press("id:telegram-bot-save");
  await app.waitFor("id:telegram-bot-unbind-555001");
  await app.press("id:telegram-bot-unbind-555001");
  await app.waitUntil(() => app.texts().some((t) => t.includes("已解除该 Telegram 账号的授权")));

  await app.press("id:telegram-bot-streaming-enabled");
  expect(app.texts()).toContain("未保存");
  await app.press("id:telegram-bot-streaming-enabled");
  await app.press("id:telegram-bot-notify-enabled");
  expect(app.texts()).toContain("未保存");
  await app.press("id:telegram-bot-save");
  await app.waitUntil(() => app.texts().every((t) => t !== "未保存"));

  // 切换到个人账号扫码模式出现扫码按钮，再切回 Bot Token 恢复 Token 面板
  await app.press("id:telegram-mode-account");
  await app.waitFor("id:telegram-qr-start");
  await app.press("id:telegram-mode-bot");
  await app.waitFor("id:telegram-bot-token");
});

test("Telegram Bot Token 未填 Token 开启开关时提示先保存 Token，不盲目启用", async () => {
  const fake = fakeSuperdesk();
  const app = await desktop(fake.routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:telegram-bot-enabled");

  await app.press("id:telegram-bot-enabled");
  await app.waitUntil(() => app.texts().some((t) => t.includes("请先粘贴 Bot Token 并点击「保存并连接」")));
});
