/**
 * 本机 coding CLI 适配层 —— coding 任务不经过 superdesk 自己的模型，
 * 而是调用户本机装好的 Claude Code：用他自己的登录态/订阅，模型习惯与费用都不变。
 *
 * 实测（Claude Code v2.1.319）：
 *   claude -p <prompt> --output-format json --dangerously-skip-permissions   # edit：改文件 + 跑命令
 *   claude -p <prompt> --output-format json --permission-mode plan           # plan：只读分析
 *   claude --version / claude auth status                                     # 检测
 * 审批闸在 superdesk 这一层（@Tool approval:'required'）：用户批准后才会 spawn。
 *
 * 要接别的 CLI（codex / gemini …）：在 CODERS 里注册一个 CoderAdapter（检测 + argv + 解析）即可，
 * 目前只实现并验证了 claude。
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

export type CoderId = 'claude';
export type CodingMode = 'edit' | 'plan';

export interface CoderInfo {
  id: CoderId;
  label: string;
  /** 实际调用的可执行文件（SUPERDESK_CLAUDE_BIN 可覆盖，测试用假脚本） */
  bin: string;
  available: boolean;
  version: string | null;
  /** 装了且确认有登录态才算 ready；登录态未知（老版本没有 auth status）时按可用算 */
  ready: boolean;
  /** 没就绪时给人看的一句话 */
  note?: string;
}

interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** spawn 本身失败（ENOENT 等）时的错误码 */
  spawnError?: string;
}

const MAX_CAPTURE = 4 * 1024 * 1024;

/** spawn 一个子进程并收完输出；不经过 shell，参数按数组传 */
function runProc(
  bin: string,
  args: string[],
  opts: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<ProcResult> {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (r: ProcResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolvePromise(r);
    };

    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += d.toString('utf8');
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({ code: null, stdout, stderr, spawnError: err.code ?? err.message });
    });
    child.on('close', (code) => {
      finish({ code, stdout, stderr, ...(timedOut ? { spawnError: 'ETIMEDOUT' } : {}) });
    });

    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      // 给它 3 秒收尾，还赖着就硬杀
      killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
    }, opts.timeoutMs);
    if (timer.unref) timer.unref();
  });
}

/** 给 claude 子进程的环境：清掉「自己是从 Claude Code 里被拉起来的」标记，免得嵌套检测 */
function claudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

function claudeBin(): string {
  return process.env.SUPERDESK_CLAUDE_BIN?.trim() || 'claude';
}

// ---------------------------------------------------------------- 检测

interface AuthStatus {
  loggedIn?: boolean;
  authMethod?: string;
}

async function probeClaude(): Promise<CoderInfo> {
  const bin = claudeBin();
  const base: CoderInfo = { id: 'claude', label: 'Claude Code', bin, available: false, version: null, ready: false };

  const ver = await runProc(bin, ['--version'], { timeoutMs: 6000, env: claudeEnv() });
  if (ver.spawnError || ver.code !== 0) {
    return { ...base, note: ver.spawnError === 'ENOENT' ? '没找到 claude 命令（不在 PATH 里）' : 'claude --version 没跑通' };
  }
  const version = ver.stdout.trim().split('\n')[0]?.trim() || null;

  const auth = await runProc(bin, ['auth', 'status'], { timeoutMs: 8000, env: claudeEnv() });
  let status: AuthStatus | null = null;
  // 未登录时 auth status 会输出 loggedIn:false 且退出码非 0（实测 v2.1.319 exit=1），
  // 所以不看退出码、只要能解析出 JSON 就认；解析不了才当「登录态未知」
  if (auth.stdout.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(auth.stdout.trim()) as unknown;
      if (parsed && typeof parsed === 'object') status = parsed as AuthStatus;
    } catch {
      /* 老版本没有 auth status / 输出不是 JSON：登录态未知 */
    }
  }
  if (status?.loggedIn === false) {
    return { ...base, available: true, version, ready: false, note: '本机 Claude Code 还没登录：终端运行 claude 后 /login' };
  }
  return { ...base, available: true, version, ready: true };
}

const ADAPTERS: Record<CoderId, () => Promise<CoderInfo>> = {
  claude: probeClaude,
};

let detectCache: { at: number; list: CoderInfo[] } | null = null;
const DETECT_TTL_MS = 10_000;

/** 本机有哪些能用/已装的 coding CLI（/coders 用；10 秒缓存，避免每次请求都 spawn） */
export async function detectCoders(force = false): Promise<CoderInfo[]> {
  if (!force && detectCache && Date.now() - detectCache.at < DETECT_TTL_MS) return detectCache.list;
  const list = await Promise.all(Object.values(ADAPTERS).map((probe) => probe()));
  detectCache = { at: Date.now(), list };
  return list;
}

export function resetCoderCache(): void {
  detectCache = null;
}

// ---------------------------------------------------------------- 项目目录

export interface ProjectRef {
  name: string;
  path: string;
  mtime: number;
}

const PROJECT_MARKERS = ['.git', 'package.json', 'nsh.json', 'Cargo.toml', 'pyproject.toml', 'go.mod'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.superdesk', '.nsh', '.workbuddy', 'target', 'out']);

function isProjectDir(dir: string): boolean {
  return PROJECT_MARKERS.some((m) => existsSync(join(dir, m)));
}

function scanRoots(): string[] {
  const raw = process.env.SUPERDESK_PROJECT_ROOTS?.trim();
  if (raw) {
    return raw
      .split(':')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => (s.startsWith('~') ? join(homedir(), s.slice(1)) : s));
  }
  return [join(homedir(), 'Documents', 'development'), join(homedir(), 'WorkBuddy')];
}

/**
 * 扫「可编码的项目」：根目录下一层，或两层（如 development/software/botfloor）。
 * 目录里有 .git / package.json / nsh.json / Cargo.toml / pyproject.toml / go.mod 才算。
 * Router 的 system 里会列出它们，用户说「在 botfloor 里改个东西」时 Router 才能把 cwd 填对。
 */
export function listProjects(limit = 24): ProjectRef[] {
  const out: ProjectRef[] = [];
  const seen = new Set<string>();

  const visit = (dir: string, depth: number): void => {
    if (out.length >= limit * 2) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      if (seen.has(full)) continue;
      if (isProjectDir(full)) {
        seen.add(full);
        out.push({ name, path: full, mtime: st.mtimeMs });
      } else if (depth > 0) {
        visit(full, depth - 1);
      }
    }
  };

  for (const root of scanRoots()) {
    if (!existsSync(root)) continue;
    let st;
    try {
      st = statSync(root);
    } catch {
      continue;
    }
    if (st.isDirectory()) visit(resolve(root), 1);
  }

  out.sort((a, b) => b.mtime - a.mtime);
  // 同名项目（比如两个仓库都叫 app）只留最新的一个
  const unique: ProjectRef[] = [];
  const names = new Set<string>();
  for (const p of out) {
    if (names.has(p.name)) continue;
    names.add(p.name);
    unique.push(p);
    if (unique.length >= limit) break;
  }
  return unique;
}

// ---------------------------------------------------------------- 执行

export interface ClaudeCodeInput {
  cwd: string;
  task: string;
  mode: CodingMode;
}

export interface ClaudeCodeResult {
  text: string;
  costUsd: number;
  turns: number;
  durationMs: number;
  sessionId: string | null;
}

interface ClaudeJsonResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  num_turns?: number;
  duration_ms?: number;
  total_cost_usd?: number;
  session_id?: string;
  permission_denials?: unknown[];
}

function codingTimeoutMs(): number {
  const n = Number(process.env.SUPERDESK_CODING_TIMEOUT_MS ?? 600_000);
  return Number.isFinite(n) && n >= 10_000 ? n : 600_000;
}

/** 把 claude -p --output-format json 的输出翻成人话；出错抛带处理建议的 Error */
function interpret(r: ProcResult, bin: string, timeoutMs: number): ClaudeCodeResult {
  if (r.spawnError === 'ENOENT') {
    throw new Error(`没找到 ${bin} 命令：本机没有可用的 Claude Code。装好并在终端登录后再试。`);
  }
  if (r.spawnError === 'ETIMEDOUT') {
    throw new Error(`Claude Code 超过 ${Math.round(timeoutMs / 1000)}s 还没做完，已中止。可以拆小任务再派一次（SUPERDESK_CODING_TIMEOUT_MS 可调）。`);
  }

  let parsed: ClaudeJsonResult | null = null;
  const raw = r.stdout.trim();
  if (raw.startsWith('{')) {
    try {
      parsed = JSON.parse(raw) as ClaudeJsonResult;
    } catch {
      /* 不是合法 JSON，下面当纯文本处理 */
    }
  }

  if (parsed) {
    const resultText = typeof parsed.result === 'string' ? parsed.result.trim() : '';
    const failed = parsed.is_error === true || r.code !== 0;
    if (failed) {
      if (/not logged in|please run \/login|invalid api key|authentication/i.test(resultText) || /not logged in|please run \/login/i.test(r.stderr)) {
        throw new Error('本机的 Claude Code 还没登录。在终端运行 claude，输入 /login 完成登录（或给 superdesk 进程配好 ANTHROPIC_API_KEY 等环境变量），再派一次。');
      }
      const denials = Array.isArray(parsed.permission_denials) && parsed.permission_denials.length > 0
        ? `（被权限拒绝 ${parsed.permission_denials.length} 项）`
        : '';
      const detail = resultText || r.stderr.trim() || `claude 退出码 ${r.code}`;
      throw new Error(`Claude Code 没完成${denials}：${detail.slice(0, 1200)}`);
    }
    const denials = Array.isArray(parsed.permission_denials) && parsed.permission_denials.length > 0
      ? `\n注意：有 ${parsed.permission_denials.length} 个操作被权限设置拒绝，需要人工处理。`
      : '';
    const cost = typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : 0;
    const turns = typeof parsed.num_turns === 'number' ? parsed.num_turns : 0;
    const duration = typeof parsed.duration_ms === 'number' ? parsed.duration_ms : 0;
    const costLabel = cost > 0 ? ` · $${cost.toFixed(4)}` : '';
    const summary = (resultText || '（Claude Code 没返回文字总结）').slice(0, 6000);
    return {
      text: `Claude Code 完成了（${turns} 轮 · ${(duration / 1000).toFixed(1)}s${costLabel}）：\n${summary}${denials}`,
      costUsd: cost,
      turns,
      durationMs: duration,
      sessionId: typeof parsed.session_id === 'string' ? parsed.session_id : null,
    };
  }

  // 兜底：不是 JSON（老版本 / 异常输出），退出码 0 就当纯文本结果
  if (r.code === 0 && raw) {
    return { text: `Claude Code 完成了：\n${raw.slice(0, 6000)}`, costUsd: 0, turns: 0, durationMs: 0, sessionId: null };
  }
  const detail = raw || r.stderr.trim() || `claude 退出码 ${r.code}`;
  throw new Error(`Claude Code 没跑通：${detail.slice(0, 1200)}`);
}

function normalizeCwd(raw: string): string {
  const input = raw.trim();
  if (!input) throw new Error('cwd 不能为空：要指定一个项目目录的绝对路径');
  const expanded = input.startsWith('~') ? join(homedir(), input.slice(1)) : input;
  if (!isAbsolute(expanded)) throw new Error(`cwd 必须是绝对路径，收到「${input}」`);
  const dir = resolve(expanded);
  if (dir === '/' || dir === homedir() || dir === resolve(homedir(), '..')) {
    throw new Error(`cwd 不能是整个根目录/家目录（${dir}），请指定具体项目目录`);
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`cwd 目录不存在：${dir}`);
  }
  return dir;
}

/**
 * 在 cwd 里用本机 Claude Code 跑一项 coding 任务。
 * 只有 @Tool(approval:'required') 被用户批准后才会走到这里。
 */
export async function runClaudeCode(input: ClaudeCodeInput): Promise<ClaudeCodeResult> {
  const cwd = normalizeCwd(input.cwd);
  const task = input.task.trim();
  if (!task) throw new Error('task 不能为空：写清要它在项目里做什么、做到什么算完');
  const mode: CodingMode = input.mode === 'plan' ? 'plan' : 'edit';
  const timeoutMs = codingTimeoutMs();
  const bin = claudeBin();

  const prompt = [
    task,
    '',
    '（这是 superdesk 统一工作台派给你的 coding 任务，工作目录就是当前项目。',
    '做完后用中文用几行说清：改了哪些文件、跑过什么验证、还有什么没做或有风险。）',
  ].join('\n');

  const args = mode === 'plan'
    ? ['-p', prompt, '--output-format', 'json', '--permission-mode', 'plan']
    : ['-p', prompt, '--output-format', 'json', '--dangerously-skip-permissions'];

  const res = await runProc(bin, args, { cwd, timeoutMs, env: claudeEnv() });
  return interpret(res, bin, timeoutMs);
}
