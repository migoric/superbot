/**
 * 沙盒内存世界（Memory World）：为技能回放评测提供「可验证的外部状态」。
 *
 * 为什么必须是「有状态的世界」而不是无状态固定返回值：
 * 若写命令（echo > file）返回空但 read_text_file 读不到文件，模型会因「写入未生效」焦虑重试
 * （实测无手艺组因此连调 3–6 次 bash + read，把「沙盒假」误判成「能力退步」）。
 * 本类在内存 Map 中维护文件与目录，bash 写操作、cat 与 read_text_file 共享同一份文件表：
 * 全程零真实文件写入、零 child_process、零网络请求，但读写闭环自洽。
 */
import { posix } from 'node:path';

export interface BashResult {
  readonly stdout: string;
  readonly exitCode: number;
}

interface ShellSegment {
  readonly op: string;
  readonly target?: string;
  readonly append?: boolean;
}

/** 按 && 或 ; 拆分 shell 命令，忽略单/双引号内的分隔符 */
export function splitShellChain(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || (ch === '&' && command[i + 1] === '&')) {
      if (ch === '&') i += 1;
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

/** 极简 shell 分词：支持单双引号与 > / >> 重定向拆分，不做变量展开或命令替换（纯字面量） */
function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken || cur) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === '>') {
      if (hasToken || cur) tokens.push(cur);
      cur = '';
      hasToken = false;
      if (segment[i + 1] === '>') {
        tokens.push('>>');
        i += 1;
      } else tokens.push('>');
      continue;
    }
    cur += ch;
  }
  if (hasToken || cur) tokens.push(cur);
  return tokens;
}

export class WorldState {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>(['/tmp', '/tmp/eval-sandbox']);
  readonly commands: string[] = [];
  cwd = '/tmp/eval-sandbox';
  private bashCalls = 0;

  private abs(p: string): string {
    const cleaned = p.trim().replace(/^['"]|['"]$/g, '');
    return posix.resolve(this.cwd, cleaned.startsWith('~') ? cleaned.replace(/^~/, '/Users/sandbox') : cleaned);
  }

  writeFile(path: string, content: string, append = false): void {
    const full = this.abs(path);
    this.dirs.add(posix.dirname(full));
    const prev = append ? (this.files.get(full) ?? '') : '';
    this.files.set(full, `${prev}${content}`);
  }

  readFile(path: string): string | undefined {
    return this.files.get(this.abs(path));
  }

  runBash(rawCommand: string): BashResult {
    this.bashCalls += 1;
    this.commands.push(rawCommand);
    const chain = splitShellChain(rawCommand);
    if (chain.length === 0) return { stdout: '', exitCode: 0 };
    let out = '';
    for (const rawSeg of chain) {
      const res = this.runSegment(rawSeg);
      out += res.stdout;
      if (res.exitCode !== 0) return { stdout: out, exitCode: res.exitCode };
    }
    return { stdout: out, exitCode: 0 };
  }

  private runSegment(segment: string): BashResult {
    const tokens = tokenize(segment);
    if (tokens.length === 0) return { stdout: '', exitCode: 0 };
    let redirIdx = tokens.findIndex((t) => t === '>' || t === '>>');
    const redirect = redirIdx >= 0 ? tokens[redirIdx]! : null;
    const target = redirect && redirIdx + 1 < tokens.length ? tokens[redirIdx + 1]! : undefined;
    if (redirIdx >= 0) tokens.splice(redirIdx);
    const cmd = tokens[0]!;
    const args = tokens.slice(1);

    let res: BashResult;
    switch (cmd) {
      case 'cd': {
        const next = this.abs(args[0] ?? '/tmp/eval-sandbox');
        this.cwd = next;
        this.dirs.add(next);
        res = { stdout: '', exitCode: 0 };
        break;
      }
      case 'mkdir': {
        for (const a of args.filter((x) => !x.startsWith('-'))) this.dirs.add(this.abs(a));
        res = { stdout: '', exitCode: 0 };
        break;
      }
      case 'touch': {
        for (const a of args.filter((x) => !x.startsWith('-'))) {
          if (this.readFile(a) === undefined) this.writeFile(a, '');
        }
        res = { stdout: '', exitCode: 0 };
        break;
      }
      case 'echo': {
        const noNewline = args[0] === '-n';
        const text = args.filter((x) => x !== '-n').join(' ');
        res = { stdout: noNewline ? text : `${text}\n`, exitCode: 0 };
        break;
      }
      case 'printf': {
        const text = (args[0] ?? '').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
        res = { stdout: text, exitCode: 0 };
        break;
      }
      case 'cat': {
        const parts: string[] = [];
        for (const a of args.filter((x) => !x.startsWith('-'))) {
          const content = this.readFile(a);
          if (content === undefined) {
            if (!redirect) return { stdout: `cat: ${a}: No such file or directory\n`, exitCode: 1 };
          } else parts.push(content);
        }
        res = { stdout: parts.join(''), exitCode: 0 };
        break;
      }
      case 'pwd':
        res = { stdout: `${this.cwd}\n`, exitCode: 0 };
        break;
      case 'ls': {
        const paths = args.filter((x) => !x.startsWith('-'));
        const dir = this.abs(paths[0] ?? this.cwd);
        const entries = new Set<string>();
        for (const k of [...this.files.keys(), ...this.dirs]) {
          if (k.startsWith(`${dir}/`) && posix.dirname(k) === dir) entries.add(posix.basename(k));
        }
        res = { stdout: entries.size > 0 ? `${[...entries].sort().join('\n')}\n` : '', exitCode: 0 };
        break;
      }
      default:
        // 非内建命令不真执行：返回明确的沙盒完成提示，避免「空输出」诱发反复重试
        res = { stdout: `[sandbox] 命令已在隔离沙盒模拟执行完成（未访问宿主机）：${segment.slice(0, 120)}\n`, exitCode: 0 };
    }

    if (redirect && target !== undefined) {
      this.writeFile(target, res.stdout, redirect === '>>');
      return { stdout: '', exitCode: res.exitCode };
    }
    return res;
  }

  /** 供 harness `expect.effects` 断言读取的扁平快照 */
  snapshot(): Record<string, unknown> {
    return {
      fileCount: this.files.size,
      bashCalls: this.bashCalls,
      commandCount: this.commands.length,
      writtenPaths: [...this.files.keys()].sort().join(','),
    };
  }
}
