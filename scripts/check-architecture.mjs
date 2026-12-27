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
 */
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

if (process.argv.includes('--update-baseline')) {
  const nextLegacy = {};
  for (const { rel, lineCount } of fileMetas) {
    if (lineCount <= MAX_LINES) continue;
    const prev = legacyCaps[rel];
    nextLegacy[rel] = prev === undefined ? lineCount : Math.min(prev, lineCount);
  }
  legacyCaps = nextLegacy;
  writeFileSync(BASELINE_PATH, `${JSON.stringify({ maxLines: MAX_LINES, legacy: legacyCaps }, null, 2)}\n`, 'utf8');
  console.log(`[check-arch] 已收紧基线：${Object.keys(legacyCaps).length} 个历史大文件登记在 scripts/architecture-baseline.json`);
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

if (errors.length > 0) {
  console.error(`\n[check-arch] 发现 ${errors.length} 处架构规范违规：`);
  for (const e of errors) console.error(`  ✗ ${e}`);
  process.exit(1);
}

console.log(`[check-arch] 通过：${allFiles.length} 个源文件符合 ≤${MAX_LINES} 行（存量基线 ${Object.keys(legacyCaps).length} 个）与依赖边界规范`);
