import type { ReservedRegion, SizeClass } from "nsh";

/**
 * iPhone Duo / 折叠屏布局纯模型。
 * 原则与 NSH / Apple 折叠屏指南一致：按 horizontalSizeClass 判断内外屏宽度，
 * 用 reservedRegions 的 division（折痕）/ occlusion（遮挡）做小幅度避让，而不是按设备型号硬编码。
 */
export interface DuoWindowSize {
  readonly width: number;
  readonly height: number;
}

export interface DuoLayoutSpec {
  /** single = 单栏手机布局；split = 左任务列表 + 右详情双栏 */
  mode: "single" | "split";
  /** 宽屏（内屏 regular width）：非工作台页与 Dock 限宽居中 */
  wide: boolean;
  /** Dock 最大宽度（0 = 不限制，随屏宽） */
  dockMaxWidth: number;
  /** 非工作台页（专员/自动化/管理）最大内容宽度（0 = 不限制） */
  panelMaxWidth: number;
  /** split 模式左栏宽度 */
  leftColumnWidth: number;
  /** split 模式右栏左侧额外内边距（让开竖向折缝） */
  rightInsetLeft: number;
  /** 底部 Dock 额外 marginBottom（横向折痕侵入底部交互区时把 Dock 抬到折痕上方） */
  bottomLift: number;
}

const MAX_DOCK_WIDTH = 400;
const MAX_PANEL_WIDTH = 680;

/** 只取 division（折叠分隔区）；occlusion（如外屏打孔）交给系统安全区处理 */
function divisions(regions: readonly ReservedRegion[]): ReservedRegion[] {
  return regions.filter((r) => r.kind === "division" && r.bounds.size.width > 0 && r.bounds.size.height > 0);
}

export function computeDuoLayout(
  sizeClass: SizeClass | string,
  win: DuoWindowSize,
  regions: readonly ReservedRegion[],
  bottomChromeHeight = 92,
): DuoLayoutSpec {
  const regularWidth = sizeClass === "regular" && win.width >= 600;
  const spec: DuoLayoutSpec = {
    mode: regularWidth ? "split" : "single",
    wide: regularWidth,
    dockMaxWidth: regularWidth ? MAX_DOCK_WIDTH : 0,
    panelMaxWidth: regularWidth ? MAX_PANEL_WIDTH : 0,
    leftColumnWidth: Math.round(Math.min(372, Math.max(330, win.width * 0.43))),
    rightInsetLeft: 0,
    bottomLift: 0,
  };

  if (win.width <= 0 || win.height <= 0) return spec;

  for (const region of divisions(regions)) {
    const b = region.bounds;
    const rx = b.origin.x;
    const ry = b.origin.y;
    const rw = b.size.width;
    const rh = b.size.height;
    const bottom = ry + rh;

    // 横向折痕（横跨大半屏宽）：若侵入底部 Dock / 派活区，则把底部交互区抬到折痕上缘上方
    if (rw >= win.width * 0.5) {
      const chromeTop = win.height - bottomChromeHeight;
      const overlapsBottom = bottom > chromeTop && ry < win.height - 8;
      if (overlapsBottom) {
        const lift = Math.round(win.height - (ry - 8));
        if (lift > spec.bottomLift) spec.bottomLift = lift;
      }
      continue;
    }

    // 竖向折痕（横跨大半屏高，常见于左右半折）：双栏时让左栏停在折痕左侧，右栏从折痕右侧起
    if (rh >= win.height * 0.45 && rw < win.width * 0.5) {
      const center = rx + rw / 2;
      if (regularWidth && center > win.width * 0.28 && center < win.width * 0.72) {
        spec.leftColumnWidth = Math.max(280, Math.min(spec.leftColumnWidth, Math.floor(rx - 12)));
        // 右栏起点 = leftColumnWidth + rightInsetLeft，确保 >= 折痕右缘 + 12
        spec.rightInsetLeft = Math.max(0, Math.ceil(rx + rw + 12 - spec.leftColumnWidth));
      }
    }
  }

  return spec;
}
