/**
 * 任务远程通知与审批挂起巡检：统一出口处理全局推送 + 成员自有推送去重、打扰分级与挂起状态变化唤醒。
 */
import type { AsyncRunner } from '@migor/agentia';
import { getRemoteNotify } from '../settings/settings.js';
import { sendRemoteMessages } from '../settings/remote-notify.js';
import { runtime } from './index.js';
import { decideDelivery, formatShortReport, summarizePendingApprovals } from './output-gate.js';
import { titleOfRecord } from '../bots/hive.js';
import { pushRecipientsForTask, syncCollabUsage } from '../collab/collab-store.js';
import { publishCollabEvent } from '../collab/collab-events.js';
import { mockTaskIdSet } from '../tasks/task-meta.js';
import { taskSpaceOfRecord } from '../tasks/task-space.js';
import { maybeTaskViewOf, taskViewsOf } from '../tasks/task-view.js';

export function createTaskNotifier(getRunner: () => AsyncRunner, mock: boolean) {
  const pushedRemoteKeys = new Set<string>();
  const pushedMemberKeys = new Set<string>();

  const pushTaskNotification = async (
    rec: { taskId?: unknown; status?: unknown; suspendedReason?: unknown; pendingApprovals?: unknown },
  ): Promise<void> => {
    try {
      const id = String(rec.taskId ?? '');
      const status = String(rec.status ?? '');
      if (!id) return;
      const pendingCount = Array.isArray(rec.pendingApprovals) ? rec.pendingApprovals.length : 0;
      const kind =
        status === 'suspended' && rec.suspendedReason !== 'timer'
          ? 'approval'
          : status === 'failed'
            ? 'failed'
            : status === 'succeeded'
              ? 'done'
              : null;
      if (!kind) return;
      const stateKey = status === 'suspended' ? `${status}:${pendingCount}` : status;
      const dedupeKey = `${id}:${stateKey}`;
      const cfg = getRemoteNotify();
      const full = maybeTaskViewOf(await getRunner().poll(id));
      const bb = (full?.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard;
      const quiet = bb?.quiet === true;
      const decision = decideDelivery({ kind, events: cfg.events, quiet });
      const needGlobal = !pushedRemoteKeys.has(dedupeKey) && cfg.enabled && decision.pushRemote;
      const recipients =
        decision.level === 'L0'
          ? []
          : pushRecipientsForTask(id, kind).filter((x) => !pushedMemberKeys.has(`${dedupeKey}:${x.memberId}`));

      if (!needGlobal && recipients.length === 0) {
        if (!pushedRemoteKeys.has(dedupeKey)) {
          pushedRemoteKeys.add(dedupeKey);
          if (pushedRemoteKeys.size > 3000) {
            const oldest = pushedRemoteKeys.values().next().value;
            if (oldest !== undefined) pushedRemoteKeys.delete(oldest);
          }
        }
        return;
      }

      const title = full ? titleOfRecord(full) : '一项任务';
      const resultObj = full?.result as
        | { finalText?: unknown; error?: unknown; verification?: { status?: 'passed' | 'issues_found' | 'skipped' | 'unverified'; revised?: boolean } }
        | undefined;
      const errObj = resultObj?.error ?? full?.error;
      const errorText =
        typeof errObj === 'string' ? errObj : errObj ? JSON.stringify(errObj).slice(0, 300) : undefined;
      const report = formatShortReport({
        kind,
        title,
        ...(typeof resultObj?.finalText === 'string' ? { resultText: resultObj.finalText } : {}),
        ...(errorText ? { errorText } : {}),
        pendingSummary: summarizePendingApprovals(full),
        ...(resultObj?.verification?.status ? { verificationStatus: resultObj.verification.status } : {}),
        ...(resultObj?.verification?.revised ? { revised: true } : {}),
      });

      if (!pushedRemoteKeys.has(dedupeKey)) {
        pushedRemoteKeys.add(dedupeKey);
        if (pushedRemoteKeys.size > 3000) {
          const oldest = pushedRemoteKeys.values().next().value;
          if (oldest !== undefined) pushedRemoteKeys.delete(oldest);
        }
        if (needGlobal) {
          const r = await sendRemoteMessages(report.head, report.body, cfg);
          runtime().audit.append({
            traceId: id,
            actor: 'system',
            action: `远程推送「${report.head}」（${decision.label}）：${r.results.map((x) => `${x.label}${x.ok ? '已送达' : '失败'}`).join('、')}`,
            decision: r.ok ? 'record' : 'deny',
            detail: {
              taskId: id,
              kind,
              deliveryLevel: decision.level,
              reportChars: report.chars,
              results: r.results.map((x) => ({ channel: x.channel, ok: x.ok, status: x.status, ...(x.error ? { error: x.error } : {}) })),
            },
          });
        }
      }

      // 成员自有推送：按任务负责人/发起人路由到成员自己配置的 Bark/企微/Webhook（同一成员同一状态只推一次；L0 静默不推）
      for (const target of recipients) {
        const mKey = `${dedupeKey}:${target.memberId}`;
        pushedMemberKeys.add(mKey);
        if (pushedMemberKeys.size > 6000) {
          const oldest = pushedMemberKeys.values().next().value;
          if (oldest !== undefined) pushedMemberKeys.delete(oldest);
        }
        const pr = await sendRemoteMessages(report.head, report.body, target.cfg);
        runtime().audit.append({
          traceId: id,
          actor: 'system',
          action: `成员远程推送（${target.name}）「${report.head}」：${pr.results.map((x) => `${x.label}${x.ok ? '已送达' : '失败'}`).join('、')}`,
          decision: pr.ok ? 'record' : 'deny',
          detail: {
            taskId: id,
            kind,
            deliveryLevel: decision.level,
            reportChars: report.chars,
            memberId: target.memberId,
            results: pr.results.map((x) => ({ channel: x.channel, ok: x.ok, status: x.status, ...(x.error ? { error: x.error } : {}) })),
          },
        });
      }
    } catch (e) {
      console.error('[remote-notify] 发送远程推送失败：', e);
    }
  };

  const notifyBaseline = new Map<string, string>();
  const statusDigest = new Map<string, string>();
  let statusSeeded = false;
  let notifyBusy = false;
  let notifySeeded = false;
  const remoteNotifyTick = async (): Promise<void> => {
    if (notifyBusy) return;
    notifyBusy = true;
    try {
      const records = taskViewsOf(await getRunner().list());
      try {
        syncCollabUsage(records);
      } catch { /* 计量异常忽略 */ }
      const mockIds = mock ? new Set<string>() : mockTaskIdSet();
      const changedSpaces = new Set<string>();
      for (const r of records) {
        const id = String(r.taskId ?? '');
        if (!id || mockIds.has(id)) continue;
        const key = `${String(r.status)}:${Array.isArray(r.pendingApprovals) ? r.pendingApprovals.length : 0}`;
        const prevDigest = statusDigest.get(id);
        statusDigest.set(id, key);
        if (statusSeeded && prevDigest !== key) changedSpaces.add(taskSpaceOfRecord(r));
        if (r.status !== 'suspended') continue;
        notifyBaseline.set(id, key);
        if (!notifySeeded) continue;
        await pushTaskNotification(r);
      }
      statusSeeded = true;
      for (const sp of changedSpaces) publishCollabEvent('board', undefined, sp);
      notifySeeded = true;
    } catch (e) {
      console.error('[remote-notify] 挂起巡检异常：', e);
    } finally {
      notifyBusy = false;
    }
  };

  return { pushTaskNotification, remoteNotifyTick };
}
