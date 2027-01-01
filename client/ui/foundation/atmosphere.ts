import { colorScheme } from "nsh";

/**
 * 表面材质（v32「清风」）：极淡的晨雾青与天青环境光晕铺在薄雾底色上，
 * 让白瓷卡片「浮」在空气里，而不是硬贴在灰底上。光晕只在背景，不进内容卡。
 */
export const SURFACE_LIGHT =
  "radial-gradient(circle at 10% 0%, rgba(31, 196, 165, 0.06) 0%, rgba(31, 196, 165, 0) 40%), radial-gradient(circle at 96% 10%, rgba(84, 160, 240, 0.05) 0%, rgba(84, 160, 240, 0) 36%)";
export const SURFACE_DARK =
  "radial-gradient(circle at 8% 0%, rgba(53, 201, 172, 0.07) 0%, rgba(53, 201, 172, 0) 40%), radial-gradient(circle at 96% 12%, rgba(70, 140, 220, 0.06) 0%, rgba(70, 140, 220, 0) 36%)";

export function surfaceAtmosphere(): string {
  return colorScheme() === "dark" ? SURFACE_DARK : SURFACE_LIGHT;
}

export function glassAtmosphere(): string {
  return surfaceAtmosphere();
}

/** 一段材料的「落定」曲线 */
export const SETTLE: [number, number, number, number] = [0.22, 1, 0.36, 1];
export const SNAP: [number, number, number, number] = [0.16, 1, 0.3, 1];

/** 柔和中性阴影：轻而短，像纸落在桌面上，不带彩色光晕 */
export const SHADOW_CARD = "0 1px 2px rgba(22, 28, 25, 0.04), 0 4px 14px -6px rgba(22, 28, 25, 0.05)";
export const SHADOW_LIFT = "0 2px 4px rgba(22, 28, 25, 0.05), 0 12px 28px -8px rgba(22, 28, 25, 0.10)";
export const SHADOW_FLOAT = "0 8px 24px -6px rgba(18, 24, 21, 0.12), 0 28px 64px -16px rgba(18, 24, 21, 0.22)";

/** 控件级具名阴影：组件只引用名字，不再各自写 rgba 字面量 */
export const SHADOW_THUMB = "0 1px 3px rgba(0, 0, 0, 0.2)";
export const SHADOW_DOCK_ITEM = "0 2px 8px rgba(20, 30, 26, 0.06)";
export const SHADOW_DOCK_RAISED = "0 4px 14px -6px rgba(20, 30, 26, 0.18)";
export const SHADOW_DOCK_BAR = "0 8px 22px -12px rgba(20, 30, 26, 0.16)";
export const SHADOW_PRIMARY_GLOW = "0 6px 16px -4px rgba(11, 127, 107, 0.45)";
export const SHADOW_PRIMARY_BTN = "0 1px 2px rgba(15, 35, 28, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.14)";
export const SHADOW_SECONDARY_BTN = "0 1px 2px rgba(22, 28, 25, 0.04)";
export const SHADOW_RING_PRIMARY = "0 0 0 3px rgba(11, 127, 107, 0.28)";

/**
 * 右缘助手（胶囊 + 工作台面板）调色板：与主界面一致的中性表面 + 品牌主色，跟随深浅色。
 * 类名场景用 theme.json 的 edge-* 令牌；SVG tint、进度环描边等需要具体色值的位置用 edgeHex()。
 * 改色时与 theme.json 一起改（scripts/design-tokens.mjs 会校验两套令牌同值）。
 */
export const EDGE_HEX_LIGHT = {
  bg: "#ffffff",
  card: "#f6f6f6",
  surface: "#f1f1f2",
  surface2: "#e8e8eb",
  deep: "#f6f6f6",
  deep2: "#f1f1f2",
  raised: "#e8e8eb",
  border: "#d9d9dd",
  borderSoft: "#e4e4e7",
  inkBright: "#18181b",
  ink: "#5f6168",
  inkDim: "#74767d",
  accent: "#0a7663",
  ok: "#0b7f6b",
  warn: "#9a5d07",
  warnSoft: "#9a5d07",
  warnBg: "#fbf6ea",
  onAccent: "#ffffff",
} as const;

export const EDGE_HEX_DARK = {
  bg: "#1e2122",
  card: "#252829",
  surface: "#252829",
  surface2: "#2a2e30",
  deep: "#131516",
  deep2: "#252829",
  raised: "#363b3c",
  border: "#363b3c",
  borderSoft: "#2d3133",
  inkBright: "#e8ecec",
  ink: "#9aa6a6",
  inkDim: "#7b8787",
  accent: "#5fe0c2",
  ok: "#38b39a",
  warn: "#f5b66d",
  warnSoft: "#f5b66d",
  warnBg: "#2f2719",
  onAccent: "#0a1f1b",
} as const;

export function edgeHex(): typeof EDGE_HEX_LIGHT | typeof EDGE_HEX_DARK {
  return colorScheme() === "dark" ? EDGE_HEX_DARK : EDGE_HEX_LIGHT;
}

export const SHADOW_SEGMENT = "0 1px 2px rgba(0, 0, 0, 0.11)";
export const SHADOW_SEGMENT_SOFT = "0 1px 2px rgba(0, 0, 0, 0.06)";
export const SHADOW_ROW = "0 1px 4px rgba(0, 0, 0, 0.10)";
export const SHADOW_TAB_INDICATOR = "0 1px 2px rgba(22, 28, 25, 0.08)";
export const SHADOW_MENU = "0 10px 28px -10px rgba(20, 30, 26, 0.25)";
export const SHADOW_TOAST = "0 12px 32px rgba(30, 34, 32, 0.14)";
export const SHADOW_HAIRLINE = "0 0.5px 1px rgba(0, 0, 0, 0.04)";
export const SHADOW_CARD_SOFT = "0 6px 20px -8px rgba(0, 0, 0, 0.14)";
