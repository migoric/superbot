/**
 * SuperBot 策略层装配：审计（append-only JSONL + 启动回放归一）、工具能力网关、信任边界、
 * 记忆系统、显式放权策略、触发过滤/租约原语（trigger）与打扰分级（channelFor）。
 *
 * 运行时挂载位置：能力网关经 capabilityMiddleware() 挂到 agentia 中间件缝；
 * 触发去重与预算/验收护栏由 DispatchService 与 Router callable 负责，不重复伪造框架步骤回放。
 */
import { chmodSync, appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RunContext } from '@migor/agentia';
import { AuditLog, LEVEL_WHY, DEFAULT_AUDIT_MEMORY_CAP } from './audit.js';
import { CheckpointLog } from './checkpoint.js';
import { ToolGateway } from './gateway.js';
import { MemorySystem } from './memory.js';
import { LlmExtractStrategy } from './memory-llm-extractor.js';
import { FeedbackLedger } from './feedback-ledger.js';
import { TrustPolicyStore } from './trust-policy.js';
import { TriggerRouter, decideChannel, auditChannel } from './proactive.js';
import { TrustBoundary } from './trust.js';
import type { AuditEvent, DisturbanceSignal, RiskLevel } from './types.js';

/** 审计跟随 tasks 的目录：verify 用临时 tasks 文件时审计也落临时目录，不污染项目 */
import { siblingDataPath } from '../paths.js';
function defaultAuditFile(): string {
  return process.env.SUPERDESK_AUDIT?.trim() || siblingDataPath('SUPERDESK_AUDIT_FILE', 'audit.jsonl');
}
function defaultMemoryFile(): string {
  return process.env.SUPERDESK_MEMORY?.trim() || siblingDataPath('SUPERDESK_MEMORY_FILE', 'memory.json');
}

/** 审计落盘：每次 append 立即写一行 JSONL；重启后可回放。框架 TraceSink 是引擎账，这是业务账。 */
class PersistentAuditLog extends AuditLog {
  private readonly file: string;
  private diskLineCount = 0;
  /** 磁盘超过 12,000 行时原子压实为最近 6,000 行，防 audit.jsonl 无限膨胀 */
  private static readonly DISK_MAX_LINES = 12_000;
  private static readonly DISK_COMPACT_TO = 6_000;

  constructor(file: string) {
    super({ memoryCap: DEFAULT_AUDIT_MEMORY_CAP });
    this.file = file;
    if (file !== ':memory:') {
      mkdirSync(dirname(file), { recursive: true });
      // 启动回放只取最近 DEFAULT_AUDIT_MEMORY_CAP 行进内存（不全量把多年历史读进内存），并按内存顺序重编 seq
      if (existsSync(file)) {
        try {
          const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
          for (const line of lines.slice(-DEFAULT_AUDIT_MEMORY_CAP)) {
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
          this.diskLineCount = lines.length;
          try { chmodSync(file, 0o600); } catch { /* 平台不支持忽略 */ }
          if (this.diskLineCount > PersistentAuditLog.DISK_MAX_LINES) this.compactDisk();
        } catch {
          // 读失败按空历史启动，不阻塞服务
        }
      }
    }
  }

  private compactDisk(): void {
    if (this.file === ':memory:') return;
    try {
      const lines = readFileSync(this.file, 'utf8').split('\n').filter(Boolean).slice(-PersistentAuditLog.DISK_COMPACT_TO);
      const tmp = `${this.file}.compact.${process.pid}.tmp`;
      writeFileSync(tmp, lines.length > 0 ? `${lines.join('\n')}\n` : '', { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.file);
      this.diskLineCount = lines.length;
    } catch { /* 压实失败不阻塞审计写入 */ }
  }

  override append(e: Omit<AuditEvent, 'seq' | 'at'>): AuditEvent {
    const event = super.append(e);
    if (this.file !== ':memory:') {
      appendFileSync(this.file, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
      this.diskLineCount += 1;
      if (this.diskLineCount > PersistentAuditLog.DISK_MAX_LINES) this.compactDisk();
    }
    return event;
  }

  /** 磁盘当前行数（O(1) 计数缓存，不再每次 readFileSync 数行） */
  diskSize(): number {
    return this.file === ':memory:' ? 0 : this.diskLineCount;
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
  web_search: 'L0',
  list_skills: 'L0',
  load_skill: 'L0',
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
  feedbackFile?: string;
  workflowVersion?: string;
}

export class SuperdeskRuntime {
  readonly audit: AuditLog;
  readonly gateway: ToolGateway;
  readonly memory: MemorySystem;
  readonly feedback: FeedbackLedger;
  readonly trust: TrustBoundary;
  readonly trustPolicy: TrustPolicyStore;
  readonly trigger: TriggerRouter;
  readonly checkpoints: CheckpointLog;
  readonly workflowVersion: string;

  constructor(opts: SuperdeskRuntimeOptions = {}) {
    this.audit = new PersistentAuditLog(opts.auditFile ?? defaultAuditFile());
    this.gateway = new ToolGateway({ audit: this.audit, rules: TOOL_RULES });
    this.memory = new MemorySystem({
      file: opts.memoryFile ?? defaultMemoryFile(),
      // 生产默认带 LLM 提炼器（后台自动提炼仅走专用 utility model，未配置时自动降级规则提炼，零意外 token 开销）
      extractor: new LlmExtractStrategy({ allowMainFallback: false }),
    });
    this.feedback = new FeedbackLedger({
      file:
        opts.feedbackFile !== undefined
          ? opts.feedbackFile
          : opts.auditFile === ':memory:'
            ? ':memory:'
            : siblingDataPath('SUPERDESK_FEEDBACK_LEDGER_FILE', 'feedback-ledger.jsonl'),
    });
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
  behaviorRecord(events?: AuditEvent[]): string {
    return this.audit.render(events);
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
    feedbackFile: opts.feedbackFile ?? ':memory:',
  });
  return instance;
}

export { AuditLog } from './audit.js';
export { CheckpointLog } from './checkpoint.js';
export { ToolGateway, classifyTool } from './gateway.js';
export { MemorySystem, RuleExtractor, filterCandidates, formatMemoryInjectionLine, memoryScopeMatches } from './memory.js';
export { LlmExtractStrategy } from './memory-llm-extractor.js';
export { FeedbackLedger } from './feedback-ledger.js';
export type { FeedbackSignal, FeedbackEvent } from './feedback-ledger.js';
export { TriggerRouter, decideChannel, auditChannel } from './proactive.js';
export { TrustBoundary } from './trust.js';
export { TrustPolicyStore, TrustAutoApprover, planAutoApprovals, APPROVAL_TOOL_CATALOG } from './trust-policy.js';
export type * from './types.js';
