/**
 * 按钮与弹簧令牌（v32「清风」）：圆润几何 + 弹簧回弹。
 */
export const SPRING = {
  press: "spring(380, 26)",
  settle: "spring(280, 26)",
  travel: "spring(320, 28)",
  flip: "spring(420, 28)",
} as const;

export const MATERIAL = {
  regular: "bg-card",
  clear: "bg-card/85",
} as const;

export const GLASS_SURFACE = "bg-card border border-border/70";

export const GLASS_SIZE = {
  xs: "h-7 rounded-lg px-2.5 text-small",
  sm: "h-8 rounded-lg px-3 text-small",
  md: "h-10 rounded-xl px-4 text-body",
  lg: "h-11 rounded-xl px-5 text-subhead",
} as const;
