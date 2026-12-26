import { expect, test } from "nsh/test";
import { fakeSuperdesk } from "./harness";
import { open } from "nsh/test";

test("设置切页滚动归零：滚到底后切换页签，新页首卡顶部精确回到初始顶部位置", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", { platform: "macos", width: 1180, height: 760, network: routes as any });
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-model");
  await app.waitFor("id:router-model-card");
  const topY = app.layout("id:router-model-card")!.y;

  await app.wheel("id:settings-scroll", { y: 800 });
  expect(app.layout("id:router-model-card")!.y).toBeLessThan(topY - 100);

  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-general-first-card");
  const generalY = app.layout("id:settings-general-first-card")!.y;
  expect(Math.abs(generalY - topY)).toBeLessThan(1.5);

  await app.wheel("id:settings-scroll", { y: 900 });
  await app.press("id:settings-tab-collab");
  await app.waitFor("id:collab-me-card");
  const collabY = app.layout("id:collab-me-card")!.y;
  expect(Math.abs(collabY - topY)).toBeLessThan(1.5);
  await app.quit();
});

test("协作邀请表单：输入框、三个角色芯片与添加按钮互不重叠且全部在可视区内（含禁用态）", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", { platform: "macos", width: 1180, height: 760, network: routes as any });
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-collab");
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
  const inputH = app.layout("id:collab-member-name-input")!.height;
  expect(Math.abs(inputH - app.layout("id:collab-role-member")!.height)).toBeLessThan(1);
  expect(Math.abs(inputH - app.layout("id:collab-member-add")!.height)).toBeLessThan(1);
  await app.quit();
});
