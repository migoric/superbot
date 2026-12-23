/**
 * 按工具逐项显式放权（信任梯度）—— 只有用户亲手确认开启的工具，才允许免审批自动批准。
 *
 * 纪律：
 *   ① 默认空集：未显式开启的任何工具（包括未知工具、L3 禁止工具）一律照常挂起等人批；
 *   ② 只允许目录里的三类真实 `approval: 'required'` 工具被放权，L3 与拼错的工具名直接拒写；
 *   ③ 放权配置落盘（跟随 tasks 目录，可用 SUPERDESK_TRUST 覆盖），重启不丢；
 *   ④ 自动批准走 agentia 原生 `AsyncRunner.approve`（decidedBy = 'trust-policy'），
 *      部分挂起只批已放权的 id，未放权的继续挂起等人工；
 *   ⑤ 每次放权/收回与每次自动批准都写 append-only 审计，只有 approve 成功才记自动批准。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AuditLog } from './audit.js';
import type { RiskLevel } from './types.js';

export interface ApprovalToolCandidate {
  name: string;
  label: string;
  description: string;
  warning: string;
  level: RiskLevel;
}

/** superdesk 中全部声明了 `approval: 'required'` 的工具（都在 TOOL_RULES 中标为 L2） */
export const APPROVAL_TOOL_CATALOG: readonly ApprovalToolCandidate[] = [
  {
    name: 'screen_click',
    label: '点击屏幕元素',
    description: '在 Mac 前台窗口点击按钮、链接等控件',
    warning: '开启后，小助判断要点的位置会直接点下去，不再逐次问你。若前台窗口不对，可能误触。',
    level: 'L2',
  },
  {
    name: 'screen_set_text',
    label: '向输入框写入文本',
    description: '在 Mac 前台窗口的输入框里填入文字',
    warning: '开启后，会直接向前台输入框填入模型生成的文字，不再逐次给你过目。',
    level: 'L2',
  },
  {
    name: 'claude_code',
    label: 'Claude Code 改代码跑命令',
    description: '让本机 Claude Code 在项目目录改文件、执行命令',
    warning: '开启后，edit 模式会直接修改项目文件并运行 shell 命令，不再逐次等你点头。请只在你信任当前任务流时开启。',
    level: 'L2',
  },
];

const CATALOG_NAMES = new Set(APPROVAL_TOOL_CATALOG.map((t) => t.name));

export interface TrustPolicySnapshot {
  autoApprove: string[];
  updatedAt: number;
}

export class TrustPolicyStore {
  private readonly file: string;
  private readonly now: () => number;
  private readonly enabled = new Set<string>();
  private updatedAt = 0;

  constructor(opts: { file?: string; now?: () => number } = {}) {
    const tasksFile = process.env.SUPERDESK_TASKS ?? '.superdesk/tasks.jsonl';
    this.file =
      opts.file ??
      process.env.SUPERDESK_TRUST ??
      (tasksFile === ':memory:' ? ':memory:' : `${dirname(tasksFile)}/trust-policy.json`);
    this.now = opts.now ?? Date.now;

    if (this.file !== ':memory:' && existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<TrustPolicySnapshot>;
        for (const name of Array.isArray(parsed.autoApprove) ? parsed.autoApprove : []) {
          if (typeof name === 'string' && CATALOG_NAMES.has(name)) this.enabled.add(name);
        }
        this.updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : this.now();
      } catch {
        // 文件损坏按空集启动（宁可多让人批一次，绝不带着来路不明的放权启动）
      }
    }
  }

  list(): string[] {
    return APPROVAL_TOOL_CATALOG.filter((t) => this.enabled.has(t.name)).map((t) => t.name);
  }

  isAutoApproved(toolName: string): boolean {
    return CATALOG_NAMES.has(toolName) && this.enabled.has(toolName);
  }

  setAutoApprove(tool: string, enabled: boolean): TrustPolicySnapshot {
    if (typeof tool !== 'string' || !CATALOG_NAMES.has(tool)) {
      throw new Error(`工具「${String(tool)}」不在可放权清单里（只支持三类需审批的 L2 工具）`);
    }
    if (enabled) this.enabled.add(tool);
    else this.enabled.delete(tool);
    this.updatedAt = this.now();
    this.save();
    return this.snapshot();
  }

  snapshot(): TrustPolicySnapshot {
    return { autoApprove: this.list(), updatedAt: this.updatedAt };
  }

  policyPayload() {
    const auto = this.list();
    return {
      autoApprove: auto,
      candidates: APPROVAL_TOOL_CATALOG.map((c) => ({
        ...c,
        autoApprove: this.enabled.has(c.name),
      })),
    };
  }

  private save(): void {
    if (this.file === ':memory:') return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.snapshot(), null, 2), 'utf8');
    renameSync(tmp, this.file);
  }
}

export interface PlannedToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface ToolUseBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

/**
 * 纯函数：从挂起记录的 spec.messages 里定位待决 tool_use，挑出「已放权且尚未决定」的项。
 * 任何找不到工具名 / 未在放权清单里的调用一律不碰（留给人工）。
 */
export function planAutoApprovals(
  rec: {
    status?: string;
    suspendedReason?: string;
    pendingApprovals?: string[];
    approvals?: Record<string, { approved?: boolean; requestedAt?: number }>;
    suspendedSince?: number;
    spec?: { messages?: Array<{ role?: string; content?: unknown }> };
  },
  isTrusted: (toolName: string) => boolean,
): { decisions: Record<string, { approved: boolean; reason?: string }>; calls: PlannedToolCall[] } {
  if (rec.status !== 'suspended' || rec.suspendedReason !== 'approval') {
    return { decisions: {}, calls: [] };
  }
  const pending = rec.pendingApprovals ?? [];
  if (pending.length === 0) return { decisions: {}, calls: [] };

  const byId = new Map<string, { name: string; input: Record<string, unknown> }>();
  for (const m of rec.spec?.messages ?? []) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const b of m.content as ToolUseBlock[]) {
      if (b && b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
        const input = b.input && typeof b.input === 'object' && !Array.isArray(b.input)
          ? (b.input as Record<string, unknown>)
          : {};
        byId.set(b.id, { name: b.name, input });
      }
    }
  }

  const decisions: Record<string, { approved: boolean; reason?: string }> = {};
  const calls: PlannedToolCall[] = [];
  for (const id of pending) {
    const info = byId.get(id);
    if (!info || !isTrusted(info.name)) continue;
    const existing = rec.approvals?.[id];
    const stale =
      existing !== undefined &&
      rec.suspendedSince !== undefined &&
      existing.requestedAt !== undefined &&
      existing.requestedAt !== rec.suspendedSince;
    if (existing !== undefined && !stale) continue;
    decisions[id] = { approved: true, reason: `命中你的免审批放权：${info.name}` };
    calls.push({ id, name: info.name, input: info.input });
  }
  return { decisions, calls };
}

function summarizeInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input).slice(0, 6)) {
    out[k] = typeof v === 'string' && v.length > 120 ? `${v.slice(0, 120)}…` : v;
  }
  return out;
}

/** 后台自动批准器：串行 tick + 单任务在飞锁 + approve 成功后才落审计 */
export class TrustAutoApprover {
  private running = false;
  private readonly inFlight = new Set<string>();
  private lastPokeAt = 0;

  constructor(
    private readonly deps: {
      store: {
        list(): Promise<Array<Record<string, unknown>>> | Array<Record<string, unknown>>;
        get(taskId: string): Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
      };
      approve(
        taskId: string,
        decisions: Record<string, { approved: boolean; reason?: string }>,
        opts: { decidedBy: string },
      ): Promise<unknown>;
      policy: TrustPolicyStore;
      audit: AuditLog;
    },
  ) {}

  /** 立即扫一轮（并发调用合并，不重叠） */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const all = await this.deps.store.list();
      for (const rec of all) {
        if (rec.status === 'suspended' && rec.suspendedReason === 'approval') {
          await this.approveOne(String(rec.taskId ?? ''));
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** 高频读接口（如 /tasks/:id）触发的轻推：500ms 内最多起一轮后台 tick */
  poke(): void {
    const now = Date.now();
    if (now - this.lastPokeAt < 500) return;
    this.lastPokeAt = now;
    void this.tick().catch(() => undefined);
  }

  private async approveOne(taskId: string): Promise<void> {
    if (!taskId || this.inFlight.has(taskId)) return;
    if (this.deps.policy.list().length === 0) return;
    this.inFlight.add(taskId);
    try {
      // 纯读 store.get 重新拿最新快照，不触发 poll 的惰性超时等副作用
      const fresh = await this.deps.store.get(taskId);
      if (!fresh) return;
      const { decisions, calls } = planAutoApprovals(
        fresh as Parameters<typeof planAutoApprovals>[0],
        (name) => this.deps.policy.isAutoApproved(name),
      );
      if (calls.length === 0) return;

      await this.deps.approve(taskId, decisions, { decidedBy: 'trust-policy' });

      const names = calls.map((c) => c.name);
      const labelOf = (n: string) => APPROVAL_TOOL_CATALOG.find((c) => c.name === n)?.label ?? n;
      this.deps.audit.append({
        traceId: taskId,
        actor: 'system',
        action: `按放权自动批准：${calls.map((c) => labelOf(c.name)).join('、')}`,
        decision: 'allow',
        level: 'L2',
        detail: {
          reason: '这些工具已由你显式开启免审批放权；同批未放权的操作仍留在待审批里',
          autoApproved: true,
          decidedBy: 'trust-policy',
          toolNames: names,
          calls: calls.map((c) => ({ id: c.id, tool: c.name, input: summarizeInput(c.input) })),
          remainingPendingIds: Math.max(0, ((fresh.pendingApprovals as string[] | undefined) ?? []).length - calls.length),
        },
      });
    } catch {
      // 与人工 /approve 抢同一批决定时 agentia 可能抛 409（已不在挂起态）—— 不记假审计，下一轮再看
    } finally {
      this.inFlight.delete(taskId);
    }
  }
}
