import { Text, View } from "nsh";

/** 键帽（v32）：圆角浅雾键帽，轻提示不抢戏。 */
export function Kbd(props: { label: string; tone?: "paper" | "ink" | "solid"; class?: string }) {
  const tone = () =>
    props.tone === "solid"
      ? "bg-white/15 border-white/20"
      : "bg-secondary/80 border-border/70";
  const ink = () => (props.tone === "solid" ? "text-primary-foreground" : "text-faint");
  return (
    <View
      class={`h-[19px] min-w-[19px] shrink-0 flex-row items-center justify-center rounded-md border px-1.5 ${tone()} ${props.class ?? ""}`}
    >
      <Text class={`text-caption leading-none ${ink()}`}>{props.label}</Text>
    </View>
  );
}
