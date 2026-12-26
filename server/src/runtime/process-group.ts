/**
 * POSIX 进程组终止工具：
 * - 子进程以 detached:true 成为独立进程组组长（pgid = child.pid），命令里起的孙进程默认也在同一组；
 * - 终止时对整个进程组发 SIGTERM（失败回退直子 PID），graceMs 后对整组补 SIGKILL；
 * - 硬兜底：若孙进程通过 setsid 脱离进程组仍持有 stdout/stderr 管道导致 close 迟迟不触发，
 *   调用方传入的 onHardSettle 会在硬截止时被强制调用（销毁管道并收尾 Promise），绝不假死。
 */
import type { ChildProcess } from 'node:child_process';

export function detachedGroupFlag(): { detached: boolean } {
  return { detached: process.platform !== 'win32' };
}

export function signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  try {
    if (child.pid && process.platform !== 'win32') process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      /* 已退出 */
    }
  }
}

export interface GroupKillHandle {
  cancel(): void;
}

export function killProcessGroupTree(
  child: ChildProcess,
  opts: { graceMs?: number; onHardSettle?: () => void } = {},
): GroupKillHandle {
  const graceMs = opts.graceMs ?? 1500;
  signalGroup(child, 'SIGTERM');
  const killTimer = setTimeout(() => {
    signalGroup(child, 'SIGKILL');
    // 再留一段管道回收窗口，仍不关则由调用方硬收尾
    if (opts.onHardSettle) {
      hardTimer = setTimeout(() => opts.onHardSettle?.(), Math.max(800, Math.floor(graceMs * 1.5)));
      hardTimer.unref?.();
    }
  }, graceMs);
  killTimer.unref?.();
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  return {
    cancel(): void {
      clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
    },
  };
}
