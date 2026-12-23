import { View } from "nsh";
import type { Motion } from "nsh";
import { GLASS_SURFACE } from "./tokens";

/**
 * hold —— 磨砂玻璃卡片（liquid-glass 的 GlassCard 动词）。
 *
 * 卡片托住内容，边缘弯折背后的东西；live 用于移动背景。
 * 这里用 NSH 原生 glassMaterial：macOS 26+ 是真折射，旧系统退化为 backdropFilter blur。
 * 关键纪律：玻璃只给卡片外壳，内容（文字/数字）保持实色，不叠半透明底。
 */

export function GlassCard(props: {
  children: any;
  testID?: string;
  /** 强调色边框（审批卡用 approval） */
  tone?: "neutral" | "approval" | "signal" | "done";
  live?: boolean;
  class?: string;
  motion?: Motion;
}) {
  const border = () => {
    switch (props.tone ?? "neutral") {
      case "approval":
        return "border-approval/30";
      case "signal":
        return "border-signal/30";
      case "done":
        return "border-done/30";
      default:
        return "border-foreground/10";
    }
  };
  return (
    <View
      testID={props.testID}
      class={`rounded-md ${GLASS_SURFACE} ${border()} ${props.class ?? ""}`}
      style={props.motion?.style}
    >
      {props.children}
    </View>
  );
}
