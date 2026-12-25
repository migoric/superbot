import type { IconName } from "./icon";
import {
  GlassButton,
  GlassIconButton,
  type GlassVariant,
  type GlassSize,
} from "./glass/index";

/**
 * 按钮门面（v26）：保留原有 API 签名，内部委托给玻璃组件。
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
