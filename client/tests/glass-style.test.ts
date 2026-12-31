/**
 * Liquid Glass 表面规范测试（对齐 NSH 设计指南 PR #9376）：
 *  - 材质按平台/版本判定：macOS/iOS 26+、Android 13+ 才用 liquid；
 *  - liquid 必须是透明底 + glassTintColor，着色不超过 0.8（主操作 0.9），且自带细边与柔和阴影，深色浅线用 inset；
 *  - blur 回退必须有 backdropFilter 且填充 ≤ 0.8（Windows 接近不透明）；opaque 回退不再挂模糊/玻璃；
 *  - 交互玻璃禁用时退回普通 regular；输入中的 bar 着色加深。
 */
import { expect, test } from "nsh/test";
import { glassMaterialFor, glassStyleFor, glassStyleOn, glassTint, type GlassRole } from "../ui/foundation/glass";

function alphaOf(color: unknown): number {
  const m = /rgba\([^)]*,\s*([0-9.]+)\)$/.exec(String(color));
  return m ? Number(m[1]) : 1;
}

test("材质判定：macOS/iOS 26+ 与 Android 13+ 才是 Liquid Glass", () => {
  expect(glassMaterialFor("macos", "27.2")).toBe("liquid");
  expect(glassMaterialFor("macos", "26.0")).toBe("liquid");
  expect(glassMaterialFor("macos", "15.6")).toBe("blur");
  expect(glassMaterialFor("ios", "26.1")).toBe("liquid");
  expect(glassMaterialFor("ios", "18.2")).toBe("blur");
  // Android 的 platform.version 是 API level：33+（Android 13）liquid，31–32 模糊，30 及以下纯色
  expect(glassMaterialFor("android", "34")).toBe("liquid");
  expect(glassMaterialFor("android", "31")).toBe("blur");
  expect(glassMaterialFor("android", "30")).toBe("opaque");
  expect(glassMaterialFor("linux", "6.1")).toBe("opaque");
  expect(glassMaterialFor("windows", "11")).toBe("blur");
  // 无头测试 / 未知版本号按可模糊回退处理
  expect(glassMaterialFor("macos", "")).toBe("blur");
});

test("liquid：透明底 + glassTintColor 上色，tint ≤ 0.8（主操作 0.9），自带细边与柔和阴影", () => {
  for (const dark of [false, true]) {
    for (const role of ["menu", "bar", "quiet", "main"] as GlassRole[]) {
      const style = glassStyleFor({ dark, material: "liquid", role });
      expect(style.backgroundColor).toBe("transparent");
      expect(style.backdropFilter).toBeUndefined();
      expect(style.glassEffect).toBe("regular");
      expect(style.glassTintColor).toBeTruthy();
      expect(alphaOf(style.glassTintColor)).toBeLessThanOrEqual(role === "main" ? 0.9 : 0.8);
      const shadow = String(style.boxShadow);
      expect(shadow).toContain("0.5px");
      expect(shadow).toContain("0 6px 20px");
      if (dark) expect(shadow).toContain("inset");
      else expect(shadow).not.toContain("inset");
    }
  }
});

test("交互玻璃放在可按下视图本身，禁用时退回普通 regular", () => {
  const active = glassStyleFor({ dark: false, material: "liquid", role: "quiet", interactive: true });
  expect(active.glassEffect).toBe("regular interactive");
  // 交互玻璃让材质自己画边：不叠阴影，避免挡住透镜与指针高光
  expect(active.boxShadow).toBeUndefined();
  const disabled = glassStyleFor({ dark: false, material: "liquid", role: "quiet", interactive: true, disabled: true });
  expect(disabled.glassEffect).toBe("regular");
  expect(String(disabled.boxShadow)).toContain("0.5px");
  const main = glassStyleFor({ dark: true, material: "liquid", role: "main", interactive: true });
  expect(main.glassEffect).toBe("regular interactive");
  expect(alphaOf(main.glassTintColor)).toBeGreaterThan(0.85);
  expect(main.boxShadow).toBeUndefined();
});

test("输入中的 bar 着色加深", () => {
  expect(alphaOf(glassTint("bar", false, true))).toBeGreaterThan(alphaOf(glassTint("bar", false)));
  expect(alphaOf(glassTint("bar", true, true))).toBeGreaterThan(alphaOf(glassTint("bar", true)));
});

test("blur 回退：backdropFilter + ≤ 0.8 填充（Windows 接近不透明），不叠 glassEffect", () => {
  const light = glassStyleFor({ dark: false, material: "blur" });
  expect(String(light.backdropFilter)).toContain("blur(");
  expect(light.glassEffect).toBeUndefined();
  expect(alphaOf(light.backgroundColor)).toBeLessThanOrEqual(0.8);
  const dark = glassStyleFor({ dark: true, material: "blur" });
  expect(alphaOf(dark.backgroundColor)).toBeLessThanOrEqual(0.8);
  expect(dark.backgroundColor).not.toBe("transparent");
  const win = glassStyleOn("windows", "11", { dark: false });
  expect(alphaOf(win.backgroundColor)).toBeGreaterThan(0.9);
});

test("opaque 回退是纯色，不再挂模糊或玻璃材质", () => {
  const light = glassStyleOn("linux", "6.8", { dark: false });
  expect(light.backgroundColor).toBe("#ffffff");
  expect(light.backdropFilter).toBeUndefined();
  expect(light.glassEffect).toBeUndefined();
  expect(light.boxShadow).toBeTruthy();
  const dark = glassStyleOn("android", "30", { dark: true });
  expect(dark.backgroundColor).toBe("#181e1c");
});

test("菜单在浅/深色下都保留细边与柔和阴影", () => {
  for (const dark of [false, true]) {
    const style = glassStyleOn("macos", "27.2", { dark, role: "menu" });
    expect(style.glassEffect).toBe("regular");
    expect(String(style.boxShadow)).toContain("0.5px");
    expect(String(style.boxShadow)).toContain("0 6px 20px");
  }
});
