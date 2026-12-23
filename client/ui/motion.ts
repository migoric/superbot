import { createMotion, type Motion, type MotionSpec } from "nsh";
import { SETTLE } from "./atmosphere";

/**
 * 动效令牌（v32「清风」）：以可中断的弹簧物理为主，进入柔和、回弹干脆、不果冻。
 * - GENTLE：页面 / 卡片落位（阻尼接近临界，轻微柔感）
 * - SNAPPY：小控件、徽章、按钮（快而稳）
 * - BREEZE：浮层、抽屉滑入（一点点空气浮起感）
 */

export const SPRING = {
  gentle: { stiffness: 240, damping: 26, mass: 0.9 },
  snappy: { stiffness: 360, damping: 27, mass: 0.8 },
  breeze: { stiffness: 210, damping: 23, mass: 0.9 },
} as const;

/** CSS transitionTimingFunction 用的弹簧曲线 */
export const CSS_SPRING = {
  press: "spring(380, 26)",
  hover: "spring(320, 28)",
  move: "spring(300, 28)",
} as const;

export function springEnterSpec(options?: { delay?: number; distance?: number; scale?: number; preset?: keyof typeof SPRING }): MotionSpec {
  return {
    delay: options?.delay ?? 0,
    spring: SPRING[options?.preset ?? "gentle"],
    keyframes: [
      { opacity: 0, translateY: options?.distance ?? 12 },
      { opacity: 1, translateY: 0 },
    ],
  };
}

export function enterSpec(delay = 0, distance = 8, duration = 380): MotionSpec {
  return {
    delay,
    duration,
    keyframes: [
      { opacity: 0, translateY: distance, easing: SETTLE },
      { opacity: 1, translateY: 0 },
    ],
  };
}

/** 弹簧入场（挂载即播） */
export function springRise(options?: { delay?: number; distance?: number; scale?: number; preset?: keyof typeof SPRING }): Motion {
  return createMotion({ enter: springEnterSpec(options) });
}

/** 弹簧滑入（右侧抽屉 / 档案卡用） */
export function slideIn(options?: { delay?: number; distance?: number }): Motion {
  const distance = options?.distance ?? 22;
  return createMotion({
    enter: {
      delay: options?.delay ?? 0,
      spring: SPRING.breeze,
      keyframes: [
        { opacity: 0, translateX: distance },
        { opacity: 1, translateX: 0 },
      ],
    },
  });
}

export function riseIn(options?: { delay?: number; distance?: number; duration?: number }): Motion {
  return springRise({ delay: options?.delay ?? 0, distance: options?.distance ?? 8 });
}

export function dropIn(options?: { delay?: number; distance?: number; duration?: number }): Motion {
  return createMotion({
    enter: {
      delay: options?.delay ?? 0,
      spring: SPRING.snappy,
      keyframes: [
        { opacity: 0, translateY: -(options?.distance ?? 8) },
        { opacity: 1, translateY: 0 },
      ],
    },
  });
}

export function detailSpec(): MotionSpec {
  return springEnterSpec({ distance: 10, preset: "gentle" });
}

export function waveDelay(index: number, step = 30, max = 7): number {
  return Math.min(index, max) * step;
}
