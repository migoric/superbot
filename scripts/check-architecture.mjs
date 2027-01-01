#!/usr/bin/env node
/**
 * 架构与文件规模门禁（规范见根目录 AGENTS.md）：
 * 1. 单文件硬上限 500 行（自动生成的 DTO 文件豁免）：
 *    - 未列入 scripts/architecture-baseline.json 的文件超过 500 行 → 失败；
 *    - 已列入基线的历史大文件只允许变小（current <= 基线记录行数），一旦超限 → 失败；
 *    - `--update-baseline` 只能收紧基线（删除已降到 ≤500 的项、下调已变小的基线值），绝不放宽上限。
 * 2. 静态 import 依赖边界检查（仅解析 import/export ... from 与动态 import 路径）：
 *    - channels/shared/** 不得引用具体平台目录（feishu / telegram）；
 *    - Transport 层（*-transport.ts、bot-tunnel.ts、channels/feishu/transport.ts）只允许 `import type` 引用 channel 层；
 *    - 飞书与 Telegram 等不同平台的 channel 实现文件之间不得互相 import；
 *    - server/src 与 client/features 不得跨端源码 import。
 * 3. 值级循环依赖检查（忽略纯 type 导入与 typeof import 类型查询）：
 *    - server/src 内部不得有循环依赖强连通分量（SCC 必须全部单点）；
 *    - client/features 与 client/ui 内部同样不得有值级循环依赖。
 * 4. 复杂度棘轮（只降不升，基线存于 architecture-baseline.json 的 ratchets）：
 *    - runtime() 全局访问器调用点总数（服务层定位器，鼓励显式注入而非新增全局读取）；
 *    - `as unknown as` 类型逃逸强转总数（新代码应走类型化适配层，如 tasks/task-view.ts）。
 *    `--update-baseline` 只会收紧：存量核减或降低上限，绝不放宽。
 */
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanDesignTokens } from './design-tokens.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_PATH = join(REPO_ROOT, 'scripts/architecture-baseline.json');
const MAX_LINES = 500;

const SCAN_ROOTS = ['server/src', 'server/test', 'client/features', 'client/ui', 'client/tests'];
const SCAN_FILES = ['client/App.tsx'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'web', 'assets']);

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const allFiles = [
  ...SCAN_ROOTS.flatMap((r) => walk(join(REPO_ROOT, r))),
  ...SCAN_FILES.map((f) => join(REPO_ROOT, f)).filter((f) => existsSync(f)),
].map((f) => relative(REPO_ROOT, f).replace(/\\/g, '/')).sort();

const errors = [];

// ---------------------------------------------------------------- 1. 文件行数与棘轮基线

let baseline = { maxLines: MAX_LINES, legacy: {} };
if (existsSync(BASELINE_PATH)) {
  try {
    baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
  } catch (e) {
    console.error(`[check-arch] 基线文件解析失败：${e.message}`);
    process.exit(1);
  }
}
let legacyCaps = { ...(baseline.legacy ?? {}) };
const prevRatchets = { ...(baseline.ratchets ?? {}) };
const currentCounts = new Map();
const fileMetas = [];

for (const rel of allFiles) {
  const text = readFileSync(join(REPO_ROOT, rel), 'utf8');
  const head = text.slice(0, 200);
  const isGenerated = head.includes('AUTO-GENERATED') || head.includes('请勿手改');
  const lineCount = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
  currentCounts.set(rel, lineCount);
  fileMetas.push({ rel, lineCount, isGenerated });
}

// ---------------------------------------------------------------- 复杂度棘轮：runtime() 访问器调用数 与 as unknown as 类型逃逸数

const PROD_REL_PREFIXES = ['server/src/', 'client/features/', 'client/ui/'];
const prodFiles = allFiles.filter((rel) => PROD_REL_PREFIXES.some((p) => rel.startsWith(p)));
const runtimeCallsByFile = {};
let runtimeCallsTotal = 0;
let typeEscapesTotal = 0;
for (const rel of prodFiles) {
  // 注释里的示例文案不计入棘轮（只统计真实代码）
  const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const calls = text.match(/\bruntime\(\)/g);
  if (calls) {
    runtimeCallsByFile[rel] = calls.length;
    runtimeCallsTotal += calls.length;
  }
  const escapes = text.match(/\bas unknown as\b/g);
  if (escapes) typeEscapesTotal += escapes.length;
}
const design = scanDesignTokens(REPO_ROOT);
const ratchetSpecs = [
  { key: 'runtimeCalls', label: 'runtime() 全局访问器调用点', current: runtimeCallsTotal },
  { key: 'typeEscapes', label: 'as unknown as 类型逃逸强转', current: typeEscapesTotal },
  { key: 'designFontSizes', label: '越界字号（text-[Npx]）', current: design.counts.designFontSizes },
  { key: 'designRadii', label: '越界圆角（rounded-[Npx]）', current: design.counts.designRadii },
  { key: 'designColorClasses', label: '任意值颜色类（bg-[#…] 等）', current: design.counts.designColorClasses },
  { key: 'designColorLiterals', label: '内联颜色字面量（#hex / rgba）', current: design.counts.designColorLiterals },
];

if (process.argv.includes('--update-baseline')) {
  const nextLegacy = {};
  for (const { rel, lineCount } of fileMetas) {
    if (lineCount <= MAX_LINES) continue;
    const prev = legacyCaps[rel];
    nextLegacy[rel] = prev === undefined ? lineCount : Math.min(prev, lineCount);
  }
  legacyCaps = nextLegacy;
  const nextRatchets = {};
  for (const spec of ratchetSpecs) {
    const prev = prevRatchets[spec.key];
    nextRatchets[spec.key] = prev === undefined ? spec.current : Math.min(prev, spec.current);
    prevRatchets[spec.key] = nextRatchets[spec.key];
  }
  writeFileSync(BASELINE_PATH, `${JSON.stringify({ maxLines: MAX_LINES, legacy: legacyCaps, ratchets: nextRatchets }, null, 2)}\n`, 'utf8');
  console.log(`[check-arch] 已收紧基线：${Object.keys(legacyCaps).length} 个历史大文件、${ratchetSpecs.map((r) => `${r.key}<=${nextRatchets[r.key]}`).join(' / ')} 登记在 scripts/architecture-baseline.json`);
}
for (const spec of ratchetSpecs) {
  const cap = prevRatchets[spec.key];
  if (typeof cap !== 'number') {
    errors.push(`architecture-baseline.json 缺少 ratchets.${spec.key}（请运行 node scripts/check-architecture.mjs --update-baseline 登记初始上限）`);
  } else if (spec.current > cap) {
    errors.push(`${spec.label}总数 ${spec.current} 超过棘轮上限 ${cap}（只允许下降：请删减调用/强转，或改用显式依赖注入与任务视图适配层）`);
  }
}

errors.push(...design.errors);
for (const line of design.details) {
  errors.push(`设计令牌违规：${line}（字号用 text-caption/small/body/subhead/title/hero，圆角用 rounded-sm/md/lg/pill/sheet，颜色用 theme.json 语义令牌）`);
}

for (const { rel, lineCount, isGenerated } of fileMetas) {
  if (isGenerated || lineCount <= MAX_LINES) continue;
  const cap = legacyCaps[rel];
  if (cap === undefined) {
    errors.push(`${rel} 行数 ${lineCount} 超过上限 ${MAX_LINES}（新增文件不得超 ${MAX_LINES} 行，请按职责拆分）`);
  } else if (lineCount > cap) {
    errors.push(`${rel} 行数 ${lineCount} 超过历史基线 ${cap}（存量超限文件只允许变小，不允许继续膨胀）`);
  }
}

// ---------------------------------------------------------------- 2. 依赖边界检查

function extractImports(text) {
  const result = [];
  const fromRe = /(?:^|[\n;])\s*(import|export)\s+([^'";]*?)\s+from\s*['"]([^'"]+)['"]/g;
  for (const m of text.matchAll(fromRe)) {
    result.push({ spec: m[3], typeOnly: /^type\b/.test(m[2].trim()) });
  }
  const bareRe = /(?:^|[\n;])\s*import\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g;
  for (const m of text.matchAll(bareRe)) {
    result.push({ spec: m[1] ?? m[2], typeOnly: false });
  }
  return result.filter((x) => typeof x.spec === 'string');
}

function resolveLocal(fromRel, spec) {
  if (!spec.startsWith('.')) return null;
  let target = resolve(dirname(join(REPO_ROOT, fromRel)), spec).replace(/\\/g, '/');
  const relTarget = relative(REPO_ROOT, target).replace(/\\/g, '/');
  return relTarget;
}

const PLATFORM_CH = [
  { dir: 'server/src/channels/feishu', label: 'feishu' },
  { dir: 'server/src/channels/telegram', label: 'telegram' },
];

for (const rel of allFiles) {
  const text = readFileSync(join(REPO_ROOT, rel), 'utf8');
  const imports = extractImports(text);
  for (const imp of imports) {
    const spec = imp.spec;
    const local = resolveLocal(rel, spec);
    if (!local) continue;

    // 规则 1：channels/shared 不依赖具体平台
    if (rel.startsWith('server/src/channels/shared/')) {
      if (local.startsWith('server/src/channels/feishu/') || local.startsWith('server/src/channels/telegram/')) {
        errors.push(`${rel} 引用了具体平台模块 ${spec}（channels/shared 必须平台无关）`);
      }
    }

    // 规则 2：transport 层不得运行时依赖 channel 层
    const isTransport = /(?:-transport|\/transport|bot-tunnel)\.ts$/.test(rel);
    if (isTransport && /(?:channel|account-channel|bot-channel)\.js$/.test(local) && !imp.typeOnly) {
      errors.push(`${rel} 运行时 import 了 channel 层模块 ${spec}（传输层只允许 import type，业务依赖用接口反转）`);
    }

    // 规则 3：不同平台 channel 之间不互相 import
    const myPlatform = PLATFORM_CH.find((p) => rel.startsWith(`${p.dir}/`) && !rel.startsWith('server/src/channels/shared'));
    if (myPlatform) {
      const other = PLATFORM_CH.find((p) => p.label !== myPlatform.label);
      if (local.startsWith(`${other.dir}/`)) {
        errors.push(`${rel} 跨平台引用了 ${spec}（平台共用逻辑请下沉到 channels/shared）`);
      }
    }

    // 规则 4：前后端源码不交叉 import
    if (rel.startsWith('server/src/') && (local.startsWith('client/') || local.includes('/client/'))) {
      errors.push(`${rel} 跨端引用了客户端源码 ${spec}`);
    }
    if ((rel.startsWith('client/features/') || rel.startsWith('client/ui/')) && local.startsWith('server/src/')) {
      errors.push(`${rel} 跨端引用了服务端源码 ${spec}（契约请用 scripts/sync-protocol.mjs 生成的 protocol-types）`);
    }
  }
}

// ---------------------------------------------------------------- 3. 值级循环依赖（忽略纯 type 导入 / typeof import 类型查询）

function runtimeImportSpecs(text) {
  const cleaned = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const specs = [];
  for (const m of cleaned.matchAll(/(?:^|[\n;])\s*import\s+(type\s+)?([^'";]*?)\s+from\s*['"](\.[^'"]+)['"]/g)) {
    if (m[1]) continue;
    const clause = m[2] ?? '';
    const braced = clause.match(/\{([\s\S]*)\}/);
    if (braced && !clause.replace(/\{[\s\S]*\}/, '').replace(/[,\s]/g, '')) {
      const items = braced[1].split(',').map((x) => x.trim()).filter(Boolean);
      if (items.length > 0 && items.every((x) => x.startsWith('type '))) continue;
    }
    specs.push(m[3]);
  }
  for (const m of cleaned.matchAll(/(?:^|[\n;])\s*export\s+(type\s+)?(\*|\{[^}]*\})\s*from\s*['"](\.[^'"]+)['"]/g)) {
    if (m[1]) continue;
    if (m[2] === '*') {
      specs.push(m[3]);
      continue;
    }
    const items = m[2].slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean);
    if (items.length > 0 && items.every((x) => x.startsWith('type '))) continue;
    specs.push(m[3]);
  }
  // 动态 import()：排除 `typeof import('./x')` 这类纯类型查询
  for (const m of cleaned.matchAll(/(?<!typeof\s)\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g)) specs.push(m[1]);
  return specs;
}

function checkValueCycles(label, roots) {
  const scope = allFiles.filter((rel) => roots.some((r) => rel === r || rel.startsWith(`${r}/`)));
  const scopeSet = new Set(scope.map((rel) => rel.replace(/\.(ts|tsx)$/, '')));
  const stemOf = (rel) => rel.replace(/\.(ts|tsx)$/, '');
  const adj = new Map();
  for (const rel of scope) {
    const deps = new Set();
    for (const spec of runtimeImportSpecs(readFileSync(join(REPO_ROOT, rel), 'utf8'))) {
      const target = resolve(dirname(join(REPO_ROOT, rel)), spec).replace(/\\/g, '/');
      const relTarget = relative(REPO_ROOT, target).replace(/\\/g, '/');
      for (const cand of [relTarget.replace(/\.(ts|tsx)$/, ''), relTarget.replace(/\.js$/, '')]) {
        if (scopeSet.has(cand) && cand !== stemOf(rel)) deps.add(cand);
      }
    }
    adj.set(stemOf(rel), [...deps]);
  }
  let seq = 0;
  const indices = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const cyclic = [];
  const strong = (v) => {
    indices.set(v, seq);
    low.set(v, seq);
    seq += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), indices.get(w)));
      }
    }
    if (low.get(v) === indices.get(v)) {
      const comp = [];
      for (;;) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) cyclic.push(comp.sort());
    }
  };
  for (const v of adj.keys()) if (!indices.has(v)) strong(v);
  for (const comp of cyclic) {
    errors.push(`${label} 存在值级循环依赖（${comp.length} 个文件）：${comp.join(' <-> ')}`);
  }
}

checkValueCycles('server/src', ['server/src']);
checkValueCycles('client/features|ui', ['client/features', 'client/ui']);

if (errors.length > 0) {
  console.error(`\n[check-arch] 发现 ${errors.length} 处架构规范违规：`);
  for (const e of errors) console.error(`  ✗ ${e}`);
  process.exit(1);
}

console.log(
  `[check-arch] 通过：${allFiles.length} 个源文件符合 ≤${MAX_LINES} 行（存量基线 ${Object.keys(legacyCaps).length} 个）、依赖边界与值级零循环；` +
    `${ratchetSpecs.map((r) => `${r.key} ${r.current}/${prevRatchets[r.key]}`).join(' · ')}`,
);
