/**
 * HTTP 路由层共享服务接口：路由模块只依赖本接口，不再隐式捕获 boot() 闭包变量。
 */
import type { AppCallable, AsyncRunner, FileTaskStore } from '@migor/agentia';
import type { TrustAutoApprover } from '../runtime/trust-policy.js';
import type { ModelCircuitBreaker } from '../runtime/resource-scheduler.js';
import type { DispatchService, DispatchSubmitOptions } from '../tasks/dispatch-service.js';
import type { TaskRecord } from '@migor/agentia';
import type { SkillValidationRunner } from '../runtime/skill-eval/validate-service.js';
import type { AutoSkillEvolutionEngine } from '../runtime/skill-evolution/engine.js';
import type { AutoAgentEvolutionEngine } from '../runtime/agent-evolution/engine.js';

export interface HttpServices {
  runner: AsyncRunner;
  store: FileTaskStore;
  trustApprover: TrustAutoApprover;
  modelBreaker: ModelCircuitBreaker;
  mock: boolean;
  port: number;
  runtimeBuild: string | null;
  tasksFile: string;
  getRouterApp(): AppCallable;
  rebuildRouter(): Promise<void>;
  submitTask(task: string, opts: DispatchSubmitOptions): Promise<TaskRecord & { coalesced: boolean }>;
  projectRefs(): Array<{ name: string; path: string }>;
  getListeningHost(): string;
  /** 内嵌 HTTP server 句柄（MCP 反向桥挂载用；由 createHttpServer 注入） */
  httpServer?: import('node:http').Server;
  /** 远程开关变更后关闭并重新 listen 到目标地址（含失败回滚原地址） */
  scheduleRemoteRebind(targetHost: string): void;
  isRebindingRemote(): boolean;
  /** 全进程共享的手艺沙盒验证协调器（手动验证与自动闭环共用防重入；测试未注入时路由自建） */
  validationRunner?: SkillValidationRunner;
  /** 全自动手艺进化闭环引擎（由组合根装配并注入后台任务表） */
  autoEvolution?: AutoSkillEvolutionEngine;
  agentEvolution?: AutoAgentEvolutionEngine;
}
