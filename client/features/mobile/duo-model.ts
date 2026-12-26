import type { Edges, ReservedRegion, SizeClass } from "nsh";

/**
 * iPhone Duo 自适应布局纯模型（遵循 Apple HIG「Designing for iPhone Duo」与 NSH 环境 API）。
 *
 * 官方核心原则：
 * - 按 horizontalSizeClass 分 compact（外屏）与 regular（内屏），不为每个物理 pose 单独造界面；
 * - 安全区不对称：外屏与内屏横屏右侧 84pt 留给系统竖向状态/控制轴（safeArea.right=84，top 可能为 0），
 *   内屏竖屏顶部让出状态区（safeArea.top≈82）；内容一律排布在安全区内，不侵入前摄与系统状态块；
 * - 平展时折痕不是 reserved region（宽 0），内屏为左窄右宽双栏；
 * - 半折时折痕成为 division 保留区：只位移/重排会被折痕挡住的控件，让折痕落在栏间分隔或上下分界里；
 *   滚动内容本身豁免位移；Dock 是非滚动控件，不能横跨折缝。
 *
 * 坐标约定：模型内所有像素参数均相对「扣除四边 safeArea 后的安全内容区左上角 (0,0)」计算，
 * 壳层根容器已应用四边 safeArea 内边距，因此 margin/width 可直接作用于壳内子视图。
 */
export type DuoLayoutMode = "single" | "split" | "divided" | "tabletop";

export interface DuoLayoutSpec {
  /** single 单栏（外屏/窄窗）｜ split 平展双栏 ｜ divided 左右分屏避让竖折缝 ｜ tabletop 上下分屏避让横折痕 */
  mode: DuoLayoutMode;
  /** 右侧竖向 Tab 栏：系统已在右侧预留 ≥72pt 竖轴走廊（safeArea.right）时启用。
   *  Apple HIG：外屏与内屏横屏 Tab/工具栏都在侧边（连续一致），仅内屏竖屏例外保留横向栏（其 safeArea.right=0 天然不满足条件）。 */
  sideTabs: boolean;
  /** 右侧竖向 Rail 的顶部避让距离（表面坐标点，避开右上角前摄与系统状态遮挡块下缘） */
  railTopInset: number;
  /** sideTabs 模式下派活面板像素宽（0 = 铺满安全内容宽；split 宽屏自适应 440~540pt 居中；divided 取折缝左侧列表栏宽） */
  sidePanelWidthPt: number;
  /** sideTabs 模式下派活面板在容器内的横向对齐方式 */
  sidePanelAlignSelf: "flex-start" | "center" | "stretch";
  /** sideTabs 模式下派活面板相对安全内容区左缘的外边距 */
  sidePanelMarginLeftPt: number;
  /** 内屏竖屏顶部横向栏落座模式：顶部状态块只占右侧一角（左侧留出 ≥380pt 净空）时，导航栏上移坐进 sa.top 横条 */
  topBarInsetMode: boolean;
  /** 落座模式下顶部横条内控件的右边界上限（表面坐标点，避开右上时钟/Wi-Fi 块） */
  topBarRightLimitPt: number;
  /** split 模式主列表占安全内容宽百分比 */
  masterWidthPct: number;
  /** divided 模式主列表像素宽（贴左半屏折痕左缘）；非 divided 为 0 */
  masterWidthPt: number;
  /** tabletop 模式上半主区像素高（贴折痕上缘）；非 tabletop 为 0 */
  masterHeightPt: number;
  /** divided 模式详情区左外边距（跨过折缝厚度）；其他为 0 */
  detailMarginLeft: number;
  /** tabletop 模式下半详情区上外边距（跨过折痕厚度）；其他为 0 */
  detailMarginTop: number;
  /** 底部 Dock 最大宽度（0 = 铺满安全内容宽） */
  dockMaxWidth: number;
  /** divided 模式 Dock 像素宽（居中在折缝右侧半屏）；非 divided 为 0 */
  dockWidthPt: number;
  /** divided 模式 Dock 左边距（使 Dock 居中于右半屏且不碰折缝）；非 divided 为 0 */
  dockMarginLeft: number;
}

export interface DuoWindowSize {
  readonly width: number;
  readonly height: number;
}

const DIVISION_MIN_SPAN_RATIO = 0.45;

function findFoldDivision(regions: readonly ReservedRegion[], axis: "horizontal" | "vertical", win: DuoWindowSize): ReservedRegion | undefined {
  return regions.find((r) => {
    if (r.kind !== "division") return false;
    const w = r.bounds.size.width;
    const h = r.bounds.size.height;
    if (w <= 0 || h <= 0) return false;
    return axis === "horizontal"
      ? w >= win.width * DIVISION_MIN_SPAN_RATIO
      : h >= win.height * DIVISION_MIN_SPAN_RATIO;
  });
}

export function computeDuoLayout(
  sizeClass: SizeClass | string,
  win: DuoWindowSize,
  safeArea: Edges,
  regions: readonly ReservedRegion[],
): DuoLayoutSpec {
  const contentW = Math.max(0, win.width - safeArea.left - safeArea.right);
  const contentH = Math.max(0, win.height - safeArea.top - safeArea.bottom);

  // 右侧竖轴走廊是否存在是判据本身（Duo 外屏竖屏与内屏横屏 right=84；内屏竖屏与普通 iPhone right=0）
  const sideTabs = safeArea.right >= 72 && contentW >= 320;
  // 计算右上角系统状态/前摄遮挡块的下缘，让 Rail 从它下方 8pt 处开始；未上报遮挡时保守留足 124pt 状态走廊
  let railTopInset = Math.max(safeArea.top + 48, 124);
  if (sideTabs) {
    for (const r of regions) {
      if (r.kind !== "occlusion") continue;
      const rightEdge = r.bounds.origin.x + r.bounds.size.width;
      if (rightEdge >= win.width - safeArea.right + 4) {
        const bottomEdge = r.bounds.origin.y + r.bounds.size.height;
        railTopInset = Math.max(railTopInset, Math.ceil(bottomEdge) + 8);
      }
    }
  }

  const base: DuoLayoutSpec = {
    mode: "single",
    sideTabs,
    railTopInset: sideTabs ? railTopInset : 0,
    sidePanelWidthPt: 0,
    sidePanelAlignSelf: "stretch",
    sidePanelMarginLeftPt: 0,
    topBarInsetMode: false,
    topBarRightLimitPt: 0,
    masterWidthPct: 100,
    masterWidthPt: 0,
    masterHeightPt: 0,
    detailMarginLeft: 0,
    detailMarginTop: 0,
    dockMaxWidth: 0,
    dockWidthPt: 0,
    dockMarginLeft: 0,
  };

  // compact 宽度或窄于 560pt 的窗口：保持单栏层级（外屏 382pt 安全宽、Split View 侧拉等）
  if (sizeClass !== "regular" || contentW < 560 || contentH <= 0) return base;

  // 1) 横向折痕（如竖持半折、桌面帐篷姿态）：折痕位于安全区中部时切上下分屏，上方扫读列表、下方拍板详情
  const hFold = findFoldDivision(regions, "horizontal", win);
  if (hFold) {
    const fy = hFold.bounds.origin.y - safeArea.top;
    const fh = hFold.bounds.size.height;
    if (fy > contentH * 0.2 && fy < contentH * 0.8) {
      const masterHeightPt = Math.max(140, Math.round(fy));
      return {
        ...base,
        mode: "tabletop",
        masterHeightPt,
        detailMarginTop: Math.max(Math.ceil(fh), Math.ceil(fy + fh - masterHeightPt)),
        dockMaxWidth: Math.min(420, contentW),
      };
    }
  }

  // 2) 竖向折痕（如横持书页半折）：双栏各占折痕一侧，Dock 居中到右半屏，绝不横跨折缝
  const vFold = findFoldDivision(regions, "vertical", win);
  if (vFold) {
    const fx = vFold.bounds.origin.x - safeArea.left;
    const fw = vFold.bounds.size.width;
    if (fx > contentW * 0.2 && fx < contentW * 0.8) {
      const rightPaneW = Math.max(240, contentW - (fx + fw));
      const dockWidthPt = Math.min(360, Math.max(240, rightPaneW));
      const dockMarginLeft = Math.max(0, Math.round(fx + fw + (rightPaneW - dockWidthPt) / 2));
      const masterWidthPt = Math.max(220, Math.floor(fx));
      return {
        ...base,
        mode: "divided",
        masterWidthPt,
        detailMarginLeft: Math.max(Math.ceil(fw), Math.ceil(fx + fw - masterWidthPt)),
        dockWidthPt,
        dockMarginLeft,
        // 派活面板放在折缝左侧列表栏下方，与右侧详情自带的「接着交代」输入框分栏隔离，绝不跨折缝
        sidePanelWidthPt: masterWidthPt,
        sidePanelAlignSelf: "flex-start",
        sidePanelMarginLeftPt: 0,
      };
    }
  }

  // 3) 内屏平展（折痕宽 0，无 division）：左窄右宽双栏；宽屏派活输入框按内容宽自适应 440~540pt 居中，不塞进窄列表栏
  const masterWidthPct = contentW >= 760 ? 36 : 44;
  // 内屏竖屏顶部状态块在右上角（实测 x=525..669, 高 82），左侧留 517pt 净空：导航栏可坐进顶部横条而不占用额外纵向空间
  let topBarInsetMode = false;
  let topBarRightLimitPt = 0;
  if (safeArea.top >= 70 && safeArea.right < 20) {
    let leftmostTopOcc = win.width;
    let foundTopOcc = false;
    for (const r of regions) {
      if (r.kind !== "occlusion") continue;
      const bottom = r.bounds.origin.y + r.bounds.size.height;
      if (r.bounds.origin.y <= 4 && bottom <= safeArea.top + 2) {
        foundTopOcc = true;
        leftmostTopOcc = Math.min(leftmostTopOcc, r.bounds.origin.x);
      }
    }
    if (foundTopOcc && leftmostTopOcc >= 380) {
      topBarInsetMode = true;
      topBarRightLimitPt = Math.floor(leftmostTopOcc - 8);
    }
  }
  return {
    ...base,
    mode: "split",
    topBarInsetMode,
    topBarRightLimitPt,
    masterWidthPct,
    dockMaxWidth: 400,
    sidePanelWidthPt: Math.round(Math.min(540, Math.max(440, contentW * 0.58))),
    sidePanelAlignSelf: "center",
  };
}
