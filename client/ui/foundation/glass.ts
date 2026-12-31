import type { ViewStyle } from "nsh";

/**
 * Liquid Glass 表面规范（对齐 NSH 设计指南「Liquid Glass and macOS-style interfaces」，PR #9376）：
 *
 * 1. 颜色是 tint，不是填充：liquid 材质上 `backgroundColor` 必须 `transparent`，着色全放 `glassTintColor`，
 *    否则哪怕 30–50% 的填充也会把玻璃盖成一块平灰。tint 透明度上限 0.8（唯一例外：主按钮 0.88）。
 * 2. 玻璃自己给边：材质在白底上看不出边界，所以统一附带一条 0.5px 细线 + 一层柔和阴影；
 *    深色模式的浅色边线用 inset，画在外侧会被玻璃折射成亮斑。
 * 3. 文字下面只用 `"regular"`：开启「降低透明度」时 macOS 会把 `"clear"` 画成不透明深灰（浅色模式也是）。
 * 4. 交互玻璃（`regular interactive`）放在可按下视图本身上，禁用时退回 `"regular"`；不在玻璃上再叠玻璃。
 * 5. 不做和窗口/面板一样大的玻璃：那会每帧重新合成，滚动帧率可能直接砍半（侧栏/标题栏用纯色填充）。
 *
 * 这里保持零运行时依赖（仅 type import），无头测试可以直接按材质断言；`native.ts` 负责注入当前平台与配色。
 */

export type GlassMaterial = "liquid" | "blur" | "opaque";

/** 玻璃上托着什么：决定 tint 的透明度（见上方规范与设计指南的 tint 表） */
export type GlassRole = "menu" | "bar" | "quiet" | "main";

const EDGE_LIGHT = "0 0 0 0.5px rgba(0,0,0,0.16), 0 6px 20px rgba(0,0,0,0.10)";
const EDGE_DARK = "0 0 0 0.5px rgba(0,0,0,0.48), 0 6px 20px rgba(0,0,0,0.42), inset 0 0 0 0.5px rgba(255,255,255,0.14)";

/** 当前系统在浮动表面背后画什么：Liquid Glass、模糊，还是纯色 */
export function glassMaterialFor(os: string, version: string): GlassMaterial {
  const v = Number.parseInt(version, 10);
  const known = Number.isFinite(v);
  if (os === "ios" || os === "macos") return known && v >= 26 ? "liquid" : "blur";
  if (os === "android") return !known || v < 31 ? "opaque" : v >= 33 ? "liquid" : "blur";
  if (os === "linux") return "opaque";
  // windows / web / 未知平台：都可走 backdropFilter 回退（Windows 的填充更接近不透明，见 glassStyleOn）
  return "blur";
}

/** 某种表面在某配色下的 tint；dark 用应用深色面板色 (29, 37, 35) 而非纯黑 */
export function glassTint(role: GlassRole, dark: boolean, typing = false): string {
  switch (role) {
    case "main":
      return dark ? "rgba(255, 255, 255, 0.88)" : "rgba(0, 0, 0, 0.88)";
    case "quiet":
      return dark ? "rgba(255, 255, 255, 0.08)" : "rgba(255, 255, 255, 0.56)";
    case "bar":
      return dark
        ? `rgba(29, 37, 35, ${typing ? 0.64 : 0.58})`
        : `rgba(255, 255, 255, ${typing ? 0.50 : 0.32})`;
    case "menu":
    default:
      return dark ? "rgba(29, 37, 35, 0.42)" : "rgba(255, 255, 255, 0.34)";
  }
}

export interface GlassStyleOptions {
  dark: boolean;
  material?: GlassMaterial;
  role?: GlassRole;
  /** 输入框聚焦/正在输入时 bar 的 tint 加深（0.32→0.50 / 0.58→0.64） */
  typing?: boolean;
  /** 交互玻璃：必须放在可按下视图本身；禁用时自动退回普通 regular */
  interactive?: boolean;
  disabled?: boolean;
  /** 模糊回退的填充不透明度（默认 0.78；Windows 0.96，见 glassStyleOn） */
  fill?: number;
}

export function glassStyleFor(opts: GlassStyleOptions): ViewStyle {
  const { dark } = opts;
  const material = opts.material ?? "blur";
  const role = opts.role ?? "menu";
  const edge = dark ? EDGE_DARK : EDGE_LIGHT;
  const shape: ViewStyle = {
    borderCurve: "continuous",
    borderWidth: 0,
    boxShadow: edge,
  };
  const interactive = opts.interactive === true && opts.disabled !== true;
  if (material === "liquid") {
    return {
      borderCurve: "continuous",
      borderWidth: 0,
      backgroundColor: "transparent",
      glassEffect: interactive ? "regular interactive" : "regular",
      glassTintColor: glassTint(role, dark, opts.typing === true),
      // 交互玻璃不叠阴影：材质自己画边、透镜与指针高光，叠上去会挡住它们（同参考实现 interactive_glass_pill）
      ...(interactive ? {} : { boxShadow: edge }),
    };
  }
  if (material === "blur") {
    const fill = opts.fill ?? 0.78;
    return {
      ...shape,
      backgroundColor: dark ? `rgba(18, 22, 29, ${fill})` : `rgba(255, 255, 255, ${fill})`,
      backdropFilter: "blur(24px) saturate(1.6)",
    };
  }
  return { ...shape, backgroundColor: dark ? "#181e1c" : "#ffffff" };
}

/** 按运行平台解析材质与回退填充后生成样式（`os`/`version` 取自 NSH 的 `platform`） */
export function glassStyleOn(
  os: string,
  version: string,
  opts: Omit<GlassStyleOptions, "material" | "fill">,
): ViewStyle {
  const material = glassMaterialFor(os, version);
  return glassStyleFor({ ...opts, material, fill: os === "windows" ? 0.96 : 0.78 });
}
