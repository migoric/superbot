/**
 * 设计令牌门禁（被 scripts/check-architecture.mjs 调用）。
 *
 * 三件事：
 * 1. 令牌纪律计数（只降不升的棘轮）：越界字号 / 越界圆角 / 任意值颜色类 / 内联颜色字面量。
 * 2. 表面与文字对比度下限（读 client/theme.json 实际色值计算）。
 * 3. 右缘面板调色板与 theme.json 的 edge-* 令牌保持同值。
 *
 * 统计口径：只看 client/features、client/ui 与 App.tsx 的 .tsx，剥离注释后统计真实代码。
 * 允许清单只放「颜色本质上是素材/画布/外部品牌」的文件，新增需在 ALLOWLIST 里写明理由。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { readdirSync, statSync } from 'node:fs';

const SCAN_ROOTS = ['client/features', 'client/ui'];
const SCAN_FILES = ['client/App.tsx'];

/** 颜色属于素材/画布/外部品牌，不参与调色板收敛的文件 */
const ALLOWLIST = new Map([
  ['client/ui/effects/paper-grain.tsx', '纸纹肌理（装饰层，非界面语义色）'],
  ['client/ui/brand/brand-icon.tsx', '外部产品官方标志色（Claude/Kimi/DeepSeek 等）'],
  ['client/ui/brand/avatar.tsx', '专员身份色环调色板（插画素材）'],
  ['client/features/mobile/pages/phone-bot-pages.tsx', '同一身份色环调色板的手机端镜像'],
  ['client/features/board/topology/delegation-topology.tsx', 'Canvas 连线描边色（Canvas 不解析 CSS 变量）'],
  ['client/features/settings/channels/telegram-account-body.tsx', '二维码画布与前景色'],
  ['client/features/settings/channels/feishu-card.tsx', '二维码画布与前景色'],
]);

const FONT_RE = /text-\[[0-9]+(?:\.[0-9]+)?px\]/g;
// 只允许 nsh.json 声明的四档圆角（sm/md/lg/sheet）与全圆（头像/圆点/徽标/进度轨道），其余命名与任意值一律拦截
const RADIUS_TOKEN_RE = /\brounded-[a-z0-9]+(?:\[[^\]]+\])?|\brounded-\[[^\]]+\]/g;
const ALLOWED_RADII = new Set(['rounded-sm', 'rounded-md', 'rounded-lg', 'rounded-sheet', 'rounded-full']);
const COLOR_CLASS_RE = /\b(?:bg|text|border|tint|fill|stroke)-\[#[0-9a-fA-F]{3,8}\]/g;
const INLINE_COLOR_RE = /#[0-9a-fA-F]{6}\b|rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+/g;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.tsx')) out.push(full);
  }
  return out;
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function lum(hex) {
  const h = hex.replace('#', '');
  const c = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

export function contrast(a, b) {
  const la = lum(a);
  const lb = lum(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

export function scanDesignTokens(repoRoot) {
  const files = [
    ...SCAN_ROOTS.flatMap((r) => walk(join(repoRoot, r))),
    ...SCAN_FILES.map((f) => join(repoRoot, f)).filter((f) => existsSync(f)),
  ]
    .map((f) => relative(repoRoot, f).replace(/\\/g, '/'))
    .sort();

  const counts = { designFontSizes: 0, designRadii: 0, designColorClasses: 0, designColorLiterals: 0 };
  const details = [];
  for (const rel of files) {
    const code = stripComments(readFileSync(join(repoRoot, rel), 'utf8'));
    const font = code.match(FONT_RE)?.length ?? 0;
    const radius = (code.match(RADIUS_TOKEN_RE) ?? []).filter((tok) => !ALLOWED_RADII.has(tok)).length;
    const colorClass = code.match(COLOR_CLASS_RE)?.length ?? 0;
    const literal = ALLOWLIST.has(rel) ? 0 : code.match(INLINE_COLOR_RE)?.length ?? 0;
    counts.designFontSizes += font;
    counts.designRadii += radius;
    counts.designColorClasses += colorClass;
    counts.designColorLiterals += literal;
    if (font + radius + colorClass + literal > 0) {
      details.push(`${rel}：越界字号 ${font}、越界圆角 ${radius}、任意值颜色类 ${colorClass}、内联颜色 ${literal}`);
    }
  }

  const errors = [];
  // 表面与文字对比度下限
  const themePath = join(repoRoot, 'client/theme.json');
  if (existsSync(themePath)) {
    const theme = JSON.parse(readFileSync(themePath, 'utf8'));
    const modes = { light: theme.cssVars?.light ?? {}, dark: theme.cssVars?.dark ?? {} };
    for (const [mode, t] of Object.entries(modes)) {
      const need = (label, a, b, floor) => {
        if (!a || !b) return;
        const got = contrast(a, b);
        if (got < floor) errors.push(`theme.json ${mode}：${label} 对比度 ${got.toFixed(2)}:1 低于下限 ${floor}:1（${a} / ${b}）`);
      };
      // 现实里的浅色应用靠 1.05–1.10 + 细边 + 阴影分层；旧值 1.25 只能靠把画布压成深灰才达标，结果整屏发闷不让改。
      need('背景 vs 卡片', t.background, t.card, 1.05);
      need('背景 vs 边框', t.background, t.border, 1.1);
      need('正文 vs 背景', t.foreground, t.background, 4.5);
      need('次要文字 vs 背景', t['muted-foreground'], t.background, 4.5);
      need('卡片 vs 选中态', t.card, t.selected, 1.12);
    }
  }

  // 右缘面板调色板必须与 theme.json 的 edge-* 令牌同值（浅 / 深两套分别核对）
  const atmoPath = join(repoRoot, 'client/ui/foundation/atmosphere.ts');
  if (existsSync(atmoPath) && existsSync(themePath)) {
    const atmo = readFileSync(atmoPath, 'utf8');
    const theme = JSON.parse(readFileSync(themePath, 'utf8'));
    const camel = (k) => k.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
    for (const [mode, constName] of [['light', 'EDGE_HEX_LIGHT'], ['dark', 'EDGE_HEX_DARK']]) {
      const block = new RegExp(`${constName} = \\{([\\s\\S]*?)\\} as const;`).exec(atmo)?.[1] ?? '';
      const hexes = new Map([...block.matchAll(/(\w+):\s*"(#[0-9a-fA-F]{6})"/g)].map((m) => [m[1], m[2].toLowerCase()]));
      const vars = theme.cssVars?.[mode] ?? {};
      for (const [key, value] of Object.entries(vars)) {
        if (!key.startsWith('edge-')) continue;
        const name = camel(key.slice('edge-'.length));
        const got = hexes.get(name);
        if (!got) errors.push(`${constName} 缺少 ${name}（theme.json ${mode} 有 ${key}）`);
        else if (got !== String(value).toLowerCase()) errors.push(`${constName}.${name}=${got} 与 theme.json ${mode}.${key}=${value} 不一致`);
      }
    }
  }

  return { counts, details, errors, scanned: files.length, allowlist: ALLOWLIST };
}
