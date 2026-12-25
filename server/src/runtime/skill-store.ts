/**
 * R2 自进化技能库（Versioned Skill Store）—— 版本快照 + 「线上版本 / 候选提案」双指针隔离。
 *
 * 设计要点：
 * - 目录：`~/.superdesk/data/skills/`（跟随 TASKS_FILE 所在目录，测试传临时目录自动隔离）；
 *   每个技能 `<id>/SKILL.md`（当前线上内容镜像）与 `<id>/versions/v<N>.md`（不可变版本快照）。
 * - 双指针安全语义：
 *   - `latestVersion`：最新提案版本（可以是草稿，也可以是新版本提案）；
 *   - `liveVersion`：当前真正对线上 Agent 生效的版本（draft 时为 null；active 时指向已批准版本）。
 *   新提案入库时若技能已 active，**线上仍继续用旧 liveVersion**，绝不未经人审就覆盖线上手艺。
 * - 回滚不删历史：rollback(vX) 会把 vX 内容另存为 latestVersion+1 并切 liveVersion，版本链只增不减、永远可追溯。
 * - 状态机：draft（候选，不注入线上） → active（启用） ⇄ paused（暂停但保留 liveVersion）；archive 归档。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { currentTasksFile } from '../paths.js';

export type SkillStatus = 'draft' | 'active' | 'paused' | 'archived';

export interface SkillVersionInfo {
  version: number;
  at: number;
  note: string;
  sourceTaskIds: string[];
  distilledBy: 'llm' | 'template' | 'manual';
  chars: number;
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
  versions: SkillVersionInfo[];
  stats: { uses: number; lastUsedAt?: number };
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

export class SkillStore {
  private skills: Record<string, EvolvingSkill> = {};
  private readonly dir: string;

  constructor(opts: { dir?: string; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.dir = opts.dir ?? defaultSkillsDir();
    if (this.dir) {
      const file = join(this.dir, 'store.json');
      if (existsSync(file)) {
        try {
          const raw = JSON.parse(readFileSync(file, 'utf8')) as SkillStoreFile;
          if (raw?.skills && typeof raw.skills === 'object') this.skills = raw.skills;
        } catch {
          // 损坏保留原文件，以空库起步
        }
      }
    }
  }

  private readonly now: () => number;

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
    if (liveMirror) {
      const cf = join(this.skillDir(id), 'SKILL.md');
      const ctmp = `${cf}.tmp`;
      writeFileSync(ctmp, content, { encoding: 'utf8', mode: 0o600 });
      renameSync(ctmp, cf);
    }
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

  /** 读取指定版本（缺省读线上生效版本 liveVersion；读草稿预览传 opts.version='latest'） */
  readContent(id: string, opts: { version?: number | 'latest' } = {}): string | null {
    const s = this.skills[id];
    if (!s || s.status === 'archived') return null;
    const v = opts.version === 'latest' || opts.version === undefined
      ? (opts.version === 'latest' ? s.latestVersion : (s.liveVersion ?? (s.status === 'draft' ? s.latestVersion : null)))
      : opts.version;
    if (v === null) return null;
    const vf = this.versionFile(id, v);
    if (!existsSync(vf)) return null;
    try { return readFileSync(vf, 'utf8'); } catch { return null; }
  }

  /** 新建提案（或给已有技能提交新版本提案）；绝不自动覆盖线上 liveVersion */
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
  }): EvolvingSkill {
    const now = this.now();
    const name = input.name.trim().slice(0, 60) || '未命名手艺';
    const desc = input.description.trim().slice(0, 200) || name;
    const hash = createHash('sha1').update(input.content).digest('hex').slice(0, 10);
    let id = input.skillId?.trim() || '';
    if (id && !this.skills[id]) id = '';
    if (!id) {
      id = `sk_${createHash('sha1').update(`${name}:${now}:${Math.random()}`).digest('hex').slice(0, 10)}`;
    }
    const existing = this.skills[id];
    const v = existing ? existing.latestVersion + 1 : 1;
    const versionInfo: SkillVersionInfo = {
      version: v,
      at: now,
      note: (input.note ?? (existing ? '新版本候选提案' : '首次候选提案')).slice(0, 200),
      sourceTaskIds: (input.sourceTaskIds ?? []).slice(0, 20),
      distilledBy: input.distilledBy ?? 'manual',
      chars: input.content.length,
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
    // 若线上有旧 liveVersion，SKILL.md 镜像保持线上版本内容不被草稿覆盖
    if (next.liveVersion !== null && next.liveVersion !== v) {
      const liveContent = this.readVersionRaw(id, next.liveVersion);
      if (liveContent !== null) this.writeLiveMirror(id, liveContent);
    }
    this.persist();
    void hash;
    return this.get(id)!;
  }

  private readVersionRaw(id: string, v: number): string | null {
    const vf = this.versionFile(id, v);
    try { return existsSync(vf) ? readFileSync(vf, 'utf8') : null; } catch { return null; }
  }

  private writeLiveMirror(id: string, content: string): void {
    const cf = join(this.skillDir(id), 'SKILL.md');
    mkdirSync(dirname(cf), { recursive: true });
    const tmp = `${cf}.tmp`;
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, cf);
  }

  /** 人审通过：启用指定版本（缺省最新提案版本）作为线上 liveVersion */
  approve(id: string, version?: number): EvolvingSkill | null {
    const s = this.skills[id];
    if (!s) return null;
    const v = version ?? s.latestVersion;
    const content = this.readVersionRaw(id, v);
    if (content === null) return null;
    s.liveVersion = v;
    s.status = 'active';
    s.updatedAt = this.now();
    this.writeLiveMirror(id, content);
    this.persist();
    return this.get(id);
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

  /** 一键回滚：把目标版本内容复制为新版本快照并切 liveVersion（append-only 历史不丢） */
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
    s.updatedAt = this.now();
    this.writeVersionSnapshot(id, v, content, true);
    this.persist();
    return this.get(id);
  }

  /** 删除未上线的技能及其快照（active 需先暂停） */
  remove(id: string): boolean {
    const s = this.skills[id];
    if (!s || s.status === 'active') return false;
    delete this.skills[id];
    if (this.dir && existsSync(this.skillDir(id))) {
      try { rmSync(this.skillDir(id), { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
    this.persist();
    return true;
  }

  recordUse(id: string): void {
    const s = this.skills[id];
    if (!s || s.status !== 'active') return;
    s.stats.uses += 1;
    s.stats.lastUsedAt = this.now();
    this.persist();
  }

  /** 当前线上生效技能（供 SkillCatalog 合并进 list_skills / load_skill） */
  activeSkills(): Array<{ meta: EvolvingSkill; skillDir: string; content: string }> {
    const out: Array<{ meta: EvolvingSkill; skillDir: string; content: string }> = [];
    for (const s of Object.values(this.skills)) {
      if (s.status !== 'active' || s.liveVersion === null) continue;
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
