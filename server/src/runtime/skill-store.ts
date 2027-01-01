/**
 * R2 自进化技能库（Versioned Skill Store）—— 版本快照 + 「线上版本 / 候选提案」双指针隔离 + 灰度试用闭环。
 *
 * 设计要点：
 * - 目录：`~/.superdesk/data/skills/`（跟随 TASKS_FILE 所在目录，测试传临时目录自动隔离）；
 *   每个技能 `<id>/SKILL.md`（当前线上内容镜像）与 `<id>/versions/v<N>.md`（不可变版本快照）。
 * - 双指针安全语义：
 *   - `latestVersion`：最新提案版本（可以是草稿，也可以是新版本提案）；
 *   - `liveVersion`：当前真正对线上 Agent 生效的版本（draft 时为 null；active/canary 时指向已批准版本）。
 *   新提案入库时若技能已 active，**线上仍继续用旧 liveVersion**，绝不未经人审就覆盖线上手艺。
 * - 回滚不删历史：rollback(vX) 会把 vX 内容另存为 latestVersion+1 并切 liveVersion，版本链只增不减、永远可追溯。
 * - 状态机：draft（候选，不注入线上） → active（启用） / canary（小比例分桶试用，线上优先按 contextId 话题链、回退 taskId 哈希稳定分流）
 *   ⇄ paused（暂停但保留 liveVersion）；archive 归档。
 * - 灰度治理（仅产出建议，绝不自动回滚/自动转正，由人审后手动执行）：
 *   - 试用组负向人类反馈达阈值且显著高于同期对照组 → 给出「建议人工回滚或暂停」提示；
 *   - 试用组样本充足且负向率低于阈值（且不劣于对照组） → 给出「建议人工转正」提示。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readJsonFileSafe } from './safe-json.js';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { currentTasksFile } from '../paths.js';
import type { FeedbackEvent } from './feedback-ledger.js';

export type SkillStatus = 'draft' | 'active' | 'canary' | 'paused' | 'archived';

export interface SkillVersionInfo {
  version: number;
  at: number;
  note: string;
  sourceTaskIds: string[];
  distilledBy: 'llm' | 'template' | 'manual';
  chars: number;
  /** 来源模式：缺省/ success = 成功交付正向提炼；failure = 失败/点踩/验收不过的避坑红线提炼 */
  sourceKind?: 'success' | 'failure';
}

export interface SkillValidationReport {
  version: number;
  at: number;
  mode: 'simulation' | 'static' | 'harness';
  scoreBaseline: number;
  scoreCandidate: number;
  delta: number;
  tokenOverheadPct: number;
  verdict: 'pass' | 'fail';
  securityPass: boolean;
  securityIssues: string[];
  sampleTaskIds: string[];
  /** 是否属于模拟/静态回放（本系统所有回放都不真实执行外部写操作） */
  simulated: boolean;
  /** 本次沙盒回放实际模型成本估算（美元，harness 模式返回；静态/提前失败为 0） */
  costUsd?: number;
  report: string;
}

export interface EvolvingSkill {
  id: string;
  name: string;
  description: string;
  status: SkillStatus;
  ownerBots: string[];
  triggers: string[];
  createdAt: number;
  updatedAt: number;
  latestVersion: number;
  liveVersion: number | null;
  /** 进入灰度前的稳定线上版本（自动回滚目标；首次上线无旧版本则为 null） */
  previousLiveVersion?: number | null;
  canaryRatio?: number;
  usageLog?: Array<{ taskId: string; at: number }>;
  lastValidation?: SkillValidationReport;
  versions: SkillVersionInfo[];
  stats: { uses: number; praises?: number; criticisms?: number; lastUsedAt?: number };
}

interface SkillStoreFile { version: 1; skills: Record<string, EvolvingSkill> }

function defaultSkillsDir(): string {
  const tf = currentTasksFile();
  if (!tf || tf === ':memory:') return '';
  return join(dirname(tf), 'skills');
}

export function composeSkillMd(name: string, description: string, body: string): string {
  const safeDesc = description.replace(/\s+/g, ' ').replace(/"/g, "'").slice(0, 200);
  const cleanBody = body.trim();
  return `---\nname: ${name.replace(/\n/g, ' ').slice(0, 60)}\ndescription: "${safeDesc}"\n---\n\n${cleanBody}\n`;
}

/** 稳定字符串哈希（FNV-1a 32 位）—— 同一任务对同一技能的分桶结果恒定，不随刷新抖动 */
export function stableBucketHash(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export class SkillStore {
  private skills: Record<string, EvolvingSkill> = {};
  private readonly dir: string;

  constructor(opts: { dir?: string; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.dir = opts.dir ?? defaultSkillsDir();
    if (this.dir) {
      const file = join(this.dir, 'store.json');
      // 损坏时 readJsonFileSafe 先把原文件改名隔离为 .corrupt-<ts>.bak，防止空库下次写入覆盖唯一索引副本
      const res = readJsonFileSafe(file);
      if (res.ok) {
        const raw = res.raw as SkillStoreFile;
        if (raw?.skills && typeof raw.skills === 'object') this.skills = raw.skills;
      }
    }
  }

  private readonly now: () => number;

  /** 技能库根目录（纯内存 store 时为空串）；供同目录派生数据如评测集文件定位使用 */
  get rootDir(): string {
    return this.dir;
  }

  private persist(): void {
    if (!this.dir) return;
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, 'store.json');
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, skills: this.skills } satisfies SkillStoreFile, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  }

  private skillDir(id: string): string {
    return join(this.dir, id);
  }

  private versionFile(id: string, v: number): string {
    return join(this.skillDir(id), 'versions', `v${v}.md`);
  }

  private writeVersionSnapshot(id: string, v: number, content: string, liveMirror: boolean): void {
    mkdirSync(join(this.skillDir(id), 'versions'), { recursive: true });
    const vf = this.versionFile(id, v);
    const tmp = `${vf}.tmp`;
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, vf);
    if (liveMirror) this.writeLiveMirror(id, content);
  }

  private writeLiveMirror(id: string, content: string): void {
    const cf = join(this.skillDir(id), 'SKILL.md');
    mkdirSync(dirname(cf), { recursive: true });
    const tmp = `${cf}.tmp`;
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, cf);
  }

  private readVersionRaw(id: string, v: number): string | null {
    const vf = this.versionFile(id, v);
    try { return existsSync(vf) ? readFileSync(vf, 'utf8') : null; } catch { return null; }
  }

  list(opts: { includeArchived?: boolean } = {}): EvolvingSkill[] {
    return Object.values(this.skills)
      .filter((s) => opts.includeArchived || s.status !== 'archived')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => ({ ...s, versions: s.versions.map((v) => ({ ...v })), stats: { ...s.stats } }));
  }

  get(id: string): EvolvingSkill | null {
    const s = this.skills[id];
    return s ? { ...s, versions: s.versions.map((v) => ({ ...v })), stats: { ...s.stats } } : null;
  }

  readContent(id: string, opts: { version?: number | 'latest' } = {}): string | null {
    const s = this.skills[id];
    if (!s || s.status === 'archived') return null;
    const v = opts.version === 'latest' || opts.version === undefined
      ? (opts.version === 'latest' ? s.latestVersion : (s.liveVersion ?? (s.status === 'draft' ? s.latestVersion : null)))
      : opts.version;
    if (v === null) return null;
    return this.readVersionRaw(id, v);
  }

  saveProposal(input: {
    skillId?: string;
    name: string;
    description: string;
    content: string;
    ownerBots?: string[];
    triggers?: string[];
    sourceTaskIds?: string[];
    note?: string;
    distilledBy?: 'llm' | 'template' | 'manual';
    sourceKind?: 'success' | 'failure';
  }): EvolvingSkill {
    const now = this.now();
    const name = input.name.trim().slice(0, 60) || '未命名手艺';
    const desc = input.description.trim().slice(0, 200) || name;
    let id = input.skillId?.trim() || '';
    if (id && !this.skills[id]) id = '';
    if (!id) id = `sk_${createHash('sha1').update(`${name}:${now}:${Math.random()}`).digest('hex').slice(0, 10)}`;

    const existing = this.skills[id];
    const v = existing ? existing.latestVersion + 1 : 1;
    const versionInfo: SkillVersionInfo = {
      version: v,
      at: now,
      note: (input.note ?? (existing ? '新版本候选提案' : '首次候选提案')).slice(0, 200),
      sourceTaskIds: (input.sourceTaskIds ?? []).slice(0, 20),
      distilledBy: input.distilledBy ?? 'manual',
      chars: input.content.length,
      ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
    };
    const next: EvolvingSkill = existing
      ? {
          ...existing,
          name,
          description: desc,
          ownerBots: input.ownerBots ?? existing.ownerBots,
          triggers: (input.triggers ?? existing.triggers).map((t) => t.trim()).filter(Boolean).slice(0, 12),
          latestVersion: v,
          updatedAt: now,
          versions: [...existing.versions, versionInfo],
        }
      : {
          id,
          name,
          description: desc,
          status: 'draft',
          ownerBots: (input.ownerBots ?? []).slice(0, 10),
          triggers: (input.triggers ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 12),
          createdAt: now,
          updatedAt: now,
          latestVersion: 1,
          liveVersion: null,
          versions: [versionInfo],
          stats: { uses: 0 },
        };
    this.skills[id] = next;
    this.writeVersionSnapshot(id, v, input.content, next.liveVersion === null || next.liveVersion === v);
    if (next.liveVersion !== null && next.liveVersion !== v) {
      const liveContent = this.readVersionRaw(id, next.liveVersion);
      if (liveContent !== null) this.writeLiveMirror(id, liveContent);
    }
    this.persist();
    return this.get(id)!;
  }

  setValidation(id: string, report: SkillValidationReport): EvolvingSkill | null {
    const s = this.skills[id];
    if (!s) return null;
    s.lastValidation = report;
    this.persist();
    return this.get(id);
  }

  /** 人审通过：启用指定版本（支持传数字版本号，或对象 { version, canary, ratio }） */
  approve(id: string, versionOrOpts?: number | { version?: number; canary?: boolean; ratio?: number }): EvolvingSkill | null {
    const s = this.skills[id];
    if (!s) return null;
    const opts = typeof versionOrOpts === 'object' && versionOrOpts !== null ? versionOrOpts : { version: versionOrOpts };
    const v = opts.version ?? s.latestVersion;
    const content = this.readVersionRaw(id, v);
    if (content === null) return null;
    const prevLive = s.liveVersion;
    s.liveVersion = v;
    if (opts.canary) {
      s.status = 'canary';
      s.canaryRatio = Math.max(0.05, Math.min(0.9, opts.ratio ?? 0.2));
      s.previousLiveVersion = prevLive !== v ? prevLive : (s.previousLiveVersion ?? null);
      s.usageLog = [];
    } else {
      s.status = 'active';
      s.previousLiveVersion = null;
    }
    s.updatedAt = this.now();
    this.writeLiveMirror(id, content);
    this.persist();
    return this.get(id);
  }

  inCanaryBucket(id: string, taskKey: string): boolean {
    const s = this.skills[id];
    if (!s || s.status !== 'canary') return true;
    const ratio = s.canaryRatio ?? 0.2;
    return stableBucketHash(`${id}:${taskKey}`) % 100 < Math.round(ratio * 100);
  }

  pause(id: string): EvolvingSkill | null {
    const s = this.skills[id];
    if (!s || s.status === 'archived') return null;
    s.status = 'paused';
    s.updatedAt = this.now();
    this.persist();
    return this.get(id);
  }

  archive(id: string): EvolvingSkill | null {
    const s = this.skills[id];
    if (!s) return null;
    s.status = 'archived';
    s.liveVersion = null;
    s.updatedAt = this.now();
    const cf = join(this.skillDir(id), 'SKILL.md');
    if (existsSync(cf)) { try { rmSync(cf); } catch { /* 忽略 */ } }
    this.persist();
    return this.get(id);
  }

  rollback(id: string, targetVersion: number): EvolvingSkill | null {
    const s = this.skills[id];
    if (!s) return null;
    const content = this.readVersionRaw(id, targetVersion);
    if (content === null) return null;
    const v = s.latestVersion + 1;
    s.versions.push({
      version: v,
      at: this.now(),
      note: `回滚自 v${targetVersion}`,
      sourceTaskIds: [],
      distilledBy: 'manual',
      chars: content.length,
    });
    s.latestVersion = v;
    s.liveVersion = v;
    s.status = 'active';
    s.previousLiveVersion = null;
    s.updatedAt = this.now();
    this.writeVersionSnapshot(id, v, content, true);
    this.persist();
    return this.get(id);
  }

  remove(id: string): boolean {
    const s = this.skills[id];
    if (!s || s.status === 'active' || s.status === 'canary') return false;
    delete this.skills[id];
    if (this.dir && existsSync(this.skillDir(id))) {
      try { rmSync(this.skillDir(id), { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
    this.persist();
    return true;
  }

  recordUse(id: string, taskId?: string): void {
    const s = this.skills[id];
    if (!s || (s.status !== 'active' && s.status !== 'canary')) return;
    s.stats.uses += 1;
    s.stats.lastUsedAt = this.now();
    if (taskId) {
      const log = (s.usageLog ?? []).filter((x) => x.taskId !== taskId);
      log.push({ taskId, at: this.now() });
      s.usageLog = log.slice(-60);
    }
    this.persist();
  }

  /**
   * 人工参考建议专用（不驱动任何引擎状态变更）：自动进化引擎的自动转正/回滚判据统一在 `canary-guard.ts` 执行。
   * 本方法只产出「建议人工审阅」的提示文案，供背景任务推送给人看，绝不直接修改手艺状态。
   * 口径：对比试用组（usageLog 中真实加载过的任务）与同期对照组的人类赞/踩/插话率，样本 ≥10 才建议处理。
   * - 对比试用组（usageLog 中真实加载过的任务）与同期对照组（未加载该手艺的其它任务）的人类赞/踩/插话率；
   * - 样本量、对照组基线与相对恶化幅度同时满足保守门槛时才输出「建议人工处理」，由主人在手艺库一键确认回滚/转正；
   * - 这样彻底避免「3 条点踩误杀好手艺」与「同链任务连坐」。
   */
  evaluateCanary(feedbackEvents: FeedbackEvent[]): string[] {
    const advisories: string[] = [];
    const humanSignals = new Set(['task_praised', 'task_criticized', 'task_steered']);
    const byTask = new Map<string, FeedbackEvent[]>();
    for (const e of feedbackEvents) {
      if (!humanSignals.has(e.signal)) continue;
      const arr = byTask.get(e.taskId) ?? [];
      arr.push(e);
      byTask.set(e.taskId, arr);
    }
    const lastHumanSignal = (taskId: string): string | undefined => {
      const evs = (byTask.get(taskId) ?? []).sort((a, b) => a.at - b.at);
      return evs[evs.length - 1]?.signal;
    };

    for (const s of Object.values(this.skills)) {
      if (s.status !== 'canary') continue;
      const taskIds = [...new Set((s.usageLog ?? []).map((x) => x.taskId))];
      const treatSet = new Set(taskIds);
      const rateOf = (ids: string[]): { pos: number; neg: number } => {
        let pos = 0;
        let neg = 0;
        for (const tid of ids) {
          const sig = lastHumanSignal(tid);
          if (!sig) continue;
          if (sig === 'task_praised') pos += 1;
          else neg += 1;
        }
        return { pos, neg };
      };
      const t = rateOf(taskIds);
      const allHumanTaskIds = [...byTask.keys()].filter((tid) => !treatSet.has(tid));
      const c = rateOf(allHumanTaskIds);
      const tDec = t.pos + t.neg;
      const cDec = c.pos + c.neg;
      const tNegRate = tDec > 0 ? t.neg / tDec : 0;
      const cNegRate = cDec > 0 ? c.neg / cDec : 0;

      if (tDec >= 10 && tNegRate >= 0.4 && (cDec >= 10 ? tNegRate - cNegRate >= 0.1 : tNegRate >= 0.6)) {
        const diffPct = cDec >= 10 ? `，对照组负向率 ${Math.round(cNegRate * 100)}%（${c.neg}/${cDec}），相对高 ${Math.round((tNegRate - cNegRate) * 100)}pp` : '（对照组样本尚不足 10 条）';
        advisories.push(
          `灰度手艺「${s.name}」负向人类反馈偏高：试用组 ${t.neg}/${tDec}（${Math.round(tNegRate * 100)}%）${diffPct}。建议人工审阅后手动回滚或暂停（系统不自动回滚，防止小样本误杀）。`,
        );
      } else if (tDec >= 20 && tNegRate < 0.15 && (cDec >= 10 ? tNegRate <= cNegRate + 0.05 : true)) {
        advisories.push(
          `灰度手艺「${s.name}」试用反馈较稳：${tDec} 次人类反馈负向率 ${Math.round(tNegRate * 100)}%${cDec >= 10 ? `（对照组 ${Math.round(cNegRate * 100)}%）` : ''}。如认可可手动转正为正式启用（系统不自动转正）。`,
        );
      }
    }
    return advisories;
  }

  /** 技能盘点建议（不自动删除/合并，只给用户可一键处理的提示）：长期未使用 + 触发词高度重叠 */
  consolidationSuggestions(): { unused: Array<{ id: string; name: string }>; overlapping: Array<{ aId: string; aName: string; bId: string; bName: string; sharedTriggers: string[] }> } {
    const now = this.now();
    const all = Object.values(this.skills).filter((s) => s.status !== 'archived');
    const unused = all
      .filter((s) => (s.status === 'active' || s.status === 'paused') && s.stats.uses === 0 && now - s.createdAt > 14 * 24 * 3600 * 1000)
      .map((s) => ({ id: s.id, name: s.name }));
    const overlapping: Array<{ aId: string; aName: string; bId: string; bName: string; sharedTriggers: string[] }> = [];
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const a = all[i]!;
        const b = all[j]!;
        const shared = a.triggers.filter((t) => t && b.triggers.includes(t));
        if (shared.length >= 2) overlapping.push({ aId: a.id, aName: a.name, bId: b.id, bName: b.name, sharedTriggers: shared.slice(0, 5) });
      }
    }
    return { unused, overlapping: overlapping.slice(0, 10) };
  }

  /** 当前对线上开放的技能（active + canary；分桶判断在 readSkill 时按调用方传入的 bucketKey/contextId 或 taskId 执行） */
  activeSkills(): Array<{ meta: EvolvingSkill; skillDir: string; content: string }> {
    const out: Array<{ meta: EvolvingSkill; skillDir: string; content: string }> = [];
    for (const s of Object.values(this.skills)) {
      if ((s.status !== 'active' && s.status !== 'canary') || s.liveVersion === null) continue;
      const content = this.readVersionRaw(s.id, s.liveVersion);
      if (!content) continue;
      out.push({ meta: this.get(s.id)!, skillDir: this.skillDir(s.id), content });
    }
    return out;
  }

  skillFolderPath(id: string): string {
    return this.skillDir(id);
  }
}

let singleton: SkillStore | null = null;
let singletonDirKey = '';
export function skillStore(): SkillStore {
  const dir = defaultSkillsDir();
  if (!singleton || singletonDirKey !== dir) {
    singleton = new SkillStore({ dir });
    singletonDirKey = dir;
  }
  return singleton;
}

export function resetSkillStoreForTest(dir?: string): SkillStore {
  singleton = new SkillStore({ dir: dir ?? '' });
  singletonDirKey = dir ?? defaultSkillsDir();
  return singleton;
}
