/**
 * 只读研究工具组 —— 供 researcher / writer / delegate 在独立上下文里调用。
 *
 * 全部是纯只读、无审批闸的工具（@SubAgent 内部不支持向上冒泡审批挂起），
 * 所以必须在工具内做强护栏：
 * - read_text_file：拒绝密钥/证书/凭据文件、限制大小与目录越界；
 * - list_directory：最多 200 项、默认跳过隐藏与重型依赖目录；
 * - git_changes：execFile 直调 git 读取日志与改动统计；
 * - fetch_webpage：仅 http/https，拦截本机/内网/链路本地地址（含 DNS 解析校验），手动跟随有限次重定向。
 */
import { Tool } from '@migor/agentia';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { lookup } from 'node:dns/promises';
import { promisify } from 'node:util';
import { currentRunToken, finishLiveStep, startLiveStep } from '../tasks/live.js';

const runFile = promisify(execFile);

const SENSITIVE_NAMES = new Set([
  '.env', '.npmrc', '.netrc', 'coder-keys.json', 'credentials', 'credentials.json',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk',
  'authorized_keys', 'known_hosts', 'shadow', 'passwd',
  // 本服务自身落盘的明文密钥 / 令牌哈希文件
  'router-config.json', 'remote-access.json', 'collab.json', 'webhooks.json', 'settings.json', 'env.sh',
]);
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker']);
function isSensitivePath(abs: string): boolean {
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

/** 读取本地文本文件（拒绝敏感凭据文件、二进制与超大文件；按 maxChars 截断） */
export function readTextFileSafe(inputPath: string, maxChars = 14_000): string {
  const expanded = expandHome(inputPath);
  if (!expanded || !isAbsolute(expanded)) throw new Error('path 必须是文件的绝对路径');
  const abs = realpathSync(resolve(expanded));
  if (isSensitivePath(abs)) throw new Error(`为保护凭据安全，不允许读取该文件：${basename(abs)}`);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`文件不存在或不是普通文件：${abs}`);
  const st = statSync(abs);
  if (st.size > 2 * 1024 * 1024) throw new Error(`文件过大（${Math.round(st.size / 1024)}KB），请指定更小的文件`);
  const raw = readFileSync(abs, 'utf8');
  if (raw.slice(0, 4096).includes('\0')) throw new Error('该文件看起来是二进制文件，无法按文本读取');
  const cap = Math.max(1_000, Math.min(maxChars, 30_000));
  return `文件：${abs}（共 ${st.size} 字节）\n${raw.slice(0, cap)}${raw.length > cap ? `\n…（已截断，仅展示前 ${cap} 字符）` : ''}`;
}

export function listDirectorySafe(inputPath: string): string {
  const expanded = expandHome(inputPath);
  if (!isAbsolute(expanded)) throw new Error('path 必须是目录的绝对路径');
  const abs = realpathSync(resolve(expanded));
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`目录不存在：${abs}`);
  const skip = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__', '.venv']);
  const names = readdirSync(abs)
    .filter((n) => !n.startsWith('.') && !skip.has(n))
    .sort()
    .slice(0, 200);
  const lines = names.map((n) => {
    try {
      const st = statSync(join(abs, n));
      return st.isDirectory() ? `[目录] ${n}` : `[文件] ${n}（${st.size}B）`;
    } catch {
      return `[不可读] ${n}`;
    }
  });
  return `目录：${abs}（显示 ${lines.length} 项）\n${lines.join('\n') || '（空目录）'}`;
}

export async function gitChangesSafe(input: { cwd: string; days?: number }): Promise<string> {
  const cwd = resolve(expandHome(input.cwd));
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`目录不存在：${cwd}`);
  const opts = { cwd, timeout: 10_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' as const };
  try {
    await runFile('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], opts);
  } catch {
    return `${cwd} 不是一个 git 仓库，读不到 git 提交记录。可用 list_directory / read_text_file 查看其中的说明文件。`;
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

export async function fetchWebpageSafe(rawInputUrl: string): Promise<string> {
  let url = rawInputUrl.trim();
  for (let hop = 0; hop <= 3; hop++) {
    await assertPublicHttpUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    timer.unref?.();
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { 'user-agent': 'SuperBot-Research/1.0 (+local assistant)' },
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
      const text = ctype.includes('html') || /^\s*<!doctype html|<html/i.test(raw) ? htmlToText(raw) : raw;
      return `网页：${url}（HTTP ${res.status}）\n${text.slice(0, 12_000)}${text.length > 12_000 ? '\n…（正文已截断）' : ''}`;
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') throw new Error('抓取网页超时（15 秒），可换来源或稍后重试');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('抓取失败');
}

export class ResearchTools {
  @Tool({
    name: 'read_text_file',
    description:
      '读取本机一个文本文件的可见内容（绝对路径）。有大小上限；密钥、证书、.env 等敏感文件会被拒绝。需要看用户提供的本地材料文件时使用。',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件绝对路径（可写 ~ 开头的家目录路径）' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async read_text_file(input: { path: string }): Promise<string> {
    return tracked('读取本地材料文件', input.path, () => readTextFileSafe(input.path));
  }

  @Tool({
    name: 'list_directory',
    description: '列出一个目录下的文件与子目录（名称、类型、大小），用于找到用户材料所在位置。默认跳过隐藏文件与 node_modules。',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录绝对路径（可写 ~ 开头）' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async list_directory(input: { path: string }): Promise<string> {
    return tracked('查看目录内容', input.path, () => listDirectorySafe(input.path));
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
    name: 'fetch_webpage',
    description: '抓取一个公开网页并提取纯文本正文（不支持登录后页面、本机/内网地址）。查资料、核对文档或阅读用户贴的链接时使用。',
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
    return tracked('抓取网页资料', input.url, () => fetchWebpageSafe(input.url));
  }
}
