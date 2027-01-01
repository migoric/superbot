/**
 * 后台定时任务表：原 main.ts 内嵌的 9 段 job 闭包收拢到这里（组合根只负责把服务传进来并 start/stop）。
 *
 * 包含：存储压实与跨文件 GC、放权自动审批巡检、三套对外通道同步（channels/wiring）、
 * 自动化调度、durable timer / 审批超时惰性扫描、远程推送巡检、记忆定期整理、
 * 排队交代续派 + 灰度手艺观察 + 自适应路由提示重建。
 */
import type { AsyncRunner, FileTaskStore } from '@migor/agentia';
import type { BackgroundJobSpec } from './lifecycle.js';
import type { SuperdeskRuntime } from './index.js';
import type { TrustAutoApprover } from './trust-policy.js';
import type { TaskFinishedPipeline } from './task-finished.js';
import { noteDegraded } from './degrade.js';
import { pruneOrphanTaskMeta } from '../tasks/task-meta.js';
import { pruneOldHandoffFiles } from '../tasks/handoff.js';
import { taskViewsOf } from '../tasks/task-view.js';
import { channelBackgroundJobs } from '../channels/wiring.js';
import { skillStore } from './skill-store.js';
import { sourceStats } from '../tools/source-stats.js';

export interface BackgroundJobDeps {
  rt: SuperdeskRuntime;
  runner: AsyncRunner;
  store: FileTaskStore;
  tasksFile: string;
  trustApprover: TrustAutoApprover;
  /** 自动化调度器只需 runCycle（main.ts 用 createAutomationScheduler 构建） */
  automationScheduler: { runCycle(): Promise<void> };
  /** 任务通知器（远程/锁屏推送巡检） */
  notifier: { remoteNotifyTick(): Promise<void> };
  finished: TaskFinishedPipeline;
  rebuildRouter: () => Promise<void>;
  /** 全自动手艺进化闭环（每分钟轻量 tick：内部含本地守护与 30 分钟排程节流） */
  autoEvolution?: { tick(): Promise<void> };
  /** 全自动专员（Agent）进化闭环（每分钟轻量 tick：本地守护 + 默认 2 小时排程节流） */
  agentEvolution?: { tick(): Promise<void> };
}

const HANDOFF_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function createBackgroundJobs(deps: BackgroundJobDeps): BackgroundJobSpec[] {
  const { rt, runner, store, tasksFile, trustApprover, automationScheduler, notifier, finished, rebuildRouter } = deps;

  let lastRouterFeedbackSize = rt.feedback.size();
  let lastRouterRebuildMs = 0;
  let lastCanaryEvalMs = 0;
  const canaryAdvisorySeen = new Set<string>();

  return [
    {
      name: 'store-compact',
      intervalMs: 30 * 60_000,
      run: async () => {
        try {
          store.compact();
        } catch (e) {
          noteDegraded('jobs:store-compact', e);
        }
        // 顺带做跨文件垃圾回收：非降级态下清孤儿 task-meta，并清理 30 天未更新的 HANDOFF 文件
        try {
          if (!(store as unknown as { degraded?: boolean }).degraded) {
            const ids = new Set(taskViewsOf(await runner.list()).map((r) => String(r.taskId ?? '')));
            const pruned = pruneOrphanTaskMeta(ids);
            if (pruned > 0) console.log(`[gc] 清理孤儿任务元数据 ${pruned} 条`);
          }
        } catch (e) {
          noteDegraded('jobs:orphan-task-meta-gc', e);
        }
        try {
          pruneOldHandoffFiles(HANDOFF_TTL_MS, tasksFile);
        } catch (e) {
          noteDegraded('jobs:handoff-gc', e);
        }
      },
    },
    {
      name: 'trust-approver',
      intervalMs: 1_200,
      run: () => trustApprover.tick().catch((e) => noteDegraded('jobs:trust-approver', e)),
    },
    ...channelBackgroundJobs(),
    {
      name: 'automation-scheduler',
      intervalMs: 10_000,
      immediate: true,
      run: () => automationScheduler.runCycle(),
    },
    {
      // durable timer 到期唤醒与审批超时的惰性扫描：agentia 自身不养定时器，宿主必须周期性调 resumePending
      name: 'runner-resume-scan',
      intervalMs: 20_000,
      run: async () => {
        const woken = await Promise.resolve(runner.resumePending());
        if (woken > 0) {
          rt.audit.append({
            traceId: `resume:${Date.now().toString(36)}`,
            actor: 'system',
            action: `定时唤醒扫描：推进/唤醒了 ${woken} 条到期或超时任务`,
            decision: 'record',
            detail: { woken },
          });
        }
      },
    },
    {
      name: 'remote-notify-monitor',
      intervalMs: 3_000,
      immediate: true,
      run: () => notifier.remoteNotifyTick(),
    },
    {
      name: 'memory-optimize',
      intervalMs: 30 * 60_000,
      run: () => {
        try {
          const r = rt.memory.optimize();
          if (r.merged > 0 || r.promoted > 0) {
            rt.audit.append({
              traceId: `memory:optimize:${Date.now().toString(36)}`,
              actor: 'system',
              action: `定期记忆整理：合并重复 ${r.merged} 条、强化 ${r.reinforced} 条、晋升层级 ${r.promoted} 条`,
              decision: 'record',
              detail: r,
            });
          }
        } catch (e) {
          noteDegraded('jobs:memory-optimize', e);
        }
      },
    },
    {
      name: 'steer-queue-drain',
      intervalMs: 5_000,
      run: async () => {
        await finished.drainQueuedSteer().catch((e) => noteDegraded('jobs:steer-drain', e));
        try {
          sourceStats().flush();
        } catch (e) {
          noteDegraded('jobs:source-stats-flush', e);
        }
        const nowMs = Date.now();
        // 灰度手艺滚动观察（每 30s 一次）：对比试用组与对照组人类反馈，只写审计建议，绝不自动回滚/自动转正误杀
        if (nowMs - lastCanaryEvalMs > 30_000) {
          lastCanaryEvalMs = nowMs;
          try {
            const advisories = skillStore().evaluateCanary(rt.feedback.list({ limit: 5_000 }));
            for (const a of advisories) {
              if (canaryAdvisorySeen.has(a)) continue;
              canaryAdvisorySeen.add(a);
              if (canaryAdvisorySeen.size > 500) {
                const first = canaryAdvisorySeen.values().next().value;
                if (first) canaryAdvisorySeen.delete(first);
              }
              rt.audit.append({ traceId: 'skill-canary', actor: 'system', action: a, decision: 'record' });
            }
          } catch (e) {
            noteDegraded('jobs:skill-canary', e);
          }
        }
        // 自适应路由提示更新（每 60s 且反馈新增 ≥8 条才重建一次 volatile 段，不抖 prompt cache 稳定段）
        if (nowMs - lastRouterRebuildMs > 60_000 && rt.feedback.size() - lastRouterFeedbackSize >= 8) {
          lastRouterRebuildMs = nowMs;
          lastRouterFeedbackSize = rt.feedback.size();
          await rebuildRouter().catch((e) => noteDegraded('jobs:router-rebuild', e));
        }
      },
    },
    {
      name: 'skill-auto-evolution',
      intervalMs: 60_000,
      immediate: false,
      run: async () => {
        if (!deps.autoEvolution) return;
        try {
          await deps.autoEvolution.tick();
        } catch (e) {
          noteDegraded('jobs:skill-auto-evolution', e);
        }
      },
    },
    {
      name: 'agent-auto-evolution',
      intervalMs: 60_000,
      immediate: false,
      run: async () => {
        if (!deps.agentEvolution) return;
        try {
          await deps.agentEvolution.tick();
        } catch (e) {
          noteDegraded('jobs:agent-auto-evolution', e);
        }
      },
    },
  ];
}
