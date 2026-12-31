import { colorScheme, platform } from "nsh";
import type { ViewStyle } from "nsh";
import { Haptics } from "nsh/mobile";
import { glassStyleOn, type GlassStyleOptions } from "./glass";

/**
 * Apple 原生体验公共封装：
 * - Haptics：iOS 走 UIFeedbackGenerator，macOS 走触控板 NSHapticFeedbackManager；
 *   无触感硬件或无权限的环境（含无头测试宿主）安全静默。
 * - glassStyle：按 NSH Liquid Glass 设计指南生成浮动表面样式（材质判定 / tint / 边缘 / 回退都在 ./glass）。
 */

export function hapticSelection(): void {
  try {
    Haptics.selection();
  } catch {
    // 平台不支持或宿主未挂载触感引擎时静默
  }
}

export function hapticImpact(style: "light" | "medium" | "heavy" | "soft" | "rigid" = "light"): void {
  try {
    Haptics.impact(style);
  } catch {
    // ignore
  }
}

export function hapticNotify(kind: "success" | "warning" | "error"): void {
  try {
    Haptics.notification(kind);
  } catch {
    // ignore
  }
}

export function glassStyle(options?: Omit<GlassStyleOptions, "dark">): ViewStyle {
  return glassStyleOn(platform.os, platform.version, { ...options, dark: colorScheme() === "dark" });
}
