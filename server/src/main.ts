/**
 * SuperBot（superdesk）统一入口 —— 纯组装根（Composition Root）。
 *
 * 职责边界（只写接线，不写业务规则）：
 * - 启动早期准备（PATH、远程配置、旧数据目录迁移、密钥与模型配置初始化）；
 * - 装配框架实例（Router AppCallable、FileTaskStore、AsyncRunner、信任放权器）与业务服务；
 * - 挂载声明式 HTTP 服务（http/ 下按领域拆分的路由模块）；
 * - 统一托管后台定时任务（BackgroundJobs）与优雅停机（SIGTERM/SIGINT → flush → drain → exit）。
 *
 * 业务规则归属：
 * - 任务终态管线 → runtime/task-finished.ts
 * - 后台定时任务表 → runtime/background-jobs.ts
 * - 对外通道装配 → channels/wiring.ts
 * - 派活提交管线 → tasks/dispatch-service.ts
 * - 路由实现 → http/routes/*.ts
 */
import { mkdirSync, readFileSync } from 'node:fs';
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
import { TASKS_FILE, migrateLegacyDataDir, siblingDataPath } from './paths.js';
import { allRules } from './bots/rules.js';
import { TrustAutoApprover, runtime } from './runtime/index.js';
import { ModelCircuitBreaker } from './runtime/resource-scheduler.js';
import { noteDegraded } from './runtime/degrade.js';
import { createTaskFinishedPipeline, type TaskFinishedPipeline } from './runtime/task-finished.js';
import { createBackgroundJobs } from './runtime/background-jobs.js';
import { DispatchService } from './tasks/dispatch-service.js';
import { flushCollabEventWaiters } from './collab/collab-events.js';
import { createHttpServer } from './http/create-http-server.js';
import { closeLiveStreams } from './http/routes/live-stream.js';
import { startChannels, stopAllChannels } from './channels/wiring.js';
import type { HttpServices } from './http/services.js';
import { BackgroundJobs, installGracefulShutdown } from './runtime/lifecycle.js';
import { createTaskNotifier } from './runtime/task-notifier.js';
import { createAutomationScheduler } from './automations/scheduler.js';
import { envPositiveInt } from './runtime/budget.js';
import { initMcpManager, closeAllMcpServers } from './mcp/mcp-manager.js';
import { initMcpReverse, closeMcpReverse } from './mcp/mcp-reverse.js';
import { skillStore } from './runtime/skill-store.js';
import { skillCatalog } from './tools/skill-catalog.js';
import { taskViewsOf } from './tasks/task-view.js';
import { SkillValidationRunner } from './runtime/skill-eval/validate-service.js';
import { AutoSkillEvolutionEngine } from './runtime/skill-evolution/engine.js';
import { defaultAutoEvolutionFile } from './runtime/skill-evolution/config.js';
import { AutoAgentEvolutionEngine } from './runtime/agent-evolution/engine.js';
import { defaultAutoAgentStateFile } from './runtime/agent-evolution/config.js';
import { listBots, upsertAutoBot, patchAutoAgentMeta, deleteBot } from './bots/bots.js';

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
  } catch (e) {
    // 降级态下 FileTaskStore 内部有保护，不阻断启动，但降级要在 /healthz 可见
    noteDegraded('boot:store-compact', e);
  }

  const notifier = createTaskNotifier(() => runner, MOCK);
  // 终态管线在 runner 之后装配（需要 dispatch 才能排空排队交代）；onFinished 只在任务跑完后才会被回调
  let finished!: TaskFinishedPipeline;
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
        rtBoot.audit.append({
          traceId: info.record.taskId,
          actor: 'system',
          action: `任务落库失败告警（${info.phase}）：${info.error instanceof Error ? info.error.message.slice(0, 160) : String(info.error)}`,
          decision: 'confirm',
        });
      } catch (e) {
        noteDegraded('boot:persist-error-audit', e);
      }
    },
    taskSinks: [{ onFinished: (rec) => finished.onFinished(rec) }],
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
    void trustApprover.tick().catch((e) => noteDegraded('boot:trust-approver-tick', e));
  }

  const dispatch = new DispatchService({ runner, tasksFile: TASKS_FILE, mock: MOCK, projectRefs });
  finished = createTaskFinishedPipeline({
    rt: rtBoot,
    mock: MOCK,
    runner,
    notifier,
    submitTask: (task, opts) => dispatch.submitTask(task, opts),
  });
  // 仅当用户在设置里启用且凭证已就绪时才会真正建立外部连接（默认关闭，零外部网络行为）
  startChannels({ dispatch, runner });
  const automationScheduler = createAutomationScheduler({ runner, dispatch, mock: MOCK, missedGraceMs: MISSED_GRACE_MS });

  // 手动回放验证与全自动手艺进化闭环共用同一沙盒协调器（同 skill 防重入、全局并发上限 2）
  const validationRunner = new SkillValidationRunner({ maxConcurrent: 2 });
  const sStore = skillStore();
  const autoEvolution = new AutoSkillEvolutionEngine({
    store: sStore,
    validationRunner,
    stateFile: defaultAutoEvolutionFile(sStore.rootDir),
    listRecords: async () => taskViewsOf(await runner.list()),
    listFeedback: () => rtBoot.feedback.list({ limit: 5_000 }),
    refreshOnline: async () => {
      skillCatalog().refresh();
      await rebuildRouter();
    },
    audit: (entry) => {
      rtBoot.audit.append({
        traceId: `skill-auto:${Date.now().toString(36)}`,
        actor: 'system',
        action: entry.action,
        decision: entry.decision,
        ...(entry.detail ? { detail: entry.detail } : {}),
      });
    },
  });

  const agentEvolution = new AutoAgentEvolutionEngine({
    store: sStore,
    stateFile: defaultAutoAgentStateFile(),
    listBots: () => listBots(),
    saveAutoBot: (input) => upsertAutoBot(input),
    patchAutoAgent: (id, patch) => patchAutoAgentMeta(id, patch),
    removeBot: (id) => { deleteBot(id); },
    listRecords: async () => taskViewsOf(await runner.list()),
    listFeedback: () => rtBoot.feedback.list({ limit: 5_000 }),
    refreshOnline: () => rebuildRouter(),
    audit: (entry) => {
      rtBoot.audit.append({
        traceId: `agent-auto:${Date.now().toString(36)}`,
        actor: 'system',
        action: entry.action,
        decision: entry.decision,
        ...(entry.detail ? { detail: entry.detail } : {}),
      });
    },
  });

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
    validationRunner,
    autoEvolution,
    agentEvolution,
  };

  const { server } = createHttpServer(HOST, services, join(__dirname, 'web', 'index.html'));
  initMcpManager(() => {
    void rebuildRouter().catch((e) => noteDegraded('mcp:router-rebuild', e));
  });
  await initMcpReverse(services, server).catch((e) => noteDegraded('mcp:reverse-init', e));

  const jobs = new BackgroundJobs(
    createBackgroundJobs({
      rt: rtBoot,
      runner,
      store,
      tasksFile: TASKS_FILE,
      trustApprover,
      automationScheduler,
      notifier,
      finished,
      rebuildRouter,
      autoEvolution,
      agentEvolution,
    }),
  );
  jobs.start();

  installGracefulShutdown({
    server,
    jobs,
    flushEvents: () => flushCollabEventWaiters(),
    closeStreams: () => closeLiveStreams(),
    drainRunner: () => runner.drain({ timeoutMs: 4_000 }),
    timeoutMs: 8_000,
    closeResources: async () => {
      await Promise.allSettled([closeAllMcpServers(), closeMcpReverse(), stopAllChannels()]);
    },
  });
}

boot().catch((err) => {
  console.error('[superdesk] 启动失败：', err);
  process.exit(1);
});
