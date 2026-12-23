import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName } from "../icon";
import { SPRING } from "./tokens";

/**
 * merge —— 异步动作按钮（liquid-glass 的 GlassActionButton 动词）。
 *
 * 原库里箭头是一滴玻璃液滴，按下时融进按钮主体，并在 Deploying… → Deployed ✓ 期间保持融合。
 * NSH 没有 shader 做真实 smooth-union，用「液滴滑入主体 + 弹簧收拢」表达同一语义：
 * 右侧圆点（液滴）在 pressed 时向文字靠拢并放大，文案切到 pending → done 后定格。
 *
 * 只用于「一个明确的、需要等结果的动作」——审批、派活。普通按钮用 GlassButton。
 */

export type ActionPhase = "idle" | "pending" | "done";

export function GlassActionButton(props: {
  label: string;
  pendingLabel?: string;
  doneLabel?: string;
  phase?: ActionPhase;
  icon?: IconName;
  onPress: () => void;
  tone?: "signal" | "done";
  disabled?: boolean;
  testID?: string;
  class?: string;
}) {
  const phase = () => props.phase ?? "idle";
  const text = () =>
    phase() === "pending"
      ? (props.pendingLabel ?? "处理中…")
      : phase() === "done"
        ? (props.doneLabel ?? "完成")
        : props.label;
  const tone = () =>
    phase() === "done"
      ? "bg-done text-white"
      : (props.tone ?? "signal") === "done"
        ? "bg-done text-white"
        : "bg-signal text-signal-foreground";

  return (
    <BaseButton
      testID={props.testID}
      onPress={props.onPress}
      disabled={props.disabled || phase() === "pending"}
      class={`relative h-9 min-w-[104px] shrink-0 flex-row items-center justify-center gap-2 overflow-hidden rounded-md border border-transparent px-4 transition-[background-color,transform] duration-200 active:scale-[1.06] motion-reduce:active:scale-100 ${tone()} ${props.class ?? ""}`}
      style={{ transitionTimingFunction: SPRING.settle }}
    >
      {props.icon !== undefined && phase() === "idle" ? (
        <Icon name={props.icon} class="size-3.5" />
      ) : null}
      <Text class="text-small font-medium">{text()}</Text>
      {/* 液滴：pending 时收进主体（scale 放大 + 位移），done 后隐去 */}
      <View
        class={`absolute end-2 size-1.5 rounded-full bg-foreground/60 transition-all duration-300 ${
          phase() === "idle" ? "opacity-60" : phase() === "pending" ? "scale-[2.5] opacity-30" : "opacity-0"
        }`}
        style={{ transitionTimingFunction: SPRING.settle }}
      />
    </BaseButton>
  );
}
