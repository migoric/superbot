import { createMotion, effect, View } from "nsh";
import { SETTLE } from "./atmosphere";

function Sheen() {
  const sweep = createMotion({});
  effect(() => {
    void sweep.play({
      duration: 2100,
      iterations: "infinite",
      easing: "easeInOut",
      keyframes: [{ translateX: -90 }, { translateX: 460 }],
    });
  });
  return (
    <View
      style={{
        position: "absolute",
        top: 0,
        bottom: 0,
        left: 0,
        width: 80,
        pointerEvents: "none",
        backgroundImage: "linear-gradient(90deg, rgba(255,255,255,0), rgba(255,255,255,0.55), rgba(255,255,255,0))",
        opacity: sweep.opacity,
        transform: sweep.transform,
      }}
    />
  );
}

/** 圆头空气感进度条（v32）：6px 圆润轨道 + 弹簧平滑推进 + 运行中柔光掠过 */
export function ProgressLine(props: { percent: () => number; live?: () => boolean; class?: string }) {
  const percent = () => Math.max(0, Math.min(100, props.percent()));
  const live = () => (props.live ? props.live() : false);
  return (
    <View class={`relative h-1.5 overflow-hidden rounded-full bg-signal/10 ${props.class ?? ""}`}>
      <View
        class="relative h-full w-full origin-left overflow-hidden rounded-full bg-signal transition-transform duration-500"
        style={{
          scale: [percent() / 100, 1],
          transitionTimingFunction: `cubic-bezier(${SETTLE.join(", ")})`,
        }}
      >
        <If when={live()}>
          <Sheen />
        </If>
      </View>
    </View>
  );
}

export function Spinner(props: { size?: number; class?: string }) {
  const spin = createMotion({});
  effect(() => {
    void spin.play({ duration: 900, iterations: "infinite", easing: "linear", keyframes: { rotate: [0, 360] } });
  });
  const px = () => props.size ?? 14;
  return (
    <View
      class={`shrink-0 rounded-full border-[1.5px] border-signal/20 border-t-signal ${props.class ?? ""}`}
      style={{ width: px(), height: px(), transform: spin.transform }}
    />
  );
}
