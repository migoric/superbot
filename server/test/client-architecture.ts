/**
 * 前端架构与工具链门禁（由 scripts/run-tests.mjs 自动发现并在独立子进程运行）：
 * 1. ui/ 为纯展示组件层：不依赖业务状态层 features/state，也不依赖任何 feature 视图目录；
 *    其中 ui/foundation/ 只放纯 .ts 令牌/动效/原生封装，不 import 任何 .tsx 组件；
 * 2. 状态层按领域拆分：store.ts 只做 re-export 门面（禁止重新长回上帝文件），8 个领域模块存在且单文件不超过 900 行；
 * 3. 业务 Markdown 正文唯一归属 features/board/content/markdown-body.tsx（不在 ui/ 留同名副本）；
 * 4. 状态层循环依赖清零（含桶文件 export ... from 重导出边，仅忽略纯 type 导入）；store-bus 自身零 state 依赖；
 * 5. TypeScript 工具链锁定 7.1 主版本系列。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = join(SERVER_ROOT, '..');
const CLIENT_DIR = join(REPO_ROOT, 'client');

let passed = 0;
function ok(cond: unknown, msg: string): asserts cond {
  assert.ok(cond, msg);
  passed++;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkFiles(p, out);
    else if (p.endsWith('.ts') || p.endsWith('.tsx')) out.push(p);
  }
  return out;
}

function main(): void {
  // 1. ui/ 纯展示层
  const uiFiles = walkFiles(join(CLIENT_DIR, 'ui'));
  ok(uiFiles.length >= 15, `ui/ 基础组件文件齐全（${uiFiles.length} 个）`);
  for (const file of uiFiles) {
    const text = readFileSync(file, 'utf8');
    const rel = relative(CLIENT_DIR, file);
    const imports = [...text.matchAll(/(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
    for (const spec of imports) {
      assert.ok(!spec.includes('features/state'), `${rel} 不得依赖业务状态层（发现 ${spec}）`);
      assert.ok(!spec.includes('features/board') && !spec.includes('features/dispatch') && !spec.includes('features/bots'), `${rel} 不得依赖业务视图组件（发现 ${spec}）`);
    }
  }
  ok(true, 'ui/ 不依赖 features/state 或业务视图目录');

  // 1b. ui/foundation/ 纯 .ts 基础层约束
  const foundationDir = join(CLIENT_DIR, 'ui/foundation');
  ok(existsSync(foundationDir), 'ui/foundation/ 目录存在（收纳纯 .ts 令牌与工具）');
  const foundationFiles = walkFiles(foundationDir);
  ok(foundationFiles.length >= 4, `ui/foundation/ 收纳基础文件（${foundationFiles.length} 个）`);
  for (const file of foundationFiles) {
    ok(file.endsWith('.ts'), `foundation 下只放纯 .ts 文件：${relative(CLIENT_DIR, file)}`);
    const text = readFileSync(file, 'utf8');
    const specs = [...text.matchAll(/(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
    for (const spec of specs) {
      ok(!spec.includes('features/'), `${file} 不得依赖 features（发现 ${spec}）`);
      const resolvedTsx = join(dirname(file), spec + '.tsx');
      ok(!existsSync(resolvedTsx), `foundation 文件 ${file} 不得 import .tsx 组件（发现 ${spec}）`);
    }
  }

  // 2. 状态层领域模块与门面约束
  const stateDir = join(CLIENT_DIR, 'features/state');
  const storeText = readFileSync(join(stateDir, 'store.ts'), 'utf8');
  const storeLines = storeText.split('\n').filter((l) => l.trim().length > 0);
  ok(storeLines.length < 60, `store.ts 保持薄门面（当前 ${storeLines.length} 个非空行 < 60）`);
  ok(!storeText.includes('signal('), 'store.ts 不再定义业务 signal（由各领域的模块定义）');

  const domainModules = [
    'board/board-store.ts',
    'navigation-store.ts',
    'board/dispatch-store.ts',
    'board/task-actions.ts',
    'bots-store.ts',
    'automations-store.ts',
    'settings/settings-store.ts',
    'governance/governance-store.ts',
  ];
  for (const name of domainModules) {
    const p = join(stateDir, name);
    ok(existsSync(p), `领域状态模块存在：${name}`);
    const n = readFileSync(p, 'utf8').split('\n').length;
    ok(n < 900, `${name} 单文件行数 ${n} < 900（防上帝文件回潮）`);
  }

  // 3. MarkdownBody 位置唯一
  ok(existsSync(join(CLIENT_DIR, 'features/board/content/markdown-body.tsx')), 'MarkdownBody 位于 features/board/content/markdown-body.tsx');
  ok(!existsSync(join(CLIENT_DIR, 'ui/markdown.tsx')), 'ui/markdown.tsx 旧路径已移除（无重复实现）');
  ok(!existsSync(join(CLIENT_DIR, 'ui/task-checks.ts')), 'ui/task-checks.ts 已随正文移入 board/content/');

  // 3b. features/ 大视图拆分后的壳文件防回弹与跨域依赖约束
  const shellBudgets: Array<[string, number]> = [
    ['features/mobile/phone.tsx', 450],
    ['features/board/inspector/index.tsx', 450],
    ['features/edge/edge-companion.tsx', 450],
  ];
  for (const [rel, maxLines] of shellBudgets) {
    const p = join(CLIENT_DIR, rel);
    ok(existsSync(p), `视图壳文件存在：${rel}`);
    const n = readFileSync(p, 'utf8').split('\n').length;
    ok(n < maxLines, `${rel} 保持薄壳（当前 ${n} 行 < ${maxLines}）`);
  }
  for (const rel of ['features/dispatch/composer/composer.tsx', 'features/dispatch/composer/mention-editor.tsx']) {
    const text = readFileSync(join(CLIENT_DIR, rel), 'utf8');
    ok(!text.includes('../edge/'), `${rel} 不反向依赖 edge/（@ 纯模型统一走 dispatch/composer/mention-model.ts）`);
  }
  ok(!existsSync(join(CLIENT_DIR, 'features/edge/edge-state.ts')) || !readFileSync(join(CLIENT_DIR, 'features/edge/edge-state.ts'), 'utf8').includes('activeMentionRange('), '@ 候选纯函数已归位 dispatch/composer/mention-model.ts');

  // 4. TypeScript 7.1 版本约束
  const pkg = JSON.parse(readFileSync(join(SERVER_ROOT, 'package.json'), 'utf8')) as { devDependencies?: Record<string, string> };
  const tsRange = pkg.devDependencies?.typescript ?? '';
  ok(/^\^?7\.1\./.test(tsRange), `typescript 版本锁定 7.1 系列（当前 ${tsRange}）`);
  const tsconfig = JSON.parse(readFileSync(join(SERVER_ROOT, 'tsconfig.json'), 'utf8')) as { compilerOptions?: { types?: string[] } };
  ok(Array.isArray(tsconfig.compilerOptions?.types) && tsconfig.compilerOptions!.types!.includes('node'), 'tsconfig.json 显式声明 types: ["node"]（适配 TS 7）');

  // 5. 状态层循环 import 静态门禁（强连通分量 SCC 必须全部单点，无自环）
  const stateFilePaths = walkFiles(stateDir).filter((p) => p.endsWith('.ts'));
  const stateStems = new Set(stateFilePaths.map((p) => relative(stateDir, p).replace(/\.ts$/, '').replace(/\\/g, '/')));
  const resolveStateSpec = (fromRel: string, spec: string): string => {
    const base = dirname(join(stateDir, fromRel));
    return relative(stateDir, join(base, spec)).replace(/\.ts$/, '').replace(/\\/g, '/');
  };
  const adj = new Map<string, string[]>();
  for (const filePath of stateFilePaths) {
    const stem = relative(stateDir, filePath).replace(/\.ts$/, '').replace(/\\/g, '/');
    const raw = readFileSync(filePath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const deps: string[] = [];
    for (const m of raw.matchAll(/import\s*(type\s*)?\{([^}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const specs = m[2]!.split(',').map((x) => x.trim()).filter(Boolean);
      const typeOnly = Boolean(m[1]) || (specs.length > 0 && specs.every((x) => x.startsWith('type ')));
      const target = resolveStateSpec(stem, m[3]!);
      if (!typeOnly && stateStems.has(target)) deps.push(target);
    }
    for (const m of raw.matchAll(/export\s*\{([^}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const specs = m[1]!.split(',').map((x) => x.trim()).filter(Boolean);
      const target = resolveStateSpec(stem, m[2]!);
      if (!specs.every((x) => x.startsWith('type ')) && stateStems.has(target)) deps.push(target);
    }
    for (const m of raw.matchAll(/export\s*\*\s*from\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const target = resolveStateSpec(stem, m[1]!);
      if (stateStems.has(target)) deps.push(target);
    }
    adj.set(stem, [...new Set(deps)]);
  }
  ok(!adj.get('store-bus')?.length, 'store-bus.ts 不静态依赖任何 state 模块（纯解环端口）');
  const idxMap = new Map<string, number>();
  const lowMap = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  let seq = 0;
  const comps: string[][] = [];
  const strong = (v: string): void => {
    idxMap.set(v, seq); lowMap.set(v, seq); seq++;
    stack.push(v); onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!idxMap.has(w)) { strong(w); lowMap.set(v, Math.min(lowMap.get(v)!, lowMap.get(w)!)); }
      else if (onStack.has(w)) { lowMap.set(v, Math.min(lowMap.get(v)!, idxMap.get(w)!)); }
    }
    if (lowMap.get(v) === idxMap.get(v)) {
      const comp: string[] = [];
      for (;;) { const w = stack.pop()!; onStack.delete(w); comp.push(w); if (w === v) break; }
      comps.push(comp);
    }
  };
  for (const v of adj.keys()) if (!idxMap.has(v)) strong(v);
  const cyclic = comps.filter((c) => c.length > 1);
  ok(cyclic.length === 0, `features/state 无循环 import 强连通分量（发现：${JSON.stringify(cyclic)}）`);
  for (const [v, deps] of adj) ok(!deps.includes(v), `${v} 无自 import`);

  console.log(`\nclient-architecture 测试全部通过（${passed} 项断言）`);
}

try {
  main();
} catch (e) {
  console.error('client-architecture 测试失败：', e);
  process.exit(1);
}
