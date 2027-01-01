/**
 * 统一按需技能目录（SkillCatalog / SkillProvider）：
 * 合并两类技能来源，供 list_skills / load_skill 工具与系统提示摘要共用：
 * 1) 本机 Claude Code 技能目录（只读）：`~/.claude/skills/<name>/SKILL.md`（可用 SUPERDESK_CLAUDE_SKILLS_DIR 覆盖）；
 *    - 只列 frontmatter 里的 name + description（每个技能约 30–60 token），绝不把全文一次性灌进上下文；
 *    - 只有 load_skill 命中时才读取 SKILL.md 全文并告知附带脚本/参考文件目录；
 * 2) SuperBot 自进化技能库（`SkillStore` 中 status='active' 且 liveVersion 生效的技能）：
 *    - draft / paused / archived 状态绝不进线上目录（人审未通过不上线）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { skillStore } from '../runtime/skill-store.js';
import { currentSkillEvalCatalog } from '../runtime/skill-eval/eval-context.js';
import { listProjects } from '../coding/coders.js';
import type { SkillStore } from '../runtime/skill-store.js';

export interface SkillCatalogItem {
  id: string;
  name: string;
  description: string;
  source: 'claude' | 'superbot';
  ownerBots?: string[];
  triggers?: string[];
  /** 展示用来源标签（如 项目名 · 项目技能 / 全局 Claude 技能） */
  scopeLabel?: string;
  canary?: boolean;
}

function defaultClaudeDir(): string {
  return process.env.SUPERDESK_CLAUDE_SKILLS_DIR?.trim() || join(homedir(), '.claude', 'skills');
}

/** 极简解析 SKILL.md YAML frontmatter 的 name / description（支持单行与引号包裹） */
export function parseSkillFrontmatter(raw: string): { name?: string; description?: string; body: string } {
  if (!raw.startsWith('---')) return { body: raw };
  const end = raw.indexOf('\n---', 3);
  if (end < 0) return { body: raw };
  const fm = raw.slice(4, end).split('\n');
  let name: string | undefined;
  let description: string | undefined;
  for (let i = 0; i < fm.length; i++) {
    const line = fm[i]!;
    const m = line.match(/^(name|description)\s*:\s*(.*)$/i);
    if (!m) continue;
    let val = m[2]!.trim();
    if (val === '>' || val === '|') {
      const parts: string[] = [];
      while (i + 1 < fm.length && /^\s+\S/.test(fm[i + 1]!)) {
        parts.push(fm[++i]!.trim());
      }
      val = parts.join(' ');
    }
    val = val.replace(/^["']|["']$/g, '').trim();
    if (m[1]!.toLowerCase() === 'name') name = val.slice(0, 80);
    else description = val.slice(0, 240);
  }
  return { ...(name ? { name } : {}), ...(description ? { description } : {}), body: raw.slice(end + 4).trim() };
}

export class SkillCatalog {
  constructor(
    private readonly opts: { claudeDir?: string; projectRoots?: () => Array<{ name: string; path: string }>; store?: SkillStore; now?: () => number } = {},
  ) {}

  private projectRoots(): Array<{ name: string; path: string }> {
    try {
      if (this.opts.projectRoots) return this.opts.projectRoots();
      return listProjects(24).map((p) => ({ name: p.name, path: p.path }));
    } catch {
      return [];
    }
  }

  private cache?: { at: number; items: SkillCatalogItem[] };
  private readonly claudeById = new Map<string, string>();

  private claudeRoot(): string {
    return this.opts.claudeDir ?? defaultClaudeDir();
  }

  refresh(): SkillCatalogItem[] {
    const out: SkillCatalogItem[] = [];
    this.claudeById.clear();

    // 1) 本机 Claude Code skills（只读）
    const root = this.claudeRoot();
    if (root && existsSync(root)) {
      try {
        for (const entry of readdirSync(root).sort()) {
          const sub = join(root, entry);
          try {
            if (!statSync(sub).isDirectory()) continue;
            const f = join(sub, 'SKILL.md');
            if (!existsSync(f)) continue;
            const raw = readFileSync(f, 'utf8');
            const fm = parseSkillFrontmatter(raw);
            const id = `claude:${entry}`;
            this.claudeById.set(id, f);
            out.push({
              id,
              name: fm.name || entry,
              description: fm.description || '本机 Claude Code 技能（详情用 load_skill 查看）',
              source: 'claude',
              scopeLabel: '全局 Claude 技能',
            });
          } catch { /* 单个技能目录异常跳过 */ }
        }
      } catch { /* 目录不可读忽略 */ }
    }

    // 1b) 各已登记项目根目录下的 .claude/skills（项目专属技能，同样只读按需加载）
    const seenProjDirs = new Set<string>();
    for (const proj of this.projectRoots()) {
      if (!proj.path) continue;
      const pDir = join(proj.path, '.claude', 'skills');
      if (seenProjDirs.has(pDir) || !existsSync(pDir)) continue;
      seenProjDirs.add(pDir);
      try {
        for (const entry of readdirSync(pDir).sort()) {
          const sub = join(pDir, entry);
          try {
            if (!statSync(sub).isDirectory()) continue;
            const f = join(sub, 'SKILL.md');
            if (!existsSync(f)) continue;
            const fm = parseSkillFrontmatter(readFileSync(f, 'utf8'));
            const id = `claude-proj:${encodeURIComponent(proj.path)}:${entry}`;
            this.claudeById.set(id, f);
            out.push({
              id,
              name: fm.name || entry,
              description: fm.description || `${proj.name} 项目专属技能`,
              source: 'claude',
              scopeLabel: `${proj.name} · 项目技能`,
            });
          } catch { /* 单个项目技能目录异常跳过 */ }
        }
      } catch { /* 项目技能目录不可读忽略 */ }
    }

    // 2) SuperBot 已批准启用的自进化技能
    const st = this.opts.store ?? skillStore();
    for (const { meta, content } of st.activeSkills()) {
      const fm = parseSkillFrontmatter(content);
      out.push({
        id: `superbot:${meta.id}`,
        name: meta.name || fm.name || meta.id,
        description: meta.description || fm.description || '',
        source: 'superbot',
        ownerBots: meta.ownerBots,
        triggers: meta.triggers,
        canary: meta.status === 'canary',
      });
    }

    this.cache = { at: (this.opts.now ?? Date.now)(), items: out };
    return out;
  }

  list(force = false): SkillCatalogItem[] {
    const now = (this.opts.now ?? Date.now)();
    if (!force && this.cache && now - this.cache.at < 15_000) return this.cache.items;
    return this.refresh();
  }

  /** 当前任务是否能看到/加载该技能（灰度手艺只对命中分桶的任务可见；拿不到 taskId 时不默认放开灰度） */
  inTaskBucket(id: string, taskId?: string): boolean {
    if (!id.startsWith('superbot:')) return true;
    const storeId = id.slice('superbot:'.length);
    const st = this.opts.store ?? skillStore();
    const meta = st.get(storeId);
    if (!meta || meta.status !== 'canary') return true;
    if (!taskId) return false;
    return st.inCanaryBucket(storeId, taskId);
  }

  listFiltered(query?: string, taskId?: string): SkillCatalogItem[] {
    const q = query?.trim().toLowerCase();
    const all = this.list().filter((it) => this.inTaskBucket(it.id, taskId));
    if (!q) return all.slice(0, 80);
    const terms = q.split(/\s+/).filter(Boolean);
    return all.filter((it) => {
      const hay = `${it.name} ${it.description} ${(it.triggers ?? []).join(' ')}`.toLowerCase();
      return terms.some((t) => hay.includes(t));
    }).slice(0, 40);
  }

  readSkill(id: string, ctx?: { taskId?: string; bucketKey?: string }): { item: SkillCatalogItem; content: string; skillDir: string; canaryMiss?: boolean } | null {
    const items = this.list();
    const item = items.find((x) => x.id === id);
    if (!item) return null;
    if (item.source === 'superbot') {
      const storeId = id.slice('superbot:'.length);
      const st = this.opts.store ?? skillStore();
      const metaNow = st.get(storeId);
      if (metaNow && metaNow.status === 'canary' && !this.inTaskBucket(id, ctx?.bucketKey ?? ctx?.taskId)) {
        return { item, content: '', skillDir: st.skillFolderPath(storeId), canaryMiss: true };
      }
      const content = st.readContent(storeId);
      if (!content) return null;
      st.recordUse(storeId, ctx?.taskId);
      return { item, content, skillDir: st.skillFolderPath(storeId) };
    }
    const file = this.claudeById.get(id);
    if (!file) return null;
    try {
      const content = readFileSync(file, 'utf8');
      const skillDir = resolve(file, '..');
      // 附带资源文件提示（仅列一层安全文件名，模型可用只读工具按需读）
      let extras: string[] = [];
      try {
        extras = readdirSync(skillDir)
          .filter((n) => n !== 'SKILL.md' && !n.startsWith('.'))
          .map((n) => {
            try { return statSync(join(skillDir, n)).isDirectory() ? `${n}/` : n; } catch { return n; }
          })
          .slice(0, 30);
      } catch { /* 无附带文件 */ }
      const text = extras.length > 0
        ? `${content.slice(0, 24_000)}\n\n---\n该技能目录：${skillDir}\n附带文件/子目录（按需用 read_text_file 或只读 bash 查看，路径拼在技能目录下，禁止读 .env/密钥）：${extras.join('、')}`
        : `${content.slice(0, 24_000)}\n\n---\n该技能目录：${skillDir}`;
      return { item, content: text, skillDir };
    } catch {
      return null;
    }
  }

  /** Router 动态 volatile 系统段：只放「已启用自进化手艺」与「本机可用技能」的紧凑清单 */
  promptSummary(): string {
    const all = this.list();
    // 只把正式启用（active）的手艺写进静态系统提示；canary 手艺不进静态 prompt，只由 list_skills 按当前链分桶过滤展示，
    // 否则未命中灰度桶的对照组也会在系统提示里看到灰度技能简介，造成对照污染。
    const sb = all.filter((x) => x.source === 'superbot' && !x.canary);
    const lines: string[] = [
      '本环境提供「按需加载技能」能力（list_skills / load_skill 工具，均为只读免审批）：',
      '- 遇到特定领域流程任务，先调 list_skills（可传 query 关键词过滤）查看技能名与简介，命中后再调 load_skill 读完整步骤；未加载前不要臆测技能内容。',
    ];
    if (sb.length > 0) {
      lines.push('已启用的 SuperBot 专属手艺（task 匹配其触发词时优先 load_skill）：');
      for (const s of sb.slice(0, 20)) {
        lines.push(`- ${s.name}（${s.id}）${s.canary ? '（灰度试用中）' : ''}：${s.description}${s.triggers?.length ? ` [触发词：${s.triggers.slice(0, 4).join('、')}]` : ''}`);
      }
    }
    const cl = all.filter((x) => x.source === 'claude');
    if (cl.length > 0) {
      lines.push(`本机/项目 Claude 技能共 ${cl.length} 个（含各项目 .claude/skills，按需 list_skills 搜索），例如：${cl.slice(0, 10).map((s) => s.name).join('、')}。`);
    }
    return lines.join('\n');
  }
}

let singleton: SkillCatalog | null = null;
export function skillCatalog(): SkillCatalog {
  if (!singleton) singleton = new SkillCatalog();
  return singleton;
}
export function resetSkillCatalogForTest(c?: SkillCatalog): SkillCatalog {
  singleton = c ?? new SkillCatalog();
  return singleton;
}

/** 优先返回当前沙盒评测调用链绑定的隔离目录；非评测调用链返回全局单例（线上行为完全不变） */
export function activeSkillCatalog(): SkillCatalog {
  return currentSkillEvalCatalog() ?? skillCatalog();
}
