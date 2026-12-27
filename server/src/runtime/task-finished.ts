/**
 * 任务终态管线：AsyncRunner taskSink.onFinished 的业务编排。
 *
 * 从 main.ts 组合根抽出的原因：终态回调里装着 7 段业务规则（HANDOFF 落盘 / 反馈账本 /
 * 自动经验沉淀 / 协作计量与事件唤醒 / 通知 / 排队交代续派），放在组合根里既膨胀又难测。
 * 每段旁路失败只登记降级（/healthz 可见），不阻断终态通知与队列续派。
 */
import type { AsyncRunner, TaskRecord } from '@migor/agentia';
import type { DispatchSubmitOptions } from '../tasks/dispatch-service.js';
import { writeTaskHandoff } from '../tasks/handoff.js';
import { mockTaskIdSet } from '../tasks/task-meta.js';
import { isMockRecord, taskSpaceOfRecord } from '../tasks/task-space.js';
import { drainSteerQueueWithRunner, type SteerQueueItem } from '../tasks/steer-queue.js';
import { syncCollabUsage } from '../collab/collab-store.js';
import { publishCollabEvent } from '../collab/collab-events.js';
import { taskOutcomeOf, taskViewOf } from '../tasks/task-view.js';
import { autoLearnFromTask, autoLearnFromVerificationFailure } from './memory-auto-learn.js';
import { noteDegraded } from './degrade.js';
import type { SuperdeskRuntime } from './index.js';

/** 通知器最小接口（任务通知 / 远程推送），便于测试注入 */
export interface TaskFinishedNotifier {
  pushTaskNotification(rec: Record<string, unknown>): Promise<void> | void;
}

export interface TaskFinishedPipelineDeps {
  rt: SuperdeskRuntime;
  mock: boolean;
  runner: AsyncRunner;
  notifier: TaskFinishedNotifier;
  submitTask: (task: string, opts: DispatchSubmitOptions) => Promise<TaskRecord & { coalesced: boolean }>;
}

export interface TaskFinishedPipeline {
  /** AsyncRunner taskSinks.onFinished 入口（兼容同步签名） */
  onFinished(rec: TaskRecord): void;
  /** 按 chain 串行排空排队交代（带审计）；终态延迟触发与后台定时任务共用同一实现 */
  drainQueuedSteer(): Promise<SteerQueueItem[]>;
}

/** 终态后延迟 60ms 再排空队列：等 HANDOFF 与终态落盘稳定，避免与同一条链的收尾竞态 */
const STEER_DRAIN_DELAY_MS = 60;

export function createTaskFinishedPipeline(deps: TaskFinishedPipelineDeps): TaskFinishedPipeline {
  const { rt, runner, notifier, submitTask, mock } = deps;

  const drainQueuedSteer = (): Promise<SteerQueueItem[]> => {
    return drainSteerQueueWithRunner({
      runner,
      submit: submitTask,
      onAudit: (item, ok, detail) => {
        rt.audit.append({
          traceId: item.originTaskId,
          actor: 'system',
          action: detail,
          decision: ok ? 'allow' : 'deny',
          detail: { queueId: item.id, chainId: item.chainId },
        });
      },
    });
  };

  const recordOutcome = (rec: TaskRecord): void => {
    const outcome = taskOutcomeOf(rec);
    const base = {
      taskId: outcome.taskId,
      ...(outcome.chainId ? { chainId: outcome.chainId } : {}),
      ...(outcome.botId ? { botId: outcome.botId } : {}),
    };
    rt.feedback.record({
      signal:
        outcome.status === 'succeeded'
          ? 'outcome_succeeded'
          : outcome.status === 'cancelled'
            ? 'outcome_cancelled'
            : 'outcome_failed',
      ...base,
      ...(outcome.tokens > 0 ? { tokens: outcome.tokens } : {}),
      ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
    });
    if (outcome.verificationStatus === 'issues_found') {
      rt.feedback.record({
        signal: 'acceptance_failed',
        ...base,
        text: (outcome.verificationIssues ?? '交付验收存在未满足项').slice(0, 300),
      });
    }
    const view = taskViewOf(rec);
    if (outcome.status === 'succeeded') {
      // 正常交付也自动从用户交代里沉淀长期偏好/事实（内部去重强化、推进生命周期晋升）
      void autoLearnFromTask(rt, view).catch((e) => noteDegraded('task-finished:auto-learn', e));
    }
    if (outcome.status !== 'cancelled') {
      // 验收未通过 / 打转：具体 issues 子项喂给 guardrail 提炼，一律 forceConfirm 待人确认
      void autoLearnFromVerificationFailure(rt, view, outcome.botId).catch((e) =>
        noteDegraded('task-finished:guardrail-learn', e),
      );
    }
  };

  const onFinished = (rec: TaskRecord): void => {
    const view = taskViewOf(rec);
    if (!mock && isMockRecord(view, mockTaskIdSet())) return;
    try {
      writeTaskHandoff(view);
    } catch (e) {
      noteDegraded('task-finished:handoff', e);
    }
    try {
      recordOutcome(rec);
    } catch (e) {
      noteDegraded('task-finished:feedback', e);
    }
    try {
      syncCollabUsage([view]);
    } catch (e) {
      noteDegraded('task-finished:collab-usage', e);
    }
    try {
      publishCollabEvent('board', rec.taskId, taskSpaceOfRecord(view));
    } catch (e) {
      noteDegraded('task-finished:collab-event', e);
    }
    try {
      void Promise.resolve(notifier.pushTaskNotification(view)).catch((e) =>
        noteDegraded('task-finished:notify', e),
      );
    } catch (e) {
      noteDegraded('task-finished:notify', e);
    }
    const timer = setTimeout(() => {
      void drainQueuedSteer().catch((e) => noteDegraded('task-finished:steer-drain', e));
    }, STEER_DRAIN_DELAY_MS);
    timer.unref?.();
  };

  return { onFinished, drainQueuedSteer };
}
