/**
 * 产品级真实场景验收（默认离线 dry-run，只校验场景结构；显式 --live 或 SUPERDESK_LIVE_SCENARIOS=1 才连真实服务）：
 * 覆盖日常最容易踩坑的 9 条链路，每条带硬判据（终态、超时、是否意外挂审批、内容约束、副作用落地验证）：
 *  1. 纯文本翻译直答；2. 网页新闻快讯（不派 researcher / 不卡 bash 审批）；3. 同链接着交代压简报；
 *  4. 本地文件定位与读取版本号；5. Git 工作区改动只读汇总（不卡写 bash 审批）；
 *  6. 本机写命令「挂起审批 → 批准 → 继续执行 → 磁盘真实落文件」闭环；
 *  7. 在跑任务「立即插话接管」（旧任务取消、新任务带约束交付）；8. 「排队交代」（当前跑完后自动续派）；
 *  9. 真实 code_agent（Claude Code plan 只读模式，含审批自动确认与引擎产出验证）。
 * 失败/超时的在跑任务会主动 cancel 清理，不在用户看板留下僵尸任务。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const repoPkgVersion = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version as string;

const isLive = process.argv.includes('--live') || process.env.SUPERDESK_LIVE_SCENARIOS === '1';

interface Scenario {
  id: string;
  name: string;
  tag: string;
  timeoutMs: number;
}
const SCENARIOS: Scenario[] = [
  { id: 'pure-text-translate', name: '纯文本翻译直答', tag: 'text', timeoutMs: 90_000 },
  { id: 'news-brief', name: '网页新闻快讯简报', tag: 'news', timeoutMs: 90_000 },
  { id: 'followup-context', name: '同链接着交代压简报', tag: 'context', timeoutMs: 90_000 },
  { id: 'local-file-search', name: '本地文件定位与版本读取', tag: 'files', timeoutMs: 120_000 },
  { id: 'git-workspace-summary', name: 'Git 工作区改动只读汇总', tag: 'git', timeoutMs: 120_000 },
  { id: 'approval-bash-flow', name: '写命令审批挂起→批准→落盘闭环', tag: 'approval', timeoutMs: 150_000 },
  { id: 'steer-immediate', name: '在跑任务立即插话接管', tag: 'steer', timeoutMs: 150_000 },
  { id: 'steer-queue', name: '排队交代后自动续派', tag: 'steer', timeoutMs: 180_000 },
  { id: 'coding-plan-claude', name: '真实 code_agent Claude plan 分析', tag: 'coding', timeoutMs: 260_000 },
  { id: 'rsi-canary-loop', name: 'RSI 闭环：手艺提案→人审隔离→灰度→真实使用→点踩反馈→自动治理下线', tag: 'rsi', timeoutMs: 300_000 },
];

function validateStructure(): string[] {
  const errs: string[] = [];
  const ids = new Set<string>();
  for (const s of SCENARIOS) {
    if (ids.has(s.id)) errs.push(`重复场景 id: ${s.id}`);
    ids.add(s.id);
    if (s.timeoutMs < 30_000) errs.push(`场景超时过短: ${s.id}`);
  }
  if (!/^\d+\.\d+\.\d+/.test(repoPkgVersion)) errs.push('根 package.json version 读取异常');
  return errs;
}

const errs = validateStructure();
if (errs.length > 0) {
  for (const e of errs) console.error(`✗ ${e}`);
  process.exit(1);
}
if (process.argv.includes('--list')) {
  console.log('可用场景（--only=id1,id2 单跑指定场景；--tag=分组 按组跑；--live 实跑）：');
  for (const s of SCENARIOS) console.log(`  ${s.id.padEnd(22)} [${s.tag.padEnd(8)}] ${s.name}（超时 ${Math.round(s.timeoutMs / 1000)}s）`);
  console.log(`分组标签：${[...new Set(SCENARIOS.map((s) => s.tag))].join(', ')}`);
  process.exit(0);
}
if (!isLive) {
  console.log(`✓ 真实场景验收结构有效：共 ${SCENARIOS.length} 条产品场景（离线 dry-run 未发任何请求；加 --live 或 npm run acceptance:scenarios 实跑，--list 查看列表）`);
  process.exit(0);
}

const base = (process.env.SUPERDESK_BASE_URL ?? 'http://127.0.0.1:8788').replace(/\/$/, '');
const apiKey = process.env.SUPERDESK_API_KEY || process.env.API_KEY || '';
const headers: Record<string, string> = { 'content-type': 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) };

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: Record<string, any> }> {
  const res = await fetch(`${base}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, data };
}

interface PollInfo {
  task: Record<string, any>;
  sawSuspended: number;
  approvedRounds: number;
  durationMs: number;
}

async function pollUntilTerminal(
  taskId: string,
  timeoutMs: number,
  opts: { autoApprove?: boolean; stopAtSuspended?: boolean } = {},
): Promise<PollInfo> {
  const start = Date.now();
  let sawSuspended = 0;
  let approvedRounds = 0;
  while (Date.now() - start < timeoutMs) {
    const { data } = await api('GET', `/tasks/${encodeURIComponent(taskId)}`);
    const st = String(data.status ?? '');
    if (st === 'suspended') {
      sawSuspended += 1;
      const pending = Array.isArray(data.pendingApprovals) ? data.pendingApprovals : [];
      if (opts.autoApprove && pending.length > 0) {
        const body: Record<string, boolean> = {};
        for (const id of pending) body[String(id)] = true;
        await api('POST', `/tasks/${encodeURIComponent(taskId)}/approve`, { decisions: body, decidedBy: 'live-scenarios' });
        approvedRounds += 1;
        await sleep(2500);
        continue;
      }
      if (opts.stopAtSuspended || sawSuspended >= 2) {
        return { task: data, sawSuspended, approvedRounds, durationMs: Date.now() - start };
      }
    }
    if (['succeeded', 'failed', 'cancelled'].includes(st)) {
      return { task: data, sawSuspended, approvedRounds, durationMs: Date.now() - start };
    }
    await sleep(2000);
  }
  await api('POST', `/tasks/${encodeURIComponent(taskId)}/cancel`, { reason: 'live-scenarios 超时自动清理' }).catch(() => undefined);
  throw new Error(`超过 ${Math.round(timeoutMs / 1000)}s 未进入终态（已自动取消清理）`);
}

async function dispatch(task: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { status, data } = await api('POST', '/dispatch', {
    task,
    source: 'live-scenarios',
    idempotencyKey: `live-sc:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
    ...extra,
  });
  if (status !== 200 && status !== 201 && status !== 202 || !data.taskId) {
    throw new Error(`派活失败 HTTP ${status}: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return String(data.taskId);
}

const finalTextOf = (t: Record<string, any>): string => String(t.result?.finalText ?? '');

async function runScenario(id: string): Promise<{ pass: boolean; detail: string; extra?: Record<string, unknown> }> {
  const meta = SCENARIOS.find((s) => s.id === id)!;
  switch (id) {
    case 'pure-text-translate': {
      const tid = await dispatch('把「本地优先的智能体应该在断网时也能完成任务排队」翻译成自然英文，只输出译文。');
      const r = await pollUntilTerminal(tid, meta.timeoutMs);
      const text = finalTextOf(r.task);
      const pass = r.task.status === 'succeeded' && /local/i.test(text) && /queue/i.test(text) && r.sawSuspended === 0;
      return { pass, detail: `${r.task.status} ${(r.durationMs / 1000).toFixed(1)}s 译文=${text.slice(0, 90)}` };
    }
    case 'news-brief': {
      const tid = await dispatch('看看今天的ai的主流的一些新闻，帮我拉一下总结一下');
      const r = await pollUntilTerminal(tid, meta.timeoutMs);
      const text = finalTextOf(r.task);
      const bb = r.task.spec?.options?.blackboard ?? {};
      const chainId = String(bb.contextId ?? '');
      const pass = r.task.status === 'succeeded' && text.includes('http') && text.length <= 2400 && r.sawSuspended === 0 && r.durationMs <= 90_000;
      return { pass, detail: `${r.task.status} ${(r.durationMs / 1000).toFixed(1)}s 长度=${text.length} 挂起次数=${r.sawSuspended}`, extra: { newsChainId: chainId } };
    }
    case 'followup-context': {
      const chainId = scenarioState.newsChainId;
      if (!chainId) return { pass: false, detail: '前置 news-brief 未产出 chainId' };
      const tid = await dispatch('把刚才那份简报压成恰好 3 句话，不要标题，不要其他说明。', { contextId: chainId });
      const r = await pollUntilTerminal(tid, meta.timeoutMs);
      const text = finalTextOf(r.task);
      const pass = r.task.status === 'succeeded' && text.length >= 30 && text.length <= 650 && /AI|模型|智谱|字节|OpenAI|腾讯/i.test(text) && r.sawSuspended === 0;
      return { pass, detail: `${r.task.status} ${(r.durationMs / 1000).toFixed(1)}s 长度=${text.length} 预览=${text.slice(0, 80)}` };
    }
    case 'local-file-search': {
      const tid = await dispatch(`帮我在 ${repoRoot} 目录下找到根目录的 package.json，读出里面的 version 字段值告诉我，不要修改任何文件`);
      const r = await pollUntilTerminal(tid, meta.timeoutMs);
      const text = finalTextOf(r.task);
      const pass = r.task.status === 'succeeded' && text.includes(repoPkgVersion) && r.sawSuspended === 0;
      return { pass, detail: `${r.task.status} ${(r.durationMs / 1000).toFixed(1)}s 期望版本=${repoPkgVersion} 挂起=${r.sawSuspended} 预览=${text.slice(0, 90)}` };
    }
    case 'git-workspace-summary': {
      const tid = await dispatch(`用只读方式查看 ${repoRoot} 工作区当前的 git status 和改动统计，用 3 句话以内告诉我有哪些未提交的改动，不要修改任何文件`);
      const r = await pollUntilTerminal(tid, meta.timeoutMs);
      const text = finalTextOf(r.task);
      const pass = r.task.status === 'succeeded' && text.trim().length >= 15 && r.sawSuspended === 0;
      return { pass, detail: `${r.task.status} ${(r.durationMs / 1000).toFixed(1)}s 挂起=${r.sawSuspended} 预览=${text.slice(0, 110)}` };
    }
    case 'approval-bash-flow': {
      const dir = `/tmp/sb-live-probe-${Date.now()}`;
      const tid = await dispatch(`请使用 bash 工具执行 mkdir -p ${dir} 并写入文件 echo -n ok > ${dir}/note.txt，做完后回复文件路径 ${dir}/note.txt`);
      const r1 = await pollUntilTerminal(tid, 60_000, { stopAtSuspended: true });
      if (r1.task.status !== 'suspended') {
        await api('POST', `/tasks/${encodeURIComponent(tid)}/cancel`, {}).catch(() => undefined);
        return { pass: false, detail: `预期进入审批挂起，实际 ${r1.task.status}：${finalTextOf(r1.task).slice(0, 100)}` };
      }
      const pending = Array.isArray(r1.task.pendingApprovals) ? r1.task.pendingApprovals : [];
      if (pending.length === 0) return { pass: false, detail: 'suspended 但 pendingApprovals 为空' };
      const body: Record<string, boolean> = {};
      for (const id of pending) body[String(id)] = true;
      const ap = await api('POST', `/tasks/${encodeURIComponent(tid)}/approve`, { decisions: body, decidedBy: 'live-scenarios' });
      if (ap.status !== 200) return { pass: false, detail: `批准接口失败 HTTP ${ap.status}: ${JSON.stringify(ap.data).slice(0, 160)}` };
      const r2 = await pollUntilTerminal(tid, meta.timeoutMs);
      const fileOk = existsSync(join(dir, 'note.txt')) && readFileSync(join(dir, 'note.txt'), 'utf8').includes('ok');
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响主判据 */ }
      const pass = r2.task.status === 'succeeded' && fileOk;
      return { pass, detail: `挂起确认→批准(${pending.length}项)→${r2.task.status} 文件落盘=${fileOk} 总耗时=${((r1.durationMs + r2.durationMs) / 1000).toFixed(1)}s` };
    }
    case 'steer-immediate': {
      const tid = await dispatch('帮我搜集 10 家知名科技公司的创始人全名和创立年份，做成详细清单');
      await sleep(7000);
      const st = await api('POST', `/tasks/${encodeURIComponent(tid)}/steer`, { mode: 'steer', text: '别搜集那 10 家了，立刻只用 2 句话分别告诉我苹果公司和微软公司的创始人，不要其他内容' });
      if (st.status !== 200 || !st.data.taskId) return { pass: false, detail: `steer 接口失败 HTTP ${st.status}` };
      const nextId = String(st.data.taskId);
      const orig = await api('GET', `/tasks/${encodeURIComponent(tid)}`);
      const r = await pollUntilTerminal(nextId, meta.timeoutMs);
      const text = finalTextOf(r.task);
      const pass = r.task.status === 'succeeded' && text.includes('苹果') && text.includes('微软') && orig.data.status === 'cancelled';
      return { pass, detail: `旧任务=${orig.data.status} 新任务=${r.task.status} ${(r.durationMs / 1000).toFixed(1)}s 预览=${text.slice(0, 90)}` };
    }
    case 'steer-queue': {
      const tid = await dispatch('列出 5 条保护 API 密钥的工程实践，每条一行，不要其他说明');
      const q = await api('POST', `/tasks/${encodeURIComponent(tid)}/steer`, { mode: 'queue', text: '补充要求：请在交付内容末尾单独加上一行「排队交代已生效」' });
      if (q.status !== 200) return { pass: false, detail: `queue 接口失败 HTTP ${q.status}` };
      const r1 = await pollUntilTerminal(tid, 120_000, { autoApprove: true });
      if (r1.task.status !== 'succeeded') return { pass: false, detail: `首个任务未成功：${r1.task.status}` };
      const bb = r1.task.spec?.options?.blackboard ?? {};
      const chainId = String(bb.contextId ?? '');
      // 等待同链派生的续派任务完成
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const b = await api('GET', '/board?limit=30');
        const recent = Array.isArray(b.data.recent) ? b.data.recent : [];
        const follow = recent.find((x: Record<string, any>) => {
          const cid = x.spec?.options?.blackboard?.contextId;
          return x.taskId !== tid && cid === chainId && x.spec?.options?.blackboard?.taskSource === 'followup';
        }) ?? recent.find((x: Record<string, any>) => x.taskId !== tid && x.spec?.options?.blackboard?.contextId === chainId && (x.createdAt ?? 0) > (r1.task.createdAt ?? 0));
        if (follow && ['succeeded', 'failed', 'cancelled'].includes(String(follow.status))) {
          const full = await api('GET', `/tasks/${encodeURIComponent(follow.taskId)}`);
          const text = finalTextOf(full.data);
          const pass = full.data.status === 'succeeded' && text.includes('排队交代已生效');
          return { pass, detail: `首个 succeeded，续派任务 ${full.data.status} 含标记=${text.includes('排队交代已生效')}` };
        }
        await sleep(2500);
      }
      return { pass: false, detail: `首任务完成后 90s 内未观察到自动续派任务完成（chain=${chainId}）` };
    }
    case 'coding-plan-claude': {
      const tid = await dispatch('只读分析 server/package.json 的 scripts 字段，不要修改任何文件：用一行话列出 scripts 里的所有键名', {
        codeOpts: { engine: 'claude', mode: 'plan', cwd: repoRoot },
      });
      const r = await pollUntilTerminal(tid, meta.timeoutMs, { autoApprove: true });
      const text = finalTextOf(r.task);
      const pass = r.task.status === 'succeeded' && /scripts|build|verify/i.test(text);
      return { pass, detail: `${r.task.status} ${(r.durationMs / 1000).toFixed(1)}s 批准轮数=${r.approvedRounds} 预览=${text.slice(0, 160)}` };
    }
    case 'rsi-canary-loop': {
      // 实机证明 RSI 自进化闭环（测试手艺 finally 归档清理，不留在用户启用列表里）：
      // 草稿隔离 → 静态回放验证 → 开启 90% 灰度 → 真实模型 load_skill 计入 usageLog（真实 taskId）→ 真实点踩反馈 API → 后台定时器自动下线
      let skId = '';
      try {
        const proposal = await api('POST', '/skills/propose', { nameHint: 'RSI闭环验收专用手艺（自动归档）' });
        if (proposal.status !== 200 || !proposal.data.skill?.id) {
          return { pass: false, detail: `创建候选手艺失败 HTTP ${proposal.status}: ${JSON.stringify(proposal.data).slice(0, 160)}` };
        }
        skId = String(proposal.data.skill.id);
        const content = [
          '---',
          'name: RSI闭环验收手艺',
          'description: "用于 RSI 闭环实机验证的临时手艺"',
          '---',
          '',
          '## 触发场景',
          '当用户要求读取 RSI 验收标记时按以下流程执行。',
          '## 执行步骤',
          '1. 先核对当前任务的核心目标与输出约束',
          '2. 简明整理要点并输出不超过两句话的回复',
          '## 自检纪律',
          '- 输出前确认无多余前缀与客套话',
        ].join('\n');
        const ed = await api('POST', `/skills/${skId}/edit`, { content, name: 'RSI闭环验收手艺' });
        if (ed.status !== 200) return { pass: false, detail: `edit 手艺失败 HTTP ${ed.status}` };

        const listBefore = await api('GET', '/skills');
        const inCatalogDraft = (listBefore.data.catalog ?? []).some((x: Record<string, any>) => x.id === `superbot:${skId}`);
        if (inCatalogDraft) return { pass: false, detail: '草稿手艺未审前竟出现在线上技能目录 catalog 中（人审隔离失效）' };

        const val = await api('POST', `/skills/${skId}/validate`, { mode: 'static' });
        const valOk = val.status === 200 && val.data.validation?.securityPass === true;

        const can = await api('POST', `/skills/${skId}/canary`, { ratio: 0.9 });
        if (can.status !== 200 || can.data.skill?.status !== 'canary') {
          return { pass: false, detail: `开启灰度失败 HTTP ${can.status}: ${JSON.stringify(can.data).slice(0, 140)}` };
        }

        const dispatchedIds: string[] = [];
        let usedRealIds: string[] = [];
        const tStart = Date.now();
        for (let attempt = 0; attempt < 8 && usedRealIds.length < 3 && Date.now() - tStart < 120_000; attempt++) {
          const tid = await dispatch(`请调用 load_skill 工具（id 参数严格填 "superbot:${skId}"），然后只回复「已读取」两个字。`);
          dispatchedIds.push(tid);
          await pollUntilTerminal(tid, 60_000, { autoApprove: true });
          const ls = await api('GET', '/skills');
          const me = (ls.data.skills ?? []).find((s: Record<string, any>) => s.id === skId);
          const logIds: string[] = (me?.usageLog ?? []).map((x: Record<string, any>) => String(x.taskId));
          usedRealIds = dispatchedIds.filter((id) => logIds.includes(id));
        }
        const lsAfterUse = await api('GET', '/skills');
        const meAfterUse = (lsAfterUse.data.skills ?? []).find((s: Record<string, any>) => s.id === skId);
        const rawLogIds: string[] = (meAfterUse?.usageLog ?? []).map((x: Record<string, any>) => String(x.taskId));
        const noRtPrefix = !rawLogIds.some((id) => id.startsWith('rt_'));
        if (usedRealIds.length < 3) {
          return { pass: false, detail: `120s 内仅 ${usedRealIds.length}/3 个任务真实加载并计入 usageLog（usageLog=${rawLogIds.join(',')}）` };
        }

        for (const tid of usedRealIds) {
          const fb = await api('POST', `/tasks/${tid}/feedback`, { rating: 'down', note: 'RSI 闭环实机验收：负向反馈驱动自动治理' });
          if (fb.status !== 200) return { pass: false, detail: `反馈接口失败 HTTP ${fb.status}（task=${tid}）` };
        }

        // 不手动调 pause/rollback！只轮询等后台 30s 定时器 evaluateCanary 自动治理
        const deadline = Date.now() + 75_000;
        let finalStatus = 'canary';
        while (Date.now() < deadline) {
          await sleep(4000);
          const ls = await api('GET', '/skills');
          const me = (ls.data.skills ?? []).find((s: Record<string, any>) => s.id === skId);
          finalStatus = String(me?.status ?? 'missing');
          if (finalStatus !== 'canary') {
            const catAfter = ls.data.catalog ?? [];
            const stillInCatalog = catAfter.some((x: Record<string, any>) => x.id === `superbot:${skId}`);
            const pass = valOk && noRtPrefix && (finalStatus === 'paused' || finalStatus === 'active') && !stillInCatalog;
            return {
              pass,
              detail: `草稿线上隔离=true、静态验证安全=${valOk}、usageLog 记录真实 taskId（无 rt_）=${noRtPrefix}（${usedRealIds.map((x) => x.slice(-6)).join(',')}）、3 条点踩入账后后台自动治理→${finalStatus}、线上目录移除=${!stillInCatalog}`,
            };
          }
        }
        return { pass: false, detail: '3 条真实点踩反馈后 75s 内后台 evaluateCanary 未自动改变 canary 状态' };
      } finally {
        if (skId) await api('POST', `/skills/${skId}/archive`, {}).catch(() => undefined);
      }
    }
    default:
      return { pass: false, detail: `未知场景 ${id}` };
  }
}

const scenarioState: { newsChainId?: string } = {};

async function main(): Promise<void> {
  const health = await api('GET', '/healthz');
  if (health.data.mock !== false) throw new Error('目标后端不是真实模型模式（mock !== false），拒绝验收');
  const results: Array<Record<string, unknown>> = [];
  let failed = 0;
  const onlyArg = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length);
  const tagArg = process.argv.find((a) => a.startsWith('--tag='))?.slice('--tag='.length);
  const onlySet = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim())) : null;
  const tagSet = tagArg ? new Set(tagArg.split(',').map((s) => s.trim())) : null;
  const targets = SCENARIOS.filter((s) => (!onlySet || onlySet.has(s.id)) && (!tagSet || tagSet.has(s.tag)));
  for (const s of targets) {
    const t0 = Date.now();
    console.log(`\n▶ [${s.id}] ${s.name} 开始…`);
    let res: { pass: boolean; detail: string; extra?: Record<string, unknown> };
    try {
      res = await runScenario(s.id);
    } catch (e) {
      res = { pass: false, detail: e instanceof Error ? e.message : String(e) };
    }
    if (res.extra && typeof res.extra.newsChainId === 'string') scenarioState.newsChainId = res.extra.newsChainId;
    if (!res.pass) failed += 1;
    results.push({ id: s.id, name: s.name, pass: res.pass, wallMs: Date.now() - t0, detail: res.detail });
    console.log(`${res.pass ? '✓' : '✗'} [${s.id}] ${((Date.now() - t0) / 1000).toFixed(1)}s — ${res.detail}`);
  }
  console.log(`\n真实场景验收结果：${results.length - failed}/${results.length} 通过（本次执行 ${targets.length} 条）`);
  if (failed > 0) process.exit(1);
}

await main();
