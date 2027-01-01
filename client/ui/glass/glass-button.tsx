import { Text } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName } from "../icon";
import { hapticImpact } from "../foundation/native";
import { GLASS_SIZE, SPRING } from "./tokens";
import { SHADOW_PRIMARY_BTN, SHADOW_SECONDARY_BTN } from "../../ui/foundation/atmosphere";

/**
 * 按钮体系（v32「清风」）：
 * - primary：青碧实色圆角按钮，带一抹同色系柔光；
 * - secondary：白瓷细边，hover 染一点薄荷雾；
 * - ghost：无边无底，hover 才浮出淡青灰；
 * - danger：柔和珊瑚红。
 * 按压与悬停统一走原生弹簧曲线（spring(380, 26)），松手自然回弹。
 */

export type GlassVariant = "primary" | "secondary" | "ghost" | "danger";
export type GlassSize = "xs" | "sm" | "md" | "lg";

const SURFACE: Record<GlassVariant, string> = {
  primary: "bg-primary hover:opacity-95",
  secondary: "border border-border/80 bg-card hover:bg-secondary/60",
  ghost: "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
  danger: "text-destructive hover:bg-destructive/10",
};

const PRESS =
  "transition-all duration-200 active:scale-[0.96] hover:-translate-y-[0.5px] active:translate-y-0 motion-reduce:transition-none";

export function GlassButton(props: {
  label: string;
  onPress: () => void;
  variant?: GlassVariant;
  size?: GlassSize;
  disabled?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
  /** 可选前缀图标（Lucide 线性图标），与文字一起渲染替代 emoji 前缀 */
  icon?: IconName;
  iconClass?: string;
}) {
  const variant = () => props.variant ?? "secondary";
  const size = () => props.size ?? "md";
  const disabled = () => props.disabled ?? false;
  const shadow = () => {
    if (disabled()) return "none";
    if (variant() === "primary") return SHADOW_PRIMARY_BTN;
    if (variant() === "secondary") return SHADOW_SECONDARY_BTN;
    return "none";
  };
  return (
    <BaseButton
      testID={props.testID}
      onPress={() => {
        if (disabled()) return;
        hapticImpact("light");
        props.onPress();
      }}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      class={`flex-row items-center justify-center ${props.icon ? "gap-1.5" : ""} font-medium tracking-[-0.01em] focus-visible:border-ring ${PRESS} ${
        disabled() ? "bg-secondary text-muted-foreground" : SURFACE[variant()]
      } ${GLASS_SIZE[size()]} ${props.class ?? ""}`}
      style={{ transitionTimingFunction: SPRING.press, boxShadow: shadow() }}
    >
      {props.icon !== undefined ? (
        <Icon
          name={props.icon}
          class={`size-3.5 ${disabled() ? "tint-muted-foreground" : (props.iconClass ?? (variant() === "primary" ? "tint-primary-foreground" : "tint-muted-foreground"))}`}
        />
      ) : null}
      <Text
        class={`${disabled() ? "text-muted-foreground" : variant() === "primary" ? "text-primary-foreground" : variant() === "danger" ? "text-destructive" : variant() === "secondary" ? "text-foreground" : "text-muted-foreground"}`}
      >
        {props.label}
      </Text>
    </BaseButton>
  );
}

const ICON_ALIAS: Partial<Record<IconName, IconName>> = {
  x: "breeze-x",
  plus: "breeze-plus",
  search: "breeze-search",
  refresh: "breeze-refresh",
  store: "breeze-store",
  copy: "breeze-copy",
  "chevron-left": "breeze-chevron-left",
  "chevron-right": "breeze-chevron-right",
};

export function GlassIconButton(props: {
  icon: IconName;
  label: string;
  onPress: () => void;
  testID?: string;
  size?: "sm" | "md";
  iconClass?: string;
  class?: string;
}) {
  const box = () => (props.size === "sm" ? "size-8" : "size-9");
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      onPress={() => {
        hapticImpact("light");
        props.onPress();
      }}
      class={`shrink-0 flex-row items-center justify-center rounded-full transition-transform duration-200 hover:bg-foreground/[0.05] active:scale-90 ${box()} ${props.class ?? ""}`}
      style={{ transitionTimingFunction: SPRING.press }}
    >
      <Icon name={ICON_ALIAS[props.icon] ?? props.icon} class={`size-[17px] ${props.iconClass ?? "tint-muted-foreground"}`} />
    </BaseButton>
  );
}
