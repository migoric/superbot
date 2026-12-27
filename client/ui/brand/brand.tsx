import { cleanup, createMotion, effect, reduceMotion, View } from "nsh";
import { BotAvatar } from "./avatar";

/**
 * 品牌标记：小助（青碧小幽灵）出任门面。
 * 内层 APNG 负责绒毛级表情动作，外层叠加原生 UI 线程 MotionPreset「float」
 * 上下轻浮动（3.2s 慢周期），系统开启「减弱动态效果」时静止。
 */
export function BrandMark(props?: { tone?: "seal" | "adaptive"; size?: number }) {
  const px = () => props?.size ?? 40;
  const float = createMotion({});

  effect(() => {
    if (reduceMotion()) return;
    void float.play("float", { duration: 3200 });
    cleanup(() => float.stop());
  });

  return (
    <View
      class="shrink-0 items-center justify-center"
      style={{ width: px(), height: px(), ...float.style }}
    >
      <BotAvatar hue={1} mood="idle" name="小助" pixelSize={px()} />
    </View>
  );
}
