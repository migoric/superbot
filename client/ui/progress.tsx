import { createMotion, View, motions } from "nsh";
import { Progress } from "nsh/base";

/**
 * 圆头进度条：原生 `nsh/base` 的 `Progress` 提供 `role="progressbar"`、0–100 范围与读屏数值语义，
 * 轨道与指示条颜色仍用我们的纸感信号色 token；值变化时指示条宽度平滑过渡。
 */
export function ProgressLine(props: { percent: () => number; live?: () => boolean; class?: string; label?: string }) {
  const percent = () => Math.max(0, Math.min(100, Math.round(props.percent() * 10) / 10));
  return (
    <Progress
      value={percent()}
      accessibilityLabel={props.label ?? "进度"}
      class={`w-full ${props.class ?? ""}`}
      trackClass="relative h-1.5 w-full overflow-hidden rounded-full bg-signal/10"
      indicatorClass="h-full rounded-full bg-signal transition-all duration-500"
    />
  );
}

/** 进行中状态圆环：收敛到 `motions.spin` 预置（原生推进，自动遵守 Reduce Motion） */
export function Spinner(props: { size?: number; class?: string }) {
  const spin = createMotion({ enter: motions.spin });
  const px = () => props.size ?? 14;
  return (
    <View
      class={`shrink-0 rounded-full border-[1.5px] border-signal/20 border-t-signal ${props.class ?? ""}`}
      style={{ width: px(), height: px(), transform: spin.transform }}
    />
  );
}
