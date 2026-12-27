/**
 * 多引擎编程适配层 —— coding 任务交给四种引擎之一（`code_agent` 工具的 engine 参数）：
 * - claude：本机 Claude Code CLI（用用户自己的登录态/订阅）
 *   claude -p <prompt> --output-format json --dangerously-skip-permissions / --permission-mode plan
 * - codex：本机 OpenAI Codex CLI（`codex exec` 非交互；plan 用 read-only 沙箱，edit 用 workspace-write --full-auto 沙箱）
 * - kimi：内置 API 编程 Agent（走 KIMI_API_KEY / KIMI_BASE_URL，Anthropic Messages 协议，模型默认 kimi-k2.5，无需装 CLI）
 * - deepseek：内置 API 编程 Agent（走 DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL，OpenAI 兼容协议，模型默认 deepseek-chat，无需装 CLI）
 * - dsh：本机 DeepSeek Harness CLI（`dsh headless` 非交互无头模式；默认临时 --patch 复用本机已登录的 DeepSeek 账号 token，无登录态时回退 DEEPSEEK_API_KEY）
 *
 * `engine: 'auto'` 按 claude → codex → kimi → deepseek → dsh 顺序挑第一个 ready 的引擎；显式指定引擎时若未就绪直接报错，
 * 绝不静默换引擎冒充。审批闸在 superdesk 这一层（@Tool approval:'required'）：用户批准后才会真正执行。
 */
import { assertProjectCwd } from '../lib/path-utils.js';
import { spawn, execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readdir as readdirAsync, stat as statAsync } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { ModelClient, TraceRecorder } from '@migor/agentia';
import { apiCoderSpec, effortBudgetOf, runApiCodingAgent, type ApiCoderId, type EffortLevel } from './code-agent.js';
import { enrichedPath, resolveExecutable } from './cli-path.js';
import type { CodingSessionTurn } from './coding-sessions.js';

export type CoderId = 'claude' | 'codex' | 'kimi' | 'deepseek' | 'dsh';
export type CoderEngine = CoderId | 'auto';
export type CoderTransport = 'cli' | 'api';
export type CodingMode = 'edit' | 'plan';

export const CODER_IDS: readonly CoderId[] = ['claude', 'codex', 'kimi', 'deepseek', 'dsh'];

export function isCoderId(v: unknown): v is CoderId {
  return typeof v === 'string' && (CODER_IDS as readonly string[]).includes(v);
}

export function coderEngineLabel(id: CoderId): string {
  switch (id) {
    case 'claude': return 'Claude Code';
    case 'codex': return 'Codex';
    case 'kimi': return 'Kimi Code';
    case 'deepseek': return 'DeepSeek';
    case 'dsh': return 'DeepSeek Harness';
  }
}

export interface CoderInfo {
  id: CoderId;
  label: string;
  /** cli = 调本机命令行（用各自登录态）；api = 内置模型编程 Agent（用 API Key，无需装 CLI） */
  kind: CoderTransport;
  /** 实际调用的可执行文件（API 引擎为空字符串；SUPERDESK_CLAUDE_BIN / SUPERDESK_CODEX_BIN 可覆盖用于测试） */
  bin: string;
  /** API 引擎使用的模型名 */
  model?: string;
  available: boolean;
  version: string | null;
  /** CLI：装了且确认有登录态才算 ready；API：配置了对应 API Key 即 ready */
  ready: boolean;
  /** 没就绪时给人看的一句话（含怎么开启） */
  note?: string;
}

/** 环境变量 SUPERDESK_CODE_ENGINES（逗号分隔）可限定启用哪些引擎；缺省启用全部四种 */
export function enabledCoderIds(): CoderId[] {
  const raw = process.env.SUPERDESK_CODE_ENGINES?.trim();
  if (!raw) return [...CODER_IDS];
  const set = new Set(raw.split(',').map((s) => s.trim()).filter(isCoderId));
  return CODER_IDS.filter((id) => set.has(id));
}

interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** spawn 本身失败（ENOENT 等）时的错误码 */
  spawnError?: string;
}

const MAX_CAPTURE = 4 * 1024 * 1024;

/** spawn 一个子进程并收完输出；不经过 shell，参数按数组传；响应取消信号时终止整个进程组 */
function runProc(
  bin: string,
  args: string[],
  opts: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<ProcResult> {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (r: ProcResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolvePromise(r);
    };

    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const killTree = (sig: NodeJS.Signals): void => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try { child.kill(sig); } catch { /* already dead */ }
      }
    };
    const onAbort = (): void => {
      aborted = true;
      killTree('SIGTERM');
      killTimer = setTimeout(() => killTree('SIGKILL'), 2500);
      killTimer.unref?.();
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += d.toString('utf8');
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({ code: null, stdout, stderr, spawnError: aborted ? 'ABORTED' : (err.code ?? err.message) });
    });
    child.on('close', (code) => {
      finish({
        code,
        stdout,
        stderr,
        ...(aborted ? { spawnError: 'ABORTED' } : timedOut ? { spawnError: 'ETIMEDOUT' } : {}),
      });
    });

    timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      // 给它 3 秒收尾，还赖着就硬杀
      killTimer = setTimeout(() => killTree('SIGKILL'), 3000);
      killTimer.unref?.();
    }, opts.timeoutMs);
    if (timer.unref) timer.unref();
  });
}

/** 给 claude 子进程的环境：清掉「自己是从 Claude Code 里被拉起来的」标记，免得嵌套检测 */
function claudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: enrichedPath() };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

function claudeBin(): string {
  return resolveExecutable('claude', process.env.SUPERDESK_CLAUDE_BIN);
}

// ---------------------------------------------------------------- 检测

interface AuthStatus {
  loggedIn?: boolean;
  authMethod?: string;
}

async function probeClaude(): Promise<CoderInfo> {
  const bin = claudeBin();
  const base: CoderInfo = { id: 'claude', label: 'Claude Code', kind: 'cli', bin, available: false, version: null, ready: false };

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

function codexBin(): string {
  return resolveExecutable('codex', process.env.SUPERDESK_CODEX_BIN);
}

function isExecutablePath(p: string): boolean {
  try {
    if (!existsSync(p) || !statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** DSH CLI 候选路径：PATH 里的 dsh（若已 link）+ DeepSeek Harness 桌面 App 内嵌 CLI（免手动安装 PATH 链接） */
export function dshBin(): string {
  const override = process.env.SUPERDESK_DSH_BIN?.trim();
  if (override) return override;
  const onPath = resolveExecutable('dsh');
  if (onPath !== 'dsh' && isExecutablePath(onPath)) return onPath;
  const extra = (process.env.SUPERDESK_DSH_EXTRA_BINS ?? '')
    .split(':')
    .map((s) => s.trim())
    .filter(Boolean);
  const appRel = join('Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh');
  const candidates = [
    ...extra,
    join('/Applications', 'DeepSeek Harness.app', appRel),
    join(homedir(), 'Applications', 'DeepSeek Harness.app', appRel),
  ];
  for (const p of candidates) if (isExecutablePath(p)) return p;
  // Spotlight 兜底：App 留在 ~/Downloads 等非标准目录且未做 CLI 链接时也能找到（仅 macOS，1.5s 超时）
  if (process.platform === 'darwin' && process.env.SUPERDESK_DSH_NO_MDFIND !== '1') {
    try {
      const out = execFileSync('mdfind', ['-0', 'kMDItemFSName == "DeepSeek Harness.app"'], { timeout: 1500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const appDir of out.split('\0').filter(Boolean).slice(0, 5)) {
        const binPath = join(appDir, appRel);
        if (isExecutablePath(binPath)) return binPath;
      }
    } catch { /* mdfind 不可用或超时忽略 */ }
  }
  return 'dsh';
}

function dshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
}

/** 本机 DSH 是否已有 DeepSeek 账号登录 token（只读 ~/.dsh/.credentials.yaml，绝不外泄 token 内容） */
export function hasDshAccountSession(): boolean {
  try {
    const file = join(dshHome(), '.credentials.yaml');
    if (!existsSync(file)) return false;
    const text = readFileSync(file, 'utf8');
    const idx = text.indexOf('deepseek-account-platform/default:');
    if (idx < 0) return false;
    const rest = text.slice(idx, idx + 600);
    const nextRec = rest.slice(1).search(/\n {0,3}\S/);
    const block = nextRec >= 0 ? rest.slice(0, nextRec + 1) : rest;
    return /^\s+token:\s*\S+/m.test(block);
  } catch {
    return false;
  }
}

/** 读取桌面版配置的模型（如 deepseek-flash），严格白名单校验防止 YAML 注入；缺省 deepseek-flash */
function dshAccountModel(): string {
  const explicit = process.env.SUPERDESK_DSH_MODEL?.trim();
  if (explicit && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(explicit)) return explicit;
  try {
    const f = join(dshHome(), 'profiles', 'desktop', 'cordis.patch.yml');
    if (existsSync(f)) {
      const text = readFileSync(f, 'utf8');
      const idx = text.indexOf('agent-default-model');
      if (idx >= 0) {
        const m = text.slice(idx, idx + 400).match(/\bmodel:\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?/);
        if (m?.[1]) return m[1];
      }
    }
  } catch { /* 读取失败走默认模型 */ }
  return 'deepseek-flash';
}

/**
 * 临时 --patch 覆盖层（用完即删，不写用户 profile）：重新启用 headless 默认关闭的 credentials/authorization/deepseek-account，
 * 并把 desktopPlatform 设为当前桌面平台，让无头模式以桌面客户端身份复用本机已登录的账号 token。
 */
function writeDshAccountPatch(): string {
  const platform = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux';
  const model = dshAccountModel();
  const body = [
    '- id: credentials',
    '  disabled: false',
    '- id: authorization',
    '  disabled: false',
    '- id: deepseek-account',
    '  disabled: false',
    '  config:',
    `    desktopPlatform: ${platform}`,
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-account',
    `    model: ${model}`,
    '',
  ].join('\n');
  const file = join(tmpdir(), `superbot-dsh-patch-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.yml`);
  writeFileSync(file, body, { mode: 0o600 });
  return file;
}

async function probeDsh(): Promise<CoderInfo> {
  const bin = dshBin();
  const base: CoderInfo = { id: 'dsh', label: 'DeepSeek Harness', kind: 'cli', bin: bin === 'dsh' ? '' : bin, available: false, version: null, ready: false };
  const ver = await runProc(bin, ['--version'], { timeoutMs: 8000, env: { ...process.env, PATH: enrichedPath() } });
  if (ver.spawnError || ver.code !== 0) {
    return { ...base, note: '未找到 DeepSeek Harness（PATH 与 /Applications/DeepSeek Harness.app 均未发现 CLI）' };
  }
  const version = ver.stdout.trim().split('\n')[0]?.trim() || null;
  if (hasDshAccountSession()) {
    return { ...base, available: true, version, model: dshAccountModel(), ready: true };
  }
  if (nonEmptyKey(process.env.DEEPSEEK_API_KEY)) {
    return { ...base, available: true, version, model: process.env.DEEPSEEK_MODEL || 'deepseek-chat', ready: true };
  }
  return {
    ...base,
    available: true,
    version,
    ready: false,
    note: `已发现本机 DeepSeek Harness（v${version ?? '?'}），但尚未登录 DeepSeek 账号：打开 DeepSeek Harness 登录账号即可直接用，也可点「配置密钥…」用 API Key`,
  };
}

function nonEmptyKey(v: string | undefined): string | undefined {
  return v && v.trim() ? v.trim() : undefined;
}

async function probeCodex(): Promise<CoderInfo> {
  const bin = codexBin();
  const base: CoderInfo = { id: 'codex', label: 'Codex', kind: 'cli', bin, available: false, version: null, ready: false };
  const ver = await runProc(bin, ['--version'], { timeoutMs: 6000 });
  if (ver.spawnError || ver.code !== 0) {
    return { ...base, note: ver.spawnError === 'ENOENT' ? '没找到 codex 命令（不在 PATH 里）：安装 Codex CLI 后可用' : 'codex --version 没跑通' };
  }
  const version = ver.stdout.trim().split('\n')[0]?.trim() || null;
  const auth = await runProc(bin, ['login', 'status'], { timeoutMs: 8000 });
  const out = `${auth.stdout}\n${auth.stderr}`.trim();
  if (/not logged in|no credentials|not authenticated|please (?:run )?codex login|run codex login/i.test(out) && !/logged in using/i.test(out)) {
    return { ...base, available: true, version, ready: false, note: '本机 Codex 还没登录：在终端运行 codex login 完成登录' };
  }
  if (auth.code !== 0 && /unrecognized subcommand|unexpected argument|unknown command/i.test(out)) {
    // 老版本没有 login status 子命令：登录态未知按可用算
    return { ...base, available: true, version, ready: true };
  }
  return { ...base, available: true, version, ready: true };
}

async function probeApiCoder(id: ApiCoderId): Promise<CoderInfo> {
  const spec = apiCoderSpec(id);
  return {
    id: spec.id,
    label: spec.label,
    kind: 'api',
    bin: '',
    model: spec.model,
    available: true,
    version: spec.model,
    ready: Boolean(spec.apiKey),
    ...(spec.note ? { note: spec.note } : {}),
  };
}

const ADAPTERS: Record<CoderId, () => Promise<CoderInfo>> = {
  claude: probeClaude,
  codex: probeCodex,
  kimi: () => probeApiCoder('kimi'),
  deepseek: () => probeApiCoder('deepseek'),
  dsh: probeDsh,
};

let detectCache: { at: number; key: string; list: CoderInfo[] } | null = null;
const DETECT_TTL_MS = 10_000;

/** 本机可用的 coding 引擎列表（CLI 检测 + API Key 配置检测；/coders 用，10 秒缓存） */
export async function detectCoders(force = false): Promise<CoderInfo[]> {
  const ids = enabledCoderIds();
  const key = ids.join(',');
  if (!force && detectCache && detectCache.key === key && Date.now() - detectCache.at < DETECT_TTL_MS) return detectCache.list;
  const list = await Promise.all(ids.map((id) => ADAPTERS[id]()));
  detectCache = { at: Date.now(), key, list };
  return list;
}

export function resetCoderCache(): void {
  detectCache = null;
  projectsCache = null;
  lastDefaultScanAt = 0;
}

// ---------------------------------------------------------------- 项目目录

export interface ProjectRef {
  name: string;
  path: string;
  mtime: number;
}

const PROJECT_MARKERS = ['.git', 'package.json', 'nsh.json', 'Cargo.toml', 'pyproject.toml', 'go.mod'];
/** 磁盘目录改名前，先让产品显示名（列表、放权卡、模型提示词）统一用新品牌名 */
const PROJECT_DISPLAY_NAMES: Record<string, string> = { botfloor: 'SuperBot' };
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
function finalizeProjects(items: ProjectRef[], limit: number): ProjectRef[] {
  items.sort((a, b) => b.mtime - a.mtime);
  // 同名项目（比如两个仓库都叫 app）只留最新的一个
  const unique: ProjectRef[] = [];
  const names = new Set<string>();
  for (const p of items) {
    if (names.has(p.name)) continue;
    names.add(p.name);
    unique.push(p);
    if (unique.length >= limit) break;
  }
  return unique;
}

function collectSync(root: string, depth: number, out: ProjectRef[], limitCap: number): void {
  if (out.length >= limitCap) return;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
    const full = join(root, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    if (isProjectDir(full)) {
      out.push({ name: PROJECT_DISPLAY_NAMES[name] ?? name, path: full, mtime: st.mtimeMs });
    } else if (depth > 0) {
      collectSync(full, depth - 1, out, limitCap);
    }
  }
}

async function collectAsync(root: string, depth: number, out: ProjectRef[], limitCap: number): Promise<void> {
  if (out.length >= limitCap) return;
  let entries: string[];
  try {
    entries = await readdirAsync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
    const full = join(root, name);
    let st;
    try {
      st = await statAsync(full);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    if (isProjectDir(full)) {
      out.push({ name: PROJECT_DISPLAY_NAMES[name] ?? name, path: full, mtime: st.mtimeMs });
    } else if (depth > 0) {
      await collectAsync(full, depth - 1, out, limitCap);
    }
  }
}

function scanProjectsSync(roots: string[]): ProjectRef[] {
  const out: ProjectRef[] = [];
  const cap = 24 * 2;
  for (const root of roots) {
    try {
      if (!existsSync(root) || !statSync(root).isDirectory()) continue;
    } catch {
      continue;
    }
    collectSync(resolve(root), 1, out, cap);
  }
  return out;
}

async function scanProjectsAsync(roots: string[]): Promise<ProjectRef[]> {
  const out: ProjectRef[] = [];
  const cap = 24 * 2;
  for (const root of roots) {
    await collectAsync(resolve(root), 1, out, cap);
  }
  return finalizeProjects(out, 24);
}

let projectsCache: ProjectRef[] | null = null;
let lastDefaultScanAt = 0;
let projectsRefreshing = false;

/**
 * 可编码项目列表。
 * - 显式设置 SUPERDESK_PROJECT_ROOTS 时保持同步扫描（调用方明确指定目录，行为确定）。
 * - 默认根可能含 macOS TCC「文稿」保护目录（~/Documents/development）：LaunchAgent 下的新 Node
 *   二进制若未获授权，同步 open/readdir 会卡在 TCC 审批 IPC 导致后端永远 listen 不了。
 *   因此默认根只返回内存缓存并触发后台单飞异步刷新（不阻塞事件循环与 server.listen）。
 */
export function listProjects(limit = 24): ProjectRef[] {
  const explicit = process.env.SUPERDESK_PROJECT_ROOTS?.trim();
  if (explicit) {
    return finalizeProjects(scanProjectsSync(scanRoots()), limit);
  }
  const now = Date.now();
  if (!projectsRefreshing && (projectsCache === null || now - lastDefaultScanAt > 15_000)) {
    projectsRefreshing = true;
    lastDefaultScanAt = now;
    void scanProjectsAsync(scanRoots())
      .then((list) => {
        projectsCache = list;
      })
      .catch(() => {
        /* 无权限或扫描失败时保留旧缓存 */
      })
      .finally(() => {
        projectsRefreshing = false;
      });
  }
  return (projectsCache ?? []).slice(0, limit);
}

// ---------------------------------------------------------------- 执行

export interface ClaudeCodeInput {
  cwd: string;
  task: string;
  mode: CodingMode;
  signal?: AbortSignal;
  effort?: EffortLevel;
  resumeSessionId?: string;
  history?: CodingSessionTurn[];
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
  if (r.spawnError === 'ABORTED') {
    throw new Error('任务已被用户取消，Claude Code 进程已终止');
  }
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
        throw new Error('本机的 Claude Code 还没登录。在终端运行 claude，输入 /login 完成登录（或给 SuperBot 本地服务进程配好 ANTHROPIC_API_KEY 等环境变量），再派一次。');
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


/**
 * 清洗非交互 plan 模式的引擎噪音：Claude 在 -p --permission-mode plan 下拿不到 ExitPlanMode，
 * 常在交付末尾补一句「另外执行引擎提示 ExitPlanMode 工具在当前会话不可用……」。
 * 只剔除含 ExitPlanMode 且描述其不可用/不存在的整句，不误伤正文里真实的文件或工具名讨论。
 */
export function stripPlanModeNoise(text: string): string {
  if (!text || !/ExitPlanMode/i.test(text)) return text;
  const parts = text.split(/(?<=[。！？\n])/);
  const kept = parts.filter((seg) => {
    if (!/ExitPlanMode/i.test(seg)) return true;
    return !/不可用|不存在|未提供|无法使用|不支持|没有.{0,8}工具|缺少.{0,8}工具|unavailable|not\s+(available|provided|supported|found)/i.test(seg);
  });
  const cleaned = kept
    .join('')
    .replace(/(?:另外|此外|同时)[，,]\s*$/u, '')
    .replace(/补充说明[：:]\s*$/u, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
  return cleaned || text;
}

/**
 * 在 cwd 里用本机 Claude Code 跑一项 coding 任务。
 * 只有 @Tool(approval:'required') 被用户批准后才会走到这里。
 */
export async function runClaudeCode(input: ClaudeCodeInput): Promise<ClaudeCodeResult> {
  const cwd = assertProjectCwd(input.cwd);
  const task = input.task.trim();
  if (!task) throw new Error('task 不能为空：写清要它在项目里做什么、做到什么算完');
  const mode: CodingMode = input.mode === 'plan' ? 'plan' : 'edit';
  const timeoutMs = codingTimeoutMs();
  const bin = claudeBin();

  const budget = effortBudgetOf(input.effort);
  const historyText = !input.resumeSessionId && (input.history ?? []).length
    ? `\n\n此前同话题编程记录：\n${(input.history ?? []).map((t, i) => `${i + 1}. 需求：${t.user.slice(0, 600)}\n   结果：${t.assistant.slice(0, 800)}`).join('\n')}`
    : '';
  const requirementLine = mode === 'plan'
    ? `推理预算档位：${budget.label}。本次是只读方案模式：不要修改任何文件，直接输出完整可执行的实施方案（具体涉及哪些文件/模块、分步改动、验证方法、风险与未决项）。当前为非交互执行环境，没有 ExitPlanMode 工具，正文里严禁提及或解释 ExitPlanMode 或权限模式。`
    : `推理预算档位：${budget.label}。做完后用中文用几行说清：改了哪些文件、跑过什么验证、还有什么没做或有风险。`;
  const prompt = [
    `${task}${historyText}`,
    '',
    '（这是 SuperBot 统一工作台派给你的 coding 任务，工作目录就是当前项目。',
    `${requirementLine}）`,
  ].join('\n');

  const args = mode === 'plan'
    ? ['-p', prompt, '--output-format', 'json', '--permission-mode', 'plan']
    : ['-p', prompt, '--output-format', 'json', '--dangerously-skip-permissions'];
  if (input.resumeSessionId) args.push('--resume', input.resumeSessionId);

  const res = await runProc(bin, args, {
    cwd,
    timeoutMs,
    env: claudeEnv(),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const out = interpret(res, bin, timeoutMs);
  if (mode === 'plan') out.text = stripPlanModeNoise(out.text);
  return out;
}

// ---------------------------------------------------------------- Codex CLI

function interpretCodex(r: ProcResult, lastFile: string, bin: string, timeoutMs: number): ClaudeCodeResult {
  if (r.spawnError === 'ABORTED') {
    throw new Error('任务已被用户取消，Codex 进程已终止');
  }
  if (r.spawnError === 'ENOENT') {
    throw new Error(`没找到 ${bin} 命令：本机没有可用的 Codex CLI。装好并用 codex login 登录后再试。`);
  }
  if (r.spawnError === 'ETIMEDOUT') {
    throw new Error(`Codex 超过 ${Math.round(timeoutMs / 1000)}s 还没做完，已中止。可以拆小任务再派一次（SUPERDESK_CODING_TIMEOUT_MS 可调）。`);
  }
  let lastMsg = '';
  try {
    if (existsSync(lastFile)) lastMsg = readFileSync(lastFile, 'utf8').trim();
  } catch {
    /* 读不到 last message 文件时退回 stdout */
  }
  const answer = lastMsg || r.stdout.trim();
  if (r.code !== 0) {
    const detail = answer || r.stderr.trim() || `codex 退出码 ${r.code}`;
    if (/not logged in|login required|unauthorized|401|sign in/i.test(detail)) {
      throw new Error(`本机 Codex 还没登录或登录失效：在终端运行 codex login 完成登录后再试。\n${detail.slice(0, 600)}`);
    }
    throw new Error(`Codex 没完成：${detail.slice(0, 1200)}`);
  }
  const summary = (answer || '（Codex 没返回文字总结）').slice(0, 6000);
  return {
    text: `Codex 完成了：\n${summary}`,
    costUsd: 0,
    turns: 0,
    durationMs: 0,
    sessionId: null,
  };
}

export async function runCodexCli(input: ClaudeCodeInput): Promise<ClaudeCodeResult> {
  const cwd = assertProjectCwd(input.cwd);
  const task = input.task.trim();
  if (!task) throw new Error('task 不能为空：写清要它在项目里做什么、做到什么算完');
  const mode: CodingMode = input.mode === 'plan' ? 'plan' : 'edit';
  const timeoutMs = codingTimeoutMs();
  const bin = codexBin();
  const lastFile = join(tmpdir(), `superdesk-codex-last-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`);

  const budget = effortBudgetOf(input.effort);
  const historyText = (input.history ?? []).length
    ? `\n\n此前同话题编程记录：\n${(input.history ?? []).map((t, i) => `${i + 1}. 需求：${t.user.slice(0, 400)}\n   结果：${t.assistant.slice(0, 600)}`).join('\n')}`
    : '';
  const prompt = [
    `${task}${historyText}`,
    '',
    `（这是 SuperBot 统一工作台派给你的 coding 任务，工作目录就是当前项目 ${cwd}。`,
    mode === 'plan' ? '本次是只读分析模式：不要修改任何文件。' : '本次是修改模式：修改代码后请运行最相关的测试或检查验证。',
    `推理预算档位：${budget.label}。做完后用中文用几行说清：改了哪些文件、跑过什么验证、还有什么没做或有风险。）`,
  ].join('\n');

  const sandboxArgs = mode === 'plan' ? ['--sandbox', 'read-only'] : ['--sandbox', 'workspace-write', '--full-auto'];
  const args = ['exec', '--cd', cwd, '--skip-git-repo-check', '--color', 'never', '-o', lastFile, ...sandboxArgs, prompt];

  const startedAt = Date.now();
  try {
    const res = await runProc(bin, args, { cwd, timeoutMs, env: { ...process.env, PATH: enrichedPath() }, ...(input.signal ? { signal: input.signal } : {}) });
    const r = interpretCodex(res, lastFile, bin, timeoutMs);
    const durationMs = Date.now() - startedAt;
    const sandboxLabel = mode === 'plan' ? '只读沙箱' : '工作区沙箱';
    return {
      ...r,
      durationMs,
      text: `Codex 完成了（${sandboxLabel} · ${(durationMs / 1000).toFixed(1)}s）：\n${r.text.replace(/^Codex 完成了：\n/, '')}`,
    };
  } finally {
    rmSync(lastFile, { force: true });
  }
}

// ---------------------------------------------------------------- DeepSeek Harness（dsh headless）

function interpretDsh(r: ProcResult, bin: string, timeoutMs: number, resumeSessionId?: string): ClaudeCodeResult {
  if (r.spawnError === 'ABORTED') {
    throw new Error('任务已被用户取消，DeepSeek Harness 进程已终止');
  }
  if (r.spawnError === 'ENOENT') {
    throw new Error(`没找到 ${bin}（DeepSeek Harness CLI）：请先安装 DeepSeek Harness 桌面版或在终端暴露 dsh 命令。`);
  }
  if (r.spawnError === 'ETIMEDOUT') {
    throw new Error(`DeepSeek Harness 超过 ${Math.round(timeoutMs / 1000)}s 还没做完，已中止。可以拆小任务再派一次（SUPERDESK_CODING_TIMEOUT_MS 可调）。`);
  }
  const answer = r.stdout.trim();
  if (r.code !== 0) {
    const detail = `${answer}\n${r.stderr.trim()}`.trim() || `dsh 退出码 ${r.code}`;
    if (/MISSING_CREDENTIAL|no API key/i.test(detail)) {
      throw new Error('DeepSeek Harness 缺少可用凭据：请打开 DeepSeek Harness 登录 DeepSeek 账号，或在设置 → 编程引擎中配置 DeepSeek API Key。');
    }
    if (/AUTH|401|Authentication Fails|api key.*invalid/i.test(detail)) {
      throw new Error(`DeepSeek Harness 的 DeepSeek API Key 鉴权失败（401）：请核对设置里保存的 DeepSeek 密钥是否有效。\n${detail.slice(0, 500)}`);
    }
    throw new Error(`DeepSeek Harness 没完成：${detail.slice(0, 1200)}`);
  }
  return {
    text: answer || '（DeepSeek Harness 未返回文字总结）',
    costUsd: 0,
    turns: 0,
    durationMs: 0,
    sessionId: resumeSessionId ?? null,
  };
}

export async function runDshCli(input: ClaudeCodeInput): Promise<ClaudeCodeResult> {
  const cwd = assertProjectCwd(input.cwd);
  const task = input.task.trim();
  if (!task) throw new Error('task 不能为空：写清要它在项目里做什么、做到什么算完');
  const mode: CodingMode = input.mode === 'plan' ? 'plan' : 'edit';
  const timeoutMs = codingTimeoutMs();
  const bin = dshBin();

  const budget = effortBudgetOf(input.effort);
  const historyText = (input.history ?? []).length
    ? `\n\n此前同话题编程记录：\n${(input.history ?? []).map((t, i) => `${i + 1}. 需求：${t.user.slice(0, 400)}\n   结果：${t.assistant.slice(0, 600)}`).join('\n')}`
    : '';
  const prompt = [
    `${task}${historyText}`,
    '',
    `（这是 SuperBot 统一工作台派给你的 coding 任务，工作目录就是当前项目 ${cwd}。`,
    mode === 'plan' ? '本次是只读分析模式：不要修改任何文件。' : '本次是修改模式：修改代码后请运行最相关的测试或检查验证。',
    `推理预算档位：${budget.label}。做完后用中文用几行说清：改了哪些文件、跑过什么验证、还有什么没做或有风险。）`,
  ].join('\n');

  const useAccount = hasDshAccountSession();
  let patchFile: string | null = null;
  const baseArgs = [
    '--permission-mode', mode === 'plan' ? 'read-only' : 'workspace-write',
    '--approval-policy', 'never',
    ...(input.resumeSessionId ? ['--session-id', input.resumeSessionId] : []),
    prompt,
  ];
  const args = useAccount
    ? (patchFile = writeDshAccountPatch(), ['--profile', 'headless', '--patch', patchFile, ...baseArgs])
    : ['headless', ...baseArgs];
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: enrichedPath() };
  const apiKey = nonEmptyKey(process.env.DEEPSEEK_API_KEY);
  if (apiKey) env.DEEPSEEK_API_KEY = apiKey;

  const startedAt = Date.now();
  let r: ClaudeCodeResult;
  try {
    let res = await runProc(bin, args, { cwd, timeoutMs, env, ...(input.signal ? { signal: input.signal } : {}) });
    // 兼容较老版本 DSH：headless 尚不支持 --permission-mode / --approval-policy 时回退一次基本无头调用（外层仍有 SuperBot 审批闸）
    if (!res.spawnError && res.code !== 0 && /--permission-mode|--approval-policy/.test(res.stderr) && /unknown (?:option|argument)|unrecognized/i.test(res.stderr)) {
      const basicArgs = useAccount ? ['--profile', 'headless', '--patch', patchFile!, prompt] : ['headless', prompt];
      res = await runProc(bin, basicArgs, { cwd, timeoutMs, env, ...(input.signal ? { signal: input.signal } : {}) });
    }
    r = interpretDsh(res, bin, timeoutMs, input.resumeSessionId);
  } finally {
    if (patchFile) rmSync(patchFile, { force: true });
  }
  const durationMs = Date.now() - startedAt;
  const sandboxLabel = mode === 'plan' ? '只读沙箱' : '工作区沙箱';
  return {
    ...r,
    durationMs,
    text: `DeepSeek Harness 完成了（${sandboxLabel} · ${(durationMs / 1000).toFixed(1)}s）：\n${r.text.slice(0, 6000)}`,
  };
}

// ---------------------------------------------------------------- 统一引擎选择与执行

export interface CodingTaskInput {
  /** 'auto'（默认）或指定引擎 id */
  engine?: CoderEngine | string;
  cwd: string;
  task: string;
  mode: CodingMode;
  signal?: AbortSignal;
  effort?: EffortLevel;
  runToken?: string;
}

export interface CodingRunResult {
  text: string;
  engine: CoderId;
  engineLabel: string;
  transport: CoderTransport;
  model?: string;
  costUsd: number;
  turns: number;
  durationMs: number;
  sessionId: string | null;
  tokensUsed: number | null;
}

/** 根据偏好（'auto' 或具体引擎 id）选定当前真正就绪的引擎；指定引擎未就绪直接抛错，绝不偷换 */
export async function resolveCoderEngine(preference?: string): Promise<CoderInfo> {
  const pref = (preference ?? 'auto').trim() || 'auto';
  const enabled = enabledCoderIds();
  const all = await detectCoders(true);

  if (pref !== 'auto') {
    if (!isCoderId(pref)) {
      throw new Error(`不认识的编程引擎「${pref}」：可选 auto / claude / codex / kimi / deepseek / dsh`);
    }
    if (!enabled.includes(pref)) {
      throw new Error(`编程引擎 ${coderEngineLabel(pref)} 未在 SUPERDESK_CODE_ENGINES 中启用`);
    }
    const info = all.find((c) => c.id === pref);
    if (!info || !info.ready) {
      throw new Error(`${info?.label ?? pref} 当前不可用：${info?.note ?? '未安装或未配置密钥'}`);
    }
    return info;
  }

  // auto：优先本机 CLI 订阅（claude → codex），再用已配好 key 的内置 API（kimi → deepseek）
  for (const id of CODER_IDS) {
    if (!enabled.includes(id)) continue;
    const info = all.find((c) => c.id === id);
    if (info?.ready) return info;
  }
  const reasons = all.map((c) => `${c.label}：${c.note ?? '未就绪'}`).join('；');
  throw new Error(`当前没有就绪的编程引擎（${reasons}）。可在 SuperBot 本地服务环境变量中配置 KIMI_API_KEY 或 DEEPSEEK_API_KEY（免装 CLI），或安装并登录 claude / codex CLI。`);
}

export interface CodingTaskExtra {
  resumeSessionId?: string;
  history?: CodingSessionTurn[];
}

/** 统一执行入口：只有 code_agent @Tool（approval:'required'）被批准后才会调用到这里 */
export async function runCodingTask(
  input: CodingTaskInput,
  deps: { client?: ModelClient; recorder?: TraceRecorder; toolCtx?: import('@migor/agentia').ToolRunContext } = {},
  extra: CodingTaskExtra = {},
): Promise<CodingRunResult> {
  const info = await resolveCoderEngine(input.engine);
  const mode: CodingMode = input.mode === 'plan' ? 'plan' : 'edit';
  const common: ClaudeCodeInput = {
    cwd: input.cwd,
    task: input.task,
    mode,
    effort: input.effort,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(extra.resumeSessionId ? { resumeSessionId: extra.resumeSessionId } : {}),
    ...(extra.history ? { history: extra.history } : {}),
  };
  if (info.kind === 'cli' && info.id === 'claude') {
    const r = await runClaudeCode(common);
    return { ...r, engine: info.id, engineLabel: info.label, transport: 'cli', tokensUsed: null };
  }
  if (info.kind === 'cli' && info.id === 'codex') {
    const r = await runCodexCli(common);
    return { ...r, engine: info.id, engineLabel: info.label, transport: 'cli', tokensUsed: null };
  }
  if (info.kind === 'cli' && info.id === 'dsh') {
    const r = await runDshCli(common);
    return { ...r, engine: info.id, engineLabel: info.label, transport: 'cli', tokensUsed: null };
  }
  const spec = apiCoderSpec(info.id as ApiCoderId);
  const r = await runApiCodingAgent(
    spec,
    {
      cwd: input.cwd,
      task: input.task,
      mode,
      timeoutMs: codingTimeoutMs(),
      effort: input.effort,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.runToken ? { runToken: input.runToken } : {}),
      ...(extra.history ? { history: extra.history } : {}),
    },
    deps,
  );
  return {
    text: r.text,
    engine: info.id,
    engineLabel: info.label,
    transport: 'api',
    model: r.model,
    costUsd: 0,
    turns: r.turns,
    durationMs: r.durationMs,
    sessionId: null,
    tokensUsed: r.tokensUsed,
  };
}
