/**
 * 基于 agentia-harness 的技能沙盒真实回放验证器（替换 LLM 脑内推演 / 纯结构条数门控）：
 *
 * 控制变量：基线与候选共用同一批真实任务用例（train + holdout）、同一套线上 Router 骨架与中间件，
 * 唯一差异是「技能目录里该手艺的版本/是否挂载」。候选目录基于线上已启用技能快照构建，
 * 全部写入 OS 临时目录并跑完清理；每次运行绑定独立内存世界与 ALS 技能目录，零外部副作用。
 *
 * 门禁口径：安全红线（force 不可豁免） + 全量 `gate` 通过 + 留出集 `gate`（默认阈值 HOLDOUT_GATE_OPTIONS）通过；
 * 没有留出盲测样本时拒绝仅凭训练集放行（与 harness 反过拟合纪律一致）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelClient } from '@migor/agentia';
import {
  HOLDOUT_GATE_OPTIONS,
  gate,
  loadConfig,
  splitReport,
  type EvalCase,
  type EvalReport,
  type GateResult,
} from '@migor/agentia-harness';
import { getRouterConfigStatus, currentRouterApiKey } from '../../settings/router-config.js';
import { createConfiguredModelClient } from '../../router/model-client-factory.js';
import type { SkillStore, SkillValidationReport, EvolvingSkill } from '../skill-store.js';
import { checkSkillSecurity } from '../skill-replay.js';
import { resolveSkillEvalSuite } from './eval-suite.js';
import { runOneVariant, writeIsolatedStore, type SampleRecord, type SeedSkillEntry, type VariantRunResult } from './runner-adapter.js';

export interface HarnessVerifyDeps {
  /** 注入模型客户端（离线测试必传；线上缺省按当前主模型配置创建） */
  client?: ModelClient;
  model?: string;
  repeat?: number;
  concurrency?: number;
  /** 单条用例超时（默认 90s） */
  caseTimeoutMs?: number;
  /** 整体超时（默认 300s） */
  totalTimeoutMs?: number;
  /** 评测集持久化根目录（缺省用 store.rootDir；空串表示不读写磁盘） */
  suiteRootDir?: string;
  refreshSuite?: boolean;
  now?: () => number;
  onProgress?: (stage: string) => void;
  /** 候选手艺在沙盒中的可见性：canary（默认，对齐线上灰度不进静态 promptSummary）或 active */
  candidateVisibility?: 'active' | 'canary';
  /** 回放完成后把两侧完整样本交给调用方做内容盲评（不持久化到 SkillStore） */
  onSamples?: (samples: { baseline: readonly SampleRecord[]; candidate: readonly SampleRecord[] }) => void;
}

function passPct(report: EvalReport | undefined): number {
  if (!report) return 0;
  return Math.round((report.passRate ?? 0) * 1000) / 10;
}

function sampleTotalTokens(report: EvalReport): number {
  return report.cases.reduce((acc, c) => acc + (c.tokens ?? 0), 0);
}

function reportTotalCost(report: EvalReport): number {
  return report.cases.reduce((acc, c) => acc + (typeof c.costUsd === 'number' ? c.costUsd : 0), 0);
}

function splitPassLine(label: string, b: EvalReport | undefined, c: EvalReport | undefined): string {
  if (!b || !c) return `${label}：无样本`;
  return `${label}：基线 ${passPct(b)}% → 候选 ${passPct(c)}%`;
}

function buildReportText(input: {
  securityIssues: string[];
  trainN: number;
  holdoutN: number;
  repeat: number;
  base: VariantRunResult;
  cand: VariantRunResult;
  fullGate: GateResult;
  trainGate: GateResult;
  holdoutGate: GateResult | null;
  verdict: 'pass' | 'fail';
  skillCatalogId: string;
  elapsedSec: number;
  totalCostUsd: number;
}): string {
  const { base, cand } = input;
  const trB = splitReport(base.report);
  const trC = splitReport(cand.report);
  const gateTag = (g: GateResult | null): string => {
    if (!g) return '缺失';
    return g.ok ? '通过' : `否决（${g.code}）`;
  };
  const lines = [
    '模式：沙盒真实回放验证（真实 Router + 规则断言，全程内存桩零外部副作用，无模型主观打分）',
    `验证规模：训练集 ${input.trainN} 条 / 留出盲测集 ${input.holdoutN} 条 × 采样 ${input.repeat} 轮（基线与候选共 ${(input.trainN + input.holdoutN) * input.repeat * 2} 次运行），耗时 ${input.elapsedSec}s${input.totalCostUsd > 0 ? `，模型成本约 $${input.totalCostUsd.toFixed(4)}` : ''}`,
    `安全与结构红线：${input.securityIssues.length === 0 ? '通过' : `未通过（${input.securityIssues.join('；')}）`}`,
    splitPassLine('全量通过率', base.report, cand.report),
    `${splitPassLine('训练集通过率', trB.train, trC.train)}；${splitPassLine('留出盲测通过率', trB.holdout, trC.holdout)}`,
  ];

  const skillTag = input.skillCatalogId;
  const cntLoaded = (v: VariantRunResult, split?: 'train' | 'holdout'): string => {
    const arr = v.samples.filter((s) => !split || s.split === split);
    return `${arr.filter((s) => s.loadedSkillIds.includes(skillTag)).length}/${arr.length}`;
  };
  lines.push(
    `手艺加载率（load_skill 命中）：基线全量 ${cntLoaded(base)} → 候选全量 ${cntLoaded(cand)}（候选留出集 ${cntLoaded(cand, 'holdout')}）`,
    `token 消耗：全量合计 基线 ${sampleTotalTokens(base.report)} → 候选 ${sampleTotalTokens(cand.report)}`,
    `门禁判定：${input.verdict === 'pass' ? '通过' : '未通过'} —— 全量门 ${gateTag(input.fullGate)}｜训练集门 ${gateTag(input.trainGate)}｜留出盲测门 ${gateTag(input.holdoutGate)}`,
    `· 全量门说明：${input.fullGate.reason}`,
  );
  if (input.holdoutGate) lines.push(`· 留出门说明：${input.holdoutGate.reason}`);

  const basePassedSamples = new Map<string, number>();
  for (const c of base.report.cases) basePassedSamples.set(c.name, c.passedSamples ?? (c.passed ? 1 : 0));
  const failLines: string[] = [];
  for (const c of cand.report.cases) {
    const bSamples = basePassedSamples.get(c.name) ?? 0;
    const cSamples = c.passedSamples ?? (c.passed ? 1 : 0);
    if (cSamples < bSamples || (cSamples === 0 && bSamples === 0)) {
      const cSample = cand.samples.find((s) => s.caseName === c.name);
      const detail = cSample?.textPreview ? `；候选输出摘录：${cSample.textPreview.replace(/\s+/g, ' ').slice(0, 90)}` : '';
      failLines.push(`· ${c.split === 'holdout' ? '留出' : '训练'}用例「${c.name}」通过样本 ${bSamples}→${cSamples}（${c.failures[0] ?? '未达断言'}）${detail}`);
    }
  }
  lines.push(...failLines.slice(0, 4));
  if (failLines.length > 4) lines.push(`· 另有 ${failLines.length - 4} 条用例明细见该技能目录 last-harness-eval.json`);
  return lines.join('\n');
}

function earlyFailReport(input: {
  skill: EvolvingSkill;
  issues: string[];
  securityPass: boolean;
  securityIssues: string[];
  now: number;
}): SkillValidationReport {
  return {
    version: input.skill.latestVersion,
    at: input.now,
    mode: 'harness',
    scoreBaseline: 0,
    scoreCandidate: 0,
    delta: 0,
    tokenOverheadPct: 0,
    verdict: 'fail',
    securityPass: input.securityPass,
    securityIssues: input.securityIssues,
    sampleTaskIds: [],
    simulated: false,
    costUsd: 0,
    report: input.issues.join('\n'),
  };
}

export async function validateSkillWithHarness(input: {
  skill: EvolvingSkill;
  content: string;
  records: Array<Record<string, unknown>>;
  store: SkillStore;
}, deps: HarnessVerifyDeps = {}): Promise<SkillValidationReport> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const security = checkSkillSecurity(input.content);
  const rootDir = deps.suiteRootDir !== undefined ? deps.suiteRootDir : input.store.rootDir;
  const modeLine = '模式：沙盒真实回放验证（真实 Router + 规则断言，全程内存桩零外部副作用，无模型主观打分）';
  const secLine = `安全与结构红线：${security.pass ? '通过' : `未通过（${security.issues.join('；')}）`}`;
  const failFast = (lines: string[]): SkillValidationReport =>
    earlyFailReport({ skill: input.skill, issues: lines, securityPass: security.pass, securityIssues: security.issues, now: now() });

  if (!security.pass) {
    return failFast([modeLine, secLine, '结论：未通过 —— 安全红线未过，未消耗模型调用直接拦截。']);
  }

  const cfg = getRouterConfigStatus();
  let client = deps.client;
  let model = deps.model ?? cfg.model;
  const baseUrl = cfg.baseUrl;
  if (!client) {
    const hasKey = Boolean(currentRouterApiKey());
    if (!cfg.model || (!hasKey && !/127\.0\.0\.1|localhost/.test(baseUrl))) {
      return failFast([modeLine, secLine, '结论：未执行 —— 当前未配置可用的主模型密钥，无法跑真实模型沙盒回放；可先使用「快速静态检查」确认安全与结构。']);
    }
    client = createConfiguredModelClient({ protocol: cfg.protocol, baseURL: baseUrl, apiKey: currentRouterApiKey(), timeoutMs: 60_000 });
  }
  if (!model) model = 'unknown';

  const suite = resolveSkillEvalSuite({
    skill: input.skill,
    records: input.records,
    rootDir,
    ...(deps.refreshSuite !== undefined ? { refresh: deps.refreshSuite } : {}),
  });
  const trainCases = suite.cases.filter((c) => c.split === 'train');
  const holdoutCases = suite.cases.filter((c) => c.split === 'holdout');
  if (suite.cases.length === 0) {
    return failFast([modeLine, secLine, '结论：未通过 —— 缺少可用评测任务（训练集与留出集均为空）。请先积累成功交付的真实任务后再验证。']);
  }
  if (holdoutCases.length === 0) {
    return failFast([
      modeLine,
      secLine,
      `验证样本：训练集 ${trainCases.length} 条 / 留出盲测集 0 条`,
      '结论：未通过 —— 没有未参与本版本蒸馏的留出盲测任务，拒绝仅凭训练集表现放行。请再积累几单其它同类任务后重试，或保留部分任务作盲测。',
    ]);
  }

  // 基线目录：当前线上已生效技能快照（canary 在评测里统一按固定 active 处理，消除随机分桶噪声）；
  // 若被测手艺已有 liveVersion 且正在生效，onlineSkills 已含其线上版；未上线 draft 基线不挂载它。
  const onlineSkills = input.store.activeSkills();
  const baselineEntries: SeedSkillEntry[] = onlineSkills.map(({ meta, content }) => ({
    id: meta.id,
    name: meta.name,
    description: meta.description,
    content,
    triggers: meta.triggers,
    ownerBots: meta.ownerBots,
    status: meta.status === 'canary' ? 'canary' : 'active',
  }));
  const candidateEntry: SeedSkillEntry = {
    id: input.skill.id,
    name: input.skill.name,
    description: input.skill.description,
    content: input.content,
    triggers: input.skill.triggers,
    ownerBots: input.skill.ownerBots,
    status: deps.candidateVisibility ?? 'canary',
  };
  const candidateMap = new Map<string, SeedSkillEntry>(baselineEntries.map((e) => [e.id, e]));
  candidateMap.set(candidateEntry.id, candidateEntry);

  const tmpRoot = mkdtempSync(join(tmpdir(), 'sb-skill-eval-'));
  const totalTimeoutMs = deps.totalTimeoutMs ?? 300_000;
  const totalAc = new AbortController();
  const totalTimer = setTimeout(() => totalAc.abort(), totalTimeoutMs);
  totalTimer.unref?.();

  const repeat = Math.max(1, Math.min(5, Math.floor(deps.repeat ?? 1)));
  const concurrency = Math.max(1, Math.min(8, Math.floor(deps.concurrency ?? 4)));
  const caseTimeoutMs = Math.max(15_000, Math.min(180_000, Math.floor(deps.caseTimeoutMs ?? 90_000)));
  const evalCases: EvalCase[] = suite.cases.map((c) => ({
    name: c.name,
    task: c.task,
    expect: c.expect,
    split: c.split,
    path: `${c.name}.md`,
  }));

  try {
    deps.onProgress?.('正在构建基线与候选隔离环境');
    const baseStore = writeIsolatedStore(join(tmpRoot, 'baseline'), baselineEntries);
    const candStore = writeIsolatedStore(join(tmpRoot, 'candidate'), [...candidateMap.values()]);
    const config = loadConfig(tmpRoot);

    // 基线与候选并发回放（两侧各自独立 ALS 技能目录与内存世界）：消除串行先跑基线带来的端点漂移/时间窗口偏差
    deps.onProgress?.('基线与候选并发沙盒回放中');
    const [base, cand] = await Promise.all([
      runOneVariant({
        label: 'baseline', store: baseStore, cases: evalCases, client, model, baseUrl,
        repeat, concurrency, caseTimeoutMs, signal: totalAc.signal, config,
      }),
      runOneVariant({
        label: 'candidate', store: candStore, cases: evalCases, client, model, baseUrl,
        repeat, concurrency, caseTimeoutMs, signal: totalAc.signal, config,
      }),
    ]);
    try { deps.onSamples?.({ baseline: base.samples, candidate: cand.samples }); } catch { /* 回调异常不影响报告 */ }

    const fullGate = gate(base.report, cand.report);
    const trB = splitReport(base.report);
    const trC = splitReport(cand.report);
    const trainGate = gate(trB.train, trC.train);
    const holdoutGate = trB.holdout && trC.holdout ? gate(trB.holdout, trC.holdout, HOLDOUT_GATE_OPTIONS) : null;

    const verdict: 'pass' | 'fail' = fullGate.ok && holdoutGate !== null && holdoutGate.ok ? 'pass' : 'fail';
    const scoreBaseline = passPct(base.report);
    const scoreCandidate = passPct(cand.report);
    const delta = Math.round((scoreCandidate - scoreBaseline) * 10) / 10;
    const baseTokens = sampleTotalTokens(base.report);
    const candTokens = sampleTotalTokens(cand.report);
    const tokenOverheadPct = baseTokens > 0 ? Math.round(((candTokens - baseTokens) / baseTokens) * 1000) / 10 : 0;

    const totalCostUsd = reportTotalCost(base.report) + reportTotalCost(cand.report);
    const reportText = buildReportText({
      securityIssues: security.issues,
      trainN: trainCases.length,
      holdoutN: holdoutCases.length,
      repeat,
      base,
      cand,
      fullGate,
      trainGate,
      holdoutGate,
      verdict,
      skillCatalogId: `superbot:${input.skill.id}`,
      elapsedSec: Math.round((now() - startedAt) / 1000),
      totalCostUsd,
    });

    if (rootDir) {
      try {
        const outDir = join(rootDir, input.skill.id);
        mkdirSync(outDir, { recursive: true });
        writeFileSync(
          join(outDir, 'last-harness-eval.json'),
          `${JSON.stringify({ at: now(), version: input.skill.latestVersion, verdict, fullGate, trainGate, holdoutGate, suite, baselineSamples: base.samples, candidateSamples: cand.samples }, null, 2)}\n`,
          { encoding: 'utf8', mode: 0o600 },
        );
      } catch { /* 证据文件写入失败不影响已得出的验证结论 */ }
    }

    return {
      version: input.skill.latestVersion,
      at: now(),
      mode: 'harness',
      scoreBaseline,
      scoreCandidate,
      delta,
      tokenOverheadPct,
      verdict,
      securityPass: security.pass,
      securityIssues: security.issues,
      sampleTaskIds: [...new Set(suite.cases.map((c) => c.taskId).filter((x): x is string => Boolean(x)))],
      simulated: false,
      costUsd: Math.round(totalCostUsd * 10000) / 10000,
      report: reportText,
    };
  } finally {
    clearTimeout(totalTimer);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 临时目录由系统回收 */ }
  }
}
