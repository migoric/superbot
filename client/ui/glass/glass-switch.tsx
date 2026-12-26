import { View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { SPRING } from "./tokens";
import { glassStyle, hapticSelection } from "../foundation/native.ts";

/**
 * flip —— 开关旋钮跨越轨道（Liquid Glass 旋钮 + 原生弹簧）。
 * 开启时旋钮向右滑并轻微放大（1.08），按压切换伴随原生 selection 触感。
 */
export function GlassSwitch(props: {
  value: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
}) {
  const on = () => props.value;
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={() => {
        hapticSelection();
        props.onChange(!on());
      }}
      disabled={props.disabled}
      class={`relative h-6 w-11 shrink-0 rounded-full border transition-[background-color,border-color] duration-200 ${
        on() ? "border-signal/40 bg-signal/25" : "border-foreground/10 bg-secondary"
      } ${props.class ?? ""}`}
      style={{ transitionTimingFunction: SPRING.flip }}
    >
      <View
        class={`absolute top-[2px] size-[18px] rounded-full border border-foreground/10 transition-all duration-200 ${
          on() ? "start-[22px] scale-110" : "start-[2px]"
        }`}
        style={{ ...glassStyle({ kind: "clear", blur: 10 }), transitionTimingFunction: SPRING.flip }}
      />
    </BaseButton>
  );
}
