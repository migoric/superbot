import { expect, test } from "nsh/test";
import { fakeSuperdesk } from "./harness";
import { open } from "nsh/test";

test("设置切页滚动归零：通用页展开表单滚到底后切换页签，模型与协作页首卡顶部精确回到初始顶部位置", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", { platform: "macos", width: 1180, height: 760, network: routes as any });
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-model");
  await app.waitFor("id:router-model-card");
  await new Promise((r) => setTimeout(r, 150));
  const modelTopY = app.layout("id:router-model-card")!.y;
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-general-first-card");
  await new Promise((r) => setTimeout(r, 150));
  const topY = app.layout("id:settings-general-first-card")!.y;

  // 展开远程推送与快捷键列表，让通用页产生可滚动高度
  await app.press("id:remote-notify-enabled");
  await app.waitFor("id:remote-bark-input");
  await app.press("id:settings-shortcuts-toggle");
  await app.wheel("id:settings-scroll", { y: 1200 });
  expect(app.layout("id:settings-general-first-card")!.y).toBeLessThan(topY - 100);

  await app.press("id:settings-tab-model");
  await app.waitFor("id:router-model-card");
  await new Promise((r) => setTimeout(r, 250));
  expect(Math.abs(app.layout("id:router-model-card")!.y - modelTopY)).toBeLessThan(1.5);

  await app.press("id:settings-tab-collab");
  await app.waitFor("id:collab-me-card");
  expect(Math.abs(app.layout("id:collab-me-card")!.y - topY)).toBeLessThan(1.5);
  await app.quit();
});

test("协作邀请表单：默认收起，点「+ 邀请成员」展开后输入框、角色分段与生成按钮互不重叠且都在可视区内", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", { platform: "macos", width: 1180, height: 760, network: routes as any });
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-collab");
  await app.waitFor("id:collab-tab");
  expect(app.shows("id:collab-invite-form")).toBe(false);

  await app.press("id:collab-invite-toggle");
  await app.waitFor("id:collab-invite-form");
  await app.waitFor("id:collab-member-add");

  const form = app.layout("id:collab-invite-form")!;
  const ids = ["collab-member-name-input", "collab-member-add", "collab-role-member", "collab-role-viewer", "collab-role-owner"];
  const boxes = ids.map((id) => ({ id, ...app.layout(`id:${id}`)! }));
  for (const b of boxes) {
    expect(b.clipped).toBe(false);
    expect(b.x).toBeGreaterThanOrEqual(form.x - 0.5);
    expect(b.x + b.width).toBeLessThanOrEqual(form.x + form.width + 0.5);
  }
  const overlaps: string[] = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      if (a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5) {
        overlaps.push(`${a.id} vs ${b.id}`);
      }
    }
  }
  expect(overlaps.join(" ; ")).toBe("");
  const roleH = app.layout("id:collab-role-member")!.height;
  expect(Math.abs(app.layout("id:collab-role-viewer")!.height - roleH)).toBeLessThan(1);
  expect(Math.abs(app.layout("id:collab-role-owner")!.height - roleH)).toBeLessThan(1);
  await app.quit();
});

test("设置新交互：MCP 管理走面板内下钻并返回，模型页难点标签带 ⓘ 提示入口", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", { platform: "macos", width: 1180, height: 760, network: routes as any });
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-model");
  await app.waitFor("id:mcp-open-btn");
  expect(app.shows("id:mcp-servers-card")).toBe(false);
  await app.waitFor("id:setting-tip-备用模型");
  await app.waitFor("id:setting-tip-单次任务 Token 上限");

  await app.press("id:mcp-open-btn");
  await app.waitFor("id:mcp-servers-card");
  await app.press("id:mcp-back-btn");
  await app.waitFor("id:router-model-card");
  await app.quit();
});
