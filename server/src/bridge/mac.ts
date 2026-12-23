/**
 * Mac 本机执行桥：把 workers/tools.ts 的 Bridge 接口落到原生 Accessibility 守护进程（ax-helper.swift）。
 *
 * - 仅在 macOS 且未显式关闭（SUPERDESK_AX_BRIDGE=0）时可用；权限缺失时守护进程如实返回 error
 * - 守护进程常驻：snapshot 缓存的元素 id -> AXUIElement 映射跨请求保留，rev 每次快照递增
 * - 二进制放在 bin/superbot-ax-helper（gitignore），缺失或源码更新时用本机 swiftc 自动编译
 * - 父进程退出时 stdin EOF 触发守护进程 readLine 返回 nil 自动退出，不留孤儿进程
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AxResult, AxSnapshot, Bridge } from '../workers/tools.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function localBridgeAvailable(): boolean {
  return process.platform === 'darwin' && process.env.SUPERDESK_AX_BRIDGE !== '0';
}

function helperBinaryPath(): string {
  return process.env.SUPERDESK_AX_HELPER?.trim() || joinBin();
}

function joinBin(): string {
  return resolve(ROOT, 'bin', 'superbot-ax-helper');
}

let buildChecked = false;

export function ensureHelperBinary(): string {
  const bin = helperBinaryPath();
  if (process.env.SUPERDESK_AX_HELPER?.trim() && existsSync(bin)) return bin;
  const src = resolve(ROOT, 'src', 'bridge', 'ax-helper.swift');
  if (!existsSync(src)) throw new Error(`找不到执行桥 Swift 源码：${src}`);
  const needsBuild =
    !existsSync(bin) ||
    !buildChecked ||
    statSync(src).mtimeMs > statSync(bin).mtimeMs;
  if (needsBuild) {
    mkdirSync(dirname(bin), { recursive: true });
    try {
      execFileSync('swiftc', ['-O', src, '-o', bin], { timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      const err = e as { stderr?: Buffer | string };
      const detail = err.stderr ? String(err.stderr).slice(-600) : (e as Error).message;
      throw new Error(`编译本机执行桥 helper 失败（需要 Xcode Command Line Tools 的 swiftc）：${detail}`);
    }
    buildChecked = true;
  }
  return bin;
}

interface Pending {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class MacBridge implements Bridge {
  private proc: ChildProcess | null = null;
  private buf = '';
  private seq = 1;
  private pending = new Map<number, Pending>();
  private started = false;

  private ensureProcess(): ChildProcess {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) return this.proc;
    const bin = ensureHelperBinary();
    const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.proc = child;
    this.buf = '';

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      this.buf += chunk;
      let idx = this.buf.indexOf('\n');
      while (idx >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (line) this.onLine(line);
        idx = this.buf.indexOf('\n');
      }
    });
    child.on('exit', () => {
      const err = new Error('Mac 本机执行桥守护进程已退出');
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      if (this.proc === child) this.proc = null;
    });
    child.stdin?.on('error', () => {
      // 守护进程崩溃时的写失败由 pending 超时/exit 统一 reject
    });

    if (!this.started) {
      this.started = true;
      process.once('exit', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      });
    }
    return child;
  }

  private onLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = Number(msg.seq);
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(msg);
  }

  private async request(payload: Record<string, unknown>, timeoutMs = 20_000): Promise<Record<string, unknown>> {
    const child = this.ensureProcess();
    const seq = this.seq++;
    return new Promise<Record<string, unknown>>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`本机执行桥响应超时（${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);
      this.pending.set(seq, { resolve: resolvePromise, reject, timer });
      child.stdin?.write(JSON.stringify({ ...payload, seq }) + '\n', (err) => {
        if (err) {
          this.pending.delete(seq);
          clearTimeout(timer);
          reject(new Error(`本机执行桥通信失败：${err.message}`));
        }
      });
    });
  }

  /** 主动关闭守护进程并释放管道（测试脚本或优雅停机时调用） */
  dispose(): void {
    const child = this.proc;
    this.proc = null;
    if (child) {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
  }

  async snapshot(app?: string): Promise<AxSnapshot> {
    const res = await this.request({ cmd: 'snapshot', ...(app?.trim() ? { app: app.trim() } : {}) }, 25_000);
    if (!res.ok) throw new Error(String(res.error ?? '读取 Mac 界面失败'));
    return {
      app: String(res.app ?? '未知'),
      rev: Number(res.rev ?? 0),
      ...(Array.isArray(res.texts) ? { texts: res.texts.map(String) } : {}),
      items: Array.isArray(res.items)
        ? (res.items as Array<Record<string, unknown>>).map((it) => ({
            id: String(it.id),
            role: String(it.role),
            ...(it.title !== undefined ? { title: String(it.title) } : {}),
            ...(it.value !== undefined ? { value: String(it.value) } : {}),
            ...(it.enabled !== undefined ? { enabled: Boolean(it.enabled) } : {}),
          }))
        : [],
      ...(res.truncated ? { truncated: true } : {}),
    };
  }

  async click(id: string): Promise<AxResult> {
    try {
      const res = await this.request({ cmd: 'click', elementId: id });
      return res.ok ? { ok: true, rev: Number(res.rev ?? 0) } : { ok: false, error: String(res.error ?? '点击失败') };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async setText(id: string, value: string): Promise<AxResult> {
    try {
      const res = await this.request({ cmd: 'setText', elementId: id, value });
      return res.ok ? { ok: true, rev: Number(res.rev ?? 0) } : { ok: false, error: String(res.error ?? '写入失败') };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
}
