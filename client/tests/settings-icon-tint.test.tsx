import { expect, test } from "nsh/test";
import { fakeSuperdesk } from "./harness";
import { open } from "nsh/test";

test("设置侧栏：模型/编程引擎/通用/协作空间四个页签统一为无底块单色线性图标且尺寸一致", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", { platform: "macos", width: 1180, height: 760, network: routes as any });
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.waitFor("id:settings-tab-general");
  await app.waitFor("id:settings-tab-tile-general");

  const ids = ["model", "code", "general", "collab"];
  const colors = ids.map((id) => app.viewStyle(`id:settings-tab-tile-${id}`)?.backgroundColor ?? null);
  const sizes = ids.map((id) => app.layout(`id:settings-tab-tile-${id}`)!.width);
  expect(colors.every((c) => c === colors[0])).toBe(true);
  expect(sizes.every((s) => Math.abs(s - sizes[0]!) < 1)).toBe(true);
  await app.quit();
});
