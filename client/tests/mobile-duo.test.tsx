import { expect, open, test } from "nsh/test";
import { fakeSuperdesk } from "./harness";
import { computeDuoLayout } from "../features/mobile/duo-model";

test("Duo 纯模型：外屏单栏、内屏双栏限宽、横向/竖向折痕避让计算准确", () => {
  const cover = computeDuoLayout("compact", { width: 390, height: 844 }, [], 84);
  expect(cover.mode).toBe("single");
  expect(cover.wide).toBe(false);
  expect(cover.dockMaxWidth).toBe(0);
  expect(cover.bottomLift).toBe(0);

  const inner = computeDuoLayout("regular", { width: 820, height: 740 }, [], 84);
  expect(inner.mode).toBe("split");
  expect(inner.wide).toBe(true);
  expect(inner.dockMaxWidth).toBe(400);
  expect(inner.panelMaxWidth).toBe(680);
  expect(inner.bottomLift).toBe(0);

  // 半折横向折痕在屏幕正中（y=370），未侵入底部交互区（chromeTop=656）：不做多余挪动
  const midHinge = computeDuoLayout("regular", { width: 820, height: 740 }, [
    { kind: "division", bounds: { origin: { x: 0, y: 366 }, size: { width: 820, height: 20 } } },
  ], 84);
  expect(midHinge.bottomLift).toBe(0);

  // 横向折痕压到底部 Dock（y=712）：Dock 抬升到折痕上方 8pt（bottomLift = 740 - 704 = 36）
  const lowHinge = computeDuoLayout("regular", { width: 820, height: 740 }, [
    { kind: "division", bounds: { origin: { x: 0, y: 712 }, size: { width: 820, height: 28 } } },
  ], 84);
  expect(lowHinge.bottomLift).toBe(36);

  // 竖向折缝（x=398, w=24）：左栏停在折痕左侧，右栏左内边距保证右栏起点 >= 折痕右缘 + 12
  const vHinge = computeDuoLayout("regular", { width: 820, height: 740 }, [
    { kind: "division", bounds: { origin: { x: 398, y: 0 }, size: { width: 24, height: 740 } } },
  ], 84);
  expect(vHinge.mode).toBe("split");
  expect(vHinge.leftColumnWidth).toBeLessThanOrEqual(386);
  expect(vHinge.leftColumnWidth + vHinge.rightInsetLeft).toBeGreaterThanOrEqual(434);
});

test("Duo 内屏展开：工作台左列表+右详情双栏联动，Dock 居中限宽且不卸载左栏", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", { platform: "ios", width: 820, height: 740, network: routes as any });
  await app.waitFor("id:duo-split-workbench");
  await app.waitFor("id:duo-empty-detail");
  expect(app.shows("id:phone-task-task_wait")).toBe(true);

  // 点左栏任务：右栏内嵌展示详情（无返回按钮），左栏仍在；Dock 也仍可用
  await app.press("id:phone-task-task_wait");
  await app.waitFor("id:detail-mode-doc");
  expect(app.shows("id:phone-back")).toBe(false);
  expect(app.shows("id:phone-task-task_wait")).toBe(true);
  expect(app.shows("id:duo-split-workbench")).toBe(true);

  // 内屏 Dock 限宽居中（max-w 424，宽度不超过 430，且左右留白 > 100pt）
  const dockWrap = app.layout("id:phone-dock-wrap");
  expect(dockWrap).not.toBeNull();
  expect(dockWrap!.width).toBeLessThanOrEqual(430);
  expect(dockWrap!.x).toBeGreaterThan(100);

  // 双栏下派活面板可在底部展开输入
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch");
  expect(app.shows("id:duo-master-column")).toBe(true);
});

test("Duo 动态折叠：折痕压底时抬升 Dock、收起外屏后回到单栏整页详情", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", { platform: "ios", width: 820, height: 740, network: routes as any });
  await app.waitFor("id:duo-split-workbench");
  const before = app.layout("id:phone-dock-wrap")!;

  // 模拟半折横向折痕从底部侵入 Dock 区（y=712..740）
  await app.setReservedRegions([
    { kind: "division", bounds: { origin: { x: 0, y: 712 }, size: { width: 820, height: 28 } } },
  ]);
  const lifted = app.layout("id:phone-dock-wrap")!;
  expect(lifted.y).toBeLessThan(before.y - 20);

  // 折痕消失恢复
  await app.setReservedRegions([]);
  const restored = app.layout("id:phone-dock-wrap")!;
  expect(Math.abs(restored.y - before.y)).toBeLessThanOrEqual(2);

  // 收起外屏（宽度变 compact）：双栏退回单栏，点任务进整页详情带返回键
  await app.setViewport(390, 844);
  await app.waitFor("id:duo-split-workbench", { state: "gone" });
  await app.press("id:phone-task-task_wait");
  await app.waitFor("id:phone-back");
  expect(app.shows("id:duo-master-column")).toBe(false);
});
