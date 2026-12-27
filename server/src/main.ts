/**
 * SuperBot（superdesk）统一入口 —— 纯组装根（Composition Root）。
 *
 * 职责边界：
 * - 启动早期准备（PATH、远程配置、旧数据目录迁移、密钥与模型配置初始化）；
 * - 装配框架实例（Router AppCallable、FileTaskStore、AsyncRunner、信任放权器）与业务服务；
 * - 挂载声明式 HTTP 服务（http/ 下按领域拆分的路由模块）；
 * - 统一托管后台定时任务（BackgroundJobs）与优雅停机（SIGTERM/SIGINT → drain → exit）。
 *
 * 具体路由实现见 server/src/http/routes/*.ts；派活提交管线见 tasks/dispatch-service.ts。
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { taskSpaceOfRecord } from './tasks/task-space.js';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsyncRunner, FileTaskStore } from '@migor/agentia';
import { buildRouter } from './router/router.js';
import { createRouterCallable } from './router/router-callable.js';
import { MacBridge } from './bridge/mac.js';
import { mockClient } from './mock.js';
import { initCoderCredentials } from './coding/coder-credentials.js';
import { listProjects } from './coding/coders.js';
import { initRouterConfig } from './settings/router-config.js';
import { installEnrichedProcessPath } from './coding/cli-path.js';
import { initRemoteAccess, currentConfiguredRemoteHost } from './settings/remote-access.js';
import { TASKS_FILE, currentTasksFile, migrateLegacyDataDir, siblingDataPath } from './paths.js';
import { allRules } from './bots/rules.js';
import { TrustAutoApprover, runtime } from './runtime/index.js';
import { ModelCircuitBreaker } from './runtime/resource-scheduler.js';
import { writeTaskHandoff, pruneOldHandoffFiles } from './tasks/handoff.js';
import { drainSteerQueueWithRunner } from './tasks/steer-queue.js';
import { sourceStats } from './tools/source-stats.js';
import { skillStore } from './runtime/skill-store.js';
import { skillCatalog } from './tools/skill-catalog.js';
import { DispatchService } from './tasks/dispatch-service.js';
import { mockTaskIdSet, pruneOrphanTaskMeta } from './tasks/task-meta.js';
import { abortChildrenForTask } from './tasks/live.js';
import { isMockRecord } from './tasks/task-space.js';
import { syncCollabUsage } from './collab/collab-store.js';
import { flushCollabEventWaiters, publishCollabEvent } from './collab/collab-events.js';
import { createHttpServer } from './http/create-http-server.js';
import { getFeishuChannel, initFeishuChannel } from './channels/feishu/index.js';
import { getTelegramChannel, initTelegramChannel, getTelegramBotChannel, initTelegramBotChannel } from './channels/telegram/index.js';
import type { HttpServices } from './http/services.js';
import { BackgroundJobs, installGracefulShutdown } from './runtime/lifecycle.js';
import { createTaskNotifier } from './runtime/task-notifier.js';
import { autoLearnFromTask, autoLearnFromVerificationFailure } from './runtime/memory-auto-learn.js';
import { createAutomationScheduler } from './automations/scheduler.js';
import { envPositiveInt } from './runtime/budget.js';
import { initMcpManager, closeAllMcpServers } from './mcp/mcp-manager.js';
import { initMcpReverse, closeMcpReverse } from './mcp/mcp-reverse.js';

initRemoteAccess();
const __dirname = dirname(fileURLToPath(import.meta.url));
// 桌面 App 内嵌离线后端会在 runtime 根写入 runtime-build.json；源码直接运行时没有该文件则为 null
const RUNTIME_BUILD: string | null = (() => {
  try {
    const raw = JSON.parse(readFileSync(join(__dirname, '..', 'runtime-build.json'), 'utf8')) as { buildId?: unknown };
    return typeof raw.buildId === 'string' ? raw.buildId : null;
  } catch {
    return null;
  }
})();
const PORT = Number(process.env.PORT ?? 8788);
const HOST = currentConfiguredRemoteHost();
const MOCK = process.env.AGENTIA_MOCK === '1';
const MISSED_GRACE_MS = Number(process.env.SUPERDESK_AUTOMATION_MISS_GRACE_MS ?? 10 * 60_000);
// coding 任务要跑编程引擎（CLI 或 API Agent 循环），可能跑几分钟；整条 run 的超时必须比它宽
const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS ?? 900_000);

// launchd / App 内拉起时 PATH 常常不含 homebrew、nvm 等目录：启动早期补全，让所有 CLI 探测与子进程受益
installEnrichedProcessPath();

if (TASKS_FILE !== ':memory:') mkdirSync(dirname(TASKS_FILE), { recursive: true });
const bootMigration = migrateLegacyDataDir();
if (bootMigration.copied.length > 0) {
  console.log(`[superbot] 已将 ${bootMigration.copied.length} 个数据文件从代码目录迁移到 ${bootMigration.targetDir}（旧文件保留备份）`);
}
initCoderCredentials();
initRouterConfig();

function projectRefs(): Array<{ name: string; path: string }> {
  return listProjects().map((p) => ({ name: p.name, path: p.path }));
}

async function boot(): Promise<void> {
  // 装配期固定菜单：新建 bot / 规矩 / 自动化后要重新 buildRouter，Router system 名单才会带新名单；通过 routerHolder 动态生效
  const routerHolder = { app: await buildRouter() };
  const rebuildRouter = async (): Promise<void> => {
    routerHolder.app = await buildRouter();
  };

  // 长期规矩（rules.json 为真值）幂等同步进画像记忆，保证重启后准则页看到的与专员实际携带的一致
  const rtBoot = runtime();
  for (const [botId, list] of Object.entries(allRules())) {
    for (const r of list) {
      rtBoot.memory.writeFact(`rule:${botId}:${r.id}`, r.text, 'user', `rule:${botId}:${r.id}`);
    }
  }

  const macBridge = new MacBridge();
  const modelBreaker = new ModelCircuitBreaker({ filePath: siblingDataPath('SUPERDESK_MODEL_CIRCUIT_FILE', 'model-circuit.json') });
  const callable = createRouterCallable({ getApp: () => routerHolder.app, macBridge, modelBreaker, mock: MOCK });

  const store = new FileTaskStore(TASKS_FILE);
  try {
    store.compact();
  } catch {
    // 降级态下 FileTaskStore 内部有保护，不阻断启动
  }

  const notifier = createTaskNotifier(() => runner, MOCK);
  const runner: AsyncRunner = new AsyncRunner(callable, {
    store,
    ...(MOCK ? { client: mockClient } : {}),
    // 全局同时在跑的任务上限（挂起等审批不占槽）：防止 webhook/定时风暴瞬间并发打爆模型网关
    concurrency: Math.max(1, Number(process.env.SUPERDESK_MAX_CONCURRENT_TASKS ?? 6) || 6),
    // 排队段背压（必须有有限 concurrency 才会生效）：防 webhook/自动化风暴在内存里无限堆积悬挂任务
    maxQueued: envPositiveInt('SUPERDESK_MAX_QUEUED_TASKS', 100),
    runTimeoutMs: RUN_TIMEOUT_MS,
    // 审批超时（默认 0=一直等，配 env 后由 runner-resume-scan 每 20s 惰性扫描兑现）
    approvalTimeoutMs: envPositiveInt('SUPERDESK_APPROVAL_TIMEOUT_MS', 0),
    onPersistError: (info) => {
      console.error(`[store] 任务记录落库失败（phase=${info.phase} taskId=${info.record.taskId}）：`, info.error);
      try {
        runtime().audit.append({
          traceId: info.record.taskId,
          actor: 'system',
          action: `任务落库失败告警（${info.phase}）：${info.error instanceof Error ? info.error.message.slice(0, 160) : String(info.error)}`,
          decision: 'confirm',
        });
      } catch { /* 审计写失败不再递归 */ }
    },
    taskSinks: [
      {
        onFinished: (rec) => {
          if (!MOCK && isMockRecord(rec as unknown as Record<string, unknown>, mockTaskIdSet())) return;
          try {
            writeTaskHandoff(rec as unknown as Record<string, unknown>);
          } catch { /* HANDOFF 落盘失败不影响终态处理 */ }
          try {
            const recObj = rec as unknown as Record<string, unknown>;
            const bb = ((recObj.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {}) as Record<string, unknown>;
            const rd = (bb.routeDecision ?? {}) as { botId?: unknown };
            const botId = (typeof bb.botId === 'string' && bb.botId) || (typeof rd.botId === 'string' && rd.botId) || undefined;
            const chainId = typeof bb.contextId === 'string' && bb.contextId ? bb.contextId : undefined;
            const status = String(rec.status);
            const u = (recObj.usageTotal ?? {}) as Record<string, number>;
            const num = (...xs: unknown[]): number => (xs.find((v) => typeof v === 'number' && Number.isFinite(v)) as number | undefined) ?? 0;
            const tokens = typeof u.totalTokens === 'number' ? u.totalTokens : num(u.inputTokens, u.input) + num(u.outputTokens, u.output) + num(u.cacheReadTokens, u.cacheRead) + num(u.cacheCreationTokens, u.cacheWrite);
            const durationMs = typeof recObj.finishedAt === 'number' && typeof recObj.createdAt === 'number' ? recObj.finishedAt - recObj.createdAt : undefined;
            rtBoot.feedback.record({
              signal: status === 'succeeded' ? 'outcome_succeeded' : status === 'cancelled' ? 'outcome_cancelled' : 'outcome_failed',
              taskId: rec.taskId,
              ...(chainId ? { chainId } : {}),
              ...(botId ? { botId } : {}),
              ...(tokens > 0 ? { tokens } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            });
            const resObj = (recObj.result ?? {}) as Record<string, unknown>;
            const ver = (resObj.verification ?? {}) as { status?: string; issues?: unknown };
            if (ver.status === 'issues_found') {
              rtBoot.feedback.record({
                signal: 'acceptance_failed',
                taskId: rec.taskId,
                ...(chainId ? { chainId } : {}),
                ...(botId ? { botId } : {}),
                text: Array.isArray(ver.issues) ? ver.issues.filter((x): x is string => typeof x === 'string').join('；').slice(0, 300) : '交付验收存在未满足项',
              });
            }
            if (status === 'succeeded') {
              // 正常交付也自动从用户交代里沉淀长期偏好/事实，并在内部去重强化、推进生命周期晋升
              void autoLearnFromTask(rtBoot, recObj).catch(() => undefined);
            }
            // 验收未通过 / 打转：把具体 issues 子项喂给 guardrail 提炼，一律 forceConfirm 待人确认（origin=inferred，不冒充用户亲口偏好）
            if (status !== 'cancelled') {
              void autoLearnFromVerificationFailure(rtBoot, recObj, botId).catch(() => undefined);
            }
          } catch { /* 反馈账本异常不影响终态通知 */ }
          try {
            syncCollabUsage([rec as unknown as Record<string, unknown>]);
          } catch { /* 计量异常不影响终态通知 */ }
          publishCollabEvent('board', rec.taskId, taskSpaceOfRecord(rec as unknown as Record<string, unknown>));
          void notifier.pushTaskNotification(rec as unknown as Record<string, unknown>);
          // 排队交代自动续派：等 HANDOFF 与终态落盘稳定后异步 drain（按 chain 串行，不并发开分支）
          const timer = setTimeout(() => {
            void drainSteerQueueWithRunner({
              runner,
              submit: (t, o) => dispatch.submitTask(t, o),
              onAudit: (item, ok, detail) => {
                rtBoot.audit.append({ traceId: item.originTaskId, actor: 'system', action: detail, decision: ok ? 'allow' : 'deny', detail: { queueId: item.id, chainId: item.chainId } });
              },
            }).catch(() => undefined);
          }, 60);
          timer.unref?.();
        },
      },
    ],
  });

  // 信任梯度：按工具逐项显式放权后的自动批准（默认空集，绝不隐式放权）
  const trustApprover = new TrustAutoApprover({
    store: store as unknown as ConstructorParameters<typeof TrustAutoApprover>[0]['store'],
    approve: (taskId, decisions, opts) =>
      runner.approve(taskId, decisions as Record<string, { approved: boolean; reason?: string }>, opts) as Promise<unknown>,
    policy: rtBoot.trustPolicy,
    audit: rtBoot.audit,
  });

  const resumed = await runner.resumePending();
  if (resumed) {
    console.log(`[boot] 续跑 ${resumed} 个未完成任务`);
    void trustApprover.tick().catch(() => undefined);
  }

  const dispatch = new DispatchService({ runner, tasksFile: TASKS_FILE, mock: MOCK, projectRefs });
  initFeishuChannel({
    submitTask: (t, o) => dispatch.submitTask(t, o),
    listTasks: async () => (await runner.list()) as unknown as Array<Record<string, unknown>>,
    pollTask: async (id) => runner.poll(id),
    approveTask: (id, decisions, opts) => runner.approve(id, decisions, opts),
  });
  // 仅当用户已在设置里启用且填好凭证时启动长连接（默认 enabled=false，零外部网络行为）
  void getFeishuChannel().restart().catch(() => undefined);
  initTelegramChannel({
    submitTask: (t, o) => dispatch.submitTask(t, o),
    listTasks: async () => (await runner.list()) as unknown as Array<Record<string, unknown>>,
    pollTask: async (id) => runner.poll(id),
    approveTask: (id, decisions, opts) => runner.approve(id, decisions, opts),
  });
  // 仅当用户已启用且本地已存有扫码登录 session 时恢复连接；默认关闭零网络行为
  void getTelegramChannel().restart().catch(() => undefined);
  initTelegramBotChannel({
    submitTask: (t, o) => dispatch.submitTask(t, o),
    listTasks: async () => (await runner.list()) as unknown as Array<Record<string, unknown>>,
    pollTask: async (id) => runner.poll(id),
    approveTask: (id, decisions, opts) => runner.approve(id, decisions, opts),
    cancelTask: async (id) => {
      try { await runner.cancel(id); } catch (e) { if ((e as { status?: number })?.status !== 409) throw e; }
      abortChildrenForTask(id);
    },
  });
  void getTelegramBotChannel().restart().catch(() => undefined);
  const automationScheduler = createAutomationScheduler({ runner, dispatch, mock: MOCK, missedGraceMs: MISSED_GRACE_MS });

  const services: HttpServices = {
    runner,
    store,
    trustApprover,
    modelBreaker,
    mock: MOCK,
    port: PORT,
    runtimeBuild: RUNTIME_BUILD,
    tasksFile: TASKS_FILE,
    getRouterApp: () => routerHolder.app,
    rebuildRouter,
    submitTask: (task, opts) => dispatch.submitTask(task, opts),
    projectRefs,
    // 以下三个方法由 createHttpServer 原地绑定实际 server 实现
    getListeningHost: () => HOST,
    isRebindingRemote: () => false,
    scheduleRemoteRebind: () => undefined,
  };

  const { server } = createHttpServer(HOST, services, join(__dirname, 'web', 'index.html'));
  initMcpManager(() => {
    void rebuildRouter().catch(() => undefined);
  });
  await initMcpReverse(services, server).catch(() => undefined);

  let lastRouterFeedbackSize = rtBoot.feedback.size();
  let lastRouterRebuildMs = 0;
  let lastCanaryEvalMs = 0;
  const canaryAdvisorySeen = new Set<string>();
  const jobs = new BackgroundJobs([
    {
      name: 'store-compact',
      intervalMs: 30 * 60_000,
      run: async () => {
        try {
          store.compact();
        } catch { /* 降级态忽略 */ }
        // 顺带做跨文件垃圾回收：非降级态下清孤儿 task-meta，并清理 30 天未更新的 HANDOFF 文件
        try {
          if (!(store as unknown as { degraded?: boolean }).degraded) {
            const ids = new Set(((await runner.list()) as Array<{ taskId?: string }>).map((r) => String(r.taskId ?? '')));
            const pruned = pruneOrphanTaskMeta(ids);
            if (pruned > 0) console.log(`[gc] 清理孤儿任务元数据 ${pruned} 条`);
          }
        } catch { /* GC 异常不影响主流程 */ }
        try {
          pruneOldHandoffFiles(30 * 24 * 60 * 60 * 1000, currentTasksFile());
        } catch { /* 忽略 */ }
      },
    },
    {
      name: 'trust-approver',
      intervalMs: 1_200,
      run: () => trustApprover.tick().catch(() => undefined),
    },
    {
      name: 'feishu-channel-sync',
      intervalMs: 5_000,
      run: () => getFeishuChannel().tick().catch(() => undefined),
    },
    {
      name: 'telegram-channel-sync',
      intervalMs: 5_000,
      run: () => getTelegramChannel().tick().catch(() => undefined),
    },
    {
      name: 'telegram-bot-channel-sync',
      intervalMs: 4_000,
      run: () => getTelegramBotChannel().tick().catch(() => undefined),
    },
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
          rtBoot.audit.append({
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
          const r = rtBoot.memory.optimize();
          if (r.merged > 0 || r.promoted > 0) {
            rtBoot.audit.append({
              traceId: `memory:optimize:${Date.now().toString(36)}`,
              actor: 'system',
              action: `定期记忆整理：合并重复 ${r.merged} 条、强化 ${r.reinforced} 条、晋升层级 ${r.promoted} 条`,
              decision: 'record',
              detail: r,
            });
          }
        } catch { /* 定期记忆整理异常忽略 */ }
      },
    },
    {
      name: 'steer-queue-drain',
      intervalMs: 5_000,
      run: async () => {
        await drainSteerQueueWithRunner({
          runner,
          submit: (t, o) => dispatch.submitTask(t, o),
          onAudit: (item, ok, detail) => {
            rtBoot.audit.append({ traceId: item.originTaskId, actor: 'system', action: detail, decision: ok ? 'allow' : 'deny', detail: { queueId: item.id, chainId: item.chainId } });
          },
        }).catch(() => undefined);
        sourceStats().flush();
        const nowMs = Date.now();
        // 灰度手艺滚动观察（每 30s 一次）：对比试用组与对照组人类反馈，只写审计建议，绝不自动回滚/自动转正误杀
        if (nowMs - lastCanaryEvalMs > 30_000) {
          lastCanaryEvalMs = nowMs;
          try {
            const advisories = skillStore().evaluateCanary(rtBoot.feedback.list({ limit: 5_000 }));
            for (const a of advisories) {
              if (canaryAdvisorySeen.has(a)) continue;
              canaryAdvisorySeen.add(a);
              if (canaryAdvisorySeen.size > 500) {
                const first = canaryAdvisorySeen.values().next().value;
                if (first) canaryAdvisorySeen.delete(first);
              }
              rtBoot.audit.append({ traceId: 'skill-canary', actor: 'system', action: a, decision: 'record' });
            }
          } catch { /* 灰度观察异常不影响后台主循环 */ }
        }
        // 自适应路由提示更新（每 60s 且反馈新增 ≥8 条才重建一次 volatile 段，不抖 prompt cache 稳定段）
        if (nowMs - lastRouterRebuildMs > 60_000 && rtBoot.feedback.size() - lastRouterFeedbackSize >= 8) {
          lastRouterRebuildMs = nowMs;
          lastRouterFeedbackSize = rtBoot.feedback.size();
          try { await rebuildRouter(); } catch { /* 忽略 */ }
        }
      },
    },
  ]);
  jobs.start();

  installGracefulShutdown({
    server,
    jobs,
    drainRunner: () => runner.drain({ timeoutMs: 4_000 }),
    flushEvents: () => flushCollabEventWaiters(),
    closeResources: async () => {
      await Promise.allSettled([closeAllMcpServers(), closeMcpReverse(), getFeishuChannel().stop(), getTelegramChannel().stop(), getTelegramBotChannel().stop()]);
    },
    timeoutMs: 8_000,
  });
}

boot().catch((err) => {
  console.error('[superdesk] 启动失败：', err);
  process.exit(1);
});
