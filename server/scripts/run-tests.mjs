#!/usr/bin/env node
/**
 * 后端离线测试自动发现与顺序执行器。
 *
 * 替代原来 package.json 里 20+ 个手写 npm run xxx && tsx test/yyy.ts 的串链：
 * - 自动发现 test/*.test 之外的约定脚本 test/*.ts（排除共享辅助模块 helpers/ 目录），新增测试文件无需登记即自动进 verify:all；
 * - 每个文件独立子进程运行（环境变量/模块单例/端口互不影响，同时规避同进程 import 缓存污染）；
 * - 输出逐文件耗时与总汇总，首个失败即终止并保留退出码；
 * - 支持 `--match <子串>` 只跑匹配文件，或 `--` 后传额外参数给测试脚本。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = join(SERVER_ROOT, 'test');

// 隔离开发者本机已保存的主模型配置（如 UI 保存了 OpenAI 协议），避免后端测试读取真实 router-config.json 误判协议。
// 测试自身若显式设置 SUPERDESK_ROUTER_CONFIG（或外层显式传入）则优先使用测试自己的路径。

const args = process.argv.slice(2);
let match = '';
const passthrough = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--match') match = args[++i] ?? '';
  else if (args[i] === '--') passthrough.push(...args.slice(i + 1)), i = args.length;
}

const files = readdirSync(TEST_DIR)
  .filter((f) => f.endsWith('.ts') && f !== 'helpers.ts')
  .filter((f) => !match || f.includes(match))
  .sort();

if (files.length === 0) {
  console.error(`[tests] 未找到匹配测试文件（match=${match || 'all'}）`);
  process.exit(1);
}

console.log(`[tests] 自动发现 ${files.length} 个测试文件，开始逐个子进程隔离执行…\n`);
// 剥离开发者 shell 里继承的真实模型/通道凭证，防止测试意外拿真 key 发请求；
// 注意：这里只净化子进程初始 env，测试代码在自身进程内自行设置的 fake key 完全不受影响。
function sanitizedParentEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(?!SUPERDESK_).*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SESSION_STRING)$/.test(k) || /^(?:ANTHROPIC|OPENAI|DEEPSEEK|MOONSHOT)_/.test(k) && /KEY|TOKEN/.test(k)) continue;
    if (v !== undefined) env[k] = v;
  }
  return env;
}

const t0 = Date.now();
const results = [];
const activeTmpDirs = new Set();
process.on('exit', () => {
  for (const d of activeTmpDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 退出清理尽力而为 */ } }
});

for (const f of files) {
  const start = Date.now();
  process.stdout.write(`━━━ ${f} ━━━\n`);
  // 每个测试文件独立数据目录：默认只设 SUPERDESK_DATA_DIR（并预建目录），让 TASKS_FILE、router-config、settings 等
  // 全部按 paths.ts 的默认规则从 DATA_DIR 派生。若再单独硬塞 SUPERDESK_TASKS，测试子进程仅改 DATA_DIR 时任务会写错目录。
  const fileTmp = mkdtempSync(join(tmpdir(), 'superbot-test-file-'));
  const dataDir = join(fileTmp, 'data');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(fileTmp, 'claude-skills'), { recursive: true });
  activeTmpDirs.add(fileTmp);
  const baseEnv = sanitizedParentEnv();
  const r = spawnSync(process.execPath, ['--import', 'tsx', join('test', f), ...passthrough], {
    cwd: SERVER_ROOT,
    env: {
      ...baseEnv,
      SUPERDESK_DATA_DIR: baseEnv.SUPERDESK_DATA_DIR ?? dataDir,
      SUPERDESK_CLAUDE_SKILLS_DIR: baseEnv.SUPERDESK_CLAUDE_SKILLS_DIR ?? join(fileTmp, 'claude-skills'),
    },
    stdio: 'inherit',
  });
  activeTmpDirs.delete(fileTmp);
  try { rmSync(fileTmp, { recursive: true, force: true }); } catch { /* 清理失败不阻断后续测试 */ }
  const secs = ((Date.now() - start) / 1000).toFixed(1);
  if (r.status !== 0) {
    console.error(`\n[tests] ✗ ${f} 失败（exit=${r.status ?? r.signal}，耗时 ${secs}s）。已执行 ${results.length + 1}/${files.length} 个文件。`);
    process.exit(r.status || 1);
  }
  const isDryRunOnly = f === 'live-acceptance.ts' || f === 'live-scenarios.ts';
  results.push({ file: f, secs, isDryRunOnly });
  process.stdout.write(isDryRunOnly
    ? `△ ${f} 仅完成离线场景结构自检（dry-run，不代表真实模型场景通过，${secs}s）\n\n`
    : `✓ ${f} 通过（${secs}s）\n\n`);
}

const totalSecs = ((Date.now() - t0) / 1000).toFixed(1);
const dryRunCount = results.filter((r) => r.isDryRunOnly).length;
console.log(`[tests] 全部 ${results.length} 个离线测试脚本执行成功（其中 ${results.length - dryRunCount} 个为离线断言/HTTP 回归测试，${dryRunCount} 个仅做 dry-run 结构自检、不计入真实模型验收结论），总耗时 ${totalSecs}s：`);
for (const r of results) console.log(`  ✓ ${r.file} (${r.secs}s)`);
