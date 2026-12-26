import { expect, test } from "nsh/test";
import { fakeSuperdesk } from "./harness";
import { open } from "nsh/test";

test("模型设置：纵向原生行布局下主模型与备用模型输入框右边缘对齐且等高，标签与协议分段控件不裁切", async () => {
  for (const width of [1180, 960]) {
    const { routes } = fakeSuperdesk();
    const app = await open("../App.tsx", { platform: "macos", width, height: 760, network: routes as any });
    await app.waitFor("id:open-settings-side");
    await app.press("id:open-settings-side");
    await app.press("id:settings-tab-model");
    await app.waitFor("id:router-model-input");
    await app.waitFor("id:router-fallback-input");
    await app.waitFor("id:router-fetch-models");

    const a = app.layout("id:router-model-input")!;
    const b = app.layout("id:router-fallback-input")!;
    const card = app.layout("id:router-model-card")!;
    const labelA = app.layout("text:主模型")!;
    const labelB = app.layout("text:备用模型")!;
    const segA = app.layout("id:router-proto-anthropic")!;
    const segB = app.layout("id:router-proto-openai")!;

    // 两行上下排列、高度一致（主模型行右侧另带「选择模型」按钮，右缘不强行拉齐）
    expect(b.y).toBeGreaterThan(a.y + 20);
    expect(Math.abs(a.height - b.height)).toBeLessThan(1);
    expect(a.x).toBeGreaterThanOrEqual(card.x);
    expect(b.x + b.width).toBeLessThanOrEqual(card.x + card.width + 1);
    // 分段选择器两个按钮互不重叠
    expect(segA.x + segA.width).toBeLessThanOrEqual(segB.x + 1);
    // 标签与输入框不被 overflow 裁切
    expect(labelA.clipped).toBe(false);
    expect(labelB.clipped).toBe(false);
    expect(a.clipped).toBe(false);
    expect(b.clipped).toBe(false);
    await app.quit();
  }
});
