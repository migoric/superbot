/**
 * 真实 git 工作区改动采集与 diff 快照。
 * 统一用 execFile('git', [...])（不走 shell），文件路径逐个传参避免注入。
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface GitFileChange {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
}

export interface GitChangesSnapshot {
  cwd: string;
  isGit: boolean;
  files: GitFileChange[];
  diffs: Record<string, string>;
  collectedAt: number;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await run('git', ['-C', cwd, ...args], {
    timeout: 12_000,
    maxBuffer: 12 * 1024 * 1024,
    encoding: 'utf8',
  });
  return r.stdout;
}

async function gitOrEmpty(cwd: string, args: string[]): Promise<string> {
  try {
    return await git(cwd, args);
  } catch {
    return '';
  }
}

function countFileLines(abs: string): number {
  try {
    const st = statSync(abs);
    if (st.size > 512 * 1024) return 0;
    return readFileSync(abs, 'utf8').split('\n').length;
  } catch {
    return 0;
  }
}

export function safeRelativePath(p: string): string | null {
  const t = p.trim();
  if (!t || t.startsWith('/') || t.includes('\0')) return null;
  const parts = t.split(/[\\/]+/);
  if (parts.some((x) => x === '..')) return null;
  return parts.join('/');
}

/** 采集一次任务后的工作区快照（含最多 24 个文件的 diff 文本，供事后回看当时的交付） */
export async function collectGitChanges(cwd: string): Promise<GitChangesSnapshot> {
  const at = Date.now();
  if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) return { cwd, isGit: false, files: [], diffs: {}, collectedAt: at };
  const inside = (await gitOrEmpty(cwd, ['rev-parse', '--is-inside-work-tree'])).trim();
  if (inside !== 'true') return { cwd, isGit: false, files: [], diffs: {}, collectedAt: at };

  const porcelain = await gitOrEmpty(cwd, ['status', '--porcelain=v1', '-uall']);
  const numstat = await gitOrEmpty(cwd, ['diff', '--numstat', 'HEAD']);
  const hasHead = (await gitOrEmpty(cwd, ['rev-parse', '--verify', 'HEAD'])).trim().length > 0;
  const statText = numstat || (hasHead ? '' : (await gitOrEmpty(cwd, ['diff', '--numstat'])));

  const lineMap = new Map<string, { added: number; removed: number }>();
  for (const line of statText.split('\n')) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue;
    const p = m[3].includes('=>') ? (m[3].split('=>').pop() ?? m[3]).replace(/[{}]/g, '').trim() : m[3];
    lineMap.set(p, { added: Number(m[1]) || 0, removed: Number(m[2]) || 0 });
  }

  const files: GitFileChange[] = [];
  const diffs: Record<string, string> = {};
  let diffBudget = 220_000;

  for (const raw of porcelain.split('\n')) {
    if (!raw.trim()) continue;
    const code = raw.slice(0, 2);
    let p = raw.slice(3).trim();
    if (p.includes(' -> ')) p = p.split(' -> ').pop()!.trim();
    p = p.replace(/^"|"$/g, '');
    const safe = safeRelativePath(p);
    if (!safe) continue;
    const status: GitFileChange['status'] =
      code === '??' ? 'added' : code.includes('D') ? 'deleted' : 'modified';
    const ls = lineMap.get(safe) ?? { added: 0, removed: 0 };
    if (code === '??' && ls.added === 0) ls.added = countFileLines(join(cwd, safe));
    if (files.length < 60) files.push({ path: safe, status, ...ls });

    if (Object.keys(diffs).length < 24 && diffBudget > 2000) {
      let d = '';
      if (code === '??') {
        try {
          const content = readFileSync(join(cwd, safe), 'utf8').slice(0, 12_000);
          d = `新文件（未跟踪）：\n${content.split('\n').map((l) => `+${l}`).join('\n')}`;
        } catch {
          d = '（二进制或不可读新文件，未展示正文）';
        }
      } else {
        d = hasHead
          ? await gitOrEmpty(cwd, ['diff', 'HEAD', '--', safe])
          : await gitOrEmpty(cwd, ['diff', '--', safe]);
        if (!d) d = await gitOrEmpty(cwd, ['diff', '--cached', '--', safe]);
      }
      if (d.length > 16_000) d = `${d.slice(0, 16_000)}\n…（diff 过长，已截断）`;
      diffs[safe] = d;
      diffBudget -= d.length;
    }
  }
  return { cwd, isGit: true, files, diffs, collectedAt: at };
}
