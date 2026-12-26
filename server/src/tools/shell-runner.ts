/**
 * Bash 执行器与流式搜索子进程封装。
 *
 * 两种模式：
 * - readOnly = true（给 researcher / writer / delegate / 圆桌等无法冒泡审批挂起的子代理）：
 *   在 macOS 上用 `sandbox-exec` 内核沙箱运行 /bin/bash：
 *     · 禁止写任何文件（仅放行 /dev/null）——不靠正则猜命令，`>`、`rm`、重定向、脚本内写盘全部被内核拒绝；
 *     · 禁止网络连接（防外泄，查网页请用 fetch_webpage）；
 *     · 禁止读取 .ssh/.aws/.gnupg/.kube 目录、.env*、*.pem/*.key/*.p12/*.pfx、私钥与本地凭据配置——防止绕过 read_text_file 护栏；
 *   并设 GIT_OPTIONAL_LOCKS=0 避免 git 只读命令尝试写 .git/index.lock。
 *   启动前实探 sandbox-exec 是否真能应用 profile（只查文件存在不够：某些 macOS 环境
 *   二进制存在但内核返回 sandbox_apply: Operation not permitted）；探活失败即 fail-closed
 *   明确拒绝只读 bash，不降级到可被 python/node/tee 绕过的弱命令白名单。
 * - readOnly = false（Router 顶层 bash，由框架 approval:'required' 审批闸把关）：
 *   直接 /bin/bash -c 执行，限定超时并做输出首尾保留截断。
 *
 * 子进程 stdout/stderr 统一做头部 + 尾部保留，避免大日志把中间或末尾的报错挤掉。
 */
import { spawn, execFile } from 'node:child_process';
import { detachedGroupFlag, killProcessGroupTree, type GroupKillHandle } from '../runtime/process-group.js';
import { promisify } from 'node:util';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

const execFileAsync = promisify(execFile);

export function expandHomePath(p: string): string {
  const t = p.trim();
  return t.startsWith('~') ? join(homedir(), t.slice(1)) : t;
}

export function enrichedShellEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const home = homedir();
  const basePath = process.env.PATH ?? '';
  const extraBins = [`${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const pathParts = [...extraBins, ...basePath.split(':').filter(Boolean)];
  const seen = new Set<string>();
  const uniq = pathParts.filter((p) => (seen.has(p) ? false : (seen.add(p), true)));
  return {
    ...process.env,
    ...extra,
    PATH: uniq.join(':'),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    LC_ALL: 'en_US.UTF-8',
    TERM: 'dumb',
  };
}

/** 只读 bash 的敏感读取拦截规则（realpath 与路径正则双保险，兼容 /tmp → /private/tmp 软链） */
function sensitiveReadDenyRules(): string {
  const home = homedir();
  const subpaths = [join(home, '.ssh'), join(home, '.aws'), join(home, '.gnupg'), join(home, '.kube'), join(home, '.docker')];
  const subExprs: string[] = [];
  for (const p of subpaths) {
    const real = (() => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    })();
    subExprs.push(`(subpath ${JSON.stringify(p)})`);
    if (real !== p) subExprs.push(`(subpath ${JSON.stringify(real)})`);
  }
  return [
    `(deny file-read* ${subExprs.join(' ')})`,
    '(deny file-read* (regex #"/\\.ssh/") (regex #"/\\.aws/") (regex #"/\\.gnupg/") (regex #"/\\.kube/"))',
    '(deny file-read* (regex #"/\\.env($|\\.)"))',
    '(deny file-read* (regex #"\\.(pem|key|p12|pfx|keystore|jks)$"))',
    '(deny file-read* (regex #"/(id_rsa|id_dsa|id_ecdsa|id_ed25519|id_ecdsa_sk|id_ed25519_sk|credentials|router-config\\.json|remote-access\\.json|collab\\.json|webhooks\\.json|coder-keys\\.json|env\\.sh)(\\.json)?$"))',
    '(deny file-read* (literal "/etc/passwd") (literal "/private/etc/passwd"))',
  ].join('\n');
}

export function buildReadOnlySandboxProfile(): string {
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null"))',
    '(deny network*)',
    sensitiveReadDenyRules(),
  ].join('\n');
}

const SANDBOX_BIN = '/usr/bin/sandbox-exec';
const SANDBOX_PROBE_TOKEN = '__SUPERBOT_SANDBOX_PROBE_OK__';
let readOnlySandboxProbe: Promise<boolean> | null = null;

/** 实探内核只读沙箱是否可用：只 existsSync 会把 sandbox_apply 被拒的环境误判为可用 */
export function probeReadOnlySandbox(): Promise<boolean> {
  if (!readOnlySandboxProbe) {
    readOnlySandboxProbe = (async () => {
      if (process.platform !== 'darwin' || !existsSync(SANDBOX_BIN)) return false;
      try {
        const r = await execFileAsync(
          SANDBOX_BIN,
          ['-p', buildReadOnlySandboxProfile(), '/bin/echo', SANDBOX_PROBE_TOKEN],
          { timeout: 5000 },
        );
        return r.stdout.includes(SANDBOX_PROBE_TOKEN);
      } catch {
        return false;
      }
    })();
  }
  return readOnlySandboxProbe;
}

/** 测试辅助：清空探活缓存 */
export function __resetSandboxProbeForTest(): void {
  readOnlySandboxProbe = null;
}

function checkReadOnlyCommandAllowed(command: string): string | null {
  // 只检查每个命令段的可执行文件名（段首 token），避免误伤 `grep security` 这类把敏感词当搜索参数的用法。
  const segments = command.split(/\|\||&&|[|;\n()]+/);
  const systemBlocked = new Set([
    'sudo', 'osascript', 'killall', 'pkill', 'kill', 'shutdown', 'reboot', 'halt',
    'security', 'launchctl', 'networksetup', 'scutil', 'diskutil', 'pmset', 'csrutil',
  ]);
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    let idx = 0;
    // 跳过前导 env A=1 / command / time / builtin 等包装
    while (idx < tokens.length) {
      const t = tokens[idx]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t === 'command' || t === 'builtin' || t === 'time' || t === 'exec' || t === 'env') idx++;
      else break;
    }
    const binToken = tokens[idx] ?? '';
    const base = binToken.split('/').pop() ?? '';
    if (systemBlocked.has(base)) {
      return `只读 bash 不允许执行系统控制/凭据相关命令「${base}」（如需请由用户在终端操作）。请改用 ls/find/grep/git log 等只读命令。`;
    }
  }
  return null;
}

interface RunCapture {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  text: string;
  outputChars: number;
  truncated: boolean;
  spawnError?: string;
}

function spawnCapture(
  bin: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; maxOut?: number },
): Promise<RunCapture> {
  const maxOut = opts.maxOut ?? 72_000;
  const headCap = Math.floor(maxOut * 0.68);
  const tailCap = maxOut - headCap;
  return new Promise((resolvePromise) => {
    const started = Date.now();
    let settled = false;
    let timedOut = false;
    let killedForOutput = false;
    let head = '';
    let tail = '';
    let totalChars = 0;
    let spawnError: string | undefined;

    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: enrichedShellEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      ...detachedGroupFlag(),
    });

    const onData = (chunk: Buffer): void => {
      if (killedForOutput) return;
      const s = chunk.toString('utf8');
      totalChars += s.length;
      if (head.length < headCap) {
        const need = headCap - head.length;
        head += s.slice(0, need);
        tail = s.slice(need) || tail;
      } else {
        tail = (tail + s).slice(-tailCap);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    let killHandle: GroupKillHandle | undefined;
    const killTree = (): void => {
      if (killHandle) return;
      killHandle = killProcessGroupTree(child, {
        graceMs: 1500,
        onHardSettle: () => {
          // 孙进程脱离进程组仍持管道：销毁本地管道并强制 resolve，杜绝 close 不触发导致工具假死
          try { child.stdout?.destroy(); } catch { /* ignore */ }
          try { child.stderr?.destroy(); } catch { /* ignore */ }
          finish(null, 'SIGKILL');
        },
      });
    };

    const onAbort = (): void => killTree();
    if (opts.signal?.aborted) {
      timedOut = false;
      setTimeout(() => killTree(), 0);
    } else {
      opts.signal?.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, opts.timeoutMs);
    timer.unref();

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killHandle?.cancel();
      opts.signal?.removeEventListener('abort', onAbort);
      const body =
        totalChars > maxOut && tail.length > 0
          ? `${head}\n\n…（输出共约 ${totalChars} 字符，中间部分已省略；可加 head/tail 或精确过滤条件缩小输出）…\n\n${tail}`
          : (head + tail).trim();
      resolvePromise({
        code,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        text: body || (spawnError ? `[spawn error] ${spawnError}` : '（无输出）'),
        outputChars: totalChars,
        truncated: totalChars > maxOut,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    child.on('error', (err) => {
      spawnError = err.message;
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

export interface BashRunInput {
  command: string;
  cwd?: string;
  timeout_seconds?: number;
}

export interface BashRunDetail {
  code: number | null;
  signal?: string | null;
  timedOut: boolean;
  blockedReason?: string;
  text: string;
  cwd: string;
  durationMs: number;
}

/** 结构化版 bash 执行（供自动化零模型预检读取真实退出码，非零退出码不抛异常） */
export async function runBashSafeDetailed(
  input: BashRunInput,
  opts: { readOnly: boolean; defaultCwd?: string; signal?: AbortSignal },
): Promise<BashRunDetail> {
  const command = String(input.command ?? '').trim();
  if (!command) throw new Error('command 不能为空');
  if (command.length > 20_000) throw new Error('command 过长（上限 20000 字符）');
  const rawCwd = input.cwd?.trim() || opts.defaultCwd || homedir();
  const expanded = expandHomePath(rawCwd);
  if (!isAbsolute(expanded)) throw new Error(`cwd 必须是绝对路径（可 ~ 开头）：${rawCwd}`);
  let cwd = resolve(expanded);
  try {
    cwd = realpathSync(cwd);
  } catch {
    throw new Error(`工作目录不存在：${expanded}`);
  }
  if (!statSync(cwd).isDirectory()) throw new Error(`cwd 不是目录：${cwd}`);

  const timeoutSec = Math.round(Number(input.timeout_seconds) || (opts.readOnly ? 30 : 60));
  const maxTimeout = opts.readOnly ? 60 : 120;
  const timeoutMs = Math.min(maxTimeout, Math.max(1, timeoutSec)) * 1000;

  let bin = '/bin/bash';
  let args = ['-c', command];
  if (opts.readOnly) {
    if (!(await probeReadOnlySandbox())) {
      return {
        code: null,
        timedOut: false,
        blockedReason:
          '当前环境无法启用内核只读沙箱（/usr/bin/sandbox-exec 不可用或被系统拒绝）。出于安全，只读 bash 已停用，不会降级执行；请改用 read_text_file / list_directory / find_files / search_text / git_changes / fetch_webpage 完成查询。',
        text: '',
        cwd,
        durationMs: 0,
      };
    }
    const blockedReason = checkReadOnlyCommandAllowed(command);
    if (blockedReason) return { code: null, timedOut: false, blockedReason, text: '', cwd, durationMs: 0 };
    bin = SANDBOX_BIN;
    args = ['-p', buildReadOnlySandboxProfile(), '/bin/bash', '-c', command];
  }

  const r = await spawnCapture(bin, args, { cwd, timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) });
  return { code: r.code, timedOut: r.timedOut, text: r.text, cwd, durationMs: r.durationMs };
}

/** 执行 bash 并返回模型可读的完整结果（非零退出码不抛异常，如实返回退出码与 stderr） */
export async function runBashSafe(
  input: BashRunInput,
  opts: { readOnly: boolean; defaultCwd?: string; signal?: AbortSignal },
): Promise<string> {
  const command = String(input.command ?? '').trim();
  const d = await runBashSafeDetailed(input, opts);
  if (d.blockedReason) return `$ ${command}\n[已被只读护栏拦截]\n${d.blockedReason}`;
  const cwd = d.cwd;
  const timeoutMs = Math.min(opts.readOnly ? 60 : 120, Math.max(1, Math.round(Number(input.timeout_seconds) || (opts.readOnly ? 30 : 60)))) * 1000;
  const r = d;
  const status = r.timedOut
    ? `超时（>${Math.round(timeoutMs / 1000)}s 已强制终止）`
    : r.code === 0
      ? '退出码 0'
      : `退出码 ${r.code ?? 'null'}${r.signal ? `（信号 ${r.signal}）` : ''}`;
  const out = [
    `$ ${command}`,
    `[${status} · 目录 ${cwd} · ${(r.durationMs / 1000).toFixed(2)}s]`,
    r.text,
  ];
  if (r.timedOut) out.push('提示：命令超时被中止，请缩小搜索范围或调大 timeout_seconds（上限见工具说明）后重试。');
  if (opts.readOnly && /Operation not permitted|Read-only file system|Permission denied/i.test(r.text)) {
    out.push('提示：当前 bash 处于内核只读沙箱（禁止写文件、禁止联网、禁止读取密钥/.env 等凭据）。文件写入被拦截属正常现象；若需改文件请说明具体需求，由主助手走审批或 code_agent 执行。');
  } else if (opts.readOnly && r.code !== 0 && /permission|denied/i.test(r.text)) {
    out.push('提示：部分路径可能涉及 macOS「桌面/文稿/下载」文件夹访问权限限制，若提示 Operation not permitted 可尝试其他路径或如实告知用户去系统设置授权。');
  }
  return out.join('\n');
}

export interface LineSearchResult {
  /** 经 accept 过滤后被收集到的行（最多 limit+1 条用于判断是否还有剩余） */
  lines: string[];
  /** 是否因达到收集上限而提前停止（说明后面还有未读结果，或已证明结果未列全） */
  limitReached: boolean;
  /** 是否扫描字节达到硬上限而提前停止（结果不完整） */
  byteCapReached: boolean;
  timedOut: boolean;
  code: number | null;
  stderr: string;
}

/**
 * 流式执行搜索命令：按行读取 stdout，accept(line) 为真才计入结果；收满 limit+1 条立即终止子进程。
 * 这样既能保证「结果未列全」判断 100% 真实，又不会因 grep 海量匹配把内存打爆。
 */
export function runProcessLines(
  bin: string,
  args: string[],
  opts: {
    cwd?: string;
    timeoutMs?: number;
    limit: number;
    accept?: (line: string) => boolean;
    maxScanBytes?: number;
  },
): Promise<LineSearchResult> {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const maxScanBytes = opts.maxScanBytes ?? 24 * 1024 * 1024;
  const collectTarget = Math.max(1, opts.limit) + 1;
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      env: enrichedShellEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      ...detachedGroupFlag(),
    });
    let buf = '';
    let errBuf = '';
    let scanned = 0;
    const lines: string[] = [];
    let settled = false;
    let limitReached = false;
    let byteCapReached = false;
    let timedOut = false;

    let searchKill: GroupKillHandle | undefined;
    const killChild = (): void => {
      if (searchKill) return;
      searchKill = killProcessGroupTree(child, {
        graceMs: 1000,
        onHardSettle: () => {
          try { child.stdout?.destroy(); } catch { /* ignore */ }
          try { child.stderr?.destroy(); } catch { /* ignore */ }
        },
      });
    };

    const pushLine = (rawLine: string): boolean => {
      // 去掉 ANSI 颜色码（保险）与行尾 \r
      const line = rawLine.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r$/, '');
      if (!line) return false;
      if (opts.accept && !opts.accept(line)) return false;
      lines.push(line.length > 600 ? `${line.slice(0, 600)}…` : line);
      if (lines.length >= collectTarget) {
        limitReached = true;
        return true;
      }
      return false;
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      scanned += chunk.length;
      if (byteCapReached || limitReached) return;
      buf += chunk.toString('utf8');
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const ln = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (pushLine(ln)) {
          killChild();
          break;
        }
        idx = buf.indexOf('\n');
      }
      if (!limitReached && scanned >= maxScanBytes) {
        byteCapReached = true;
        killChild();
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBuf.length < 16_000) errBuf += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      searchKill?.cancel();
      resolvePromise({
        lines: [],
        limitReached: false,
        byteCapReached: false,
        timedOut: false,
        code: -1,
        stderr: `spawn error: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      searchKill?.cancel();
      if (!limitReached && buf.trim()) pushLine(buf);
      resolvePromise({
        lines: limitReached ? lines.slice(0, opts.limit) : lines.slice(0, opts.limit),
        limitReached: limitReached || lines.length > opts.limit,
        byteCapReached,
        timedOut,
        code,
        stderr: errBuf.trim(),
      });
    });
  });
}

let cachedRgPath: string | null | undefined;

/** 查找本机是否安装了 ripgrep（rg）；找不到返回 null */
export async function findRipgrep(): Promise<string | null> {
  if (cachedRgPath !== undefined) return cachedRgPath;
  let found: string | null = null;
  try {
    const { stdout } = await execFileAsync('/usr/bin/env', ['bash', '-lc', 'command -v rg'], {
      env: enrichedShellEnv(),
      timeout: 3000,
      maxBuffer: 64 * 1024,
    });
    const p = stdout.trim().split('\n')[0]?.trim() ?? '';
    if (p && existsSync(p)) found = p;
  } catch { /* 落到常见安装路径查找 */ }
  if (!found) {
    const candidates = [
      '/opt/homebrew/bin/rg',
      '/usr/local/bin/rg',
      join(homedir(), '.local/bin/rg'),
      join(homedir(), '.kimi-code/bin/rg'),
      join(homedir(), '.cargo/bin/rg'),
    ];
    found = candidates.find((c) => existsSync(c)) ?? null;
  }
  cachedRgPath = found;
  return cachedRgPath;
}
