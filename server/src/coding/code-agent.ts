/**
 * 内置 API 编程 Agent —— 不依赖外部 CLI，直接用模型 API（Kimi / DeepSeek 等）驱动
 * agentia `runAgent` 工具循环，在项目目录内读代码、改代码、跑测试。
 *
 * 安全护栏：
 * - 所有文件路径强制限制在真实项目根（realpath）内：`..` 越界、符号链接逃逸一律拒绝；
 * - write_file / edit_file 额外拒绝改 `.git/` 内部文件；
 * - plan 模式只给只读工具（list_files / read_file / search_text），模型想写文件会直接报「工具不存在」；
 * - edit 模式的 run_command 强制在项目 cwd 下执行、单条限时（1–120s）并响应整体 AbortSignal；
 * - 外层统一由 superdesk 的 `code_agent` @Tool（approval:'required'）审批闸把关。
 */
import { spawn } from 'node:child_process';
import { detachedGroupFlag, killProcessGroupTree, type GroupKillHandle } from '../runtime/process-group.js';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  createAnthropicClient,
  createOpenAIClient,
  runAgent,
  runCapabilityLoop,
  isSuccessStopReason,
  type AgentTool,
  type ModelClient,
  type ModelPricing,
  type ToolRunContext,
  type AgentStopReason,
  type MessageParam,
} from '@migor/agentia';
import type { CodingMode } from './coders.js';
import type { CodingSessionTurn } from './coding-sessions.js';
import { finishLiveStep, startLiveStep } from '../tasks/live.js';
import { searchTextSafe } from '../tools/research-tools.js';
import { runBashSafe } from '../tools/shell-runner.js';
import { apiCoderRunPolicy, routerRunBudgets } from '../runtime/budget.js';
import type { TraceRecorder } from '@migor/agentia';

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh';

export function effortBudgetOf(effort?: EffortLevel): { maxTokens: number; maxIterations: number; label: string } {
  switch (effort) {
    case 'low':
      return { maxTokens: 4096, maxIterations: 20, label: '快速精简' };
    case 'medium':
      return { maxTokens: 8192, maxIterations: 40, label: '标准' };
    case 'xhigh':
      return { maxTokens: 32768, maxIterations: 80, label: '深度推演' };
    case 'high':
    default:
      return { maxTokens: 16384, maxIterations: 60, label: '充分推演' };
  }
}

export type ApiCoderId = 'kimi' | 'deepseek';

export interface ApiCoderSpec {
  id: ApiCoderId;
  label: string;
  model: string;
  apiKey: string;
  baseURL: string;
  /** anthropic = Anthropic Messages 协议；openai = OpenAI chat.completions 兼容协议 */
  protocol: 'anthropic' | 'openai';
  /** 未就绪时的具体原因（缺 key 等）；就绪为 undefined */
  note?: string;
}

function nonEmpty(...vals: Array<string | undefined>): string {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/** 解析 Kimi / DeepSeek 的内置 API 编程通道配置（只读环境变量，不发请求） */
export function apiCoderSpec(id: ApiCoderId): ApiCoderSpec {
  if (id === 'kimi') {
    const apiKey = nonEmpty(process.env.SUPERDESK_KIMI_API_KEY, process.env.KIMI_API_KEY, process.env.MOONSHOT_API_KEY);
    const baseURL = nonEmpty(process.env.KIMI_CODE_BASE_URL, process.env.KIMI_BASE_URL, 'https://api.moonshot.cn/anthropic');
    const model = nonEmpty(process.env.KIMI_CODE_MODEL, 'kimi-k2.5');
    return {
      id,
      label: 'Kimi Code',
      model,
      apiKey,
      baseURL,
      protocol: 'anthropic',
      ...(apiKey ? {} : { note: '未配置 KIMI_API_KEY（或 MOONSHOT_API_KEY）：配好密钥后 Kimi 编程 Agent 直接可用，无需安装 CLI' }),
    };
  }
  const apiKey = nonEmpty(process.env.DEEPSEEK_API_KEY);
  const baseURL = nonEmpty(process.env.DEEPSEEK_BASE_URL, 'https://api.deepseek.com');
  const model = nonEmpty(process.env.DEEPSEEK_MODEL, 'deepseek-chat');
  return {
    id,
    label: 'DeepSeek',
    model,
    apiKey,
    baseURL,
    protocol: 'openai',
    ...(apiKey ? {} : { note: '未配置 DEEPSEEK_API_KEY：在 SuperBot 本地服务环境变量里配上 DeepSeek 密钥即可启用，无需安装 CLI' }),
  };
}

export function createApiClient(spec: ApiCoderSpec): ModelClient {
  if (spec.protocol === 'anthropic') {
    return createAnthropicClient({ apiKey: spec.apiKey, baseURL: spec.baseURL });
  }
  // 部分 OpenAI 兼容网关不认 stream_options.include_usage；默认非流式最稳，可用 DEEPSEEK_STREAM=1 打开流式
  const stream = nonEmpty(process.env.DEEPSEEK_STREAM) === '1';
  return createOpenAIClient({ apiKey: spec.apiKey, baseURL: spec.baseURL, stream });
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.nsh', '.superdesk', '__pycache__', '.next', 'target', 'out']);
const MAX_READ_BYTES = 512 * 1024;

/** 解析并校验目标路径必须落在真实项目根内（含符号链接父目录检查） */
export function resolveInsideCwd(cwd: string, inputPath: string, write = false): { root: string; abs: string; rel: string } {
  const root = realpathSync(cwd);
  if (typeof inputPath !== 'string' || !inputPath.trim()) throw new Error('path 不能为空');
  // 相对路径以项目根为基准；绝对路径也必须在项目根内
  const abs = isAbsolute(inputPath.trim()) ? resolve(inputPath.trim()) : resolve(root, inputPath.trim());
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`路径越界：${inputPath} 不在项目目录 ${root} 内（禁止访问项目外的文件）`);
  }
  // 符号链接检查：已存在路径看 realpath；不存在的新文件看最近一层已存在的祖先目录 realpath
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const realBase = realpathSync(cursor);
  if (realBase !== root && !realBase.startsWith(root + sep)) {
    throw new Error(`路径越界（符号链接指向项目外）：${inputPath} 实际解析到 ${realBase}`);
  }
  const rel = relative(root, abs) || '.';
  if (write && (rel === '.git' || rel.startsWith(`.git${sep}`))) {
    throw new Error('不允许直接修改 .git 内部文件；如需 git 操作请通过 run_command 执行');
  }
  return { root, abs, rel };
}

function isProbablyBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function walkFiles(root: string, subDir: string, maxDepth: number, limit: number, includeHidden = false): { files: string[]; truncated: boolean } {
  const out: string[] = [];
  let truncated = false;
  const visit = (dir: string, depth: number): void => {
    if (out.length >= limit) {
      truncated = true;
      return;
    }
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    names.sort();
    for (const name of names) {
      if (!includeHidden && name.startsWith('.') && name !== '.env.example') {
        // 隐藏文件默认跳过（可用 include_hidden=true 打开），显式 read_file 不受限
        if (name !== '.gitignore' && name !== '.npmrc') continue;
      }
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        if (lstatSync(full).isSymbolicLink()) continue; // 遍历时跳过软链，防误入外部大目录
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < maxDepth) visit(full, depth + 1);
        else {
          // 子目录因深度上限未展开：如实标记可能还有深层文件未列出
          try {
            const inner = readdirSync(full).filter((n) => !n.startsWith('.') && !SKIP_DIRS.has(n));
            if (inner.length > 0) truncated = true;
          } catch {
            /* ignore */
          }
        }
      } else if (st.isFile()) {
        out.push(relative(root, full));
        if (out.length >= limit) {
          // 只有还有未遍历项才真算截断：保守置 true 并说明
          truncated = true;
          return;
        }
      }
      if (out.length >= limit) {
        truncated = true;
        return;
      }
    }
  };
  visit(subDir, 0);
  return { files: out, truncated };
}

function runShell(cwd: string, command: string, timeoutSeconds: number, signal?: AbortSignal): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    let output = '';
    let settled = false;
    let timedOut = false;
    const timeoutMs = Math.min(120, Math.max(1, timeoutSeconds || 60)) * 1000;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`,
      CI: '1',
    };
    const child = spawn('/bin/sh', ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], ...detachedGroupFlag() });
    const append = (chunk: Buffer): void => {
      if (output.length < 80_000) output += chunk.toString('utf8');
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killHandle?.cancel();
      signal?.removeEventListener('abort', onAbort);
      resolvePromise({ code, output: output.slice(-50_000), timedOut });
    };
    let killHandle: GroupKillHandle | undefined;
    const killChild = (): void => {
      if (killHandle) return;
      killHandle = killProcessGroupTree(child, {
        graceMs: 1500,
        onHardSettle: () => {
          try { child.stdout?.destroy(); } catch { /* ignore */ }
          try { child.stderr?.destroy(); } catch { /* ignore */ }
          finish(null);
        },
      });
    };
    const onAbort = (): void => killChild();
    if (signal?.aborted) setTimeout(() => killChild(), 0);
    else signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref();
    child.on('error', (err) => {
      output += `\n[spawn error] ${err.message}`;
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

function stepLabelFor(tool: string, raw: unknown): { title: string; detail?: string } {
  const o = (raw ?? {}) as Record<string, unknown>;
  switch (tool) {
    case 'list_files':
      return { title: `列出目录 ${String(o.dir ?? '.')}`, detail: undefined };
    case 'read_file':
      return { title: `读取 ${String(o.path ?? '')}`, detail: o.offset ? `从第 ${o.offset} 行起` : undefined };
    case 'search_text':
      return { title: `搜索「${String(o.pattern ?? '').slice(0, 40)}」`, detail: o.path ? String(o.path) : undefined };
    case 'bash':
      return { title: `执行 bash`, detail: String(o.command ?? '').slice(0, 140) };
    case 'write_file':
      return { title: `写入 ${String(o.path ?? '')}` };
    case 'edit_file':
      return { title: `修改 ${String(o.path ?? '')}` };
    case 'run_command':
      return { title: `运行命令`, detail: String(o.command ?? '').slice(0, 160) };
    default:
      return { title: tool };
  }
}

/** 构建限定在项目目录内的编程工具集（plan 模式仅只读工具；runToken 存在时实时上报每一步） */
export function buildCodingTools(cwd: string, mode: CodingMode, runToken?: string): AgentTool[] {
  const tools: AgentTool[] = [
    {
      name: 'list_files',
      description: '列出项目目录下的文件相对路径（自动跳过 node_modules/.git 等）。可选 dir 子目录、max_depth（默认 4，上限 10）、include_hidden（含隐藏文件）与 max_files（默认 1500）。文件多被截断时会明确提示。',
      inputSchema: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: '相对项目根的子目录，默认 .' },
          max_depth: { type: 'number', description: '最大递归深度，默认 4（1–10）' },
          max_files: { type: 'number', description: '最多列出多少个文件（默认 1500，上限 5000）' },
          include_hidden: { type: 'boolean', description: '是否包含点开头的隐藏文件（默认 false）' },
        },
        additionalProperties: false,
      },
      run: async (raw: unknown) => {
        const input = (raw ?? {}) as { dir?: string; max_depth?: number; max_files?: number; include_hidden?: boolean };
        const { root, abs } = resolveInsideCwd(cwd, input.dir || '.');
        if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`目录不存在：${input.dir ?? '.'}`);
        const maxDepth = typeof input.max_depth === 'number' ? Math.min(10, Math.max(1, Math.floor(input.max_depth))) : 4;
        const maxFiles = typeof input.max_files === 'number' ? Math.min(5000, Math.max(10, Math.floor(input.max_files))) : 1500;
        const { files, truncated } = walkFiles(root, abs, maxDepth, maxFiles, input.include_hidden === true);
        if (files.length === 0) return '（该目录未列出文件：可能为空或只有被跳过的隐藏/依赖目录文件，可传 include_hidden=true 查看隐藏项）';
        const note = truncated
          ? `\n⚠️ 结果未列全：已达深度（max_depth=${maxDepth}）或数量（max_files=${maxFiles}）上限被截断！这不代表项目里只有这些文件，请用 dir 指定更具体的子目录、search_text 按内容搜，或 bash 的 find/rg 精确查找。`
          : '';
        return `共列出 ${files.length} 个文件${truncated ? '（部分，未列全）' : ''}：\n${files.join('\n')}${note}`;
      },
    },
    {
      name: 'read_file',
      description: '读取项目内文件的文本内容（带行号）。可用 offset（起始行，1 起）和 limit（行数，默认 400）分页读大文件。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对项目根的文件路径（或项目内绝对路径）' },
          offset: { type: 'number', description: '起始行号（从 1 开始，默认 1）' },
          limit: { type: 'number', description: '读取行数（默认 400，最多 1000）' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      run: async (raw: unknown) => {
        const input = raw as { path: string; offset?: number; limit?: number };
        const { abs, rel } = resolveInsideCwd(cwd, input.path);
        if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`文件不存在：${input.path}`);
        if (statSync(abs).size > MAX_READ_BYTES * 2) throw new Error(`文件过大（>1MB）：${rel}，请用 search_text 定位后分段读取`);
        const buf = readFileSync(abs);
        if (isProbablyBinary(buf)) throw new Error(`二进制文件不能按文本读取：${rel}`);
        const lines = buf.toString('utf8').split('\n');
        const offset = Math.max(1, Math.floor(input.offset ?? 1));
        const limit = Math.min(1000, Math.max(1, Math.floor(input.limit ?? 400)));
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        const body = slice.map((l, i) => `${offset + i}\t${l}`).join('\n');
        return `# ${rel}（共 ${lines.length} 行，显示 ${offset}-${Math.min(lines.length, offset - 1 + slice.length)}）\n${body.slice(0, 40_000)}`;
      },
    },
    {
      name: 'search_text',
      description:
        '在项目内搜索文件内容（支持忽略大小写 ignore_case、正则 regex、文件名过滤 include 如 *.ts 或 *.ts,*.tsx），返回绝对路径:行号: 内容。' +
        '引擎优先 ripgrep（若本机有）/ git grep（尊重 .gitignore，不会被 package-lock 等无关文件轻易挤爆名额），结果触上限会明确提示未列全。定位函数/报错首选。',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '要查找的文本或正则（正则需 regex=true）' },
          path: { type: 'string', description: '搜索起始子目录或文件（项目内相对路径），默认 .' },
          ignore_case: { type: 'boolean', description: '忽略大小写（默认 false）' },
          regex: { type: 'boolean', description: '按正则匹配（默认 false，字面匹配）' },
          include: { type: 'string', description: '只搜匹配该 glob 的文件，如 *.ts 或 *.ts,*.tsx' },
          exclude: { type: 'string', description: '排除匹配该 glob 的文件（逗号分隔）' },
          max_results: { type: 'number', description: '最多返回条数，默认 80（1–300）' },
          include_hidden: { type: 'boolean', description: '是否包含点开头的隐藏目录/文件（默认 true，仍排除 .git 与 .env/密钥）' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
      run: async (raw: unknown) => {
        const input = raw as {
          pattern: string;
          path?: string;
          ignore_case?: boolean;
          regex?: boolean;
          include?: string;
          exclude?: string;
          max_results?: number;
          include_hidden?: boolean;
        };
        const { abs, rel } = resolveInsideCwd(cwd, input.path || '.');
        if (!existsSync(abs)) throw new Error(`搜索路径不存在：${rel}`);
        const out = await searchTextSafe({
          pattern: input.pattern,
          path: abs,
          ...(input.include ? { include: input.include } : {}),
          ...(input.exclude ? { exclude: input.exclude } : {}),
          ignore_case: input.ignore_case === true,
          regex: input.regex === true,
          ...(input.max_results !== undefined ? { max_results: input.max_results } : {}),
          include_hidden: input.include_hidden !== false,
        });
        return `${out}\n（提示：搜索范围已限制在项目目录内，相对目录 ${rel}；read_file 可按返回行号传 offset 精确读上下文）`;
      },
    },
    {
      name: 'bash',
      description:
        mode === 'plan'
          ? '在项目目录下执行只读 bash 命令（内核沙箱强制禁止写/改/删任何文件、禁止联网），可用 find、grep、rg（如有）、git log/show/diff、ls、head、awk 等组合精准定位代码与仓库历史。超时 1–60 秒。'
          : '在项目目录下执行 bash 命令（可用于 find/grep/rg 定位，也可跑测试/构建脚本），超时上限 120 秒。',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的 bash 命令（支持管道）' },
          cwd: { type: 'string', description: '项目内相对工作子目录，默认项目根 .' },
          timeout_seconds: { type: 'number', description: mode === 'plan' ? '超时秒数（1–60，默认 30）' : '超时秒数（1–120，默认 60）' },
        },
        required: ['command'],
        additionalProperties: false,
      },
      run: async (raw: unknown, ctx?: { signal?: AbortSignal }) => {
        const input = (raw ?? {}) as { command: string; cwd?: string; timeout_seconds?: number };
        const { abs } = resolveInsideCwd(cwd, input.cwd || '.');
        if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`工作子目录不存在：${input.cwd ?? '.'}`);
        return runBashSafe(
          { command: input.command, cwd: abs, ...(input.timeout_seconds !== undefined ? { timeout_seconds: input.timeout_seconds } : {}) },
          { readOnly: mode === 'plan', ...(ctx?.signal ? { signal: ctx.signal } : {}) },
        );
      },
    },
  ];

  if (mode === 'edit') {
    tools.push(
      {
        name: 'write_file',
        description: '写入（新建或整体覆盖）项目内文件。父目录不存在会自动创建。局部修改优先用 edit_file。',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对项目根的文件路径' },
            content: { type: 'string', description: '完整文件内容' },
          },
          required: ['path', 'content'],
          additionalProperties: false,
        },
        run: async (raw: unknown) => {
          const input = raw as { path: string; content: string };
          const { abs, rel } = resolveInsideCwd(cwd, input.path, true);
          const content = typeof input.content === 'string' ? input.content : '';
          if (Buffer.byteLength(content, 'utf8') > MAX_READ_BYTES) throw new Error('单次写入内容超过 512KB 上限，请分步或局部修改');
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, content, 'utf8');
          return `已写入 ${rel}（${Buffer.byteLength(content, 'utf8')} 字节）`;
        },
      },
      {
        name: 'edit_file',
        description: '对项目内文件做精确字符串替换：old_string 必须在文件里恰好出现一次，否则报错（需补充上下文使其唯一）。',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对项目根的文件路径' },
            old_string: { type: 'string', description: '要被替换的原文（须唯一）' },
            new_string: { type: 'string', description: '替换后的新文本' },
          },
          required: ['path', 'old_string', 'new_string'],
          additionalProperties: false,
        },
        run: async (raw: unknown) => {
          const input = raw as { path: string; old_string: string; new_string: string };
          const { abs, rel } = resolveInsideCwd(cwd, input.path, true);
          if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`文件不存在：${rel}（新建文件请用 write_file）`);
          if (!input.old_string) throw new Error('old_string 不能为空（新建/全量重写请用 write_file）');
          const text = readFileSync(abs, 'utf8');
          const first = text.indexOf(input.old_string);
          if (first < 0) throw new Error(`${rel} 中没找到 old_string 原文，请先 read_file 核对最新内容`);
          if (text.indexOf(input.old_string, first + input.old_string.length) >= 0) {
            throw new Error(`${rel} 中 old_string 出现了多次，请扩大上下文使其唯一后再替换`);
          }
          const next = text.slice(0, first) + input.new_string + text.slice(first + input.old_string.length);
          writeFileSync(abs, next, 'utf8');
          return `已修改 ${rel}（替换 ${input.old_string.length} → ${input.new_string.length} 字符）`;
        },
      },
      {
        name: 'run_command',
        description: '在项目根目录（cwd）下执行 shell 命令（如 npm test、pytest、git diff）。返回退出码与输出。单条命令超时上限 120 秒。',
        inputSchema: {
          type: 'object',
          properties: {
            command: { type: 'string', description: '要执行的 shell 命令' },
            timeout_seconds: { type: 'number', description: '超时秒数（1–120，默认 60）' },
          },
          required: ['command'],
          additionalProperties: false,
        },
        run: async (raw: unknown, ctx?: { signal?: AbortSignal }) => {
          const input = raw as { command: string; timeout_seconds?: number };
          if (!input.command || !input.command.trim()) throw new Error('command 不能为空');
          const r = await runShell(cwd, input.command, input.timeout_seconds ?? 60, ctx?.signal);
          const status = r.timedOut ? '超时已中止' : `退出码 ${r.code}`;
          return `$ ${input.command}\n[${status}]\n${r.output.trim() || '（无输出）'}`;
        },
      },
    );
  }
  if (!runToken) return tools;
  return tools.map((t) => ({
    ...t,
    run: async (raw: unknown, ctx?: Parameters<NonNullable<typeof t.run>>[1]) => {
      const { title, detail } = stepLabelFor(t.name, raw);
      const id = startLiveStep(runToken, t.name, title, detail);
      try {
        const out = await t.run(raw, ctx);
        finishLiveStep(runToken, id, true);
        return out;
      } catch (e) {
        finishLiveStep(runToken, id, false, e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
  }));
}

export interface ApiCodingRunResult {
  text: string;
  turns: number;
  durationMs: number;
  tokensUsed: number | null;
  model: string;
}

function extractTokens(trace: unknown): number | null {
  try {
    const spans = (trace as { spans?: Array<{ attributes?: Record<string, unknown> }> })?.spans ?? [];
    let total = 0;
    let found = false;
    for (const s of spans) {
      const a = s.attributes ?? {};
      for (const [ik, ok] of [['input_tokens', 'output_tokens'], ['usage.input_tokens', 'usage.output_tokens']]) {
        const i = Number(a[ik]);
        const o = Number(a[ok]);
        if (Number.isFinite(i) || Number.isFinite(o)) {
          total += (Number.isFinite(i) ? i : 0) + (Number.isFinite(o) ? o : 0);
          found = true;
        }
      }
    }
    return found && total > 0 ? total : null;
  } catch {
    return null;
  }
}

/** 用内置 API 编程 Agent 在 cwd 中执行一项任务（外层已完成审批闸） */
export async function runApiCodingAgent(
  spec: ApiCoderSpec,
  input: {
    cwd: string;
    task: string;
    mode: CodingMode;
    timeoutMs: number;
    signal?: AbortSignal;
    effort?: EffortLevel;
    history?: CodingSessionTurn[];
    runToken?: string;
  },
  opts: { client?: ModelClient; recorder?: TraceRecorder; toolCtx?: ToolRunContext } = {},
): Promise<ApiCodingRunResult> {
  if (!spec.apiKey && !opts.client && !opts.toolCtx?.client) {
    throw new Error(spec.note || `${spec.label} 未配置 API Key，无法启动`);
  }
  const task = input.task.trim();
  if (!task) throw new Error('task 不能为空：写清要它在项目里做什么、做到什么算完');

  // 优先显式 opts.client；其次编程引擎自身凭据（生产路径 spec.apiKey 通常存在）；无专属凭据时才回退外层注入 client
  const client = opts.client ?? (spec.apiKey ? createApiClient(spec) : (opts.toolCtx?.client ?? createApiClient(spec)));
  const coderPolicy = apiCoderRunPolicy();
  const innerMaxTotalTokens = Math.min(coderPolicy.maxTotalTokens, routerRunBudgets().maxTotalTokens);
  const effectiveRecorder = opts.recorder ?? (opts.toolCtx?.recorder as TraceRecorder | undefined);
  const beforeUsage = effectiveRecorder?.usage();
  const timeoutMs = input.timeoutMs;
  const budget = effortBudgetOf(input.effort);
  const controller = new AbortController();
  let timedOut = false;
  let externallyCancelled = false;
  const onExternalAbort = (): void => {
    externallyCancelled = true;
    controller.abort();
  };
  if (input.signal) {
    if (input.signal.aborted) onExternalAbort();
    else input.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const toolCtxSignal = opts.toolCtx?.signal;
  const onToolCtxAbort = (): void => controller.abort();
  if (toolCtxSignal) {
    if (toolCtxSignal.aborted) onToolCtxAbort();
    else toolCtxSignal.addEventListener('abort', onToolCtxAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref();

  const startedAt = Date.now();
  const modeLabel = input.mode === 'plan' ? '只读分析（严禁修改任何文件）' : '直接修改（可改文件并跑验证命令）';
  const system = [
    `你是一名严谨的高级软件工程师，通过 SuperBot 工作台接手 coding 任务（引擎：${spec.label} · ${spec.model}）。`,
    `工作方式：${modeLabel}（推理预算档位：${budget.label}）。`,
    `文件读写工具（read_file/write_file/edit_file/list_files/search_text）的路径都被限制在项目根目录 ${input.cwd} 内；bash 的默认工作目录也在该项目内，请只在项目目录内操作。`,
    '纪律：',
    '1. 先 search_text（支持 ignore_case/regex/include 过滤）/ bash（find/grep/git log 组合）/ list_files / read_file 看清相关代码与项目脚本（package.json 等），再动手；不要凭猜测改代码。若工具提示「结果未列全」，先缩小范围再查，不要当成全项目不存在。',
    '2. edit 模式下，改完代码后主动用 bash 或 run_command 运行最相关的测试/构建/语法检查验证结果；没跑成或失败了必须如实说明，绝不谎称测试通过。',
    '3. plan 模式下你只有只读工具（read_file / list_files / search_text / 只读沙箱 bash），bash 写文件会被系统沙箱直接拒绝，请专注给出具体文件/行号与可执行方案。',
    '4. 不要操作项目目录之外的文件，不要 git push、不要删库、不要做不可逆的外部写入。',
    '5. 完成后用中文分 3–6 行简洁汇报：改了哪些文件、跑过什么验证（附真实结果）、还有什么没做或有风险。',
  ].join('\n');

  try {
    const historyMessages = (input.history ?? []).flatMap((t) => [
      { role: 'user' as const, content: t.user },
      { role: 'assistant' as const, content: t.assistant },
    ]);
    const innerPriceOverrides: Record<string, ModelPricing> = spec.model.startsWith('kimi')
      ? {
          [spec.model]: {
            in: Number(process.env.SUPERDESK_KIMI_PRICE_IN ?? 0.6),
            out: Number(process.env.SUPERDESK_KIMI_PRICE_OUT ?? 3),
            cacheRead: 0.06,
          },
        }
      : spec.model.startsWith('deepseek')
        ? { [spec.model]: { in: 0.28, out: 0.42 } }
        : {};
    const unpricedSeen = new Set<string>();
    const onUnpricedModel = (info: { model: string }) => {
      if (unpricedSeen.has(info.model)) return;
      unpricedSeen.add(info.model);
      // 不再静默吞掉：未定价模型的 maxCostUsd 护栏不会触发，必须出声（maxTotalTokens 仍兜底）
      console.warn(`[code-agent] 模型 ${info.model} 未在价格表内，成本护栏 maxCostUsd 对该模型不生效（已用 token 硬顶兜底）`);
    };
    const messages: MessageParam[] = [...historyMessages, { role: 'user', content: task }];
    const tools = buildCodingTools(input.cwd, input.mode, input.runToken);
    const maxIterations = Number(process.env.SUPERDESK_CODE_AGENT_MAX_ITERS) || budget.maxIterations;

    let stopReason: AgentStopReason = 'end_turn';
    let iterations = 0;
    let finalText = '';
    let errorText: string | undefined;
    let fallbackTrace: Parameters<typeof extractTokens>[0] | undefined;

    if (opts.toolCtx) {
      // 生产路径（code_agent 工具调用内）：走 runCapabilityLoop 原语，七个 ToolRunContext 护栏键由框架单源转发，杜绝漏传
      const loopRes = await runCapabilityLoop(
        {
          ...opts.toolCtx,
          client,
          signal: controller.signal,
          priceOverrides: { ...(opts.toolCtx.priceOverrides ?? {}), ...innerPriceOverrides },
          maxTotalTokens: opts.toolCtx.maxTotalTokens ?? innerMaxTotalTokens,
          onUnpricedModel,
        },
        {
          name: 'code-agent-inner',
          input: messages,
          system,
          tools,
          model: spec.model,
          maxTokens: budget.maxTokens,
          maxIterations,
          contextPolicy: coderPolicy.contextPolicy,
        },
      );
      stopReason = loopRes.stopReason;
      iterations = loopRes.iterations;
      finalText = (loopRes.text ?? '').trim();
      errorText = loopRes.error?.message ?? loopRes.error?.type;
    } else {
      // 独立直连 / 单测注入路径（没有引擎 ToolRunContext 时）：沿用 runAgent，同样受预算、截断与超时护栏约束
      const result = await runAgent({
        model: spec.model,
        client,
        system,
        messages,
        tools,
        maxTokens: budget.maxTokens,
        maxIterations,
        ...coderPolicy,
        maxTotalTokens: innerMaxTotalTokens,
        ...(effectiveRecorder ? { recorder: effectiveRecorder, runName: 'code-agent-inner' } : {}),
        signal: controller.signal,
        retry: { maxAttempts: 2 },
        onUnpricedModel,
        ...(Object.keys(innerPriceOverrides).length ? { priceOverrides: innerPriceOverrides } : {}),
      });
      stopReason = result.stopReason;
      iterations = result.iterations;
      finalText = (result.finalText ?? '').trim();
      errorText = result.error?.message ?? result.error?.type;
      fallbackTrace = result.trace;
    }

    if (externallyCancelled || (controller.signal.aborted && !timedOut)) {
      throw new Error('任务已被用户取消，编程 Agent 已中止执行');
    }
    if (timedOut || stopReason === 'aborted') {
      throw new Error(`${spec.label} 超过 ${Math.round(timeoutMs / 1000)}s 还没做完，已中止。可以拆小任务再派一次。`);
    }
    if (!isSuccessStopReason(stopReason) || stopReason === 'error' || errorText) {
      // budget_exceeded 等非正常收尾单独如实说明；自然收尾但带 error 也按异常抛出
      const msg = errorText || (stopReason === 'budget_exceeded' ? '累计 token/费用达到预算上限被安全停止' : `非预期结束原因 ${stopReason}`);
      throw new Error(`${spec.label}（${spec.model}）调用失败：${msg}${finalText ? `\n已产出部分说明：${finalText.slice(0, 500)}` : ''}`);
    }
    if (!finalText) throw new Error(`${spec.label} 没有返回总结文字（stopReason=${stopReason}，共 ${iterations} 轮）`);

    const durationMs = Date.now() - startedAt;
    const afterUsage = effectiveRecorder?.usage();
    const tokens = effectiveRecorder && beforeUsage && afterUsage
      ? Math.max(0, (afterUsage.inputTokens - beforeUsage.inputTokens) + (afterUsage.outputTokens - beforeUsage.outputTokens))
      : fallbackTrace ? extractTokens(fallbackTrace) : null;
    const tokenLabel = tokens !== null ? ` · ${tokens.toLocaleString()} tokens` : '';
    return {
      text: `${spec.label}（${spec.model} · 内置编程 Agent）完成了（${iterations} 轮 · ${(durationMs / 1000).toFixed(1)}s${tokenLabel}）：\n${finalText.slice(0, 8000)}`,
      turns: iterations,
      durationMs,
      tokensUsed: tokens,
      model: spec.model,
    };
  } catch (e) {
    if (externallyCancelled || (controller.signal.aborted && !timedOut)) {
      throw new Error('任务已被用户取消，编程 Agent 已中止执行');
    }
    throw e;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onExternalAbort);
    toolCtxSignal?.removeEventListener('abort', onToolCtxAbort);
  }
}
