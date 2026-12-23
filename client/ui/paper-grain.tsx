import { colorScheme, Shader, shadersAvailable, View } from "nsh";
import type { ViewStyle } from "nsh";

/**
 * 克制的 GPU 纸面颗粒与晨光底色（WGSL 原生绘制）：
 * 不做彩色极光或霓虹光晕，只给极浅的米白纸面叠一层同色系柔和晨光与细颗粒，
 * 静态 uniform 且不读 nsh.time —— 只在尺寸或主题变化时画一次，GPU 零常驻开销。
 * 设备不支持 shader 时直接回退为 CSS 渐变底色。
 */
const PAPER_WGSL = /* wgsl */ `
struct Uniforms { base: vec4f, tint: vec4f }

fn hash2(p: vec2f) -> f32 {
  return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453);
}

fn shade(uv: vec2f) -> vec4f {
  let aspect = nsh.size.x / max(nsh.size.y, 1.0);
  let p = vec2f(uv.x * aspect, uv.y);
  let center = vec2f(0.42 * aspect, 0.36);
  let d = distance(p, center);
  let light = smoothstep(0.72, 0.0, d);
  let grain = (hash2(floor(uv * nsh.size * 1.5)) - 0.5) * 0.028;
  let rgb = mix(uniforms.base.rgb, uniforms.tint.rgb, light * 0.55) + grain;
  return vec4f(rgb, 1.0);
}
`;

export function PaperGrain(props: { class?: string; style?: ViewStyle }) {
  const dark = () => colorScheme() === "dark";
  const cssFallback = () =>
    dark()
      ? "radial-gradient(circle at 42% 36%, rgba(42, 68, 60, 0.35) 0%, rgba(26, 29, 28, 0) 72%)"
      : "radial-gradient(circle at 42% 36%, rgba(222, 241, 234, 0.9) 0%, rgba(247, 248, 247, 0) 72%)";

  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        pointerEvents: "none",
        backgroundImage: cssFallback(),
        ...props.style,
      }}
    >
      <If when={shadersAvailable()}>
        <Shader
          source={PAPER_WGSL}
          paused={true}
          uniforms={{
            base: dark() ? "#1d201f" : "#f7f8f7",
            tint: dark() ? "#2c4b42" : "#dff0ea",
          }}
          style={{ width: "100%", height: "100%", borderRadius: 16 }}
        />
      </If>
    </View>
  );
}
