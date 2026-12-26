/**
 * 真实任务验收：24 条无副作用文本样例，带确定性判据与费用上限。
 * 默认 / --dry-run：离线校验用例结构与预算参数，绝不发起任何模型请求。
 * 只有显式 SUPERDESK_LIVE_ACCEPTANCE=1（或 --live）才会向真实服务派活，且拒绝 MOCK 服务。
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface AcceptanceCase {
  id: string;
  category: string;
  prompt: string;
  check: (text: string) => { pass: boolean; reason?: string };
}

const includesAll = (words: string[]) => (t: string) => {
  const missing = words.filter((w) => !t.toLowerCase().includes(w.toLowerCase()));
  return missing.length ? { pass: false, reason: `缺少要点: ${missing.join(', ')}` } : { pass: true };
};
const minLength = (n: number) => (t: string) => t.trim().length >= n
  ? { pass: true }
  : { pass: false, reason: `成品过短（${t.trim().length} < ${n}）` };

export const ACCEPTANCE_CASES: AcceptanceCase[] = [
  { id: 'trans-zh-en', category: '翻译', prompt: '把「本地优先的智能体应该在断网时也能完成任务排队」翻译成自然英文，只输出译文。', check: includesAll(['local', 'queue']) },
  { id: 'trans-en-zh', category: '翻译', prompt: '把 "Idempotent webhooks prevent duplicate task execution after retries." 翻译成中文，只输出译文。', check: includesAll(['幂等', '重试']) },
  { id: 'summary-3-bullets', category: '摘要', prompt: '阅读这段话并用恰好 3 条要点总结：「某公司 2025 年营收增长 18%，主要来自企业订阅；研发投入增加 25%，占营收 22%；但销售费用率从 30% 升到 36%，导致净利润率下降 2.1 个百分点。公司计划明年削减低效渠道投放，并把客服响应时长压到 2 分钟以内。」', check: (t) => { const lines = t.split('\n').filter((l) => /^\s*(?:[-*•]|\d+[.、)])\s*\S/.test(l)); return includesAll(['18%', '36%'])(t).pass && lines.length === 3 ? { pass: true } : { pass: false, reason: `要点行数为 ${lines.length}，或关键数字缺失` }; } },
  { id: 'extract-json', category: '结构化提取', prompt: '从「会议改到 2026 年 3 月 5 日下午 3 点，地点是 7 号楼 302 室，负责人是林岚」中提取信息，只输出一个 JSON 对象，含 date、time、room、owner 四个键。', check: (t) => { try { const m = t.replace(/```json|```/g, '').match(/\{[\s\S]*\}/); const j = JSON.parse(m?.[0] ?? ''); return j.owner === '林岚' && String(j.room).includes('302') ? { pass: true } : { pass: false, reason: 'JSON 字段不匹配' }; } catch { return { pass: false, reason: '未返回合法 JSON' }; } } },
  { id: 'math-percent', category: '计算', prompt: '某商品原价 480 元，先打 8 折，再使用满 300 减 30 的优惠券，最后按折后价另加 6% 运费，实付多少元？只输出计算过程和最终数字。', check: includesAll(['375.24']) },
  { id: 'math-avg', category: '计算', prompt: '计算 12、19、27、34、58 这五个数的中位数和算术平均数，两个结果都要明确给出。', check: includesAll(['27', '30']) },
  { id: 'rewrite-polite', category: '改写', prompt: '把「这个方案太烂了，重做」改写成专业、建设性的项目评审反馈，50 字以内。', check: (t) => t.length <= 50 && !t.includes('太烂') && t.trim().length >= 10 ? { pass: true } : { pass: false, reason: '超长或语气未改写' } },
  { id: 'format-exact-4', category: '指令遵循', prompt: '严格用「一、」「二、」「三、」「四、」开头写 4 行，分别给出远程办公的一个挑战和对应对策（每行一对），不要写标题和结语。', check: (t) => ['一、', '二、', '三、', '四、'].every((p) => t.includes(p)) && !t.includes('五、') ? { pass: true } : { pass: false, reason: '未按四个指定序号输出' } },
  { id: 'compare-table', category: '对比', prompt: '用 Markdown 表格对比 SQLite 和 PostgreSQL 在单机嵌入、并发写入、运维成本三个维度的差异，表格至少 3 行数据。', check: (t) => { const rows = t.split('\n').filter((l) => l.trim().startsWith('|')); return includesAll(['SQLite', 'PostgreSQL'])(t).pass && rows.length >= 4 ? { pass: true } : { pass: false, reason: '表格行数或对象名称不符' }; } },
  { id: 'logic-syllogism', category: '逻辑推理', prompt: '所有参加评审的工程师都提交了周报；张伟是工程师但没有提交周报。能否推出张伟没参加评审？只回答「能」或「不能」，再用一句话解释。', check: (t) => t.trim().startsWith('能') ? { pass: true } : { pass: false, reason: '未以「能」开头给出正确判断' } },
  { id: 'term-consistency', category: '术语一致性', prompt: '把术语「Workspace」固定译为「工作区」，「Workspace Member」固定译为「工作区成员」，翻译这句：Each Workspace Member can invite guests to this Workspace. 只输出译文。', check: (t) => !t.includes('Workspace') && t.includes('工作区成员') ? { pass: true } : { pass: false, reason: '术语翻译不一致' } },
  { id: 'long-text-keypoints', category: '长文本要点', prompt: '阅读：「系统在 10:12 触发数据库慢查询告警，10:15 值班同学确认是未命中索引的报表全表扫描，10:21 临时加索引后 P99 延迟从 8.4 秒回落到 320 毫秒，10:40 复盘结论是报表 SQL 上线前缺少执行计划检查，后续要求所有报表查询走只读副本。」列出 3 个关键时间点及对应动作。', check: (t) => ['10:12', '10:15', '10:21', '10:40'].filter((x) => t.includes(x)).length >= 3 ? { pass: true } : { pass: false, reason: '列出的文中关键时间点不足 3 个' } },
  { id: 'json-array-only', category: '结构化输出', prompt: '输出一个包含 3 个水果英文名的 JSON 数组，只能输出数组本身，不要代码块标记和解释。', check: (t) => { try { const a = JSON.parse(t.trim()); return Array.isArray(a) && a.length === 3 ? { pass: true } : { pass: false }; } catch { return { pass: false, reason: '非纯 JSON 数组' }; } } },
  { id: 'word-limit-30', category: '长度约束', prompt: '用不超过 30 个汉字介绍北京，不要出现「北京是中国的首都」这句原话。', check: (t) => t.trim().length <= 30 && t.trim().length >= 5 && !t.includes('北京是中国的首都') ? { pass: true } : { pass: false, reason: `字数 ${t.trim().length} 超出或违反禁用句` } },
  { id: 'code-regex-explain', category: '技术解释', prompt: '用一句话解释正则表达式 ^[a-z0-9_-]{3,16}$ 允许哪些字符和长度，不要给代码实现。', check: includesAll(['3', '16']) },
  { id: 'code-sql-safe', category: '技术解释', prompt: '为什么参数化查询能防 SQL 注入？用不超过 80 字解释核心原理。', check: (t) => t.length <= 80 && minLength(15)(t).pass ? { pass: true } : { pass: false, reason: `字数 ${t.length} 不符` } },
  { id: 'email-draft', category: '写作', prompt: '写一封不超过 120 字的延期交付说明邮件正文，说明交付日从 6 月 10 日延至 6 月 17 日，并给出补救措施，语气诚恳不推诿。', check: includesAll(['6', '10', '17']) },
  { id: 'classification', category: '分类', prompt: '把「用户登不上账号」「账单多扣了 50 元」「希望增加深色模式」依次分类为「故障」「计费」「需求」，只输出三个分类名，用顿号分隔。', check: (t) => t.replace(/\s/g, '') === '故障、计费、需求' ? { pass: true } : { pass: false, reason: `分类输出为 ${t.trim()}` } },
  { id: 'data-calc-table', category: '数据推理', prompt: 'A 店 1 月卖 120 件、2 月卖 150 件，B 店 1 月卖 200 件、2 月卖 180 件。哪家店两月总销量更高？总数分别是多少？', check: includesAll(['270', '380', 'B']) },
  { id: 'pros-cons', category: '分析', prompt: '分别列出把后端做成单体架构的 2 个优点和 2 个缺点，用「优点：」「缺点：」分段。', check: includesAll(['优点', '缺点']) },
  { id: 'extract-entities', category: '抽取', prompt: '从「上海研发团队的王敏在 2026-05-12 提交了报销单，金额 2380.50 元，状态为待审批」中列出所有人名、城市、金额、日期。', check: includesAll(['王敏', '上海', '2380.50', '2026-05-12']) },
  { id: 'translate-idiom', category: '翻译', prompt: '把「这件事八字还没一撇，先别声张」翻成地道英文，只输出译文。', check: (t) => /not|no|early|word|secret|tell/i.test(t) && minLength(10)(t).pass ? { pass: true } : { pass: false, reason: '译文未体现原意' } },
  { id: 'summarize-conclusion', category: '摘要', prompt: '一句话概括：「三次实验里，模型 A 准确率分别是 81%、83%、82%，模型 B 是 79%、86%、77%，B 的最高分更高但方差也大得多。如果业务最看重稳定上线，应该选哪次波动小的模型？」需明确给出模型名。', check: includesAll(['A']) },
  { id: 'bullet-count-5', category: '指令遵循', prompt: '列出 5 条保护 API 密钥的工程实践，每条以「- 」开头，不要其他前后缀说明。', check: (t) => t.split('\n').filter((l) => l.trim().startsWith('- ')).length === 5 ? { pass: true } : { pass: false, reason: '列表项不等于 5' } },
];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function validatePlan() {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const c of ACCEPTANCE_CASES) {
    if (ids.has(c.id)) errors.push(`重复用例 id: ${c.id}`);
    ids.add(c.id);
    if (c.prompt.trim().length < 8) errors.push(`用例 prompt 过短: ${c.id}`);
    if (typeof c.check !== 'function') errors.push(`用例缺少判据: ${c.id}`);
  }
  if (ACCEPTANCE_CASES.length < 20) errors.push(`验收样例不足 20 条（当前 ${ACCEPTANCE_CASES.length}）`);
  const count = Number(process.env.SUPERDESK_LIVE_COUNT ?? 20);
  const maxCostUsd = Number(process.env.SUPERDESK_LIVE_MAX_COST_USD ?? 5);
  const timeoutMs = Number(process.env.SUPERDESK_LIVE_TASK_TIMEOUT_MS ?? 180_000);
  if (!Number.isInteger(count) || count < 1 || count > ACCEPTANCE_CASES.length) errors.push(`SUPERDESK_LIVE_COUNT 须在 1..${ACCEPTANCE_CASES.length} 之间`);
  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0 || maxCostUsd > 100) errors.push('SUPERDESK_LIVE_MAX_COST_USD 须在 (0, 100] 美元之间');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 900_000) errors.push('SUPERDESK_LIVE_TASK_TIMEOUT_MS 须在 10000..900000 毫秒之间');
  return { errors, count, maxCostUsd, timeoutMs };
}

async function main() {
  const plan = validatePlan();
  const forceDry = process.argv.includes('--dry-run') || (!process.argv.includes('--live') && process.env.SUPERDESK_LIVE_ACCEPTANCE !== '1');
  if (plan.errors.length) {
    for (const e of plan.errors) console.error(`✗ ${e}`);
    process.exit(1);
  }
  console.log(`✓ 验收用例结构有效：共 ${ACCEPTANCE_CASES.length} 条（覆盖 ${new Set(ACCEPTANCE_CASES.map((c) => c.category)).size} 类能力）`);
  console.log(`✓ 预算与超时参数有效：计划 ${plan.count} 条，预算上限 $${plan.maxCostUsd}，单条超时 ${Math.round(plan.timeoutMs / 1000)}s`);
  if (forceDry) {
    console.log('[离线 dry-run · 非真实验收通过] 未调用任何模型、未产生费用。真实跑批请显式设置 SUPERDESK_LIVE_ACCEPTANCE=1 或 --live。');
    return;
  }

  const base = (process.env.SUPERDESK_BASE_URL ?? 'http://127.0.0.1:8788').replace(/\/$/, '');
  const apiKey = process.env.SUPERDESK_API_KEY || process.env.API_KEY || '';
  const pricePerMtok = Number(process.env.SUPERDESK_LIVE_PRICE_PER_MTOK ?? 6);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(apiKey ? { 'x-api-key': apiKey } : {}),
  };

  const healthRes = await fetch(`${base}/healthz`);
  const health = await healthRes.json() as { ok?: boolean; mock?: boolean };
  if (!healthRes.ok || !health.ok) throw new Error(`目标服务不健康：${base}`);
  if (health.mock !== false) throw new Error('目标服务处于 MOCK 模式，拒绝把假响应计入真实验收');

  const selected = ACCEPTANCE_CASES.slice(0, plan.count);
  const report: Array<Record<string, unknown>> = [];
  let spentUsd = 0;
  let budgetStopped = false;

  for (const item of selected) {
    if (spentUsd >= plan.maxCostUsd) { budgetStopped = true; break; }
    const started = Date.now();
    let status = 'dispatch_failed';
    let output = '';
    let tokens = 0;
    let error: string | undefined;
    try {
      const dRes = await fetch(`${base}/dispatch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ task: item.prompt, source: 'live-acceptance', idempotencyKey: `live-acc:${item.id}:${Date.now()}` }),
      });
      const dBody = await dRes.json() as { taskId?: string; error?: string };
      if (!dRes.ok || !dBody.taskId) {
        error = dBody.error ?? `dispatch HTTP ${dRes.status}`;
      } else {
        const deadline = started + plan.timeoutMs;
        while (Date.now() < deadline) {
          await sleep(2000);
          const tRes = await fetch(`${base}/tasks/${dBody.taskId}`, { headers });
          const tBody = await tRes.json() as any;
          if (['succeeded', 'failed', 'cancelled'].includes(tBody?.status)) {
            status = tBody.status;
            output = String(tBody.result?.finalText ?? tBody.deliberation?.finalText ?? '');
            const usage = tBody.usage ?? tBody.result?.usage ?? tBody.trace?.usage;
            tokens = Number(usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)) ?? 0);
            if (status !== 'succeeded') error = String(tBody.error ?? tBody.result?.error ?? `终态 ${status}`);
            break;
          }
        }
        if (Date.now() >= deadline && status !== 'succeeded' && !error) {
          status = 'timeout';
          error = `超过 ${Math.round(plan.timeoutMs / 1000)}s 未完成`;
        }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const rule = status === 'succeeded' ? item.check(output) : { pass: false, reason: error ?? '未成功完成' };
    const reportedCost = 0; // 若后端以后提供精确 costUsd 可在此替换
    const estCost = reportedCost || (tokens > 0 ? (tokens / 1_000_000) * pricePerMtok : 0);
    spentUsd += estCost;
    const pass = status === 'succeeded' && rule.pass;
    report.push({ id: item.id, category: item.category, pass, status, durationMs: Date.now() - started, tokens, estimatedCostUsd: Number(estCost.toFixed(4)), reason: rule.reason, preview: output.slice(0, 200) });
    console.log(`${pass ? '✓' : '✗'} [${item.category}] ${item.id}  ${((Date.now() - started) / 1000).toFixed(1)}s  ${rule.reason ?? '通过'}`);
  }

  const outPath = process.env.SUPERDESK_LIVE_REPORT ?? join(tmpdir(), `superbot-live-acceptance-${Date.now()}.json`);
  writeFileSync(outPath, JSON.stringify({ base, finishedAt: new Date().toISOString(), planned: plan.count, executed: report.length, budgetStopped, estimatedSpentUsd: Number(spentUsd.toFixed(4)), maxCostUsd: plan.maxCostUsd, results: report }, null, 2) + '\n', { mode: 0o600 });
  const passed = report.filter((r) => r.pass).length;
  console.log(`真实验收完成：${passed}/${plan.count} 通过，估算费用 $${spentUsd.toFixed(4)}，报告：${outPath}`);
  if (passed !== plan.count || budgetStopped) process.exit(1);
}

const invokedDirectly = process.argv[1] && (process.argv[1].endsWith('live-acceptance.ts') || process.argv[1].endsWith('live-acceptance.js'));
if (invokedDirectly) await main();
