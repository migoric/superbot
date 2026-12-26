import type { IconName } from "./icon";
import {
  GlassButton,
  GlassIconButton,
  type GlassVariant,
  type GlassSize,
} from "./glass/index";

/**
 * 公共按钮入口（业务代码统一从这里 import Button / IconButton）：
 * 本文件不实现视觉细节，只做参数门面并委托给 ./glass（Liquid Glass 材质族）。
 * 分工约定：
 * - ui/ 根目录 *.tsx：业务直接使用的通用组件；
 * - ui/glass/：玻璃材质底层组件与材质参数（含 GlassCard/GlassTabs 等可选材质件）；
 * - ui/foundation/：纯 .ts 设计令牌、动效与原生能力封装（不依赖任何 .tsx 组件）。
 *
 * 全仓 16 处 <Button> + 2 处 <IconButton> 调用点零改动即获得 liquid-glass 的 press 语义：
 * 按下时玻璃体向外膨胀（scale 1.06）再弹回，spring(620,36) 过冲 4% / 380ms。
 * primary 保持墨底作为视觉锚点，secondary/ghost 才露玻璃——玻璃只给需要的控件。
 */

export type ButtonVariant = GlassVariant;
export type ButtonSize = GlassSize;

export function Button(props: {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
  icon?: IconName;
  iconClass?: string;
}) {
  return <GlassButton {...props} />;
}

/** 图标按钮：工具栏、分区头的安静动作，按下时玻璃浮出 + 图标放大 */
export function IconButton(props: {
  icon: IconName;
  label: string;
  onPress: () => void;
  testID?: string;
  size?: "sm" | "md";
  iconClass?: string;
  class?: string;
}) {
  return <GlassIconButton {...props} />;
}
