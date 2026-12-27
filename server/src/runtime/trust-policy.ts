import { TASKS_FILE } from '../paths.js';

/**
 * 按工具逐项显式放权（信任梯度）—— 只有用户亲手确认开启的工具/目录，才允许免审批自动批准。
 *
 * 纪律：
 *   ① 默认空集：未显式开启的任何工具（包括未知工具、L3 禁止工具）一律照常挂起等人批；
 *   ② 只允许目录里的三类真实 `approval: 'required'` 工具被放权，L3 与拼错的工具名直接拒写；
 *   ③ `code_agent`（多引擎编程工具）必须按项目目录（绝对路径 cwd）逐项放权，精确匹配目录本身，子目录与其他目录不连带；
 *   ④ 放权配置落盘（跟随 tasks 目录，可用 SUPERDESK_TRUST 覆盖），重启不丢；
 *   ⑤ 自动批准走 agentia 原生 `AsyncRunner.approve`（decidedBy = 'trust-policy'），
 *      部分挂起只批已放权的项，未放权项继续挂起等人工；
 *   ⑥ 每次放权/收回与每次自动批准都写 append-only 审计，只有 approve 成功才记自动批准。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readJsonFileSafe } from './safe-json.js';
import { dirname, isAbsolute, resolve } from 'node:path';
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
    warning: '开启后，中枢判断要点的位置会直接点下去，不再逐次问你。若前台窗口不对，可能误触。',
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
    name: 'code_agent',
    label: '编程 Agent 改代码跑命令',
    description: '按项目目录放权：对勾选目录里的编程任务（Claude Code / Codex / Kimi / DeepSeek 等引擎）自动批准',
    warning: '开启后，该目录下的 edit 编程任务会直接修改文件并运行 shell 命令（不区分具体编程引擎），不再逐次等你点头。',
    level: 'L2',
  },
];

const CATALOG_NAMES = new Set(APPROVAL_TOOL_CATALOG.map((t) => t.name));

import { normalizeCwd } from '../lib/path-utils.js';
export { normalizeCwd };

export interface TrustPolicySnapshot {
  autoApprove: string[];
  codeCwds: string[];
  /** 兼容旧版前端的字段别名（与 codeCwds 同值） */
  claudeCodeCwds: string[];
  /** 临时放权到期时间戳（ms）：key 为工具名或 `code_agent@<normCwd>`，仅在未过期时出现 */
  tempGrants?: Record<string, number>;
  updatedAt: number;
}

export interface TrustProjectsInput {
  projects?: Array<{ name: string; path: string }>;
}

export class TrustPolicyStore {
  private readonly file: string;
  private readonly now: () => number;
  /** 非目录维度的全局放权工具（screen_click / screen_set_text） */
  private readonly enabled = new Set<string>();
  /** code_agent 编程放权的绝对项目目录集合（精确匹配 cwd） */
  private readonly codeCwds = new Set<string>();
  /** 临时放权：key = 工具名或 `code_agent@${normCwd}`，value = 到期时间戳 */
  private readonly tempGrants = new Map<string, number>();
  private updatedAt = 0;

  constructor(opts: { file?: string; now?: () => number } = {}) {
    const tasksFile = TASKS_FILE;
    this.file =
      opts.file ??
      process.env.SUPERDESK_TRUST ??
      (tasksFile === ':memory:' ? ':memory:' : `${dirname(tasksFile)}/trust-policy.json`);
    this.now = opts.now ?? Date.now;

    if (this.file !== ':memory:') {
      // 损坏文件先隔离为 .corrupt-*.bak 保留现场，再以空放权 fail-closed 启动（不带着来路不明的放权跑，也不覆盖原证据）
      const res = readJsonFileSafe(this.file);
      if (res.ok) {
        const parsed = res.raw as Partial<TrustPolicySnapshot>;
        for (const name of Array.isArray(parsed.autoApprove) ? parsed.autoApprove : []) {
          // 编程工具（含历史裸 claude_code / code_agent 布尔放权）不迁移成全目录放行，宁可回到人工确认
          if (typeof name === 'string' && CATALOG_NAMES.has(name) && name !== 'code_agent') this.enabled.add(name);
        }
        // 目录集合优先读新字段 codeCwds，回退读旧字段 claudeCodeCwds，老配置无损迁移
        const rawCwds = Array.isArray(parsed.codeCwds) ? parsed.codeCwds : Array.isArray(parsed.claudeCodeCwds) ? parsed.claudeCodeCwds : [];
        for (const cwd of rawCwds) {
          if (typeof cwd === 'string' && isAbsolute(cwd.trim())) this.codeCwds.add(normalizeCwd(cwd));
        }
        if (parsed.tempGrants && typeof parsed.tempGrants === 'object' && !Array.isArray(parsed.tempGrants)) {
          const now = this.now();
          for (const [k, exp] of Object.entries(parsed.tempGrants)) {
            if (typeof exp === 'number' && exp > now) {
              const tool = k.startsWith('code_agent@') ? 'code_agent' : k;
              if (CATALOG_NAMES.has(tool)) this.tempGrants.set(k, exp);
            }
          }
        }
        this.updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : this.now();
      }
    }
  }

  private tempKey(tool: string, cwd?: string): string {
    return tool === 'code_agent' && cwd ? `code_agent@${normalizeCwd(cwd)}` : tool;
  }

  private pruneTemp(): void {
    const now = this.now();
    for (const [k, exp] of this.tempGrants) {
      if (exp <= now) this.tempGrants.delete(k);
    }
  }

  /** 当前至少有一条生效放权规则的工具名（含临时放权；code_agent 仅在放了 ≥1 个目录时出现） */
  list(): string[] {
    this.pruneTemp();
    const hasTempCode = [...this.tempGrants.keys()].some((k) => k.startsWith('code_agent@'));
    return APPROVAL_TOOL_CATALOG.filter((t) =>
      t.name === 'code_agent'
        ? this.codeCwds.size > 0 || hasTempCode
        : this.enabled.has(t.name) || this.tempGrants.has(t.name),
    ).map((t) => t.name);
  }

  codeDirs(): string[] {
    this.pruneTemp();
    const all = new Set<string>(this.codeCwds);
    for (const k of this.tempGrants.keys()) {
      if (k.startsWith('code_agent@')) all.add(k.slice('code_agent@'.length));
    }
    return Array.from(all).sort((a, b) => a.localeCompare(b));
  }

  isAutoApproved(toolName: string, input?: Record<string, unknown>): boolean {
    this.pruneTemp();
    if (toolName === 'code_agent') {
      const raw = input?.cwd;
      if (typeof raw !== 'string' || !isAbsolute(raw.trim())) return false;
      const norm = normalizeCwd(raw);
      return this.codeCwds.has(norm) || (this.tempGrants.get(`code_agent@${norm}`) ?? 0) > this.now();
    }
    return (
      CATALOG_NAMES.has(toolName) &&
      (this.enabled.has(toolName) || (this.tempGrants.get(toolName) ?? 0) > this.now())
    );
  }

  setAutoApprove(tool: string, enabled: boolean, cwd?: string): TrustPolicySnapshot {
    if (typeof tool !== 'string' || !CATALOG_NAMES.has(tool)) {
      throw new Error(`工具「${String(tool)}」不在可放权清单里（只支持三类需审批的 L2 工具）`);
    }
    if (tool === 'code_agent') {
      if (typeof cwd !== 'string' || !isAbsolute(cwd.trim())) {
        throw new Error('编程任务放权必须指定项目目录的绝对路径 cwd（不支持全目录一刀切放权）');
      }
      const norm = normalizeCwd(cwd);
      if (enabled) this.codeCwds.add(norm);
      else this.codeCwds.delete(norm);
      this.tempGrants.delete(this.tempKey(tool, norm));
    } else if (enabled) {
      this.enabled.add(tool);
      this.tempGrants.delete(tool);
    } else {
      this.enabled.delete(tool);
      this.tempGrants.delete(tool);
    }
    this.updatedAt = this.now();
    this.save();
    return this.snapshot();
  }

  /** 临时放权（如「仅 30 分钟免批」）：到期后 isAutoApproved 自动回落为 false，无需人工收回 */
  grantTemp(tool: string, cwd: string | undefined, ttlMs: number): TrustPolicySnapshot {
    if (typeof tool !== 'string' || !CATALOG_NAMES.has(tool)) {
      throw new Error(`工具「${String(tool)}」不在可放权清单里（只支持三类需审批的 L2 工具）`);
    }
    if (!Number.isFinite(ttlMs) || ttlMs < 60_000 || ttlMs > 24 * 60 * 60 * 1000) {
      throw new Error('临时放权时长须在 1 分钟到 24 小时之间');
    }
    if (tool === 'code_agent') {
      if (typeof cwd !== 'string' || !isAbsolute(cwd.trim())) {
        throw new Error('编程任务放权必须指定项目目录的绝对路径 cwd');
      }
      this.tempGrants.set(this.tempKey(tool, cwd), this.now() + ttlMs);
    } else {
      this.tempGrants.set(tool, this.now() + ttlMs);
    }
    this.updatedAt = this.now();
    this.save();
    return this.snapshot();
  }

  snapshot(): TrustPolicySnapshot {
    this.pruneTemp();
    // 落盘的 autoApprove / codeCwds 只存永久放权！临时放权单独存 tempGrants，
    // 否则重启回放时 temp 项会被当作永久放权写进 enabled/codeCwds 集合，到期也不失效。
    const permDirs = Array.from(this.codeCwds).sort((a, b) => a.localeCompare(b));
    const permAuto = APPROVAL_TOOL_CATALOG.filter((t) =>
      t.name === 'code_agent' ? permDirs.length > 0 : this.enabled.has(t.name),
    ).map((t) => t.name);
    const temp: Record<string, number> = {};
    for (const [k, exp] of this.tempGrants) temp[k] = exp;
    return {
      autoApprove: permAuto,
      codeCwds: permDirs,
      claudeCodeCwds: permDirs,
      ...(Object.keys(temp).length > 0 ? { tempGrants: temp } : {}),
      updatedAt: this.updatedAt,
    };
  }

  policyPayload(extra: TrustProjectsInput = {}) {
    this.pruneTemp();
    const dirs = this.codeDirs();
    const tempRecord = this.snapshot().tempGrants ?? {};
    return {
      autoApprove: this.list(),
      codeCwds: dirs,
      claudeCodeCwds: dirs,
      tempGrants: tempRecord,
      projects: extra.projects ?? [],
      candidates: APPROVAL_TOOL_CATALOG.map((c) => ({
        ...c,
        autoApprove: this.isAutoApproved(c.name) || (c.name === 'code_agent' && this.codeDirs().some((d) => this.isAutoApproved('code_agent', { cwd: d }))),
        ...(c.name === 'code_agent' ? { cwds: this.codeDirs() } : {}),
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
 * 判定函数拿到工具名与入参（code_agent 据此比对 cwd 是否在放权目录内）；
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
  isTrusted: (toolName: string, input: Record<string, unknown>) => boolean,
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
    if (!info || !isTrusted(info.name, info.input)) continue;
    const existing = rec.approvals?.[id];
    const stale =
      existing !== undefined &&
      rec.suspendedSince !== undefined &&
      existing.requestedAt !== undefined &&
      existing.requestedAt !== rec.suspendedSince;
    if (existing !== undefined && !stale) continue;
    const reason =
      info.name === 'code_agent' && typeof info.input.cwd === 'string'
        ? `命中你的免审批放权：code_agent（限定目录 ${normalizeCwd(info.input.cwd)}）`
        : `命中你的免审批放权：${info.name}`;
    decisions[id] = { approved: true, reason };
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
        (name, input) => this.deps.policy.isAutoApproved(name, input),
      );
      if (calls.length === 0) return;

      await this.deps.approve(taskId, decisions, { decidedBy: 'trust-policy' });

      const labelOf = (n: string) => APPROVAL_TOOL_CATALOG.find((c) => c.name === n)?.label ?? n;
      this.deps.audit.append({
        traceId: taskId,
        actor: 'system',
        action: `按放权自动批准：${calls.map((c) => labelOf(c.name)).join('、')}`,
        decision: 'allow',
        level: 'L2',
        detail: {
          reason: '这些工具/目录已由你显式开启免审批放权；未放权的操作与目录仍留在待审批里',
          autoApproved: true,
          decidedBy: 'trust-policy',
          toolNames: Array.from(new Set(calls.map((c) => c.name))),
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
