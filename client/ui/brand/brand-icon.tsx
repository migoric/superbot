/**
 * 模型 / 编程引擎官方品牌图标（本地 SVG 资源，零外部请求）：
 * - Claude Code：橙色像素小人官方标志（#D97757）；
 * - Codex：蓝紫渐变官方提示符标志；
 * - Kimi：蓝点黑 K 官方标志（#1783FF）；
 * - DeepSeek：官方蓝鲸鱼（#4D6BFE）。
 *
 * 注意：品牌色 SVG 不传 tint-*，保持原始配色；默认垫一块固定白底细边圆角小底板（tile），
 * 保证 Kimi 黑 K、Codex 白底方块等在深色主题下依然清晰一致。
 */
import { Image, View } from "nsh";
import claudeCodeSvg from "../../assets/brands/claude-code.svg";
import codexSvg from "../../assets/brands/codex.svg";
import deepseekSvg from "../../assets/brands/deepseek.svg";
import kimiSvg from "../../assets/brands/kimi.svg";

const BRAND_SRC: Record<string, typeof deepseekSvg> = {
  claude: claudeCodeSvg,
  "claude-code": claudeCodeSvg,
  anthropic: claudeCodeSvg,
  codex: codexSvg,
  openai: codexSvg,
  kimi: kimiSvg,
  "kimi-code": kimiSvg,
  moonshot: kimiSvg,
  deepseek: deepseekSvg,
  dsh: deepseekSvg,
};

export function isKnownBrand(engine: string | null | undefined): boolean {
  return !!engine && Object.prototype.hasOwnProperty.call(BRAND_SRC, engine);
}

export function BrandIcon(props: { engine: string | null | undefined; size?: number; tile?: boolean; testID?: string }) {
  const size = props.size ?? 28;
  const src = BRAND_SRC[props.engine ?? ""];
  if (!src) return null;
  const useTile = props.tile ?? size >= 20;
  if (!useTile) {
    return <Image testID={props.testID} src={src} style={{ width: size, height: size, objectFit: "contain" }} />;
  }
  const inner = Math.max(10, Math.round(size * 0.72));
  const radius = Math.max(4, Math.round(size * 0.26));
  return (
    <View
      testID={props.testID}
      class="shrink-0 items-center justify-center"
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        backgroundColor: "#ffffff",
        borderWidth: 1,
        borderColor: "rgba(0,0,0,0.08)",
      }}
    >
      <Image src={src} style={{ width: inner, height: inner, objectFit: "contain" }} />
    </View>
  );
}
