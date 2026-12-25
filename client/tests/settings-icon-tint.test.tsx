import { expect, test } from "nsh/test";
import { fakeSuperdesk } from "./harness";
import { open } from "nsh/test";

test("设置侧栏：模型/编程引擎/通用/协作空间四个页签的图标底色统一一致", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", { platform: "macos", width: 1180, height: 760, network: routes as any });
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.waitFor("id:settings-tab-general");
  await app.waitFor("id:settings-tab-tile-general");

  const ids = ["model", "code", "general", "collab"];
  const colors = ids.map((id) => {
    const style = app.viewStyle(`id:settings-tab-tile-${id}`);
    return style?.backgroundColor ?? null;
  });
  expect(colors[2]).not.toBe(null);
  expect(colors.every((c) => c === colors[0])).toBe(true);
});
