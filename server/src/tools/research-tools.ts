/**
 * 只读研究工具组 —— 供 researcher / writer / delegate 在独立上下文里调用。
 *
 * 全部是纯只读、无审批闸的工具（@SubAgent 内部不支持向上冒泡审批挂起），
 * 所以必须在工具与系统沙箱双层做强护栏：
 * - read_text_file：拒绝密钥/证书/凭据文件、限制大小、支持 offset/limit 行号分页、显式提示未读完；
 * - list_directory：默认显示隐藏文件，报告真实总条数，触达 max_items 时明确提示结果未列全；
 * - find_files：按文件名子串或 glob 查找（Spotlight mdfind 快速初筛 + 本地目录 BFS 遍历兜底，防索引盲区）；
 * - search_text：全文内容搜索（rg > git grep > 系统 grep），支持忽略大小写/正则/include 过滤，绝不静默截断；
 * - bash：内核 sandbox-exec 只读沙箱执行任意只读 shell 命令（禁写文件、禁联网、禁读 .env/密钥），超时与输出上限保护；
 * - git_changes：execFile 直调 git 读取日志与改动统计；
 * - fetch_webpage：仅 http/https，拦截本机/内网/链路本地地址（含 DNS 解析校验），手动跟随有限次重定向。
 */
import { Tool } from '@migor/agentia';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { lookup } from 'node:dns/promises';
import { promisify } from 'node:util';
import { currentRunToken, finishLiveStep, startLiveStep } from '../tasks/live.js';
import { wrapUntrustedDataEnvelope, wrapUntrustedWebContent } from '../runtime/untrusted.js';
import { findRipgrep, runBashSafe, runProcessLines, type BashRunInput } from './shell-runner.js';

const runFile = promisify(execFile);

const SENSITIVE_NAMES = new Set([
  '.env', '.npmrc', '.netrc', 'coder-keys.json', 'credentials', 'credentials.json',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk',
  'authorized_keys', 'known_hosts', 'shadow', 'passwd',
  // 本服务自身落盘的明文密钥 / 令牌哈希文件
  'router-config.json', 'remote-access.json', 'collab.json', 'webhooks.json', 'settings.json', 'env.sh',
]);
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker']);
export function isSensitivePath(abs: string): boolean {
  const lower = abs.toLowerCase();
  const segs = lower.split(/[\\/]+/).filter(Boolean);
  if (segs.some((s) => SENSITIVE_DIR_SEGMENTS.has(s))) return true;
  const base = basename(abs).toLowerCase();
  if (SENSITIVE_NAMES.has(base)) return true;
  if (base.startsWith('.env') && base !== '.env.example') return true;
  if (/\.(pem|key|p12|pfx|keystore|jks)$/i.test(base)) return true;
  if (base.includes('secret') && base.includes('json')) return true;
  if (segs.includes('kubeconfig') || lower.endsWith('/kubeconfig')) return true;
  return false;
}

function isPrivateIp(ip: string): boolean {
  if (ip === '::1' || ip === '0.0.0.0' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const parts = v4.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

async function assertPublicHttpUrl(rawUrl: string): Promise<URL> {
  const u = new URL(rawUrl);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http:// 或 https:// 链接');
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('安全限制：不允许抓取本机或内网主机地址');
  }
  const net = await import('node:net');
  const ips = net.isIP(host) ? [host] : (await lookup(host, { all: true })).map((x) => x.address);
  if (ips.length === 0 || ips.some(isPrivateIp)) throw new Error('安全限制：目标解析到内网/保留 IP，已拦截');
  return u;
}

function htmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

async function tracked<T>(title: string, detail: string, fn: () => Promise<T> | T): Promise<T> {
  const token = currentRunToken();
  const id = startLiveStep(token, 'research_tool', title, detail);
  try {
    const r = await fn();
    finishLiveStep(token, id, true);
    return r;
  } catch (e) {
    finishLiveStep(token, id, false, e instanceof Error ? e.message : String(e));
    throw e;
  }
}

/** 供路由/圆桌直接调用的敏感文件判定（与 read_text_file 同一套护栏） */
export function isSensitiveFilePath(abs: string): boolean {
  return isSensitivePath(abs);
}

function expandHome(input: string): string {
  const t = input.trim();
  return t.startsWith('~') ? join(homedir(), t.slice(1)) : t;
}

/** 解析真实存在路径；把 macOS TCC 权限错误与 ENOENT 转成模型可理解的提示 */
function resolveExistingPath(inputPath: string, expect: 'file' | 'dir' | 'either'): string {
  const expanded = expandHome(inputPath);
  if (!expanded || !isAbsolute(expanded)) throw new Error(`path 必须是绝对路径（可 ~ 开头）：${inputPath}`);
  const lexical = resolve(expanded);
  if (isSensitivePath(lexical)) throw new Error(`为保护凭据安全，不允许访问该路径：${basename(lexical)}`);
  let abs: string;
  try {
    abs = realpathSync(lexical);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'EPERM' || code === 'EACCES') {
      throw new Error(`系统权限不足，无法访问「${lexical}」。若是桌面/文稿/下载目录，请在 macOS 系统设置 → 隐私与安全性 → 文件与文件夹（或完全磁盘访问权限）中为 SuperBot 开启权限，或用 bash 换其他目录。`);
    }
    throw new Error(`${expect === 'dir' ? '目录' : expect === 'file' ? '文件' : '路径'}不存在：${lexical}`);
  }
  if (isSensitivePath(abs)) throw new Error(`为保护凭据安全，不允许访问该路径：${basename(abs)}`);
  const st = statSync(abs);
  if (expect === 'file' && !st.isFile()) throw new Error(`不是普通文件：${abs}`);
  if (expect === 'dir' && !st.isDirectory()) throw new Error(`不是目录：${abs}`);
  return abs;
}

export interface ReadTextOpts {
  /** 起始行号（从 1 开始，默认 1） */
  offset?: number;
  /** 最多读取行数（不填则按字符预算尽量读） */
  limit?: number;
}

/** 读取本地文本文件（拒绝敏感凭据文件、二进制；支持行号分页与字符上限，显式提示下一页位置） */
export function readTextFileSafe(inputPath: string, maxChars = 30_000, opts?: ReadTextOpts): string {
  const abs = resolveExistingPath(inputPath, 'file');
  const st = statSync(abs);
  if (st.size > 8 * 1024 * 1024) {
    throw new Error(`文件过大（${Math.round(st.size / 1024)}KB，超过 8MB 上限）。请用 search_text 搜关键词定位行号后再按 offset 读，或用 bash 的 tail/grep 分段查看`);
  }
  const raw = readFileSync(abs, 'utf8');
  if (raw.slice(0, 4096).includes('\0')) throw new Error('该文件看起来是二进制文件（如 PDF/图片/压缩包），无法按纯文本读取。可尝试用 bash 里的工具提取文本。');
  const cap = Math.max(2_000, Math.min(maxChars || 30_000, 50_000));
  const lines = raw.split('\n');
  const totalLines = lines.length;
  const startLine = Math.min(totalLines, Math.max(1, Math.floor(opts?.offset ?? 1) || 1));
  const maxEndLine = opts?.limit !== undefined
    ? Math.min(totalLines, startLine + Math.max(1, Math.min(5000, Math.floor(opts.limit) || 200)) - 1)
    : totalLines;

  const bodyLines: string[] = [];
  let usedChars = 0;
  let lastIncluded = startLine - 1;
  for (let n = startLine; n <= maxEndLine; n++) {
    const row = `${n}\t${lines[n - 1] ?? ''}`;
    if (bodyLines.length > 0 && usedChars + row.length + 1 > cap) break;
    if (row.length > cap) {
      bodyLines.push(`${row.slice(0, cap)}\n…（本行超长已截断）`);
      lastIncluded = n;
      break;
    }
    bodyLines.push(row);
    usedChars += row.length + 1;
    lastIncluded = n;
  }

  const header = `文件：${abs}（共 ${st.size} 字节，${totalLines} 行；本次显示第 ${startLine}–${lastIncluded} 行）`;
  const footer = lastIncluded < totalLines
    ? `\n…（未读完！后面还有第 ${lastIncluded + 1}–${totalLines} 行。继续读取请调用 read_text_file 并传 offset=${lastIncluded + 1}，或先用 search_text 定位目标内容所在行）`
    : offsetOf(opts) > 1
      ? `\n（已读到文件末尾）`
      : '';
  return `${header}\n${bodyLines.join('\n')}${footer}`;
}

function offsetOf(opts?: ReadTextOpts): number {
  return Math.max(1, Math.floor(opts?.offset ?? 1) || 1);
}

export interface ListDirOpts {
  /** 最多返回多少项（默认 300，范围 20–2000） */
  max_items?: number;
  /** 是否显示点开头的隐藏文件/目录（默认 true；设 false 才隐藏） */
  show_hidden?: boolean;
}

/** 列出目录内容：默认包含隐藏项，目录排前面，报告真实总数并显式标出截断 */
export function listDirectorySafe(inputPath: string, opts?: ListDirOpts): string {
  const abs = resolveExistingPath(inputPath, 'dir');
  const showHidden = opts?.show_hidden !== false;
  const maxItems = Math.min(2000, Math.max(20, Math.floor(opts?.max_items ?? 300) || 300));

  let entries: Array<{ name: string; isDir: boolean; size: number }> = [];
  let hiddenSkipped = 0;
  try {
    for (const name of readdirSync(abs)) {
      if (!showHidden && name.startsWith('.')) {
        hiddenSkipped++;
        continue;
      }
      const full = join(abs, name);
      try {
        const st = statSync(full);
        entries.push({ name, isDir: st.isDirectory(), size: st.size });
      } catch {
        entries.push({ name, isDir: false, size: 0 });
      }
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'EPERM' || code === 'EACCES') {
      throw new Error(`系统权限不足，无法列出「${abs}」（macOS 文件夹访问权限未授权或权限受限）。可在系统设置中授权，或换用 bash 确认。`);
    }
    throw e;
  }

  entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, 'zh-CN')));
  const total = entries.length;
  const shown = entries.slice(0, maxItems);
  const lines = shown.map((e) => (e.isDir ? `[目录] ${e.name}` : `[文件] ${e.name}（${e.size}B）`));
  const notes: string[] = [`目录：${abs}（共 ${total} 项，本次显示 ${lines.length} 项${showHidden ? '，含隐藏文件' : ''}）`];
  if (hiddenSkipped > 0) notes.push(`（另有 ${hiddenSkipped} 个隐藏项未显示，可传 show_hidden=true 查看）`);
  if (total > shown.length) {
    notes.push(`⚠️ 结果未列全：还有 ${total - shown.length} 项未显示！建议用 bash ls 筛选、search_files 按名称查找，或调大 max_items。`);
  }
  return `${notes.join('\n')}\n${lines.join('\n') || '（空目录）'}`;
}

// ---------------------------------------------------------------- 文件名搜索 find_files

/** 把 glob（支持 ** / * / ?）编译为正则；同时匹配完整相对路径或 basename 的语义由调用方处理 */
export function globToRegExp(glob: string): RegExp {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // '**/' 匹配零层或多层目录；单独 '**' 匹配任意字符
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out, 'i');
}

function matchGlobOrSub(pattern: string, relPath: string, baseName: string): boolean {
  if (/[*?]/.test(pattern)) {
    const re = globToRegExp(pattern);
    const relNorm = relPath.split(sep).join('/');
    return re.test(relNorm) || re.test(baseName);
  }
  const needle = pattern.toLowerCase();
  return baseName.toLowerCase().includes(needle) || relPath.toLowerCase().includes(needle);
}

const FIND_SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__']);

export interface FindFilesInput {
  pattern: string;
  path?: string;
  max_results?: number;
  include_hidden?: boolean;
}

/**
 * 按文件名查找：Spotlight（mdfind -name，广域快搜）与本地 BFS 遍历（防 Spotlight 未收录/未刷新盲区）并发执行、合并去重。
 * 所有截断都会显式说明，绝不把「搜到一部分」伪装成「全部结果」。
 */
export async function findFilesSafe(input: FindFilesInput): Promise<string> {
  const pattern = String(input.pattern ?? '').trim();
  if (!pattern) throw new Error('pattern 不能为空：填文件名子串或 glob（如 *周报*.md、*.ts）');
  if (pattern.length > 200) throw new Error('pattern 过长（上限 200 字符）');
  const abs = resolveExistingPath(input.path?.trim() || '~', 'dir');
  const maxResults = Math.min(300, Math.max(1, Math.floor(input.max_results ?? 60) || 60));
  const includeHidden = input.include_hidden !== false;
  const isGlob = /[*?]/.test(pattern);
  const allowGitMeta = pattern.toLowerCase().includes('.git');

  const visibleMatch = (full: string): boolean => {
    const rel = relative(abs, full);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
    const segs = rel.split(sep);
    if (segs.includes('.git') && !allowGitMeta) return false;
    if (!includeHidden && segs.some((s) => s.startsWith('.'))) return false;
    if (isSensitivePath(full)) return false;
    return matchGlobOrSub(pattern, rel, segs[segs.length - 1] ?? basename(full));
  };

  // 1) 本地 BFS 遍历兜底（跳过 node_modules/.venv 等重型依赖目录，除非 pattern 点名）
  const walkPromise = (async (): Promise<{ found: string[]; incomplete: boolean; visited: number }> => {
    const found: string[] = [];
    const queue: string[] = [abs];
    const deadline = Date.now() + 6000;
    let visited = 0;
    let incomplete = false;
    const mentionDeps = pattern.toLowerCase().includes('node_modules');

    while (queue.length > 0) {
      if (visited >= 60_000 || Date.now() > deadline) {
        incomplete = true;
        break;
      }
      const dir = queue.shift()!;
      let children;
      try {
        children = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue; // 无权限子目录跳过
      }
      for (const ent of children) {
        visited++;
        if (visited % 500 === 0 && Date.now() > deadline) {
          incomplete = true;
          break;
        }
        if (ent.name === '.git' && !allowGitMeta) continue;
        if (!mentionDeps && (ent.name === 'node_modules' || FIND_SKIP_DIRS.has(ent.name) && ent.name !== '.git')) continue;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) queue.push(full);
        if (visibleMatch(full)) found.push(full);
        if (found.length > maxResults * 4) {
          // 本地已找到足够多的候选，停止继续遍历（结果本就超展示上限）
          incomplete = true;
          break;
        }
      }
      if (incomplete && (Date.now() > deadline || visited >= 60_000)) break;
      // 若只是 found 超了 maxResults*4，保留 incomplete=true 标记用于「未列全」提示
      if (incomplete && found.length > maxResults * 4) break;
    }
    if (queue.length > 0 && Date.now() <= deadline && found.length <= maxResults * 4) incomplete = true;
    return { found, incomplete, visited };
  })();

  // 2) Spotlight 文件名查询（失败/超时安静降级为纯本地遍历）
  const spotPromise = (async (): Promise<{ found: string[]; incomplete: boolean }> => {
    if (process.platform !== 'darwin') return { found: [], incomplete: false };
    const r = await runProcessLines('/usr/bin/mdfind', ['-name', pattern, '-onlyin', abs], {
      limit: maxResults * 2,
      timeoutMs: 7000,
      accept: (line) => existsSync(line) && visibleMatch(line),
    });
    return { found: r.lines.filter((l) => l.startsWith('/') && existsSync(l)), incomplete: r.limitReached };
  })();

  const [walk, spot] = await Promise.all([walkPromise, spotPromise]);
  const merged: string[] = [];
  const seen = new Set<string>();
  // 本地遍历结果优先（确定存在且新鲜），再补 Spotlight 结果
  for (const p of [...walk.found, ...spot.found]) {
    if (seen.has(p) || !visibleMatch(p)) continue;
    seen.add(p);
    merged.push(p);
  }
  // 按路径长度+字母排序，优先展示浅层目录与更直观的命中
  merged.sort((a, b) => (a.split(sep).length - b.split(sep).length) || a.localeCompare(b, 'zh-CN'));

  const shown = merged.slice(0, maxResults);
  const lines = shown.map((full) => {
    try {
      const st = statSync(full);
      return st.isDirectory() ? `[目录] ${full}` : `[文件] ${full}（${st.size}B）`;
    } catch {
      return `[已消失] ${full}`;
    }
  });

  const ruleDesc = isGlob ? 'glob 通配，不分大小写' : '名称包含子串，不分大小写';
  const header = `文件名搜索「${pattern}」· 范围 ${abs}（${ruleDesc}，共找到 ${merged.length}${walk.incomplete || spot.incomplete ? '+' : ''} 个匹配，显示前 ${lines.length} 个；已排除敏感凭据路径）`;
  if (lines.length === 0) {
    const hint = walk.incomplete
      ? '注意：本地遍历达到深度/数量/时间预算上限，部分深层目录未能搜完，本结果不是穷举！'
      : '本地目录遍历与 Spotlight 均未命中。';
    return `${header}\n没有找到匹配「${pattern}」的文件或目录。${hint}\n建议：换更短/更模糊的文件名片段、确认是否在其他目录，或用 bash 执行 find/mdfind 自定义参数复查。`;
  }

  const incomplete = walk.incomplete || spot.incomplete || merged.length > maxResults;
  const warning = incomplete
    ? `\n⚠️ 结果未列全（${merged.length > maxResults ? `匹配数超过 max_results=${maxResults}` : ''}${walk.incomplete ? ' 本地目录遍历因范围/耗时/命中量预算提前停止，深层子目录可能还有未搜到的文件' : ''}）。以上不等于全部匹配，也不代表别处没有！请缩小 path 范围、把 pattern 写具体，或用 bash 执行 find 做精确穷举。`
    : '';
  return `${header}\n${lines.join('\n')}${warning}`;
}

// ---------------------------------------------------------------- 内容搜索 search_text

export interface SearchTextInput {
  pattern: string;
  path?: string;
  include?: string;
  exclude?: string;
  ignore_case?: boolean;
  regex?: boolean;
  max_results?: number;
  include_hidden?: boolean;
}

function splitGlobs(s?: string): string[] {
  return String(s ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

function globListMatches(globs: string[], relPosix: string, baseName: string): boolean {
  return globs.some((g) => {
    const clean = g.replace(/^\.\//, '');
    const re = globToRegExp(clean);
    return re.test(relPosix) || re.test(baseName) || relPosix.endsWith(`/${clean}`) || relPosix.includes(clean);
  });
}

function parseGrepLine(line: string): { file: string; lineNo: string; text: string } | null {
  const m = /^(.+?):(\d+):([\s\S]*)$/.exec(line);
  if (!m) return null;
  return { file: m[1]!, lineNo: m[2]!, text: m[3] ?? '' };
}

/** 全文内容搜索（rg 优先 → git grep → BSD grep），支持 include/exclude、忽略大小写、正则，返回可直接 read_text_file 的绝对路径+行号 */
export async function searchTextSafe(input: SearchTextInput): Promise<string> {
  const pattern = String(input.pattern ?? '').trim();
  if (!pattern) throw new Error('pattern 不能为空');
  const targetAbs = resolveExistingPath(input.path?.trim() || '~', 'either');
  const targetIsFile = statSync(targetAbs).isFile();
  const rootDir = targetIsFile ? (() => { const parts = targetAbs.split(sep); return parts.slice(0, -1).join(sep) || sep; })() : targetAbs;
  const singleFileRel = targetIsFile ? basename(targetAbs) : null;

  const maxResults = Math.min(300, Math.max(1, Math.floor(input.max_results ?? 80) || 80));
  const includes = splitGlobs(input.include);
  const excludes = splitGlobs(input.exclude);
  const ignoreCase = input.ignore_case === true;
  const isRegex = input.regex === true;
  const includeHidden = input.include_hidden === true;

  // 提前验证正则合法性，避免把「正则写错」误报成「没有匹配」
  if (isRegex) {
    try {
      new RegExp(pattern);
    } catch (e) {
      throw new Error(`正则表达式不合法：${e instanceof Error ? e.message : String(e)}。请修正正则，或把 regex 设为 false 按普通字面文本搜索。`);
    }
  }

  const parseLine = (rawLine: string): { file: string; lineNo: string; text: string } | null => {
    const parsed = parseGrepLine(rawLine);
    if (parsed) return parsed;
    if (targetIsFile) {
      const onlyLine = /^(\d+):([\s\S]*)$/.exec(rawLine);
      if (onlyLine) return { file: targetAbs, lineNo: onlyLine[1]!, text: onlyLine[2] ?? '' };
    }
    return null;
  };

  const accept = (rawLine: string): boolean => {
    const parsed = parseLine(rawLine);
    if (!parsed) return false;
    const cleanRel = parsed.file.replace(/^\.\//, '');
    if (singleFileRel !== null && cleanRel !== singleFileRel && basename(cleanRel) !== singleFileRel) return false;
    const full = isAbsolute(cleanRel) ? cleanRel : resolve(rootDir, cleanRel);
    const relToRoot = relative(rootDir, full);
    if (!relToRoot || relToRoot.startsWith('..') || isAbsolute(relToRoot)) return false;
    const relPosix = relToRoot.split(sep).join('/');
    const segs = relPosix.split('/');
    if (segs.includes('.git')) return false;
    if (!includeHidden && !input.include && segs.some((s) => s.startsWith('.'))) return false;
    if (isSensitivePath(full)) return false;
    if (includes.length > 0 && !globListMatches(includes, relPosix, segs[segs.length - 1] ?? '')) return false;
    if (excludes.length > 0 && globListMatches(excludes, relPosix, segs[segs.length - 1] ?? '')) return false;
    return true;
  };

  let bin = '/usr/bin/grep';
  let args: string[] = [];
  let engineLabel = '系统 grep';
  const rgPath = await findRipgrep();
  const commonRgExclude = ['--glob', '!node_modules/**', '--glob', '!.git/**', '--glob', '!dist/**', '--glob', '!build/**'];

  if (targetIsFile) {
    // 单文件搜索直接调 rg / grep 指定文件路径
    if (rgPath) {
      bin = rgPath;
      engineLabel = 'ripgrep';
      // 用长参数 --no-messages 而非短 -I：部分第三方定制的 rg（如 ~/.kimi-code/bin/rg）把 -I 解释为非标准开关，会导致丢文件名
      args = ['--line-number', '--with-filename', '--no-heading', '--color', 'never', '--max-columns', '500', '--no-messages']
        .concat(ignoreCase ? ['-i'] : [])
        .concat(isRegex ? ['-e', pattern] : ['-F', '-e', pattern])
        .concat(['--', targetAbs]);
    } else {
      bin = '/usr/bin/grep';
      engineLabel = '系统 grep';
      args = ['-n', '-H', '-I'].concat(ignoreCase ? ['-i'] : []).concat(isRegex ? ['-E'] : ['-F']).concat(['-e', pattern, '--', targetAbs]);
    }
  } else if (rgPath) {
    bin = rgPath;
    engineLabel = 'ripgrep';
    args = ['--line-number', '--with-filename', '--no-heading', '--color', 'never', '--max-columns', '500', '--no-messages']
      .concat(ignoreCase ? ['-i'] : [])
      .concat(isRegex ? ['-e', pattern] : ['-F', '-e', pattern])
      .concat(includeHidden ? ['--hidden'] : [])
      .concat(commonRgExclude)
      .concat(['--', '.']);
  } else {
    // 判断 targetDir 是否在 git 仓库内（git grep 原生尊重 .gitignore，速度快、不会搜进构建产物）
    let gitRoot: string | null = null;
    try {
      const { stdout } = await runFile('git', ['-C', rootDir, 'rev-parse', '--show-toplevel'], {
        timeout: 3000,
        maxBuffer: 64 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      });
      gitRoot = stdout.trim() || null;
    } catch {
      gitRoot = null;
    }
    if (gitRoot && existsSync(gitRoot)) {
      bin = 'git';
      engineLabel = 'git grep';
      // cwd 设为 rootDir，git 自动把 pathspec '.' 限定在当前子目录前缀内，不会搜出范围外的仓库文件
      args = ['-c', 'core.quotepath=false', 'grep', '-n', '--no-color', '-I', '--untracked']
        .concat(ignoreCase ? ['-i'] : [])
        .concat(isRegex ? ['-E'] : ['-F'])
        .concat(['-e', pattern, '--', '.']);
    } else {
      bin = '/usr/bin/grep';
      engineLabel = '系统 grep';
      args = ['-r', '-n', '-I']
        .concat(ignoreCase ? ['-i'] : [])
        .concat(isRegex ? ['-E'] : ['-F'])
        .concat(['--exclude-dir=.git', '--exclude-dir=node_modules', '--exclude-dir=dist', '--exclude-dir=build', '--exclude-dir=__pycache__', '--exclude-dir=.venv'])
        .concat(['-e', pattern, '--', '.']);
    }
  }

  const r = await runProcessLines(bin, args, {
    cwd: rootDir,
    timeoutMs: 15_000,
    limit: maxResults,
    accept,
  });

  const formatted = r.lines.map((line) => {
    const p = parseLine(line)!;
    const cleanRel = p.file.replace(/^\.\//, '');
    const full = isAbsolute(cleanRel) ? cleanRel : resolve(rootDir, cleanRel);
    const content = p.text.trim().slice(0, 220);
    return `${full}:${p.lineNo}: ${content}`;
  });

  const cond = [
    ignoreCase ? '忽略大小写' : '区分大小写',
    isRegex ? '正则匹配' : '字面匹配',
    input.include ? `仅含 ${input.include}` : '',
    input.exclude ? `排除 ${input.exclude}` : '',
  ].filter(Boolean).join(' · ');
  const header = `内容搜索「${pattern}」（${cond}）· 范围 ${targetAbs} · 引擎 ${engineLabel}`;

  if (formatted.length === 0) {
    const errNote = r.code !== 0 && r.code !== 1 && r.stderr
      ? `\n命令报错信息（供排查）：${r.stderr.slice(0, 600)}`
      : '';
    return `${header}\n没有找到匹配内容。搜索已跳过二进制文件、敏感凭据文件（.env/密钥）及 .git 内部${engineLabel === 'git grep' ? '和 .gitignore 忽略的文件' : ''}。\n可尝试：ignore_case=true、换更短的关键词、确认 include 过滤是否写窄了；或用 bash 执行 rg/grep 自定义参数（例如加 --no-ignore 搜被 .gitignore 忽略的目录）。${errNote}`;
  }

  const warnings: string[] = [];
  if (r.limitReached) warnings.push(`匹配条数超过 max_results=${maxResults}，仅列出前 ${formatted.length} 条`);
  if (r.byteCapReached) warnings.push('扫描原始输出达到字节预算上限，后续文件未搜完');
  if (r.timedOut) warnings.push('搜索超时（15s）被中止，部分目录未搜完');
  if (r.stderr && !r.limitReached && r.code !== 0 && r.code !== 1) {
    warnings.push(`部分路径报错：${r.stderr.slice(0, 300)}`);
  }
  const footer = warnings.length > 0
    ? `\n⚠️ 结果未列全 / 未搜完（${warnings.join('；')}）——以上只是部分结果，绝不代表其他文件里不存在！请缩小 path、加 include（如 *.ts）或调高 max_results 再查。`
    : '';
  return `${header}（以下显示 ${formatted.length} 条）\n${formatted.join('\n')}${footer}`;
}

// ---------------------------------------------------------------- 原有 git / 网页工具

export async function gitChangesSafe(input: { cwd: string; days?: number }): Promise<string> {
  const expanded = expandHome(input.cwd);
  if (!isAbsolute(expanded)) throw new Error('cwd 必须是目录的绝对路径（可 ~ 开头）');
  let cwd: string;
  try {
    cwd = realpathSync(resolve(expanded));
  } catch {
    throw new Error(`目录不存在：${input.cwd}`);
  }
  if (!statSync(cwd).isDirectory()) throw new Error(`目录不存在或不是目录：${cwd}`);
  const opts = { cwd, timeout: 10_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' as const };
  try {
    await runFile('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], opts);
  } catch {
    return `${cwd} 不是一个 git 仓库，读不到 git 提交记录。可用 find_files / list_directory 查看其中的说明文件，或用 bash 执行 git 命令排查。`;
  }
  const days = Math.min(14, Math.max(0.5, Number(input.days) || 1));
  const [log, status, diffStat] = await Promise.all([
    runFile('git', ['-C', cwd, 'log', `--since=${days} days ago`, '--pretty=format:%h %ad %an %s', '--date=format:%m-%d %H:%M', '--stat', '-n', '30'], opts).then((r) => r.stdout, () => ''),
    runFile('git', ['-C', cwd, 'status', '--short'], opts).then((r) => r.stdout, () => ''),
    runFile('git', ['-C', cwd, 'diff', 'HEAD', '--stat'], opts).then((r) => r.stdout, () => ''),
  ]);
  const out = [
    `仓库：${cwd}（近 ${days} 天提交与当前工作区状态）`,
    '【近期提交】',
    log.trim() || '（这段时间没有 git 提交记录）',
    '【当前未提交改动（git status --short）】',
    status.trim() || '（工作区干净，没有未提交改动）',
    '【改动统计（git diff HEAD --stat）】',
    diffStat.trim() || '（无差异统计）',
  ].join('\n');
  return out.slice(0, 14_000);
}

// ---------------------------------------------------------------- 网页正文与 RSS 清洗 / 搜索 / 缓存与域名熔断

import { sourceStats } from './source-stats.js';

const FETCH_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 SuperBot/1.0';
const PAGE_TTL_MS = 5 * 60_000;
const PAGE_CACHE = new Map<string, { at: number; value: string }>();
const PAGE_INFLIGHT = new Map<string, Promise<string>>();
const DOMAIN_FAILS = new Map<string, { count: number; firstAt: number; blockedUntil: number }>();

/** 测试辅助：清空网页缓存与域名熔断状态（避免测试间串状态） */
export function __resetWebGuardsForTest(): void {
  PAGE_CACHE.clear();
  PAGE_INFLIGHT.clear();
  DOMAIN_FAILS.clear();
}

function domainKeyOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function checkDomainCircuit(host: string): void {
  if (!host) return;
  const st = DOMAIN_FAILS.get(host);
  if (!st || st.blockedUntil <= Date.now()) return;
  const sec = Math.max(1, Math.ceil((st.blockedUntil - Date.now()) / 1000));
  const err = new Error(
    `[域名冷却中] 域名 ${host} 已连续抓取失败/被限流 ${st.count} 次，进入冷却保护（约还需 ${sec} 秒）。` +
      '请停止重试该域名，也不要改用 r.jina.ai / allorigins 等代理镜像站硬抓；请改用 web_search 搜索其他可达来源，或基于已拿到的材料如实总结。',
  ) as Error & { circuitBlocked?: boolean };
  err.circuitBlocked = true;
  throw err;
}

function recordDomainFailure(host: string): void {
  sourceStats().record(host, false);
  if (!host) return;
  const now = Date.now();
  const prev = DOMAIN_FAILS.get(host);
  const st = prev && now - prev.firstAt < 5 * 60_000 ? prev : { count: 0, firstAt: now, blockedUntil: 0 };
  st.count += 1;
  if (st.count >= 3) st.blockedUntil = now + 90_000;
  DOMAIN_FAILS.set(host, st);
  if (DOMAIN_FAILS.size > 1_000) {
    for (const [k, v] of DOMAIN_FAILS) if (now - v.firstAt > 10 * 60_000 && v.blockedUntil < now) DOMAIN_FAILS.delete(k);
  }
}

function recordDomainSuccess(...hosts: string[]): void {
  for (const h of hosts) {
    if (!h) continue;
    DOMAIN_FAILS.delete(h);
    sourceStats().record(h, true);
  }
}

export function decodeXmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const n = parseInt(dec, 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

export interface FeedItem {
  title: string;
  link: string;
  date: string;
  summary: string;
}

function tagInner(block: string, names: string[]): string {
  for (const tag of names) {
    const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
    if (m?.[1]) return m[1];
  }
  return '';
}

function cleanFeedField(raw: string, maxLen: number): string {
  if (!raw) return '';
  const decoded = decodeXmlEntities(raw);
  const plain = htmlToText(decoded).replace(/\s+/g, ' ').trim();
  return plain.length > maxLen ? `${plain.slice(0, maxLen)}…` : plain;
}

/** 把 RSS 2.0 `<item>` 或 Atom `<entry>` 解析成干净的标题/链接/时间/摘要列表（去掉 XML 标签与 HTML 正文噪音） */
export function parseFeedItems(xml: string): FeedItem[] {
  const blocks: string[] = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(xml)) !== null) blocks.push(m[1]!);
  if (blocks.length === 0) {
    const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
    while ((m = entryRe.exec(xml)) !== null) blocks.push(m[1]!);
  }
  const out: FeedItem[] = [];
  for (const b of blocks) {
    const title = cleanFeedField(tagInner(b, ['title']), 160);
    let link = cleanFeedField(tagInner(b, ['link']), 300);
    if (!link || link.includes(' ')) {
      const hm = /<link\b[^>]*\bhref=["']([^"']+)["']/i.exec(b);
      if (hm?.[1]) link = hm[1].trim();
    }
    const date = decodeXmlEntities(tagInner(b, ['pubDate', 'published', 'updated', 'dc:date'])).trim().replace(/\s+/g, ' ').slice(0, 28);
    const summary = cleanFeedField(tagInner(b, ['description', 'summary', 'content:encoded', 'content']), 160);
    if (title || link) out.push({ title: title || link, link, date, summary });
  }
  return out;
}

function looksLikeFeed(raw: string, ctype: string): boolean {
  return (
    /xml|rss|atom/i.test(ctype) ||
    /^\s*(?:<\?xml|<rss\b|<feed\b|<rdf:RDF\b)/i.test(raw.slice(0, 500))
  );
}

function formatFeedDigest(sourceLabel: string, feedUrl: string, items: FeedItem[], maxItems: number, maxChars: number): string {
  const shown = items.slice(0, maxItems);
  const lines = shown.map((it, i) => {
    const head = `${i + 1}. ${it.title}`;
    const meta = `   链接：${it.link}${it.date ? ` · ${it.date}` : ''}`;
    const sum = it.summary ? `\n   摘要：${it.summary}` : '';
    return `${head}\n${meta}${sum}`;
  });
  const body = `${sourceLabel}：${feedUrl}（共解析出 ${items.length} 条，展示前 ${shown.length} 条）\n${lines.join('\n')}`;
  return body.length > maxChars ? `${body.slice(0, maxChars)}\n…（列表已截断）` : body;
}

async function fetchTextWithRedirects(
  rawUrl: string,
  timeoutMs: number,
): Promise<{ url: string; status: number; ctype: string; raw: string }> {
  let url = rawUrl;
  for (let hop = 0; hop <= 3; hop++) {
    await assertPublicHttpUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        redirect: 'manual',
        headers: {
          'user-agent': FETCH_UA,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/rss+xml;q=0.9,*/*;q=0.8',
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) throw new Error(`网页返回重定向状态 ${res.status} 但没有 Location`);
        if (hop === 3) throw new Error('重定向次数过多');
        url = new URL(loc, url).toString();
        continue;
      }
      if (!res.ok) throw new Error(`网页返回 HTTP ${res.status}`);
      const ctype = res.headers.get('content-type') ?? '';
      const raw = (await res.text()).slice(0, 2_000_000);
      return { url, status: res.status, ctype, raw };
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') throw new Error(`抓取网页超时（${Math.round(timeoutMs / 1000)} 秒），可换来源或稍后重试`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('抓取失败');
}

function pruneCache(map: Map<string, { at: number; value: string }>, maxSize: number): void {
  const now = Date.now();
  for (const [k, v] of map) if (now - v.at > PAGE_TTL_MS) map.delete(k);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export async function fetchWebpageSafe(rawInputUrl: string, opts?: { maxChars?: number }): Promise<string> {
  const reqUrl = String(rawInputUrl ?? '').trim();
  if (!reqUrl) throw new Error('url 不能为空');
  const cacheKey = `page:${reqUrl}`;
  const cached = PAGE_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < PAGE_TTL_MS) {
    return `${cached.value}\n（缓存提示：此 URL 5 分钟内已抓取过，直接返回缓存副本，请勿重复请求同一链接）`;
  }
  const inflight = PAGE_INFLIGHT.get(cacheKey);
  if (inflight) return inflight;

  const maxChars = Math.max(2_000, Math.min(12_000, opts?.maxChars ?? 7_000));
  const host = domainKeyOf(reqUrl);
  checkDomainCircuit(host);

  const job = (async (): Promise<string> => {
    try {
      const r = await fetchTextWithRedirects(reqUrl, 15_000);
      let out: string;
      if (looksLikeFeed(r.raw, r.ctype)) {
        const items = parseFeedItems(r.raw);
        if (items.length > 0) {
          out = formatFeedDigest('RSS/订阅源已整理为条目', r.url, items, 15, 4_800);
        } else {
          out = `订阅源：${r.url}（HTTP ${r.status}，未解析到标准条目，已截断展示）\n${r.raw.slice(0, 3_000)}`;
        }
      } else {
        const text = r.ctype.includes('html') || /^\s*<!doctype html|<html/i.test(r.raw) ? htmlToText(r.raw) : r.raw;
        out = `网页：${r.url}（HTTP ${r.status}）\n${text.slice(0, maxChars)}${text.length > maxChars ? `\n…（正文共 ${text.length} 字，此处截断；如需特定子话题细节可用 web_search 精准查询）` : ''}`;
      }
      PAGE_CACHE.set(cacheKey, { at: Date.now(), value: out });
      pruneCache(PAGE_CACHE, 300);
      recordDomainSuccess(host, domainKeyOf(r.url));
      return out;
    } catch (e) {
      const blocked = (e as { circuitBlocked?: boolean } | null)?.circuitBlocked === true;
      if (!blocked) recordDomainFailure(host);
      throw e;
    } finally {
      PAGE_INFLIGHT.delete(cacheKey);
    }
  })();
  PAGE_INFLIGHT.set(cacheKey, job);
  return job;
}

/**
 * 关键词网页搜索：走本机网络可达的必应网页 RSS（带手动跳转与内网 SSRF 防护），
 * 直接解析成紧凑的「标题 / 链接 / 摘要 / 时间」列表，避免模型盲猜 RSS 地址或把整页搜索 HTML 塞进上下文。
 */
export async function webSearchSafe(queryInput: string, maxResultsInput?: number): Promise<string> {
  const q = String(queryInput ?? '').replace(/\s+/g, ' ').trim();
  if (!q) throw new Error('query 不能为空');
  if (q.length > 200) throw new Error('query 过长（上限 200 字符），请精简关键词');
  const maxResults = Math.min(10, Math.max(3, Math.floor(maxResultsInput ?? 8) || 8));
  const cacheKey = `search:${q.toLowerCase()}:${maxResults}`;
  const cached = PAGE_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < 3 * 60_000) return cached.value;
  const inflight = PAGE_INFLIGHT.get(cacheKey);
  if (inflight) return inflight;

  const job = (async (): Promise<string> => {
    try {
          const endpoint = `https://cn.bing.com/search?q=${encodeURIComponent(q)}&format=rss&count=15`;
      const r = await fetchTextWithRedirects(endpoint, 12_000);
      const items = parseFeedItems(r.raw);
      let body: string;
      if (items.length === 0) {
        body =
          `网页搜索「${q}」没有返回直接候选。` +
          '建议把查询词缩短或换成更具体的核心名词（保留 2–5 个关键词）再搜一次；不要直接去抓搜索引擎 HTML 页面。';
      } else {
        const shown = items.slice(0, maxResults);
        const lines = shown.map((it, i) => {
          const meta = `   链接：${it.link}${it.date ? ` · 收录时间：${it.date}` : ''}${sourceStats().badgeForUrl(it.link)}`;
          return `${i + 1}. ${it.title}\n${meta}${it.summary ? `\n   摘要：${it.summary}` : ''}`;
        });
        const multiWordHint =
          q.split(' ').filter(Boolean).length >= 3
            ? '本次查询词超过 2 个，部分搜索引擎可能只匹配首词；若候选偏题，请缩成「1–2 个核心词组合」（如「OpenAI 新模型」「Anthropic news」）重搜一次。\n'
            : '';
        body =
          `网页搜索「${q}」· ${shown.length} 条候选（已整理为标题/链接/摘要）：\n${lines.join('\n')}\n` +
          multiWordHint +
          '提示：候选与摘要已可回答一部分问题；需要细节时只挑其中最相关的 2–4 篇原文用 fetch_webpage 精读，不要并发批量抓取十几个链接。';
        if (body.length > 4_500) body = `${body.slice(0, 4_500)}\n…（结果列表已截断）`;
      }
      PAGE_CACHE.set(cacheKey, { at: Date.now(), value: body });
      pruneCache(PAGE_CACHE, 300);
      return body;
    } finally {
      PAGE_INFLIGHT.delete(cacheKey);
    }
  })();
  PAGE_INFLIGHT.set(cacheKey, job);
  return job;
}

export class ResearchTools {
  @Tool({
    name: 'read_text_file',
    description:
      '读取本机一个文本文件内容（带行号，支持 offset/limit 分页读大文件）。密钥、证书、.env 等敏感文件会被拒绝。看本地材料文件内容时使用。',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件绝对路径（可写 ~ 开头的家目录路径）' },
        offset: { type: 'number', description: '从第几行开始读（1 起，默认 1）。大文件配合返回的下一行 offset 翻页' },
        limit: { type: 'number', description: '本次最多读取多少行（可选，不填按字符预算读满）' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async read_text_file(input: { path: string; offset?: number; limit?: number }): Promise<string> {
    return tracked('读取本地材料文件', input.path, () =>
      wrapUntrustedDataEnvelope(
        '本地文件读取结果',
        input.path,
        readTextFileSafe(input.path, 30_000, { ...(input.offset !== undefined ? { offset: input.offset } : {}), ...(input.limit !== undefined ? { limit: input.limit } : {}) }),
      ),
    );
  }

  @Tool({
    name: 'list_directory',
    description:
      '列出本地一个目录的直接子项（单层、不递归，默认含隐藏文件，目录排在前面并报告真实总条数）。找文件优先用 find_files 或 bash，不要逐个猜目录列。',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录绝对路径（可写 ~ 开头）' },
        max_items: { type: 'number', description: '最多显示多少项（默认 300，上限 2000）' },
        show_hidden: { type: 'boolean', description: '是否包含点开头的隐藏文件/目录，默认 true' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async list_directory(input: { path: string; max_items?: number; show_hidden?: boolean }): Promise<string> {
    return tracked('查看目录内容', input.path, () =>
      listDirectorySafe(input.path, {
        ...(input.max_items !== undefined ? { max_items: input.max_items } : {}),
        ...(input.show_hidden !== undefined ? { show_hidden: input.show_hidden } : {}),
      }),
    );
  }

  @Tool({
    name: 'find_files',
    description:
      '按文件名查找文件或目录位置（支持子串或 glob 如 *.pdf、*周报*.md），自动结合 Spotlight 与本地目录递归遍历，能搜家目录/下载/桌面/任意指定目录，不需要先知道准确路径。找「某个文件在哪」首选它或 bash。',
    schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '文件名子串或 glob 通配符（不分大小写），如 周报、*.pdf、*budget*.xlsx' },
        path: { type: 'string', description: '从哪个目录开始找（绝对路径，默认 ~ 家目录）' },
        max_results: { type: 'number', description: '最多返回多少条（默认 60，上限 300）' },
        include_hidden: { type: 'boolean', description: '是否包含点开头的隐藏文件/目录（默认 true，仍排除 .git 内部）' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async find_files(input: FindFilesInput): Promise<string> {
    return tracked('按文件名搜索文件', `${input.pattern} · ${input.path || '~'}`, () => findFilesSafe(input));
  }

  @Tool({
    name: 'search_text',
    description:
      '在本地文件内容里搜索文本（支持字面量或正则、忽略大小写、按扩展名/通配符 include 过滤），返回「绝对路径:行号: 内容」列表，可直接接 read_text_file 的 path 与 offset。自动跳过二进制与 .env/密钥文件。结果触上限会明确标注未列全。',
    schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '要搜索的关键词或正则表达式（例如报错信息、函数名、一句话）' },
        path: { type: 'string', description: '搜索根目录或单个文件绝对路径（默认 ~ 家目录；全盘大范围搜建议配合 include 或缩小 path）' },
        include: { type: 'string', description: '只搜索匹配这些 glob 的文件，如 *.ts 或 *.md,*.txt（逗号分隔多个）' },
        exclude: { type: 'string', description: '排除匹配这些 glob 的文件（逗号分隔）' },
        ignore_case: { type: 'boolean', description: '忽略大小写，默认 false' },
        regex: { type: 'boolean', description: 'pattern 按正则解析（默认 false，按字面字符串匹配）' },
        max_results: { type: 'number', description: '最多返回匹配条数（默认 80，上限 300）' },
        include_hidden: { type: 'boolean', description: '是否包含点开头的隐藏文件（默认 false）' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async search_text(input: SearchTextInput): Promise<string> {
    return tracked('搜索文件内容', `${input.pattern} · ${input.path || '~'}`, () => searchTextSafe(input));
  }

  @Tool({
    name: 'bash',
    description:
      '在 macOS 上执行一条只读 bash 命令（系统内核沙箱强制保护：禁止写/改/删任何文件、禁止网络连接、禁止读取 .env/密钥/.ssh 等凭据）。' +
      '适合用 find、grep、mdfind、ls、head、tail、awk、sed（只读打印）、jq、wc、file、git log/show/diff 等命令组合查找文件、过滤输出或看仓库历史；支持管道组合。' +
      '单条命令默认超时 30s（最大 60s），输出过长会自动保留首尾并标注省略。需要写文件、改代码、跑构建脚本时请如实说明，不要在这里尝试。',
    schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的只读 bash 命令（支持管道、&& 串联等），如 find ~/Downloads -name "*.pdf" -mtime -30 或 git log --oneline -20' },
        cwd: { type: 'string', description: '命令的工作目录（绝对路径或 ~ 开头，默认家目录）' },
        timeout_seconds: { type: 'number', description: '超时秒数（1–60，默认 30）' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async bash(input: BashRunInput): Promise<string> {
    return tracked('执行只读 bash 命令', input.command.slice(0, 120), () => runBashSafe(input, { readOnly: true }));
  }

  @Tool({
    name: 'git_changes',
    description:
      '读取一个本地 git 仓库近期的真实提交记录与工作区改动统计（git log --stat、status、diff --stat）。用户要求「汇总昨天/今天的工作区改动」时必须先用它拿到真实数据。',
    schema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'git 仓库目录的绝对路径' },
        days: { type: 'number', description: '回溯最近几天的提交，默认 1（昨天到今天可传 2）' },
      },
      required: ['cwd'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async git_changes(input: { cwd: string; days?: number }): Promise<string> {
    return tracked('读取 git 工作区改动', `${input.cwd} · 近 ${input.days ?? 1} 天`, () => gitChangesSafe(input));
  }

  @Tool({
    name: 'web_search',
    description:
      '按关键词做公开网页搜索，返回整理好的「标题 / 链接 / 摘要 / 时间」候选列表（无需先知道 URL）。查询词用 1–2 个核心词组合命中率最高（如「OpenAI 新模型」「Anthropic news」「DeepSeek 融资」），避免 3 个以上泛词导致只匹配首词；英文关键词查国际新闻时效性好。要查新闻、资料、产品动态时首选它；拿到候选后挑 2–4 篇最相关的原文用 fetch_webpage 精读，不要拿它当整页爬虫。',
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词（2–10 个词效果最佳，如「OpenAI 最新模型 发布」或「OpenAI new model announcement」）' },
        max_results: { type: 'number', description: '返回候选条数（3–10，默认 8）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async web_search(input: { query: string; max_results?: number }): Promise<string> {
    return tracked('搜索网页关键词', input.query.slice(0, 120), async () =>
      wrapUntrustedDataEnvelope('网页搜索候选结果', input.query.slice(0, 120), await webSearchSafe(input.query, input.max_results)),
    );
  }

  @Tool({
    name: 'fetch_webpage',
    description:
      '精读一个已知的公开网页 URL 并提取纯文本正文（RSS/Atom 源自动整理成条目列表；同一 URL 5 分钟内自动用缓存副本）。先用 web_search 搜到具体文章链接后再用它打开原文；不要拿它反复抓搜索引擎结果页或猜测几十个 RSS 地址。',
    schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整的 https:// 或 http:// 链接' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async fetch_webpage(input: { url: string }): Promise<string> {
    return tracked('抓取网页资料', input.url, async () => wrapUntrustedWebContent(await fetchWebpageSafe(input.url), input.url));
  }
}
