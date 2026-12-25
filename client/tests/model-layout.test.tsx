import { expect, test } from "nsh/test";
import { fakeSuperdesk } from "./harness";
import { open } from "nsh/test";

test("模型设置：主模型与备用模型两列输入框顶边/等高对齐，标签与输入框不被容器裁切", async () => {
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
    const labelB = app.layout("text:备用模型（逗号分隔）")!;

    // 两列输入框顶边与高度完全一致
    expect(Math.abs(a.y - b.y)).toBeLessThan(1);
    expect(Math.abs(a.height - b.height)).toBeLessThan(1);
    // 等宽 50/50 分栏，且完全落在卡片内容区域内（不向右溢出）
    expect(Math.abs(a.width - b.width)).toBeLessThan(2);
    expect(a.x).toBeGreaterThanOrEqual(card.x);
    expect(b.x + b.width).toBeLessThanOrEqual(card.x + card.width + 1);
    // 标签不被 overflow 裁切
    expect(labelA.clipped).toBe(false);
    expect(labelB.clipped).toBe(false);
    expect(a.clipped).toBe(false);
    expect(b.clipped).toBe(false);
    await app.quit();
  }
});
