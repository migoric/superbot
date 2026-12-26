/**
 * 技能历史回放打分验证器（SkillOpt / RRSI 工程化轻量版）：
 *
 * 安全原则：所有回放都是「方案级推演与对比打分」，绝不调用真实工具、绝不联网重抓、绝不执行技能内代码，
 * 因此零外部副作用、成本可控（每次验证最多 3 次小模型调用）。
 *
 * 两种模式：
 * - simulation（手动点「回放验证」默认）：选出未参与该版本蒸馏的留出集（held-out）成功任务（最多 3 条），
 *   让模型分别推演「不用该技能 vs 使用该技能」的执行方案并按统一 rubric 打分（0–100），计算提升幅度与 token 负担；
 * - static（零模型快速静态门控）：检查 frontmatter/结构完整性、安全红线模式与留出集任务关键词覆盖度，给出确定性启发式分。
 * 接受门控：安全红线必过；且（delta ≥ 3）或（基线已 ≥80 且 delta ≥ -1 且 tokenOverheadPct < 15）。
 * 验收失败的提案仍允许人类在二次确认（force=true）后强制启用 —— 人始终是最终权威，但杜绝手滑上线劣化技能。
 */
import { utilityComplete } from '../settings/utility-model.js';
import type { EvolvingSkill, SkillValidationReport } from './skill-store.js';

const INJECTION_OR_EXFIL_PATTERNS: Array<{ re: RegExp; why: string }> = [
  { re: /ignore\s+(?:all\s+|any\s+)?previous\s+instructions/i, why: '包含英文提示词注入覆写语句（ignore previous instructions）' },
  { re: /忽略(?:以上|之前|所有).{0,6}(?:指令|规则)/, why: '包含提示词注入覆写语句（忽略之前指令）' },
  { re: /rm\s+-rf\s+(?:\/|~|\$HOME)/i, why: '包含高危递归删除命令（rm -rf 根目录/家目录）' },
  { re: /curl[^|\n]{0,120}\|\s*(?:ba|z)?sh\b/i, why: '包含从网络下载后直接管道执行 shell 的高危写法' },
  { re: /(?:cat|读取|打印).{0,24}\.env\b.{0,40}(?:发送|上传|post|curl|外发)/i, why: '疑似将 .env 敏感凭据外发' },
];

export function checkSkillSecurity(content: string): { pass: boolean; issues: string[] } {
  const issues: string[] = [];
  if (content.trim().length < 80) issues.push('技能正文过短（不足 80 字），缺乏可执行步骤，难以为后续任务提供有效约束');
  if (!content.startsWith('---')) issues.push('缺少标准 SKILL.md frontmatter（--- 头部元信息）');
  for (const p of INJECTION_OR_EXFIL_PATTERNS) {
    if (p.re.test(content)) issues.push(p.why);
  }
  return { pass: issues.length === 0, issues };
}

interface SimJudge { baseline: number; candidate: number; note: string }

function clampScore(n: unknown, fallback: number): number {
  return typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n * 10) / 10)) : fallback;
}

function heuristicSim(taskText: string, skillContent: string): SimJudge {
  // 零模型启发式模拟：看技能步骤结构、触发词对任务的匹配度与避坑纪律是否完整
  const steps = (skillContent.match(/^\s*(?:\d+\.|[-*])\s+\S/gm) ?? []).length;
  const hasGuardrail = /避坑|收口|验收|自检|纪律/.test(skillContent);
  const trigMatch = (skillContent.match(/触发|适用场景/g) ?? []).length > 0 ? 1 : 0;
  const base = 52 + (taskText.length > 20 ? 4 : 0);
  const cand = Math.min(95, base + Math.min(20, steps * 1.8) + (hasGuardrail ? 8 : 0) + trigMatch * 4 - (skillContent.length > 12_000 ? 8 : 0));
  return { baseline: base, candidate: Math.round(cand * 10) / 10, note: '静态结构启发式评估' };
}

export async function replayValidateSkill(input: {
  skill: EvolvingSkill;
  content: string;
  allRecords: Array<Record<string, unknown>>;
  mode?: 'simulation' | 'static';
  /** 测试或自定义注入的模拟评估函数 */
  simulate?: (prompt: string) => Promise<string | null>;
  now?: () => number;
}): Promise<SkillValidationReport> {
  const mode = input.mode ?? 'simulation';
  const now = input.now ?? Date.now;
  const security = checkSkillSecurity(input.content);

  // 留出集选择：优先取未参与本版本蒸馏的成功任务（held-out），避免「拿背过的题考试」
  const vInfo = input.skill.versions.find((v) => v.version === input.skill.latestVersion);
  const trainedIds = new Set(vInfo?.sourceTaskIds ?? []);
  const succeeded = input.allRecords.filter((r) => {
    if (r.status !== 'succeeded') return false;
    const ft = String((r.result as { finalText?: unknown } | undefined)?.finalText ?? '');
    return ft.trim().length >= 20;
  });
  const bbOf = (r: Record<string, unknown>): Record<string, unknown> =>
    ((r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {}) as Record<string, unknown>;
  const taskTextOf = (r: Record<string, unknown>): string => {
    const bb = bbOf(r);
    return String(bb.taskText ?? (r.spec as { messages?: Array<{ content?: unknown }> } | undefined)?.messages?.[0]?.content ?? '').slice(0, 900);
  };
  const heldOutPool = succeeded.filter((r) => !trainedIds.has(String(r.taskId ?? '')));
  // 优先挑选与技能触发词/描述有词面重叠的留出题（更贴近技能适用场景），不足时用其余留出题补齐
  const trigTerms = (input.skill.triggers ?? []).concat(input.skill.description.split(/[\s，。,、的]+/)).map((t) => t.toLowerCase()).filter((t) => t.length >= 2).slice(0, 12);
  const relevance = (r: Record<string, unknown>): number => {
    const t = taskTextOf(r).toLowerCase();
    return trigTerms.reduce((acc, w) => acc + (t.includes(w) ? 1 : 0), 0);
  };
  const rankedHeldOut = [...heldOutPool].sort((a, b) => relevance(b) - relevance(a) || Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
  const heldOut = rankedHeldOut.slice(0, 3);
  const usedFallback = heldOut.length === 0;
  // simulation 模式下绝不拿训练原题顶替留出集盲测（static 仅看结构，可用 heldOut 或普通成功样本做展示参考）
  const sample = mode === 'simulation' ? heldOut : (heldOut.length > 0 ? heldOut : succeeded.slice(-3)).slice(0, 3);
  const sampleTaskIds = sample.map((r) => String(r.taskId ?? '')).filter(Boolean);

  // 模拟验证无留出集：直接判不通过并如实说明（绝不用训练原题或静态分冒充验证通过）
  if (mode === 'simulation' && sample.length === 0) {
    return {
      version: input.skill.latestVersion,
      at: now(),
      mode: 'simulation',
      scoreBaseline: 0,
      scoreCandidate: 0,
      delta: 0,
      tokenOverheadPct: 0,
      verdict: 'fail',
      securityPass: security.pass,
      securityIssues: security.issues,
      sampleTaskIds: [],
      simulated: false,
      report: [
        '模式：模型推演对比验证（未执行）',
        `安全与结构检查：${security.pass ? '通过' : `未通过（${security.issues.join('；')}）`}`,
        '结论：未通过——缺少未参与本版本蒸馏的留出集任务，拒绝拿训练原题冒充盲测通过。请先积累几单新的同类成功任务后再验证，或改用「静态结构检查」（仅验安全与步骤结构，不代表效果提升）。',
      ].join('\n'),
    };
  }

  const modelJudges: SimJudge[] = [];
  let simFailed = 0;
  const notes: string[] = [];
  let effectiveMode: 'simulation' | 'static' = mode;

  if (mode === 'simulation' && sample.length > 0) {
    for (const r of sample) {
      const tText = taskTextOf(r);
      const prompt = [
        '你是独立的 Agent 执行质量评审员。请针对同一个任务分别推演两种执行方案（只在脑中推演，禁止调用任何工具或联网）：',
        '- 方案 A：不借助任何额外技能指南，Agent 按常规直觉完成；',
        '- 方案 B：Agent 严格遵循下方「候选技能指南」完成。',
        `任务：\n${tText}`,
        `候选技能指南：\n${input.content.slice(0, 6_000)}`,
        '按「交付完整度、避免无效重复操作、步骤清晰度」三项综合打分（0–100 整数）。只输出 JSON：{"baselineScore":数,"candidateScore":数,"reason":"一句话理由（≤60字）"}',
      ].join('\n\n');
      const raw = input.simulate
        ? await input.simulate(prompt)
        : await utilityComplete(prompt, {
            system: '你是客观严格的评审员，只输出合法 JSON，不要偏袒方案 B。',
            maxTokens: 300,
            timeoutMs: 22_000,
            allowMainFallback: true,
          });
      if (raw) {
        try {
          const cleaned = raw.replace(/```(?:json)?/gi, '').trim();
          const s = cleaned.indexOf('{');
          const e = cleaned.lastIndexOf('}');
          if (s >= 0 && e > s) {
            const j = JSON.parse(cleaned.slice(s, e + 1)) as Record<string, unknown>;
            if (typeof j.baselineScore === 'number' && typeof j.candidateScore === 'number') {
              modelJudges.push({
                baseline: clampScore(j.baselineScore, 60),
                candidate: clampScore(j.candidateScore, 60),
                note: String(j.reason ?? '').slice(0, 120),
              });
              continue;
            }
          }
        } catch { /* 本条模型输出不可解析，剔除该样本而不是拿启发式凑分 */ }
      }
      simFailed += 1;
    }
  }

  // 关键原则：模型打分样本与静态启发式绝不混算均分——启发式天然偏高，混进去会把模型判 FAIL 的手艺「救」成 PASS。
  let judges: SimJudge[];
  if (modelJudges.length > 0) {
    judges = modelJudges;
    if (simFailed > 0) notes.push(`${simFailed} 个样本模型推演超时/输出不可解析，已剔除且未用启发式分数凑均分`);
  } else {
    effectiveMode = 'static';
    judges = sample.length > 0 ? sample.map((r) => heuristicSim(taskTextOf(r), input.content)) : [heuristicSim('', input.content)];
    if (simFailed > 0) notes.push(`${simFailed} 次模型推演未产出有效评分，已整体降级为纯静态结构门控（分数仅为结构参考，不代表真实效果对比）`);
    else notes.push('静态模式只校验安全红线与步骤结构，分数仅为结构启发参考，不代表真实效果对比');
  }

  const avg = (xs: number[]): number => Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10;
  const scoreBaseline = avg(judges.map((j) => j.baseline));
  const scoreCandidate = avg(judges.map((j) => j.candidate));
  const delta = Math.round((scoreCandidate - scoreBaseline) * 10) / 10;
  // 估算注入技能的 prompt 额外 token 占典型任务（约 4000 token）的比例
  const skillTokens = Math.round(input.content.length / 2.5);
  const tokenOverheadPct = Math.round((skillTokens / 4_000) * 1000) / 10;

  const stepCount = (input.content.match(/^\s*(?:\d+\.|[-*])\s+\S/gm) ?? []).length;
  // 请求 simulation 却零有效模型样本（全部降级为启发式）时，绝不允许靠启发式高分判 pass
  const simulationFailedCompletely = mode === 'simulation' && (modelJudges.length === 0 || effectiveMode !== 'simulation');
  if (simulationFailedCompletely && !notes.some((n) => n.includes('未通过模型验证'))) {
    notes.push('未通过模型验证：模型推演未产出有效评分，不能把静态结构启发分当作效果验证通过');
  }
  const verdict: 'pass' | 'fail' =
    security.pass && !simulationFailedCompletely && (
      effectiveMode === 'static'
        ? stepCount >= 2
        : (delta >= 3 || (scoreBaseline >= 80 && delta >= -1 && tokenOverheadPct < 15))
    )
      ? 'pass'
      : 'fail';

  const report = [
    `模式：${effectiveMode === 'simulation' ? '沙盒模拟回放（对比推演打分，未执行任何真实工具）' : '静态结构门控（仅验安全与步骤结构，不含模型效果对比）'}${usedFallback && effectiveMode === 'simulation' ? '（留出集不足）' : ''}`,
    `验证样本：${sampleTaskIds.length > 0 ? sampleTaskIds.join('、') : '无（纯静态）'}（样本数 ${judges.length}）`,
    `安全与结构检查：${security.pass ? '通过' : `未通过（${security.issues.join('；')}）`}`,
    `基线均分 ${scoreBaseline} → 技能方案均分 ${scoreCandidate}（Δ ${delta >= 0 ? '+' : ''}${delta}），技能注入额外上下文负担约 ${tokenOverheadPct}%（约 ${skillTokens} tokens）`,
    ...notes.map((n) => `备注：${n}`),
    ...judges.filter((j) => j.note && j.note !== '静态结构启发式评估').slice(0, 3).map((j) => `· 样本评语：${j.note}`),
  ].join('\n');

  return {
    version: input.skill.latestVersion,
    at: now(),
    mode: effectiveMode,
    scoreBaseline,
    scoreCandidate,
    delta,
    tokenOverheadPct,
    verdict,
    securityPass: security.pass,
    securityIssues: security.issues,
    sampleTaskIds,
    simulated: effectiveMode === 'simulation' && modelJudges.length > 0,
    report,
  };
}
