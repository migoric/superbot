import { colorScheme } from "nsh";

/**
 * 表面材质（v32「清风」）：极淡的晨雾青与天青环境光晕铺在薄雾底色上，
 * 让白瓷卡片「浮」在空气里，而不是硬贴在灰底上。光晕只在背景，不进内容卡。
 */
export const SURFACE_LIGHT =
  "radial-gradient(circle at 8% 0%, rgba(31, 196, 165, 0.10) 0%, rgba(31, 196, 165, 0) 42%), radial-gradient(circle at 96% 14%, rgba(84, 160, 240, 0.09) 0%, rgba(84, 160, 240, 0) 38%), radial-gradient(circle at 55% 105%, rgba(120, 210, 180, 0.07) 0%, rgba(120, 210, 180, 0) 45%)";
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
