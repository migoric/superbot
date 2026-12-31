import { View } from "nsh";
import type { Motion } from "nsh";
import { GLASS_SURFACE } from "./tokens";

/**
 * hold —— 清风卡片（liquid-glass 的 GlassCard 动词）。
 *
 * 按 NSH Liquid Glass 设计指南：卡片/页面/设置分组一律用纯色填充（bg-card + 细边），
 * 玻璃只留给浮在内容上的小表面（快捷面板、输入条、选中的 tab 等），避免「玻璃上再叠玻璃」
 * 与面板大小的材质每帧重新合成。需要真玻璃的组件用 foundation/native.ts 的 glassStyle。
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
