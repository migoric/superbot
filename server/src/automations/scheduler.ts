/**
 * 自动化定时调度循环（每 10s 一轮，自带防重入）：
 * 结算历史运行状态 → 跳过超宽限期的错过任务 → 零模型预检 → 派活并写运行历史。
 * 由 BackgroundJobs 统一注册与停止，防重入由 BackgroundJobs 保证。
 */
import { localBridgeAvailable } from '../bridge/mac.js';
import { getRemoteNotify } from '../settings/settings.js';
import { sendRemoteMessages } from '../settings/remote-notify.js';
import {
  dueAutomations, listAutomations, recordAutomationRun, recordAutomationSkip,
  saveAutomationPrecheckState, settleAutomationRun, skipMissedAutomation,
} from './automations.js';
import { runAutomationPrecheck } from './precheck.js';
import { runtime } from '../runtime/index.js';
import { DEFAULT_SPACE_ID, recordTaskRequester } from '../collab/collab-store.js';
import type { DispatchService } from '../tasks/dispatch-service.js';
import type { AsyncRunner } from '@migor/agentia';

export function createAutomationScheduler(deps: {
  runner: AsyncRunner;
  dispatch: DispatchService;
  mock: boolean;
  missedGraceMs: number;
}): { runCycle: () => Promise<void> } {
  const { runner, dispatch, mock: MOCK, missedGraceMs: MISSED_GRACE_MS } = deps;
  let autoBusy = false;
  const runCycle = async (): Promise<void> => {
    if (autoBusy) return;
    autoBusy = true;
    try {
      // 1) 结算在跑过的自动化历史状态（连续失败自动暂停 / 成功恢复）
      for (const a of listAutomations()) {
        for (const item of a.runs ?? []) {
          if (item.settled || !item.taskId) continue;
          const rec = await runner.poll(item.taskId);
          const st = rec?.status;
          if (st === 'succeeded' || st === 'failed' || st === 'cancelled') {
            settleAutomationRun(a.id, item.taskId, st);
            if (st !== 'succeeded') {
              runtime().audit.append({
                traceId: item.taskId,
                actor: 'system',
                action: `自动化运行失败：${a.title.slice(0, 40)}`,
                decision: 'record',
                level: 'L2',
                detail: { automationId: a.id, taskId: item.taskId, status: st },
              });
            }
          }
        }
      }
      // 2) 到点调度：错过超过宽限期的不补跑
      const now = Date.now();
      for (const a of dueAutomations(now)) {
        if (now - a.nextRunAt > MISSED_GRACE_MS) {
          const skipped = skipMissedAutomation(a.id, now);
          runtime().audit.append({
            traceId: a.id,
            actor: 'system',
            action: `自动化错过执行已跳过补跑（电脑未运行）：${a.title.slice(0, 36)}`,
            decision: 'record',
            detail: { automationId: a.id, missedNextRunAt: a.nextRunAt, nextRunAt: skipped?.nextRunAt },
          });
          continue;
        }
        if (a.botId === 'ops' && !MOCK && !localBridgeAvailable()) {
          skipMissedAutomation(a.id, now);
          continue;
        }
        const autoSpace = a.spaceId ?? DEFAULT_SPACE_ID;
        // 零模型预检：条件不满足时不派模型任务、不花一个模型 token，记 skipped 历史并推进排期
        if (a.precheck) {
          const decision = await runAutomationPrecheck(a.precheck, a.precheckState, now);
          if (!decision.pass) {
            const skippedAuto = recordAutomationSkip(a.id, decision.reason, true, now, 'auto', decision.state);
            if (skippedAuto && !skippedAuto.enabled) {
              runtime().audit.append({
                traceId: a.id,
                actor: 'system',
                action: `单次自动化预检超时未通过已停用：${a.title.slice(0, 30)}`,
                decision: 'record',
                level: 'L2',
                detail: { automationId: a.id, reason: decision.reason },
              });
              const cfg = getRemoteNotify();
              if (cfg.enabled) {
                void sendRemoteMessages(
                  '单次自动化预检未通过已停用',
                  `「${a.title}」在预检重试宽限期内条件始终未满足（0 模型 token 消耗），已自动停用并标记待关注。最后原因：${decision.reason}`,
                  cfg,
                ).catch(() => undefined);
              }
            }
            runtime().audit.append({
              traceId: a.id,
              actor: 'system',
              action: `自动化零模型预检跳过：${decision.reason.slice(0, 90)}`,
              decision: 'record',
              detail: { automationId: a.id, reason: decision.reason, precheckType: a.precheck.type },
            });
            console.log(`[automation] 零模型预检跳过（0 token）：${a.title} — ${decision.reason}`);
            continue;
          }
          // 预检通过时把新状态（如 url_change 的新哈希基线）一并保存到本次运行记录
          const rec = await dispatch.submitTask(a.title, {
            source: 'automation',
            botId: a.botId ?? undefined,
            contextId: `auto-${a.id}`,
            spaceId: autoSpace,
            coalesce: true,
            coalesceKey: `auto:${a.id}`,
          });
          if (!rec.coalesced) {
            recordTaskRequester(rec.taskId, { id: `automation:${a.id}`, name: a.createdByName ? `${a.createdByName}（定时）` : '定时调度', role: 'member', via: 'member' }, autoSpace);
          }
          recordAutomationRun(a.id, rec.taskId, true, now, 'auto');
          saveAutomationPrecheckState(a.id, decision.state);
          console.log(`[automation] ${a.human} 预检通过开工：${a.title} → ${rec.taskId}（${decision.reason}）`);
          continue;
        }
        const rec = await dispatch.submitTask(a.title, {
          source: 'automation',
          botId: a.botId ?? undefined,
          contextId: `auto-${a.id}`,
          spaceId: autoSpace,
          coalesce: true,
          coalesceKey: `auto:${a.id}`,
        });
        if (!rec.coalesced) {
          recordTaskRequester(rec.taskId, { id: `automation:${a.id}`, name: a.createdByName ? `${a.createdByName}（定时）` : '定时调度', role: 'member', via: 'member' }, autoSpace);
        }
        recordAutomationRun(a.id, rec.taskId, true, now, 'auto');
        console.log(`[automation] ${a.human} 到点开工：${a.title} → ${rec.taskId}`);
      }
    } catch (e) {
      console.error('[automation] 调度失败：', e);
    } finally {
      autoBusy = false;
    }
  };
  return { runCycle };
}
