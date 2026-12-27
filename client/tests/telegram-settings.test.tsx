import { expect, test } from "nsh/test";
import { fakeSuperdesk, desktop } from "./harness";

test("Telegram 个人账号模式卡片：未登录态、扫码面板生成与取消、代理提示可见", async () => {
  const fake = fakeSuperdesk();
  const app = await desktop(fake.routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-telegram-card");
  await app.press("id:telegram-mode-account");
  await app.waitFor("id:telegram-qr-start");

  // 未登录时开启总开关会提示先扫码，不会盲目启用
  await app.press("id:telegram-enabled");
  await app.waitUntil(() => app.texts().some((t) => t.includes("请先点击「扫码登录」")));

  // 生成二维码画布
  await app.press("id:telegram-qr-start");
  await app.waitFor("id:telegram-qr-canvas");
  expect(app.texts()).toContain("请用手机 Telegram 扫码授权");

  // 取消收起面板
  await app.press("id:telegram-qr-cancel");
  await app.waitUntil(() => !app.texts().includes("请用手机 Telegram 扫码授权"));

  // 系统代理端口未监听时的主动提示在设置页直接可见（无需先点扫码等超时）
  fake.setTelegramProxyNotice("系统配置了 SOCKS 代理 127.0.0.1:10808 但该端口未在监听（代理软件未启动？），已回退直连");
  await app.press("id:telegram-save");
  await app.waitUntil(() => app.texts().some((t) => t.includes("但该端口未在监听")));

  // 修改通知开关并保存
  await app.press("id:telegram-notify-enabled");
  expect(app.texts()).toContain("未保存");
  await app.press("id:telegram-save");
  await app.waitUntil(() => app.texts().some((t) => t === "配置已保存"));
});

test("Telegram 扫码 + 2FA 全流程：密码框提交后清空、密码错误提示、登录成功显示账号与退出二次确认", async () => {
  const fake = fakeSuperdesk();
  const app = await desktop(fake.routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-telegram-card");
  await app.press("id:telegram-mode-account");

  await app.press("id:telegram-qr-start");
  await app.waitFor("id:telegram-qr-canvas");

  // 模拟服务端进入 2FA 密码提示阶段
  fake.setTelegramQrPasswordNeeded(false);
  await app.waitFor("id:telegram-qr-password");
  expect(app.texts()).toContain("该账号已开启两步验证");
  expect(app.texts()).toContain("密码提示：生日四位数");

  // 输入第一次密码提交后输入框清空
  await app.type("id:telegram-qr-password", "wrong-pass-111");
  await app.press("id:telegram-qr-password-submit");
  await app.waitUntil(() => fake.getLastTelegramPassword() === "wrong-pass-111");

  // 模拟密码错误再次提示
  fake.setTelegramQrPasswordNeeded(true);
  await app.waitUntil(() => app.texts().some((t) => t.includes("两步验证密码不正确")));
  expect(app.texts()).toContain("两步验证密码不正确，请重新输入");

  // 输入正确密码提交并完成扫码授权
  await app.type("id:telegram-qr-password", "correct-pass-999");
  await app.press("id:telegram-qr-password-submit");
  await app.waitUntil(() => fake.getLastTelegramPassword() === "correct-pass-999");
  fake.completeTelegramQrScan();

  await app.waitFor("id:telegram-qr-connected");
  await app.press("id:telegram-qr-done");
  await app.waitFor("id:telegram-account-label");
  expect(app.texts()).toContain("小明");
  expect(app.texts()).toContain("已连接");

  // 退出登录二次确认：第一次只变为确认态，第二次才真正退出
  await app.press("id:telegram-logout");
  expect(app.texts()).toContain("确认退出并注销？");
  expect(app.texts()).toContain("小明");

  await app.press("id:telegram-logout");
  await app.waitUntil(() => !app.texts().includes("小明"));
  await app.waitFor("id:telegram-qr-start");
});
