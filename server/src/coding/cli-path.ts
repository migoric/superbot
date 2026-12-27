/**
 * CLI 可执行文件与 PATH 补全。
 *
 * 后端可能由 launchd、App 内一键拉起或精简 shell 启动，process.env.PATH 常常不含
 * Homebrew (/opt/homebrew/bin)、用户 ~/.local/bin、nvm/volta/bun 安装目录。
 * 这里把常见 bin 目录合并进 PATH（只增不减、去重保序），并在探测 CLI 时直接解析绝对路径，
 * 避免「用户终端里明明装了 claude，后端却报不在 PATH 里」。
 */
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

function isExecutableFile(p: string): boolean {
  try {
    if (!existsSync(p)) return false;
    const st = statSync(p);
    if (!st.isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 常见 CLI 安装目录（按优先级排序） */
export function candidateBinDirs(): string[] {
  const home = homedir();
  const dirs = [
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.bun', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.yarn', 'bin'),
    join(home, 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.codex', 'bin'),
  ];
  // nvm 下各 Node 版本的 bin 目录（最新版本优先）
  try {
    const nvmRoot = join(home, '.nvm', 'versions', 'node');
    if (existsSync(nvmRoot) && statSync(nvmRoot).isDirectory()) {
      const versions = readdirSync(nvmRoot).sort().reverse();
      for (const v of versions.slice(0, 4)) dirs.push(join(nvmRoot, v, 'bin'));
    }
  } catch {
    /* 无 nvm 忽略 */
  }
  return dirs;
}

export function enrichedPath(current: string = process.env.PATH ?? ''): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...candidateBinDirs(), ...current.split(delimiter)]) {
    const clean = p?.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.join(delimiter);
}

/** 进程启动早期调用一次，让所有子进程（claude/codex/git）都继承补全后的 PATH */
export function installEnrichedProcessPath(): void {
  process.env.PATH = enrichedPath();
}

/**
 * 解析 CLI 可执行文件：显式覆盖（环境变量或测试桩）原样返回；
 * 否则在补全后的 PATH 里找第一个可执行文件的绝对路径，找不到才回退命令名走 ENOENT 兜底。
 */
export function resolveExecutable(name: string, explicitOverride?: string): string {
  const override = explicitOverride?.trim();
  if (override) return override;
  const clean = name.trim();
  if (clean.includes('/')) return resolve(clean);
  for (const dir of enrichedPath().split(delimiter)) {
    const full = join(dir, clean);
    if (isExecutableFile(full)) return full;
  }
  return clean;
}
