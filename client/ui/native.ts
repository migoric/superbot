import { colorScheme } from "nsh";
import type { ViewStyle } from "nsh";
import { Haptics } from "nsh/mobile";

/**
 * Apple 原生体验公共封装（v35）：
 * - Haptics：iOS 走 UIFeedbackGenerator，macOS 走触控板 NSHapticFeedbackManager；
 *   无触感硬件或无权限的环境（含无头测试宿主）安全静默。
 * - glassStyle：Liquid Glass（iOS 26 / macOS 26+），interactive 在 iOS 26 / macOS 27+ 支持按压膨胀高光；
 *   始终附带 backdropFilter 模糊与不透明背景色回退。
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

export function glassStyle(options?: {
  kind?: "regular" | "clear";
  interactive?: boolean;
  blur?: number;
  tint?: string;
  background?: string;
}): ViewStyle {
  const dark = colorScheme() === "dark";
  const kind = options?.kind ?? "regular";
  const effect = (kind + (options?.interactive ? " interactive" : "")) as ViewStyle["glassEffect"];
  return {
    glassEffect: effect,
    backdropFilter: `blur(${options?.blur ?? 22}px)`,
    glassTintColor: options?.tint,
    backgroundColor:
      options?.background ??
      (kind === "clear"
        ? dark
          ? "rgba(32, 36, 34, 0.24)"
          : "rgba(255, 255, 255, 0.24)"
        : dark
          ? "rgba(30, 34, 32, 0.46)"
          : "rgba(255, 255, 255, 0.44)"),
  };
}
