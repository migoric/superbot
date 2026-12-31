/**
 * 后台定时任务与进程优雅停机生命周期管理。
 *
 * 收敛前：storeCompact / trustTick / automation / remoteNotify 四个定时器散落在 main.ts 各处，
 * 各自维护局部 busy 布尔变量，无统一停止入口，进程收 SIGTERM 直接退出。
 * 现在由 BackgroundJobs 统一管理：每个 job 独立防重入、unref 不拖退出、stop() 一次性清理；
 * 停机时先停调度 → 关 HTTP 拒新连接 → runner.drain() 限时排空 → 退出（遵循 agentia AsyncRunner 官方契约）。
 */
import type { Server as HttpServer } from 'node:http';

export interface BackgroundJobSpec {
  name: string;
  intervalMs: number;
  run: () => Promise<void> | void;
  /** 启动时立即执行一轮（默认 false） */
  immediate?: boolean;
  /** 默认 true；设 false 表示 interval 到点触发型任务不主动提前跑（与 immediate 区别在初始化基线语义） */
  catchUpOnStart?: boolean;
}

export class BackgroundJobs {
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly busy = new Set<string>();
  private stopped = false;

  constructor(private readonly specs: BackgroundJobSpec[]) {}

  private async tickOf(spec: BackgroundJobSpec): Promise<void> {
    if (this.stopped || this.busy.has(spec.name)) return;
    this.busy.add(spec.name);
    try {
      await spec.run();
    } catch (e) {
      console.error(`[jobs] 后台任务 ${spec.name} 执行异常：`, e);
    } finally {
      this.busy.delete(spec.name);
    }
  }

  /** 立即按防重入规则手动触发指定 job（供维护入口与测试确定性调用） */
  async runNow(name: string): Promise<boolean> {
    const spec = this.specs.find((x) => x.name === name);
    if (!spec || this.stopped || this.busy.has(name)) return false;
    await this.tickOf(spec);
    return true;
  }

  start(): void {
    for (const spec of this.specs) {
      const tick = () => this.tickOf(spec);
      if (spec.immediate) void tick();
      const timer = setInterval(tick, spec.intervalMs);
      timer.unref?.();
      this.timers.push(timer);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers.splice(0)) clearInterval(t);
  }
}

export function installGracefulShutdown(opts: {
  server: HttpServer;
  jobs: BackgroundJobs;
  drainRunner: () => Promise<boolean>;
  flushEvents: () => void;
  /** 停机退出前关闭外部连接（如 MCP 子进程连接器、反向桥） */
  closeResources?: () => Promise<void>;
  /** 关闭 HTTP 长连接（SSE 等），避免 server.close() 一直等长连接排空 */
  closeStreams?: () => void;
  timeoutMs?: number;
  exit?: (code: number) => void;
}): { shutdown: (signal: string) => Promise<void> } {
  const timeoutMs = opts.timeoutMs ?? 6_000;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[superbot] 收到 ${signal}，开始优雅停机…`);
    const forceTimer = setTimeout(() => {
      console.warn('[superbot] 优雅停机超时，强制退出');
      exit(0);
    }, timeoutMs + 2_000);
    forceTimer.unref?.();
    try {
      opts.jobs.stop();
      opts.flushEvents();
      // 关闭 HTTP 监听（已有连接与 drain 并行收尾）
      try {
        opts.closeStreams?.();
      } catch {
        /* 关流异常不阻塞停机 */
      }
      await new Promise<void>((resolve) => {
        try {
          opts.server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      await opts.drainRunner().catch(() => false);
      await opts.closeResources?.().catch(() => undefined);
    } finally {
      clearTimeout(forceTimer);
      exit(0);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  return { shutdown };
}
