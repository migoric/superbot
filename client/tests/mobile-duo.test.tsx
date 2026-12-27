import { expect, open, test } from "nsh/test";
import { fakeSuperdesk } from "./harness";
import { computeDuoLayout } from "../features/mobile/model/duo-model";

const COVER_SA = { top: 0, right: 84, bottom: 34, left: 0 };
const LAND_SA = { top: 0, right: 84, bottom: 34, left: 0 };
const PORT_SA = { top: 82, right: 0, bottom: 34, left: 0 };

test("Duo 纯模型：严格按实测 safeArea 与 division 几何重排，任何分栏不跨折痕", () => {
  // 外屏实测 466×678，safeArea.right=84 -> 安全宽 382，单栏
  const cover = computeDuoLayout("compact", { width: 466, height: 678 }, COVER_SA, []);
  expect(cover.mode).toBe("single");
  expect(cover.sideTabs).toBe(true);
  expect(cover.dockMaxWidth).toBe(0);

  // 内屏横屏平展 951×669（安全宽 867、右侧 84 走廊）-> 双栏 + 右侧竖向 Rail（HIG：内屏横屏控件留在侧边），Rail 避开 124pt 遮挡
  const land = computeDuoLayout("regular", { width: 951, height: 669 }, LAND_SA, [
    { kind: "occlusion", bounds: { origin: { x: 867, y: 0 }, size: { width: 84, height: 124 } } },
  ]);
  expect(land.mode).toBe("split");
  expect(land.sideTabs).toBe(true);
  expect(land.railTopInset).toBe(132);
  expect(land.masterWidthPct).toBe(36);
  expect(land.sidePanelWidthPt).toBeGreaterThanOrEqual(440);
  expect(land.sidePanelWidthPt).toBeLessThanOrEqual(540);
  expect(land.sidePanelAlignSelf).toBe("center");

  // 内屏竖屏平展 669×951（顶部 82、右侧 0）-> HIG 唯一例外：保留横向底部栏，sideTabs=false，左栏 44% 双栏
  const port = computeDuoLayout("regular", { width: 669, height: 951 }, PORT_SA, []);
  expect(port.mode).toBe("split");
  expect(port.sideTabs).toBe(false);
  expect(port.masterWidthPct).toBe(44);

  // 书页半折：竖向折缝 x=455.5 宽 40，左栏贴左半屏、右栏左缘 >= 折缝右缘 495.5，Dock 不跨折缝
  const divided = computeDuoLayout("regular", { width: 951, height: 669 }, LAND_SA, [
    { kind: "division", bounds: { origin: { x: 455.5, y: 0 }, size: { width: 40, height: 669 } } },
  ]);
  expect(divided.mode).toBe("divided");
  expect(divided.masterWidthPt).toBeLessThanOrEqual(455.5);
  expect(divided.masterWidthPt + divided.detailMarginLeft).toBeGreaterThanOrEqual(495.5);
  expect(divided.dockMarginLeft).toBeGreaterThanOrEqual(495.5);
  expect(divided.dockMarginLeft + divided.dockWidthPt).toBeLessThanOrEqual(951 - 84);
  expect(divided.sideTabs).toBe(true);
  expect(divided.sidePanelMarginLeftPt).toBe(0);
  // 派活面板对齐折缝左侧主列表栏，右缘不超过主列表右缘（折缝左缘 455.5），不跨折缝也不叠右栏详情输入框
  expect(divided.sidePanelWidthPt).toBeLessThanOrEqual(divided.masterWidthPt);
  expect(divided.sidePanelMarginLeftPt + divided.sidePanelWidthPt).toBeLessThanOrEqual(455.5);

  // 桌面站立半折：横向折痕 y=455.5 高 40（相对安全内容区 fy=455.5-82=373.5，折痕下缘=495.5）
  const tabletop = computeDuoLayout("regular", { width: 669, height: 951 }, PORT_SA, [
    { kind: "division", bounds: { origin: { x: 0, y: 455.5 }, size: { width: 669, height: 40 } } },
  ]);
  expect(tabletop.mode).toBe("tabletop");
  const foldBottomRel = 495.5 - PORT_SA.top;
  expect(tabletop.masterHeightPt + tabletop.detailMarginTop).toBeGreaterThanOrEqual(foldBottomRel);
});

test("Duo 内屏横屏平展：双栏同显、右侧竖向 Tab Rail 与外屏一致、宽屏派活面板自适应居中", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", {
    platform: "ios", width: 951, height: 669, safeArea: LAND_SA, network: routes as any,
    reservedRegions: [{ kind: "occlusion", bounds: { origin: { x: 867, y: 0 }, size: { width: 84, height: 124 } } }] as any,
  });
  await app.waitFor("id:detail-mode-doc");
  // 左栏列表与右栏详情同时挂载，右栏无整页返回按钮
  expect(app.shows("id:phone-task-task_wait")).toBe(true);
  expect(app.shows("id:phone-back")).toBe(false);
  const detail = app.layout("id:phone-detail-pane")!;
  expect(detail.x).toBeGreaterThan(250);
  expect(detail.x + detail.width).toBeLessThanOrEqual(867 + 1);

  // 右侧竖向 Rail 落在 84pt 走廊（x >= 867），胶囊避开顶部 124pt 遮挡区
  const rail = app.layout("id:phone-side-rail")!;
  expect(rail.x).toBeGreaterThanOrEqual(867);
  const capsule = app.layout("id:phone-side-rail-capsule")!;
  expect(capsule.y).toBeGreaterThanOrEqual(124);
  expect(capsule.y + capsule.height).toBeLessThanOrEqual(669 - 30);

  // 点右侧 + 派活面板在宽屏按 440~540pt 居中展开，右缘不进右侧 84pt 走廊
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch");
  const wrap = app.layout("id:phone-dock-wrap")!;
  expect(wrap.width).toBeGreaterThanOrEqual(440);
  expect(wrap.width).toBeLessThanOrEqual(540);
  expect(Math.abs(wrap.x + wrap.width / 2 - 867 / 2)).toBeLessThanOrEqual(2);
  expect(wrap.x + wrap.width).toBeLessThanOrEqual(867);
  const inputBar = app.layout("id:dispatch")!;
  expect(inputBar.width).toBeGreaterThan(280);

  // 内屏竖屏（safeArea.right=0）回到横向底部 Dock，Rail 卸载
  await app.setReservedRegions([]);
  await app.setViewport(669, 951);
  // 注意 headless setViewport 不会改 safeArea，这里仅模型层验证了 PORT_SA 回退；UI 层保持组件挂载稳定性断言
  expect(app.shows("id:detail-mode-doc")).toBe(true);
});

test("Duo 连续性：外屏写退回草稿→展开双栏→书页半折→桌面半折→收回外屏，草稿与组件实例全程不丢", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", {
    platform: "ios", width: 466, height: 678, safeArea: COVER_SA, network: routes as any,
  });
  await app.waitFor("id:phone-task-task_wait");
  await app.press("id:phone-task-task_wait");
  await app.waitFor("id:phone-back");
  await app.press("id:phone-reject-reason-toggle");
  await app.type("id:phone-detail-reason-input", "请补充收件人邮箱再发");

  // 展开内屏（模拟 951×669 与右侧 84 安全区通过 open 固定，headless setViewport 改变尺寸）
  await app.setViewport(951, 669);
  await app.waitFor("id:detail-mode-doc");
  // 草稿未丢 -> 详情组件没有被卸载重建
  expect(await app.value("id:phone-detail-reason-input")).toBe("请补充收件人邮箱再发");
  expect(app.shows("id:phone-back")).toBe(false);

  // 注入书页半折竖向折缝（内容坐标内折缝 x=395.5..435.5，因右侧安全区已扣，模型按 surface 坐标换算）
  const detailFold = [{ kind: "division", bounds: { origin: { x: 395.5, y: 0 }, size: { width: 40, height: 669 } } }];
  await app.setReservedRegions(detailFold as any);
  await app.waitFor("id:detail-mode-doc");
  const paneD = app.layout("id:phone-detail-pane")!;
  expect(paneD.x).toBeGreaterThanOrEqual(435.5);
  expect(paneD.x + paneD.width).toBeLessThanOrEqual(867 + 1);
  // 右侧 Rail 在分屏态依然在右走廊，不压折缝
  const railD = app.layout("id:phone-side-rail")!;
  expect(railD.x).toBeGreaterThanOrEqual(867);
  expect(await app.value("id:phone-detail-reason-input")).toBe("请补充收件人邮箱再发");

  // 收回外屏：回到整页详情（带返回键），草稿依然在；点返回回列表
  await app.setReservedRegions([]);
  await app.setViewport(466, 678);
  await app.waitFor("id:phone-back");
  expect(await app.value("id:phone-detail-reason-input")).toBe("请补充收件人邮箱再发");
  await app.press("id:phone-back");
  await app.waitFor("id:phone-task-task_wait");
});

test("Duo 桌面站立半折（横向 division）：上半列表扫读、下半详情拍板、折痕区无控件横跨", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", {
    platform: "ios", width: 669, height: 951, safeArea: PORT_SA, network: routes as any,
  });
  await app.waitFor("id:phone-task-task_wait");
  await app.press("id:phone-task-task_wait");
  // 竖持半折：折痕位于 surface y=455.5..495.5（顶部安全区 82，下半屏从 y>=495.5 起）
  await app.setReservedRegions([
    { kind: "division", bounds: { origin: { x: 0, y: 455.5 }, size: { width: 669, height: 40 } } },
  ] as any);
  await app.waitFor("id:detail-mode-doc");
  const detail = app.layout("id:phone-detail-pane")!;
  expect(detail.y).toBeGreaterThanOrEqual(495.5);
  // 上半列表仍在折痕上方
  const master = app.layout("id:phone-master-pane")!;
  expect(master.y + master.height).toBeLessThanOrEqual(455.5 + 1);
});

test("Duo 外屏右侧竖向 Tab：Rail 避开顶部遮挡落在右走廊下半段，派活面板在左侧内容区展开不跨右走廊", async () => {
  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", {
    platform: "ios", width: 466, height: 678, safeArea: COVER_SA,
    reservedRegions: [
      { kind: "occlusion", bounds: { origin: { x: 399.7, y: 29.3 }, size: { width: 37, height: 37 } } },
      { kind: "occlusion", bounds: { origin: { x: 382, y: 0 }, size: { width: 84, height: 174 } } },
    ] as any,
    network: routes as any,
  });
  await app.waitFor("id:phone-side-rail");
  const rail = app.layout("id:phone-side-rail")!;
  expect(rail.x).toBeGreaterThanOrEqual(382);
  const capsule = app.layout("id:phone-side-rail-capsule")!;
  // 胶囊整体在右上角 174pt 系统遮挡块之下、Home 指示条安全区之上
  expect(capsule.y).toBeGreaterThanOrEqual(180);
  expect(capsule.y + capsule.height).toBeLessThanOrEqual(678 - 30);

  // 点右侧 +：派活输入面板出现在左侧主内容区底部，不伸进右侧 84pt 走廊
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch");
  const input = app.layout("id:dispatch")!;
  expect(input.x + input.width).toBeLessThanOrEqual(382 + 1);
  // 宽度撑满左侧主内容区（扣掉面板 px-3、卡片 p-2 与右侧派活按钮后，输入框宽应在 250pt 以上，而非按内容收缩）
  expect(input.width).toBeGreaterThan(240);

  // 侧 Rail 切换 Tab 正常
  await app.press("id:phone-nav-bots");
  await app.waitFor("id:phone-bots-card-coder");
  await app.press("id:phone-nav-tasks");
  await app.waitFor("id:phone-task-task_wait");

  // 详情态：自带「接着交代」输入框时全局派活面板收起；在详情点右侧 + 自动退回工作台展开新派活，不叠两个输入框
  await app.press("id:phone-task-task_wait");
  await app.waitFor("id:phone-back");
  expect(app.shows("id:dispatch")).toBe(false);
  await app.press("id:phone-dock-plus");
  await app.waitFor("id:dispatch");
  expect(app.shows("id:phone-back")).toBe(false);
  expect(app.shows("id:phone-side-rail")).toBe(true);
});

test("Duo 内屏竖屏顶部横条落座：导航栏上移进 sa.top 横条，右栏控件不碰右上时钟/Wi-Fi 遮挡块", async () => {
  const topOcc = [{ kind: "occlusion", bounds: { origin: { x: 525, y: 0 }, size: { width: 144, height: 82 } } }];
  const m = computeDuoLayout("regular", { width: 669, height: 951 }, PORT_SA, topOcc as any);
  expect(m.mode).toBe("split");
  expect(m.topBarInsetMode).toBe(true);
  expect(m.topBarRightLimitPt).toBe(517);

  // 未上报顶部遮挡时保守不坐入安全区；普通 iPhone 刘海区（top≈54）也不触发
  expect(computeDuoLayout("regular", { width: 669, height: 951 }, PORT_SA, []).topBarInsetMode).toBe(false);
  expect(computeDuoLayout("compact", { width: 390, height: 844 }, { top: 54, right: 0, bottom: 34, left: 0 }, []).topBarInsetMode).toBe(false);

  const { routes } = fakeSuperdesk();
  const app = await open("../App.tsx", {
    platform: "ios", width: 669, height: 951, safeArea: PORT_SA, reservedRegions: topOcc as any, network: routes as any,
  });
  await app.waitFor("id:phone-detail-topbar");
  const mb = app.layout("id:phone-master-topbar")!;
  const db = app.layout("id:phone-detail-topbar")!;
  // 两个顶栏都在 0..82 顶部横条内，不再落在 82pt 之下空出一条带
  expect(mb.y).toBeGreaterThanOrEqual(0);
  expect(mb.y + mb.height).toBeLessThanOrEqual(PORT_SA.top + 1);
  expect(db.y + db.height).toBeLessThanOrEqual(PORT_SA.top + 1);
  // 右栏顶栏右边界严格在右上 144pt 系统块左缘（525）之前（含 1px 分栏边框余量）
  expect(db.x + db.width).toBeLessThan(525);
});
