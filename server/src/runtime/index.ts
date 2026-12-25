/**
 * superdesk 的六图策略层装配（常驻型个人 Agent）。
 *
 * 与 examples/super-agent 的 runtime 同源，但落点是**真服务**而不是 demo：
 *   - 审计 append-only 落盘（.superdesk/audit.jsonl），重启不丢 —— 图 6/6 的行为记录
 *   - 工具网关挂 createApp 的 middleware 缝（L3 真拒绝、L0-L2 仍走框架审批）
 *   - 信任边界挂 /dispatch 入口（外部内容标 origin=web，不可冒充用户）
 *   - 记忆层兼容现有 rules.ts：「以后……」规矩 = profile 层记忆的真值
 *   - 主动调度的打扰分级（proactive.ts decideChannel）通过 /proactive/channel 提供查询与推送分级；
 *     定时自动化实际去重靠 submitTask 的 coalesceKey 合批门禁与连错自动暂停（不虚构未接线的 proactiveGate 拦截链）；
 *     Agent 任务重启恢复走 AsyncRunner 的 FileTaskStore + resumePending()（整轮续跑）；CheckpointLog 作为确定性步骤工具类保留，不冒充框架级步骤回放。
 *
 * 设计纪律：现有端点返回结构、testID、verify 门禁一行不改；策略层是叠加，不是替换。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RunContext } from '@migor/agentia';
import { AuditLog, LEVEL_WHY } from './audit.js';
import { CheckpointLog } from './checkpoint.js';
import { ToolGateway } from './gateway.js';
import { MemorySystem } from './memory.js';
import { TrustPolicyStore } from './trust-policy.js';
import { TriggerRouter, decideChannel, auditChannel } from './proactive.js';
import { TrustBoundary } from './trust.js';
import type { AuditEvent, DisturbanceSignal, RiskLevel } from './types.js';

/** 审计跟随 tasks 的目录：verify 用临时 tasks 文件时审计也落临时目录，不污染项目 */
import { siblingDataPath, TASKS_FILE } from '../paths.js';
const AUDIT_FILE =
  process.env.SUPERDESK_AUDIT ??
  (TASKS_FILE === ':memory:' ? ':memory:' : join(dirname(TASKS_FILE), 'audit.jsonl'));
const MEMORY_FILE =
  process.env.SUPERDESK_MEMORY ??
  (TASKS_FILE === ':memory:' ? ':memory:' : join(dirname(TASKS_FILE), 'memory.json'));

/** 审计落盘：每次 append 立即写一行 JSONL；重启后可回放。框架 TraceSink 是引擎账，这是业务账。 */
class PersistentAuditLog extends AuditLog {
  private readonly file: string;

  constructor(file: string) {
    super();
    this.file = file;
    if (file !== ':memory:') {
      mkdirSync(dirname(file), { recursive: true });
      // 启动回放磁盘 JSONL：重启后内存里的行为记录不丢。
      // 注意超类 append 是 `{ seq: len+1, at: now, ...e }`——若把 saved.seq 展开进去会保留历史上多次进程各从 1 写的重复 seq。
      // 这里只恢复原始 at（保留事件发生时间），seq 交给超类按顺序编为 1..N，并原子重写一次磁盘文件保证内存/磁盘 seq 完全一致。
      if (existsSync(file)) {
        try {
          const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
          for (const line of lines) {
            try {
              const saved = JSON.parse(line) as AuditEvent;
              if (saved && typeof saved.action === 'string') {
                const { seq: _oldSeq, ...rest } = saved;
                super.append(rest);
              }
            } catch {
              // 跳过崩溃写一半的单行
            }
          }
          if (this.size > 0) {
            const normalized = this.snapshot().map((e) => JSON.stringify(e)).join('\n') + '\n';
            const tmp = `${file}.normalize.tmp`;
            writeFileSync(tmp, normalized, 'utf8');
            renameSync(tmp, file);
          }
        } catch {
          // 读失败按空历史启动，不阻塞服务
        }
      }
    }
  }

  override append(e: Omit<AuditEvent, 'seq' | 'at'>): AuditEvent {
    const event = super.append(e);
    if (this.file !== ':memory:') {
      appendFileSync(this.file, `${JSON.stringify(event)}\n`, 'utf8');
    }
    return event;
  }

  /** 磁盘上的审计条数（进程重启后行为记录仍在） */
  diskSize(): number {
    if (this.file === ':memory:' || !existsSync(this.file)) return 0;
    try {
      return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  }
}

/** 工具 → 风险等级（superdesk 的显式覆盖；其余按 metadata 判定） */
export const TOOL_RULES: Record<string, RiskLevel> = {
  screen_snapshot: 'L0',
  screen_click: 'L2',
  screen_set_text: 'L2',
  code_agent: 'L2',
  bash: 'L2',
  delegate: 'L1',
  researcher: 'L0',
  writer: 'L1',
  translator: 'L1',
  read_text_file: 'L0',
  list_directory: 'L0',
  find_files: 'L0',
  search_text: 'L0',
  git_changes: 'L0',
  fetch_webpage: 'L0',
};

const TOOL_WHY: Record<string, string> = {
  bash: '在本机执行 shell 命令：默认每次需本人批准（危险且不进顺手放权目录）',
  code_agent: '调用编程引擎修改项目代码与跑测试：默认每次需本人批准，可按精确目录放权',
  screen_click: '在 Mac 前台界面点击控件：默认每次需本人批准，可按工具放权',
  screen_set_text: '向 Mac 前台输入框写入文字：默认每次需本人批准，可按工具放权',
  screen_snapshot: '只读截屏/读取前台控件树：自动放行，不改动外部状态',
  researcher: '只读调研子代理（内置只读文件/网页检索沙箱）：自动放行',
  fetch_webpage: '抓取公开网页正文（只读）：自动放行',
  delegate: '派给自定义纯文本专员（内部可只读检索）：自动放行并留会话记录',
};

export function gatewayPolicyView(projects?: Array<{ name: string; path: string }>): {
  levels: typeof LEVEL_WHY;
  tools: Array<{ name: string; level: RiskLevel; why: string }>;
  trust: ReturnType<TrustPolicyStore['policyPayload']>;
} {
  return {
    levels: LEVEL_WHY,
    tools: Object.entries(TOOL_RULES).map(([name, level]) => ({ name, level, why: TOOL_WHY[name] ?? LEVEL_WHY[level] })),
    trust: runtime().trustPolicy.policyPayload(projects ? { projects } : {}),
  };
}

export interface SuperdeskRuntimeOptions {
  auditFile?: string;
  memoryFile?: string;
  trustFile?: string;
  workflowVersion?: string;
}

export class SuperdeskRuntime {
  readonly audit: AuditLog;
  readonly gateway: ToolGateway;
  readonly memory: MemorySystem;
  readonly trust: TrustBoundary;
  readonly trustPolicy: TrustPolicyStore;
  readonly trigger: TriggerRouter;
  readonly checkpoints: CheckpointLog;
  readonly workflowVersion: string;

  constructor(opts: SuperdeskRuntimeOptions = {}) {
    this.audit = new PersistentAuditLog(opts.auditFile ?? AUDIT_FILE);
    this.gateway = new ToolGateway({ audit: this.audit, rules: TOOL_RULES });
    this.memory = new MemorySystem({ file: opts.memoryFile ?? MEMORY_FILE });
    this.trust = new TrustBoundary(this.audit);
    this.trustPolicy = new TrustPolicyStore(
      opts.trustFile !== undefined
        ? { file: opts.trustFile }
        : opts.auditFile === ':memory:'
          ? { file: ':memory:' }
          : {},
    );
    this.trigger = new TriggerRouter(this.audit);
    this.checkpoints = new CheckpointLog(this.audit, {
      file: opts.auditFile === ':memory:' ? ':memory:' : siblingDataPath('SUPERDESK_CHECKPOINTS_FILE', 'checkpoints.json'),
    });
    this.workflowVersion = opts.workflowVersion ?? 'superdesk-v1';
  }

  /** 图 6/6：用户可见的行为记录 */
  behaviorRecord(): string {
    return this.audit.render();
  }

  /** 当前 run 的 traceId（装配期回调，运行时解析） */
  private traceId(): string {
    return RunContext.current()?.runId ?? 'boot';
  }

  /** 挂到 createApp 的 middleware：L3 直接抛错拒绝；L0-L2 如实记录风险分级审计，挂起/放权/人工批准全部由宿主 AsyncRunner 承接 */
  capabilityMiddleware() {
    return this.gateway.asMiddleware(() => this.traceId());
  }

  /**
   * /dispatch 入口的信任边界：外部来源（邮件/网页/转发）内容净化 + 标 origin=web。
   * 用户直接派活（source=botfloor/mac/phone）保持 user 原样，不误伤。
   */
  sanitizeDispatch(task: string, source: string, traceId: string) {
    const external = /^(web|email|forward|mail|slack|wechat-forward)/i.test(source);
    if (!external) {
      return { text: task, origin: 'user' as const, hits: [] as string[], stripped: [] as string[] };
    }
    const r = this.trust.sanitize(task, 'web', source, traceId);
    return { text: r.text, origin: r.origin, hits: r.hits, stripped: r.stripped };
  }

  /**
   * 触发去重 + 打扰决策的原语组合（供需要该策略的入口直接调用；当前定时自动化链路使用 coalesceKey 去重 + output-gate 分级投递）。
   */
  proactiveGate(
    automationId: string,
    title: string,
    signal: DisturbanceSignal,
    traceId: string,
  ) {
    const route = this.trigger.route(
      { id: automationId, kind: 'timer', at: Date.now(), signal, prompt: title },
      traceId,
    );
    if (!route.accept) {
      return { accept: false as const, why: route.why, channel: 'silent' as const };
    }
    const d = auditChannel(this.audit, automationId, traceId, signal);
    return { accept: true as const, why: route.why, channel: d.channel, leaseKey: route.leaseKey };
  }

  /** 打扰决策（给面板/门禁查询，不产生副作用） */
  channelFor(signal: DisturbanceSignal) {
    return decideChannel(signal);
  }

  /** 磁盘审计条数（重启后仍在，给 /audit 展示） */
  auditOnDisk(): number {
    return this.audit instanceof PersistentAuditLog ? this.audit.diskSize() : 0;
  }
}

/** 进程级单例：审计落盘、网关令牌、记忆与租约在全服务共享 */
let instance: SuperdeskRuntime | undefined;

export function runtime(): SuperdeskRuntime {
  if (!instance) instance = new SuperdeskRuntime();
  return instance;
}

/** 测试用：重置单例并指定内存审计 */
export function resetRuntime(opts: SuperdeskRuntimeOptions = {}): SuperdeskRuntime {
  instance = new SuperdeskRuntime({
    ...opts,
    auditFile: opts.auditFile ?? ':memory:',
    memoryFile: opts.memoryFile ?? ':memory:',
    trustFile: opts.trustFile ?? ':memory:',
  });
  return instance;
}

export { AuditLog } from './audit.js';
export { CheckpointLog } from './checkpoint.js';
export { ToolGateway, classifyTool } from './gateway.js';
export { MemorySystem, RuleExtractor, filterCandidates } from './memory.js';
export { TriggerRouter, decideChannel, auditChannel } from './proactive.js';
export { TrustBoundary } from './trust.js';
export { TrustPolicyStore, TrustAutoApprover, planAutoApprovals, APPROVAL_TOOL_CATALOG } from './trust-policy.js';
export type * from './types.js';
