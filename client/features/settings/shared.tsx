import { Text, View, signal } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName } from "../../ui/icon";
import { settingsTab, isCollabOwner } from "../state/store";

export const FIELD =
  "h-9 w-full rounded-xl border border-border/70 bg-background/70 px-3 text-small text-foreground transition-colors duration-200 placeholder:text-faint focus:border-signal/40 focus:bg-card";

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
  const tileClass = () => props.tileClass ?? "bg-primary/12";
  const iconTint = () => props.iconTint ?? "tint-primary";
  const on = () => settingsTab() === props.id;
  return (
    <BaseButton
      testID={`settings-tab-${props.id}`}
      onPress={() => settingsTab.set(props.id === "code" && !isCollabOwner() ? "collab" : props.id)}
      class={`h-10 w-full flex-row items-center gap-2.5 rounded-xl px-2.5 transition-all duration-150 ${
        on() ? "bg-card shadow-[0_1px_3px_rgba(22,28,25,0.07)]" : "hover:bg-foreground/[0.04]"
      }`}
    >
      <View testID={`settings-tab-tile-${props.id}`} class={`size-7 shrink-0 items-center justify-center rounded-lg ${tileClass()}`}>
        <Icon name={props.icon} class={`size-4 ${iconTint()}`} />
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
      class={`justify-center h-7 shrink-0 flex-row items-center rounded-lg border px-3 transition-colors duration-150 ${
        props.on
          ? "border-primary bg-primary"
          : "border-border/60 bg-background/70 hover:bg-secondary"
      }`}
    >
      <Text class={`text-small font-medium ${props.on ? "text-primary-foreground" : "text-muted-foreground"}`}>
        {props.label}
      </Text>
    </BaseButton>
  );
}
