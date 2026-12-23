import { View } from "nsh";
import type { ViewStyle } from "nsh";

/**
 * 渐进边缘模糊（NSH 官网 Styling 配方）：5 层半径倍增的 backdropFilter，
 * 各自用 maskImage 线性渐变向内遮罩，列表滑入顶栏下方时由清晰自然晕开成模糊，
 * 没有一条生硬的毛玻璃分界线。区域保持窄小以控制每帧模糊开销。
 */
const LAYERS = 5;

export function ProgressiveBlur(props: {
  radius?: number;
  height?: number;
  class?: string;
  edge?: "top" | "bottom";
}) {
  const radius = () => props.radius ?? 16;
  const dir = () => (props.edge === "bottom" ? "to top" : "to bottom");
  const box = (): ViewStyle => ({
    position: "absolute",
    left: 0,
    right: 0,
    ...(props.edge === "bottom" ? { bottom: 0 } : { top: 0 }),
    height: props.height ?? 28,
    pointerEvents: "none",
  });
  return (
    <View class={`z-10 ${props.class ?? ""}`} style={box()}>
      <Each of={[0, 1, 2, 3, 4]} key={(i) => String(i)}>
        {(i) => (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              bottom: 0,
              backdropFilter: `blur(${radius() / 2 ** (LAYERS - 1 - i())}px)`,
              maskImage: `linear-gradient(${dir()}, transparent ${(i() / LAYERS) * 100}%, black ${((i() + 1) / LAYERS) * 100}%)`,
            }}
          />
        )}
      </Each>
    </View>
  );
}
