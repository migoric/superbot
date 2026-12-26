/**
 * ⌘K 命令面板的轻量文件名联想搜索：
 * - 面向「边敲边搜」而非穷尽式全盘点，异步 readdir 不阻塞事件循环；
 * - 严格时间预算（默认 450ms）+ 目录数/条目数/深度上限（默认 4 层），跳过依赖与构建产物目录；
 * - 跳过隐藏目录/文件，并复用 isSensitivePath 排除 .env / 私钥 / 令牌配置等敏感路径；
 * - 只在给定项目根目录（projectRefs、任务 cwd）内搜索，绝不默认扫整个磁盘。
 */
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isSensitivePath } from '../tools/research-tools.js';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.nsh',
  'target', 'Library', '.cache', 'DerivedData', '.npm', '.pnpm-store', 'Pods', '.gradle',
]);

export interface PaletteFileHit {
  name: string;
  path: string;
  isDir: boolean;
}

export interface PaletteFileSearchResult {
  files: PaletteFileHit[];
  /** true 表示因为预算/上限提前停止，结果不是穷举 */
  truncated: boolean;
}

export async function searchPaletteFiles(opts: {
  query: string;
  roots: string[];
  maxResults?: number;
  budgetMs?: number;
  maxDepth?: number;
}): Promise<PaletteFileSearchResult> {
  const q = String(opts.query ?? '').trim().toLowerCase();
  if (!q || q.length > 120) return { files: [], truncated: false };

  const maxResults = Math.min(30, Math.max(1, opts.maxResults ?? 12));
  const budgetMs = Math.min(1500, Math.max(50, opts.budgetMs ?? 450));
  const maxDepth = Math.min(6, Math.max(1, opts.maxDepth ?? 4));
  const deadline = Date.now() + budgetMs;

  const roots: string[] = [];
  const seenRoots = new Set<string>();
  for (const r of opts.roots) {
    const s = String(r ?? '').trim();
    if (!s || !s.startsWith('/')) continue;
    const abs = resolve(s);
    if (abs === '/' || seenRoots.has(abs)) continue;
    seenRoots.add(abs);
    roots.push(abs);
    if (roots.length >= 6) break;
  }
  if (roots.length === 0) return { files: [], truncated: false };

  const found: PaletteFileHit[] = [];
  let budgetHit = false;
  let dirsVisited = 0;
  let entriesVisited = 0;

  for (const root of roots) {
    if (Date.now() > deadline || found.length >= maxResults * 3) {
      budgetHit = true;
      break;
    }
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
    while (queue.length > 0) {
      if (Date.now() > deadline || dirsVisited >= 700 || entriesVisited >= 15_000) {
        budgetHit = true;
        break;
      }
      const { dir, depth } = queue.shift()!;
      dirsVisited++;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue; // 目录不存在或无权限时安静跳过
      }
      for (const ent of entries) {
        entriesVisited++;
        const name = ent.name;
        if (!name || name.startsWith('.')) continue;
        const full = join(dir, name);
        const isDir = ent.isDirectory();
        if (isDir && SKIP_DIRS.has(name)) continue;
        if (isSensitivePath(full)) continue;
        if (name.toLowerCase().includes(q)) found.push({ name, path: full, isDir });
        if (isDir && depth < maxDepth) queue.push({ dir: full, depth: depth + 1 });
      }
      if (found.length >= maxResults * 3) {
        budgetHit = true;
        break;
      }
    }
  }

  // 浅层目录与更短路径优先，再按名称稳定排序
  found.sort((a, b) => {
    const da = a.path.split('/').length;
    const db = b.path.split('/').length;
    return da !== db ? da - db : a.path.localeCompare(b.path, 'zh-CN');
  });
  const deduped: PaletteFileHit[] = [];
  const seenPath = new Set<string>();
  for (const f of found) {
    if (seenPath.has(f.path)) continue;
    seenPath.add(f.path);
    deduped.push(f);
    if (deduped.length >= maxResults) break;
  }
  return { files: deduped, truncated: budgetHit || found.length > maxResults };
}
