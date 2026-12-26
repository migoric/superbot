import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName } from "../../ui/icon";
import { settingsTab, isCollabOwner } from "../state/store";

/** 原生 macOS 设置分组卡：12px 小圆角、极细边、白底（铺在浅灰画布上自然分层，不叠厚阴影） */
export const CARD = "gap-3 rounded-[10px] border border-border/60 bg-card p-4";

/** 设置表单输入框：32pt 高、8px 圆角、浅底细边，聚焦时才提亮边框 */
export const FIELD =
  "h-8 w-full rounded-[7px] border border-input/60 bg-background/80 px-2.5 text-small text-foreground transition-colors duration-150 placeholder:text-faint focus:border-primary/50 focus:bg-card";

export const ENGINES: { id: string; label: string }[] = [
  { id: "auto", label: "自动" },
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "kimi", label: "Kimi" },
  { id: "deepseek", label: "DeepSeek" },
];

export const ENGINE_FALLBACK: Array<{ id: string; label: string; kind: "cli" | "api" }> = [
  { id: "claude", label: "Claude Code", kind: "cli" },
  { id: "codex", label: "Codex", kind: "cli" },
  { id: "kimi", label: "Kimi Code", kind: "api" },
  { id: "deepseek", label: "DeepSeek", kind: "api" },
];

export function NavItem(props: { id: "model" | "code" | "general" | "collab"; label: string; icon: IconName; tileClass?: string; iconTint?: string }) {
  const tileClass = () => props.tileClass ?? "bg-primary/10";
  const iconTint = () => props.iconTint ?? "tint-primary";
  const on = () => settingsTab() === props.id;
  return (
    <BaseButton
      testID={`settings-tab-${props.id}`}
      onPress={() => settingsTab.set(props.id === "code" && !isCollabOwner() ? "collab" : props.id)}
      class={`h-9 w-full flex-row items-center gap-2.5 rounded-lg px-2.5 transition-colors duration-150 ${
        on() ? "bg-sidebar-active shadow-[0_1px_2px_rgba(0,0,0,0.05)]" : "hover:bg-foreground/[0.04]"
      }`}
    >
      <View testID={`settings-tab-tile-${props.id}`} class={`size-6 shrink-0 items-center justify-center rounded-md ${tileClass()}`}>
        <Icon name={props.icon} class={`size-3.5 ${iconTint()}`} />
      </View>
      <Text class={`text-small ${on() ? "font-semibold text-foreground" : "font-medium text-muted-foreground"}`}>
        {props.label}
      </Text>
    </BaseButton>
  );
}

export function ChoiceChip(props: { testID: string; label: string; on: boolean; onPress: () => void }) {
  return (
    <BaseButton
      testID={props.testID}
      onPress={props.onPress}
      class={`h-8 shrink-0 flex-row items-center justify-center border px-3 transition-colors duration-150 ${
        props.on ? "border-primary/35 bg-primary/10" : "border-border/80 bg-card hover:bg-secondary/70"
      }`}
      style={{ borderRadius: 6 }}
    >
      <Text class={`text-small font-medium ${props.on ? "text-primary font-medium" : "text-muted-foreground"}`}>
        {props.label}
      </Text>
    </BaseButton>
  );
}

/** 设置页专用原生紧凑按钮：不走全站 Liquid Glass 大圆药丸与弹簧外扩，默认 28pt 高、6px 小圆角 */
export function SettingsButton(props: {
  label: string;
  onPress: () => void;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "xs" | "sm" | "md" | "lg";
  disabled?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
  icon?: IconName;
  iconClass?: string;
}) {
  const variant = () => props.variant ?? "primary";
  const disabled = () => props.disabled ?? false;
  const sizeCls = () => (props.size === "xs" ? "h-6 px-2" : "h-8 px-3");
  const textSize = () => (props.size === "xs" ? "text-caption" : "text-small");
  const surface = () =>
    disabled() ? (variant() === "ghost" ? "hover:bg-foreground/[0.04]" : "border border-border/60 bg-secondary")
    : variant() === "primary" ? "bg-primary hover:opacity-95"
    : variant() === "secondary" ? "border border-border bg-card hover:bg-secondary/70"
    : variant() === "danger" ? "hover:bg-destructive/10"
    : "hover:bg-foreground/[0.06]";
  const textColor = () =>
    disabled() ? "text-muted-foreground"
    : variant() === "primary" ? "text-primary-foreground"
    : variant() === "danger" ? "text-destructive"
    : variant() === "secondary" ? "text-foreground"
    : "text-muted-foreground";
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={() => { if (!disabled()) props.onPress(); }}
      class={`shrink-0 flex-row items-center justify-center gap-1.5 font-medium ${sizeCls()} ${surface()} ${props.class ?? ""}`}
      style={{ borderRadius: 6, opacity: disabled() ? 0.85 : 1 }}
    >
      {props.icon ? <Icon name={props.icon} class={`size-3.5 ${props.iconClass ?? ""}`} /> : null}
      <Text class={`${textSize()} font-medium ${textColor()}`}>{props.label}</Text>
    </BaseButton>
  );
}
