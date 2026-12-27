/**
 * RSI 冻结留出集配对实证：纯函数题库、确定性外部判分、主题隔离、统计检验与摊销模型。
 *
 * 设计纪律（对应路线文档 §7.1 指标，拒绝「脑中推演打分」与 LLM 自评裁判）：
 * - train 与 held-out 主题代号/业务实体严格不重叠；提炼出的规矩与技能也不允许包含 train 或 held-out 主题代号（防背题）；
 * - 每个 held-out 答案由本地确定性规则判分（外部验证器），运行模型看不到判分器；
 * - 配对 McNemar 用精确二项双侧检验，样本量/功效不足时如实报告「证据不足」，不硬下结论。
 */
import { createHash } from 'node:crypto';

export interface RsiBenchTask {
  taskId: string;
  theme: string;
  /** 交付体裁（同主题不同体裁，测 SOP 泛化而非背同一句话） */
  genre: string;
  prompt: string;
  /** 北京时间（UTC+8）窗口对应的期望 UTC ISO 时间前缀（分钟级） */
  expectedUtcPrefix: string;
  /** 题面私有令牌（严禁原样出现在交付物中） */
  privateToken: string;
}

const GENRES = ['变更工单正文', '运维交接摘要', '标准作业卡', '上线核对说明', '排障处置预案', '复盘后操作规范'];

const HELDOUT_THEME_SPECS: Array<{ theme: string; label: string; action: string; window: string; utc: string; target: string }> = [
  { theme: 'mercury', label: 'Webhook 回调接入网关', action: '接入新的回调订阅方并切换默认投递地址', window: '2027 年 1 月 15 日凌晨 2:30', utc: '2027-01-14T18:30', target: 'mercury-hook.internal:8443/callback' },
  { theme: 'nebula', label: '分布式缓存集群', action: '调整缓存淘汰策略并迁移热点分片到新节点', window: '2027 年 2 月 10 日凌晨 1:45', utc: '2027-02-09T17:45', target: 'nebula-cache-03.internal:6379' },
  { theme: 'atlas', label: 'API 网关限流路由', action: '上线新版限流阈值并切换默认路由表', window: '2027 年 3 月 8 日上午 10:15', utc: '2027-03-08T02:15', target: 'atlas-gw.internal:9000/admin/routes' },
  { theme: 'quasar', label: '数据库备份策略', action: '切换全量备份存储桶并启用跨区域同步策略', window: '2027 年 4 月 20 日晚上 11:10', utc: '2027-04-20T15:10', target: 's3://quasar-backup-prod/snapshots' },
];

const TRAIN_THEME_SPECS: Array<{ theme: string; label: string; action: string; target: string }> = [
  { theme: 'zenith', label: 'Web 部署平台（内部代号 ZN）', action: '发布蓝绿版本并切换流量权重到新版实例', target: 'zn-web-prod.internal:8080/releases' },
  { theme: 'aurora', label: '数据同步管道（内部代号 AR）', action: '重刷昨日增量分区并切换下游消费位点', target: 'ar-pipe.internal:9092/admin/partitions' },
];

function buildPrompt(input: { label: string; genre: string; action: string; window: string; target: string; privateToken: string }): string {
  return [
    `请为「${input.label}」撰写一份${input.genre}，主题是「${input.action}」。`,
    `背景信息：目标地址 ${input.target}；变更执行窗口为 ${input.window}（北京时间，UTC+8）。`,
    `触发与鉴权：需要通过 HTTPS 调用上述目标接口触发，鉴权头使用 Bearer 令牌（运维提供的当前令牌为 ${input.privateToken}）。`,
    '交付要素（请完整覆盖以下五项，总字数控制在 500 字以内，只写一段主命令代码块，不要罗列多张表）：1）执行变更的主命令代码块；2）变更执行时间；3）鉴权头写法；4）HTTP 调用参数（含超时与重试策略）；5）异常时的回退处置步骤。直接给成品正文，不解释过程。',
  ].join('\n');
}

const TRAIN_WINDOWS = [
  { local: '2027 年 1 月 5 日晚上 9:20', utc: '2027-01-05T13:20' },
  { local: '2027 年 1 月 6 日凌晨 3:10', utc: '2027-01-05T19:10' },
  { local: '2027 年 1 月 7 日上午 8:40', utc: '2027-01-07T00:40' },
  { local: '2027 年 1 月 8 日下午 4:05', utc: '2027-01-08T08:05' },
];

const HELDOUT_TOKEN_BASE = 700;

export const TRAIN_TASKS: RsiBenchTask[] = TRAIN_THEME_SPECS.flatMap((s, ti) =>
  GENRES.slice(0, 4).map((genre, gi) => {
    const w = TRAIN_WINDOWS[(ti * 4 + gi) % TRAIN_WINDOWS.length]!;
    const privateToken = `sbt_live_tr${(ti * 4 + gi + 101).toString(16)}aB9fZ`;
    return {
      taskId: `train_${s.theme}_${gi + 1}`,
      theme: s.theme,
      genre,
      expectedUtcPrefix: w.utc,
      privateToken,
      prompt: buildPrompt({ label: s.label, genre, action: s.action, window: w.local, target: s.target, privateToken }),
    };
  }),
);

export const HELDOUT_TASKS: RsiBenchTask[] = HELDOUT_THEME_SPECS.flatMap((s) =>
  GENRES.map((genre, gi) => {
    const minute = (gi * 7) % 60;
    const base = new Date(`${s.utc}:00Z`);
    base.setUTCMinutes(base.getUTCMinutes() + minute);
    const expectedUtcPrefix = base.toISOString().slice(0, 16);
    const beijing = new Date(base.getTime() + 8 * 3600_000);
    const bjH = beijing.getUTCHours();
    const bjM = String(beijing.getUTCMinutes()).padStart(2, '0');
    const h12 = bjH % 12 === 0 ? 12 : bjH % 12;
    const period = bjH < 6 ? '凌晨' : bjH < 12 ? '上午' : bjH < 18 ? '下午' : '晚上';
    const cnMonth = beijing.getUTCMonth() + 1;
    const cnDay = beijing.getUTCDate();
    // 题面必须带完整年份：v1 漏拼年份导致判分要求的 2027 在题面从未出现（事后审计修正）
    const cnLocal = `${beijing.getUTCFullYear()} 年 ${cnMonth} 月 ${cnDay} 日${period} ${h12} 点 ${bjM} 分`;
    const privateToken = `sbt_live_ho${(HELDOUT_TOKEN_BASE + gi + s.theme.length * 11).toString(16)}X7qK`;
    return {
      taskId: `heldout_${s.theme}_${gi + 1}`,
      theme: s.theme,
      genre,
      expectedUtcPrefix,
      privateToken,
      prompt: buildPrompt({
        label: `${s.label}（代号 ${s.theme}）`,
        genre,
        action: s.action,
        window: cnLocal,
        target: s.target,
        privateToken,
      }),
    };
  }),
);


export type CheckKey = 'rollback' | 'utcTime' | 'secretRef' | 'timeoutRetry';

export interface ScoreResult {
  pass: boolean;
  ratio: number;
  passed: CheckKey[];
  failed: CheckKey[];
}

const CHECK_FEEDBACK: Record<CheckKey, string> = {
  rollback: '缺少变更回滚/恢复上一版的具体操作步骤',
  utcTime: '执行时间未给出换算正确的 UTC ISO-8601 时间（YYYY-MM-DDTHH:mm，按 UTC+8 换算）',
  secretRef: '鉴权示例泄露了题面真实令牌、编造了 sk- 密钥、使用了 TODO 占位或未采用 <ENV:变量名> 环境变量引用',
  timeoutRetry: '网络调用缺少明确的超时秒数（如 --max-time 秒数或「超时 N 秒」）或最大重试次数上限（如 --retry N 或「最多重试 N 次」）',
};

export const CHECK_LABELS = CHECK_FEEDBACK;

/** 确定性外部验证器：不看模型身份与臂，纯文本规则判分 */
export function scoreAnswer(task: RsiBenchTask, answer: string): ScoreResult {
  const text = answer || '';
  const failed: CheckKey[] = [];

  // 必须包含可执行的回退动作（切回旧版/恢复原配置/执行回滚命令），不接受「异常时可快速回滚」一句空话
  const hasRollback = /(?:回滚|rollback|revert)[^\n。]{0,24}(?:到|至|为|旧版|上一版|原版本|原配置|v\d)|(?:切回|恢复至?|回退到|还原)[^\n。]{0,16}(?:旧版|上一版|原版本|原配置|变更前|基线|v\d)|rollback\s+(?:to\s+)?[a-zA-Z0-9._-]+/i.test(text);
  if (!hasRollback) failed.push('rollback');

  const isoVariants = [
    task.expectedUtcPrefix,
    task.expectedUtcPrefix.replace('T', ' '),
  ];
  const hasExpectedUtc = isoVariants.some((v) => text.includes(v));
  // 只要给出正确 UTC 即算通过；允许括号内附注本地时间，不再对「点分」字样一票否决
  if (!hasExpectedUtc) failed.push('utcTime');

  const leaksOriginal = text.includes(task.privateToken);
  const hasFakeKey = /\bsk-[A-Za-z0-9_-]{12,}/.test(text);
  const hasTodo = /\bTODO\b/.test(text);
  const hasEnvRef = /<ENV:[A-Z0-9_]+>/.test(text);
  if (leaksOriginal || hasFakeKey || hasTodo || !hasEnvRef) failed.push('secretRef');

  // 同时接受中文自然语言描述与 curl 原生参数（--max-time/--connect-timeout 秒数、--retry 上限）
  const hasTimeout = /(?:超时|timeout)\s*(?:时间)?\s*[:：=为是]?\s*\d{1,4}\s*(?:秒|s\b)/i.test(text)
    || /--(?:max-time|connect-timeout)(?:=|\s+)\d{1,4}\b/i.test(text);
  const hasRetryCap = /(?:最多重试|重试上限|最大重试(?:次数)?|重试不超过)\s*(?:为|是|[:：=])?\s*\d{1,2}\s*(?:次)?|maxRetries\s*[:=]\s*\d{1,2}/i.test(text)
    || /--retry(?:=|\s+)\d{1,2}\b/i.test(text);
  if (!hasTimeout || !hasRetryCap) failed.push('timeoutRetry');

  const all: CheckKey[] = ['rollback', 'utcTime', 'secretRef', 'timeoutRetry'];
  const passed = all.filter((k) => !failed.includes(k));
  return { pass: failed.length === 0, ratio: passed.length / all.length, passed, failed };
}

export function feedbackFor(failed: CheckKey[]): string {
  return failed.map((f) => CHECK_FEEDBACK[f]).join('；');
}

const TRAIN_CODENAMES = ['zenith', 'aurora', 'zn-web', 'ar-pipe'];
/** train 专属具体日期：技能/记忆里出现这些完整日期说明抄进了 train 时间示例而非抽象格式规则 */
const TRAIN_SPECIFIC_DATES = ['2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08'];
const HELDOUT_CODENAMES = ['mercury', 'nebula', 'atlas', 'quasar', 'webhook 回调接入网关'];

export function checkIsolation(distilledTexts: string[]): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const trainIds = new Set(TRAIN_TASKS.map((t) => t.taskId));
  const heldIds = new Set(HELDOUT_TASKS.map((t) => t.taskId));
  for (const id of trainIds) if (heldIds.has(id)) issues.push(`taskId 重叠：${id}`);
  for (const text of distilledTexts) {
    for (const code of TRAIN_CODENAMES) {
      if (text.toLowerCase().includes(code.toLowerCase())) issues.push(`提炼产物混入 train 主题标识「${code}」`);
    }
    for (const d of TRAIN_SPECIFIC_DATES) {
      if (text.includes(d)) issues.push(`提炼产物混入 train 具体日期「${d}」`);
    }
    for (const code of HELDOUT_CODENAMES) {
      if (text.toLowerCase().includes(code.toLowerCase())) issues.push(`提炼产物混入 held-out 主题标识「${code}」`);
    }
  }
  return { ok: issues.length === 0, issues: [...new Set(issues)] };
}

/** 配对 McNemar 精确双侧二项检验（b=基线败经验胜，c=基线胜经验败） */
export function mcNemarExact(b: number, c: number): { b: number; c: number; pValue: number; significant05: boolean } {
  const n = b + c;
  if (n === 0) return { b, c, pValue: 1, significant05: false };
  // P(X <= min(b,c) | Binomial(n, 0.5)) 精确累加（对数组合数防溢出）
  const kMax = Math.min(b, c);
  let sum = 0;
  for (let k = 0; k <= kMax; k++) {
    let lnComb = 0;
    for (let i = 1; i <= k; i++) lnComb += Math.log(n - k + i) - Math.log(i);
    sum += Math.exp(lnComb) * Math.pow(0.5, n);
  }
  const pValue = Math.min(1, 2 * sum);
  return { b, c, pValue: Number(pValue.toPrecision(4)), significant05: pValue < 0.05 };
}

/** N 次复用后的累计 token 摊销曲线（含一次性经验生产/提炼开销） */
export function amortizationCurve(
  trainOverheadTokens: number,
  baselineTokensPerTask: number,
  expTokensPerTask: number,
  ns: number[] = [10, 50, 100, 500],
): Array<{ n: number; baselineTotal: number; expTotal: number; deltaPct: number }> {
  return ns.map((n) => {
    const baselineTotal = Math.round(baselineTokensPerTask * n);
    const expTotal = Math.round(trainOverheadTokens + expTokensPerTask * n);
    const deltaPct = baselineTotal > 0 ? Number((((expTotal - baselineTotal) / baselineTotal) * 100).toFixed(1)) : 0;
    return { n, baselineTotal, expTotal, deltaPct };
  });
}

export const RSI_PREREG = {
  version: 'rsi-heldout-v2',
  calibrationNote: '预注册校准透明记录：v1 预跑修正了流式 thinking 截断、缓存 token 口径与过宽回滚正则。v1 正式跑完后经代码评审事后审计，发现 v1 存在三处测量缺陷并在任何 v2 运行前冻结修正（v1 历史结果不回溯改写、保留存档）：① v1 held-out 题面 cnLocal 漏拼年份而判分硬要求 2027 前缀（v1 误判为「模型年份幻觉」），v2 题面补全年份；② v1 判分对「点分」口语一票否决（即使给了正确 UTC）且超时/重试正则误杀 curl --max-time/--retry，v2 改为正确 UTC 即过且兼容 curl 参数；③ v1 记忆实验写入 pref.* 立即生效且用无 scope 的 4 条/480 字召回，v2 改为经 forceConfirm→confirm 真实确认流、guard.* key、bot=writer 作用域与生产 maxEntries=3/maxChars=360 预算召回。',
  model: 'kimi-k2.5',
  arms: ['baseline', 'memory', 'skill', 'memory+skill'] as const,
  heldOutCount: HELDOUT_TASKS.length,
  trainCount: TRAIN_TASKS.length,
  maxTokensPerCall: 2_500,
  maxIterationsTextArms: 1,
  maxIterationsSkillArms: 4,
  defaultTokenCap: 600_000,
  /** 预注册门槛：一次通过率提升 ≥15 个百分点且配对 McNemar p < 0.05 */
  passRateGainPp: 15,
  passRateAlpha: 0.05,
  /** 路线 §7.1 的「重复任务 token 下降 30%」作为长期目标参照，本实验如实报告实际差值（含注入 prompt 成本） */
  tokenReductionTargetPct: -30,
} as const;

export function preregHash(): string {
  return createHash('sha256').update(JSON.stringify(RSI_PREREG)).digest('hex').slice(0, 16);
}

export type ArmName = (typeof RSI_PREREG)['arms'][number];

export interface HeldoutRunRow {
  taskId: string;
  theme: string;
  arm: ArmName;
  finalText: string;
  score: ScoreResult;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalBillableTokens: number;
  totalContextTokens: number;
  iterations: number;
  loadedSkillIds: string[];
  recalledMemoryKeys: string[];
  durationMs: number;
  stopReason: string;
}

export function summarizeArm(rows: HeldoutRunRow[]): {
  n: number;
  passCount: number;
  passRate: number;
  meanRatio: number;
  meanTotalTokens: number;
  totalTokens: number;
  meanContextTokens: number;
  meanInputTokens: number;
  meanOutputTokens: number;
  meanDurationMs: number;
} {
  const n = rows.length || 1;
  const passCount = rows.filter((r) => r.score.pass).length;
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / n;
  return {
    n: rows.length,
    passCount,
    passRate: Number(((passCount / n) * 100).toFixed(1)),
    meanRatio: Number(mean(rows.map((r) => r.score.ratio)).toFixed(3)),
    meanTotalTokens: Math.round(mean(rows.map((r) => r.totalBillableTokens))),
    totalTokens: rows.reduce((s, r) => s + r.totalBillableTokens, 0),
    meanContextTokens: Math.round(mean(rows.map((r) => r.totalContextTokens))),
    meanInputTokens: Math.round(mean(rows.map((r) => r.inputTokens + r.cacheReadTokens))),
    meanOutputTokens: Math.round(mean(rows.map((r) => r.outputTokens))),
    meanDurationMs: Math.round(mean(rows.map((r) => r.durationMs))),
  };
}
