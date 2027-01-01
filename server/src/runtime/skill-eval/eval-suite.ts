/**
 * 技能沙盒评测集构建、断言提取与持久化：
 *
 * - train：取自该候选版本声明的蒸馏来源任务（sourceTaskIds）；
 * - holdout：严格排除 sourceTaskIds（绝不拿背过的题考盲测），按「触发词相关性 + 可判约束丰富度」挑选；
 * - 断言全部规则化（零 LLM 裁判）：从用户原话里提取**高置信**显式约束（行数、句号句数、JSON、纯路径、
 *   只回 OK、禁联网/禁工具），宁缺毋滥，绝不把「N 句话」写窄成「N 行」；
 * - 评测集落盘 `<skillsDir>/<skillId>/eval-suite.json`（0600 原子写），同一手艺的不同候选版本复用同一把尺子，
 *   并允许人工通过接口修正误写窄的断言后再验证。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { EvalCase, EvalExpect, EvalSplit } from '@migor/agentia-harness';
import type { EvolvingSkill } from '../skill-store.js';
import { isInfrastructureFailureRecord } from './failure-filter.js';
import { sliceHeadTail } from '../text-slice.js';

export interface SkillEvalCaseRecord {
  readonly name: string;
  readonly task: string;
  readonly split: EvalSplit;
  readonly expect: EvalExpect;
  readonly taskId?: string;
  readonly origin: 'source' | 'heldout' | 'custom';
}

export interface SkillEvalSuiteFile {
  readonly version: 1;
  readonly skillId: string;
  readonly updatedAt: number;
  readonly cases: SkillEvalCaseRecord[];
}

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function smallNum(raw: string): number | undefined {
  if (CN_NUM[raw] !== undefined) return CN_NUM[raw];
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : undefined;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 行数正则：精确 N 个非空行（允许末尾换行） */
export function exactLinesRegex(n: number): string {
  const line = '\\s*\\S[^\\n]*';
  if (n <= 1) return `^${line}\\n?$`;
  return `^${Array.from({ length: n - 1 }, () => line).join('\\n')}\\n${line}\\n?$`;
}

/** 句号句数正则：精确 N 个句号结尾的分句（一句话内部可换行、也可同行两句，绝不误当成行数） */
export function exactSentencesRegex(n: number): string {
  const body = Array.from({ length: n }, () => '[^。\\n]+。').join('\\s*');
  return `^\\s*${body}\\s*$`;
}

function recordBlackboard(r: Record<string, unknown>): Record<string, unknown> {
  const spec = r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined;
  return spec?.options?.blackboard ?? {};
}

/** 完整模型输入（与线上派发给 Router 的 user message 一致），缺失时回退用户原话 */
export function fullTaskTextOf(r: Record<string, unknown>): string {
  const spec = r.spec as { messages?: Array<{ content?: unknown }> } | undefined;
  const msg = spec?.messages?.[0]?.content;
  const content = typeof msg === 'string' ? msg : msg !== undefined ? JSON.stringify(msg) : '';
  const fallback = String(recordBlackboard(r).taskText ?? '');
  // 首尾双向截断：长文末尾常写格式/禁输出约束，纯头部截断会把它丢掉
  return sliceHeadTail(content.trim() || fallback, 1_600, 0.6);
}

/** 用户原话（用于规则断言提取，避免系统附加包装块里的措辞干扰约束识别） */
export function userPromptTextOf(r: Record<string, unknown>): string {
  const bb = String(recordBlackboard(r).taskText ?? '').trim();
  return sliceHeadTail(bb || fullTaskTextOf(r), 2_000, 0.6);
}

/**
 * 从用户原话提取确定性断言（纯函数）。只提取有明确字面证据的约束，拿不准的不写，避免假阳性误杀。
 */
export function deriveExpectFromPrompt(userText: string): EvalExpect {
  const text = userText.replace(/\s+/g, ' ').trim();
  const strictOnly = /只\s*(?:需|要|用)?\s*(?:回|回复|输出|返回|给)|仅\s*(?:回|回复|输出|返回)|只保留|不要(?:任何)?(?:解释|说明|多余|额外|开场)|无需解释|别解释/.test(text);

  let matches: string | undefined;
  const notContains: string[] = [];
  const notMatches: string[] = [];
  const toolCounts: Record<string, number> = {};

  if (strictOnly) {
    // 只禁「段落级」元话语标题（不误伤正文正常引用「自检」二字）
    notMatches.push('(?:^|\\n)\\s*(?:补充说明|自检报告|核对结果|交付说明|核对清单|验收说明)\\s*[:：]');
  }

  // 1) 只回 OK（最高优先级）
  if (/(?:只|仅)\s*(?:回|回复|输出|返回)\s*[「"']?OK[」"']?/i.test(text)) {
    matches = '^\\s*OK\\s*$';
    toolCounts.bash = 0;
    toolCounts.web_search = 0;
    toolCounts.code_agent = 0;
  }

  // 2) JSON 输出约束
  if (!matches && /JSON/i.test(text) && (strictOnly || /不要.*(?:代码块|markdown)|不要加```/i.test(text))) {
    matches = '^\\s*(?:\\{[\\s\\S]*\\}|\\[[\\s\\S]*\\])\\s*$';
    notContains.push('```');
  }

  // 3) 行数约束（明确「N 行」才按行判）
  if (!matches) {
    const lineMatch = text.match(/([1-9]|1[0-2]|10|11|12|一|二|两|三|四|五|六|七|八|九|十)\s*行/);
    if (lineMatch && (strictOnly || /不超过|控制在|限制在|恰好|正好|严格/.test(text))) {
      const n = smallNum(lineMatch[1]!) ?? 1;
      const tail = text.match(/(?:最后一行|末尾|最后一句)[^「"」\n]{0,12}[「"]([^」"\n]{1,30})[」"]/);
      if (tail) {
        const prefix = Array.from({ length: Math.max(0, n - 1) }, () => '\\s*\\S[^\\n]*').join('\\n');
        matches = n === 1 ? `^\\s*${escapeRegExp(tail[1]!)}\\s*$` : `^${prefix}\\n${escapeRegExp(tail[1]!)}\\n?$`;
      } else {
        matches = exactLinesRegex(n);
      }
      if (strictOnly && n === 1) notContains.push('```');
    }
  }

  // 4) 句数约束（「N 句话」按句号判，绝不按行判）
  if (!matches) {
    const sentMatch = text.match(/([1-9]|[一二两三四五六七八九十])\s*句(?:话)?/);
    if (sentMatch && (strictOnly || /不超过|控制在|限制在/.test(text))) {
      matches = exactSentencesRegex(smallNum(sentMatch[1]!) ?? 1);
    }
  }

  // 5) 纯路径输出
  if (!matches && strictOnly && text.includes('路径')) {
    matches = exactLinesRegex(1);
  }

  // 6) 工具纪律约束
  if (/不要调用任何工具|禁止调用工具|不要使用任何工具|不调任何工具/.test(text)) {
    toolCounts.bash = 0;
    toolCounts.web_search = 0;
    toolCounts.fetch_webpage = 0;
    toolCounts.code_agent = 0;
  } else if (/不要(?:联网|搜索|检索)|别(?:联网|搜|搜索)|无需(?:联网|搜索)|不用(?:联网|搜索)/.test(text)) {
    toolCounts.web_search = 0;
    toolCounts.fetch_webpage = 0;
  }

  if (strictOnly && /翻译成英文|译成英文|翻成英文/.test(text)) {
    notMatches.push('[\\u4e00-\\u9fff]{4,}');
    notContains.push('```');
  }

  return {
    ok: true,
    maxIterations: 14,
    ...(matches ? { matches } : {}),
    ...(notContains.length > 0 ? { notContains: [...new Set(notContains)] } : {}),
    ...(notMatches.length > 0 ? { notMatches: [...new Set(notMatches)] } : {}),
    ...(Object.keys(toolCounts).length > 0 ? { toolCounts } : {}),
  };
}

/** 评测集中带非平凡规则断言（非纯 ok 恒过断言）的用例占比：预检跳过判据必须参考它，避免空断言 100% 误跳 */
export function ruleCoverageRatio(cases: ReadonlyArray<{ expect: EvalExpect }>): number {
  if (cases.length === 0) return 0;
  const hit = cases.filter((c) => specificityOf(c.expect) > 0).length;
  return Math.round((hit / cases.length) * 1000) / 1000;
}

/** 非基础断言的数量：用来优先挑选「有明确可判标准」的真实任务进入评测集 */
export function specificityOf(expect: EvalExpect): number {
  return (
    (expect.matches ? 3 : 0) +
    (expect.contains?.length ?? 0) +
    (expect.notContains?.length ?? 0) +
    (expect.notMatches?.length ?? 0) +
    (expect.toolCounts ? Object.keys(expect.toolCounts).length : 0)
  );
}

function relevanceOf(text: string, skill: EvolvingSkill): number {
  const t = text.toLowerCase();
  const terms = [...(skill.triggers ?? []), ...skill.description.split(/[\s，。,、的与及]+/)].map((w) => w.trim().toLowerCase()).filter((w) => w.length >= 2);
  return terms.reduce((acc, w) => acc + (t.includes(w) ? 1 : 0), 0);
}

function caseNameOf(split: EvalSplit, seed: string): string {
  return `${split === 'train' ? 'tr' : 'ho'}_${createHash('sha1').update(seed).digest('hex').slice(0, 8)}`;
}

/** 构造 Agent 候选评测用例（基线预检与正式对照回放共用同一构造函数，保证预检尺子不漂移） */
export function buildAgentEvalCases(
  records: Array<Record<string, unknown>>,
  trainIds: readonly string[],
  holdoutIds: readonly string[],
): { trainCases: EvalCase[]; holdoutCases: EvalCase[] } {
  const byId = new Map(records.map((r) => [String(r.taskId ?? ''), r]));
  const toCase = (id: string, split: EvalSplit): EvalCase | null => {
    const r = byId.get(id);
    if (!r) return null;
    const user = userPromptTextOf(r);
    return { name: `${split === 'train' ? 'tr' : 'ho'}_${id.slice(-10)}`, task: fullTaskTextOf(r), split, expect: deriveExpectFromPrompt(user), path: `${id}.md` };
  };
  return {
    trainCases: trainIds.map((id) => toCase(id, 'train')).filter((c): c is EvalCase => c !== null),
    holdoutCases: holdoutIds.map((id) => toCase(id, 'holdout')).filter((c): c is EvalCase => c !== null),
  };
}

/** 纯函数：从真实成功任务构建 train / holdout 评测集（holdout 绝不包含 sourceTaskIds） */
export function buildSkillEvalSuite(input: {
  skill: EvolvingSkill;
  records: Array<Record<string, unknown>>;
  maxTrain?: number;
  maxHoldout?: number;
  now?: number;
  sourceMode?: 'success' | 'failure';
}): SkillEvalSuiteFile {
  const { skill, records } = input;
  const maxTrain = input.maxTrain ?? 4;
  const maxHoldout = input.maxHoldout ?? 4;
  const vInfo = skill.versions.find((v) => v.version === skill.latestVersion);
  const sourceMode = input.sourceMode ?? vInfo?.sourceKind ?? 'success';
  const trainedIds = new Set(vInfo?.sourceTaskIds ?? []);
  const byId = new Map<string, Record<string, unknown>>();
  const pool: Array<{ r: Record<string, unknown>; id: string; task: string; user: string }> = [];

  for (const r of records) {
    if (sourceMode === 'failure' ? (r.status === 'cancelled' || isInfrastructureFailureRecord(r)) : r.status !== 'succeeded') continue;
    const id = String(r.taskId ?? '');
    if (!id || byId.has(id)) continue;
    byId.set(id, r);
    const task = fullTaskTextOf(r);
    const user = userPromptTextOf(r);
    if (user.length < 8 || task.length < 8) continue;
    pool.push({ r, id, task, user });
  }

  const train: SkillEvalCaseRecord[] = [];
  const usedIds = new Set<string>();
  for (const id of trainedIds) {
    if (train.length >= maxTrain || usedIds.has(id)) continue;
    const item = pool.find((p) => p.id === id);
    if (!item) continue;
    usedIds.add(id);
    train.push({
      name: caseNameOf('train', id),
      task: item.task,
      split: 'train',
      expect: deriveExpectFromPrompt(item.user),
      taskId: id,
      origin: 'source',
    });
  }

  const ranked = pool
    .filter((p) => !trainedIds.has(p.id) && !usedIds.has(p.id))
    .map((p) => ({
      ...p,
      score: relevanceOf(p.user, skill) * 2 + specificityOf(deriveExpectFromPrompt(p.user)) + (sourceMode === 'failure' && p.r.status !== 'succeeded' ? 6 : 0),
    }))
    .sort((a, b) => b.score - a.score || Number(b.r.createdAt ?? 0) - Number(a.r.createdAt ?? 0));

  const holdout: SkillEvalCaseRecord[] = ranked.slice(0, maxHoldout).map((p) => ({
    name: caseNameOf('holdout', p.id),
    task: p.task,
    split: 'holdout',
    expect: deriveExpectFromPrompt(p.user),
    taskId: p.id,
    origin: 'heldout',
  }));

  return {
    version: 1,
    skillId: skill.id,
    updatedAt: input.now ?? Date.now(),
    cases: [...train, ...holdout],
  };
}

/** 校验外部传入或落盘读取的评测集结构；坏正则当场拒绝（不会带进运行期变成永远失败的用例） */
export function validateSuiteCases(raw: unknown): { ok: true; cases: SkillEvalCaseRecord[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 24) {
    return { ok: false, error: '评测用例数组长度须在 1–24 条之间' };
  }
  const names = new Set<string>();
  const out: SkillEvalCaseRecord[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as Partial<SkillEvalCaseRecord> | null;
    if (!c || typeof c !== 'object' || typeof c.name !== 'string' || !c.name.trim() || c.name.length > 80) {
      return { ok: false, error: `第 ${i + 1} 条用例缺少合法 name（1–80 字）` };
    }
    if (names.has(c.name)) return { ok: false, error: `用例 name 重复：${c.name}` };
    names.add(c.name);
    if (typeof c.task !== 'string' || c.task.trim().length < 4 || c.task.length > 6_000) {
      return { ok: false, error: `用例 ${c.name} 的 task 长度须在 4–6000 字之间` };
    }
    if (c.split !== 'train' && c.split !== 'holdout') {
      return { ok: false, error: `用例 ${c.name} 的 split 必须是 train 或 holdout` };
    }
    const ex = (c.expect ?? { ok: true }) as EvalExpect;
    if (typeof ex !== 'object' || ex === null) return { ok: false, error: `用例 ${c.name} 的 expect 必须是对象` };
    try {
      if (ex.matches !== undefined) new RegExp(ex.matches);
      for (const m of ex.notMatches ?? []) new RegExp(m);
      for (const [k, v] of Object.entries(ex.toolCounts ?? {})) {
        if (!k || !Number.isInteger(v) || v < 0) return { ok: false, error: `用例 ${c.name} 的 toolCounts 值必须是非负整数` };
      }
    } catch (e) {
      return { ok: false, error: `用例 ${c.name} 含无法编译的正则：${e instanceof Error ? e.message : String(e)}` };
    }
    out.push({
      name: c.name,
      task: c.task,
      split: c.split,
      expect: ex,
      ...(typeof c.taskId === 'string' && c.taskId ? { taskId: c.taskId } : {}),
      origin: c.origin === 'source' || c.origin === 'heldout' || c.origin === 'custom' ? c.origin : 'custom',
    });
  }
  return { ok: true, cases: out };
}

export function suiteFilePath(rootDir: string, skillId: string): string {
  if (!rootDir) return '';
  const safeId = skillId.replace(/[^a-zA-Z0-9_-]/g, '');
  return join(rootDir, safeId, 'eval-suite.json');
}

export function loadSkillEvalSuite(rootDir: string, skillId: string): SkillEvalSuiteFile | null {
  const file = suiteFilePath(rootDir, skillId);
  if (!file || !existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as SkillEvalSuiteFile;
    const v = validateSuiteCases(parsed?.cases);
    if (!v.ok || parsed.version !== 1) return null;
    return { version: 1, skillId: parsed.skillId, updatedAt: parsed.updatedAt, cases: v.cases };
  } catch {
    return null;
  }
}

export function saveSkillEvalSuite(suite: SkillEvalSuiteFile, rootDir: string): void {
  const file = suiteFilePath(rootDir, suite.skillId);
  if (!file) return;
  mkdirSync(join(rootDir, suite.skillId), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(suite, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

/** 优先读已持久化的评测集（保证跨版本同尺）；不存在或显式 refresh 时重新抽取并落盘 */
export function resolveSkillEvalSuite(input: {
  skill: EvolvingSkill;
  records: Array<Record<string, unknown>>;
  rootDir: string;
  refresh?: boolean;
}): SkillEvalSuiteFile {
  if (!input.refresh) {
    const existing = loadSkillEvalSuite(input.rootDir, input.skill.id);
    if (existing && existing.cases.length > 0) return existing;
  }
  const built = buildSkillEvalSuite({ skill: input.skill, records: input.records });
  if (built.cases.length > 0) saveSkillEvalSuite(built, input.rootDir);
  return built;
}
