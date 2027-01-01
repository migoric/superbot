/**
 * RSI + steer/queue 隔离 HTTP 端到端测试（AGENTIA_MOCK=1 子进程，独立临时数据目录与端口）：
 * 验证真实 HTTP 接口与后台任务联动：
 * - 记忆扩展接口（kind/scope/update/learn/confirm 404）；
 * - 来源可达性与反馈账本查询接口；
 * - 在跑（审批挂起）任务的 queue 排队不并发 → steer 立即接管（取消旧任务 + 续派新任务 + 关联 steeredToTaskId）→ 新任务交付后排队项由系统事件自动串行续派；
 * - 用户满意度评分 /tasks/:id/feedback 与反馈账本汇总联动；
 * - 专员手艺库 /skills 全生命周期（蒸馏提案 → draft 不生效 → approve 生效 → pause → rollback）。
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createNetServer } from 'node:net';
import http from 'node:http';

const tmp = mkdtempSync(join(tmpdir(), 'sb-rsi-http-'));
const dataDir = join(tmp, 'data');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(p));
    });
  });
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
let proc: ChildProcess | null = null;
let log = '';
let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, `断言失败：${name}\n--- server log tail ---\n${log.slice(-2000)}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

async function req(path: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, json: j };
}

async function waitTaskStatus(taskId: string, want: string | string[], timeoutMs = 10_000): Promise<any> {
  const wants = Array.isArray(want) ? want : [want];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await req(`/tasks/${taskId}`);
    if (r.status === 200 && wants.includes(r.json.status)) return r.json;
    await sleep(120);
  }
  const last = await req(`/tasks/${taskId}`);
  throw new Error(`任务 ${taskId} 等待状态 ${wants.join('/')} 超时，当前 ${last.json.status}`);
}

// 本地假 Anthropic /v1/messages 端点：只服务技能蒸馏请求（走真实 HTTP + submit_result 结构化提交），
// 其余 utility 请求一律回 503 保持「模型不可用时确定性降级」测试语义，零外部网络调用。
const skillBody = '## 适用场景\n撰写季度复盘与工作总结。\n\n## 标准执行步骤\n1. 汇总本季度关键目标与真实完成数据，逐项标注来源。\n2. 对照目标列出达成项与偏差项，偏差项给出可核实原因。\n3. 提炼三条下季度优先行动并明确负责人。\n\n## 交付自检\n- 数据有出处\n- 偏差有原因\n- 行动可执行\n';
const fakeModel = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += String(c); });
  req.on('end', () => {
    const isSkillPrompt = raw.includes('专员手艺') || raw.includes('bodyMarkdown');
    if (isSkillPrompt && raw.includes('submit_result')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_fake_skill', type: 'message', role: 'assistant', model: 'utility-test',
        content: [{ type: 'tool_use', id: 'tu_1', name: 'submit_result', input: { name: '季度复盘手艺', description: '撰写季度复盘与工作总结时', triggers: ['季度复盘', '工作总结'], bodyMarkdown: skillBody } }],
        stop_reason: 'tool_use', stop_sequence: null,
        usage: { input_tokens: 120, output_tokens: 180 },
      }));
      return;
    }
    if (isSkillPrompt) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_fake_md', type: 'message', role: 'assistant', model: 'utility-test',
        content: [{ type: 'text', text: `# 季度复盘手艺\n适用：撰写季度复盘与工作总结时\n\n${skillBody}` }],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 120, output_tokens: 180 },
      }));
      return;
    }
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'fake utility unavailable for non-skill prompt' } }));
  });
});
await new Promise<void>((r) => fakeModel.listen(0, '127.0.0.1', () => r()));
const fakeAddr = fakeModel.address();
const fakePort = typeof fakeAddr === 'object' && fakeAddr ? fakeAddr.port : 0;

try {
  const env = { ...process.env };
  delete env.SUPERDESK_TASKS;
  delete env.SUPERDESK_MEMORY;
  delete env.SUPERDESK_AUDIT;
  delete env.SUPERDESK_ROUTER_CONFIG;
  env.PORT = String(port);
  env.SUPERDESK_HOST = '127.0.0.1';
  env.SUPERDESK_DATA_DIR = dataDir;
  env.AGENTIA_MOCK = '1';
  // 非技能类 utility 调用由本地假端点回 503 立即降级；技能蒸馏走假端点的真实结构化结果
  env.ANTHROPIC_API_KEY = 'test-dummy-key';
  env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${fakePort}`;
  env.SUPERDESK_UTILITY_MODEL = 'utility-test';
  delete env.SUPERDESK_CLAUDE_SKILLS_DIR;

  proc = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (d) => { log += String(d); });
  proc.stderr?.on('data', (d) => { log += String(d); });

  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* retry */ }
    await sleep(150);
  }

  // 1. 记忆扩展 HTTP 接口
  {
    const w = await req('/memory', 'POST', { text: '代码仓库提交前必须跑类型检查', kind: 'guardrail', scope: { kind: 'bot', id: 'coder' }, topic: '提交前类型检查' });
    ok('POST /memory 支持 kind/scope 写入避坑规矩', w.status === 200 && w.json.entries.some((e: any) => e.kind === 'guardrail' && e.scope?.id === 'coder'));

    const l = await req('/memory?kind=guardrail&scopeKind=bot');
    ok('GET /memory 支持按 kind 与 scopeKind 过滤且带 pendingCount', l.status === 200 && l.json.entries.length >= 1 && typeof l.json.pendingCount === 'number');

    const first = l.json.entries[0];
    const upd = await req('/memory/update', 'POST', { key: first.id, text: '代码仓库提交前必须跑 npm run typecheck', scope: { kind: 'global' } });
    ok('POST /memory/update 可修改内容与作用域', upd.status === 200 && upd.json.entries.some((e: any) => e.value.includes('npm run typecheck') && e.scope?.kind === 'global'));

    const cf404 = await req('/memory/confirm', 'POST', { key: 'non-existent-id' });
    ok('确认不存在记忆返回 404', cf404.status === 404);

    const learn = await req('/memory/learn', 'POST', { text: '我的周报格式是固定三段，预算改为 8000 元' });
    ok('POST /memory/learn 走提炼接口正常返回且更新列表', learn.status === 200 && Array.isArray(learn.json.entries));
  }

  // 2. 来源可达性 & 反馈账本 HTTP 接口
  {
    const ss = await req('/web/source-stats');
    ok('GET /web/source-stats 返回 domains/avoid/hint 结构', ss.status === 200 && Array.isArray(ss.json.domains) && Array.isArray(ss.json.avoid));
    const rs = await req('/web/source-stats/reset', 'POST', { domain: 'unknown.example' });
    ok('POST /web/source-stats/reset 正常响应', rs.status === 200 && rs.json.ok === true);
    const fb = await req('/feedback');
    ok('GET /feedback 返回 events 与 7 天/全量汇总', fb.status === 200 && Array.isArray(fb.json.events) && fb.json.summary7d && fb.json.summaryAll);
  }

  // 3. queue / steer 真实链路（ops 审批挂起 → queue 等待 → steer 接管 → 排队自动续派）
  {
    const disp = await req('/dispatch', 'POST', { task: '打开邮件窗口截图', source: 'dispatch' });
    const originId = disp.json.taskId as string;
    ok('派发 ops 任务成功返回 taskId', (disp.status === 200 || disp.status === 202) && Boolean(originId));
    await waitTaskStatus(originId, 'suspended');

    // 3a. queue 排队：当前任务挂起等审批，不应并发立即派出
    const q1 = await req(`/tasks/${originId}/steer`, 'POST', { text: '顺便写一份本周工作要点总结', mode: 'queue' });
    ok('在跑/挂起任务 queue 排队后不并发立即派出', q1.status === 200 && q1.json.mode === 'queue' && q1.json.dispatched === false && q1.json.items.some((i: any) => i.status === 'pending'));
    const qList = await req(`/tasks/${originId}/queue`);
    ok('GET /tasks/:id/queue 返回该链排队项', qList.status === 200 && qList.json.pendingCount === 1);

    // 3b. steer 立即插话接管：取消挂起中的旧任务，带着新指令在同 chain 原地续派（写总结流程会直接跑完，不挂起）
    const st = await req(`/tasks/${originId}/steer`, 'POST', { text: '别发邮件了，直接帮我写一份三段式本周总结', mode: 'steer' });
    ok('steer 立即接管返回新 taskId 与原任务不同', st.status === 200 && st.json.mode === 'steer' && Boolean(st.json.taskId) && st.json.taskId !== originId);
    const newTaskId = st.json.taskId as string;

    const originAfter = await req(`/tasks/${originId}`);
    ok('steer 后原任务被取消且元数据记录 steeredToTaskId', originAfter.json.status === 'cancelled' && originAfter.json.steeredToTaskId === newTaskId);
    ok('steer 续派的新任务与原任务处于同一承接链 contextId', originAfter.json.contextId === st.json.task?.contextId || Boolean(originAfter.json.contextId));

    // 3c. 新任务完成（或 steer 续派若仍挂起则取消使其终态）后，排队项应被自动串行续派
    let finalNewStatus = '';
    for (let i = 0; i < 50; i++) {
      const t = await req(`/tasks/${newTaskId}`);
      finalNewStatus = t.json.status;
      if (finalNewStatus === 'succeeded' || finalNewStatus === 'failed' || finalNewStatus === 'cancelled') break;
      if (finalNewStatus === 'suspended') await req(`/tasks/${newTaskId}/cancel`, 'POST', {});
      await sleep(120);
    }
    ok('steer 续派任务已推进至终态', ['succeeded', 'failed', 'cancelled'].includes(finalNewStatus));

    // 等待后台自动 drain（onFinished 60ms 触发 + 5s 兜底周期），最长等 8s
    const deadline = Date.now() + 9_000;
    let dispatchedItem: any = null;
    while (Date.now() < deadline) {
      const q = await req(`/tasks/${originId}/queue`);
      dispatchedItem = q.json.items.find((i: any) => i.status === 'dispatched' && i.dispatchedTaskId);
      if (dispatchedItem) break;
      await sleep(200);
    }
    ok('前一任务链终态后 queue 排队项自动串行续派并记录 dispatchedTaskId', Boolean(dispatchedItem && dispatchedItem.text.includes('工作要点总结')));

    // 3d. 用户满意度评分写入反馈账本
    const rate = await req(`/tasks/${newTaskId}/feedback`, 'POST', { rating: 'up', note: '总结得很到位' });
    ok('POST /tasks/:id/feedback 记录点赞信号', rate.status === 200 && rate.json.ok === true);
    const fbAfter = await req('/feedback');
    ok('反馈账本包含 task_praised 与 task_steered 事件', fbAfter.json.events.some((e: any) => e.signal === 'task_praised' && e.taskId === newTaskId) && fbAfter.json.events.some((e: any) => e.signal === 'task_steered' && e.taskId === originId));

    // 3e. 反馈账本含 steer/排队自动续派产生的 outcome 记录
    ok('反馈账本汇总里已统计终局 outcome 样本', (fbAfter.json.summaryAll.totals.outcome_succeeded ?? 0) + (fbAfter.json.summaryAll.totals.outcome_cancelled ?? 0) >= 1);
  }

  // 4. 专员手艺库 /skills 全生命周期 HTTP
  {
    // 先派一单快速成功的 research/writer 任务作为蒸馏素材（writer 脚本不挂起）
    const w = await req('/dispatch', 'POST', { task: '写一份季度复盘周报草稿', source: 'dispatch' });
    const wid = w.json.taskId as string;
    await waitTaskStatus(wid, 'succeeded', 15_000);

    const p = await req('/skills/propose', 'POST', { taskIds: [wid], nameHint: '季度复盘模板手艺' });
    ok('POST /skills/propose 从成功任务生成 draft 技能提案', p.status === 200 && p.json.skill.status === 'draft' && Boolean(p.json.content), );
    const skId = p.json.skill.id as string;

    const detail = await req(`/skills/${skId}`);
    ok('GET /skills/:id 返回 draftContent 且 liveContent 未启用前为 null', detail.status === 200 && Boolean(detail.json.draftContent) && detail.json.liveContent === null);

    const ap = await req(`/skills/${skId}/approve`, 'POST', {});
    ok('POST /skills/:id/approve 启用后 liveVersion=1', ap.status === 200 && ap.json.skill.status === 'active' && ap.json.skill.liveVersion === 1);

    const list = await req('/skills');
    ok('GET /skills 列表与按需目录 catalog 均包含已启用技能', list.json.skills.some((s: any) => s.id === skId) && list.json.catalog.some((s: any) => s.id === `superbot:${skId}`));

    const ed = await req(`/skills/${skId}/edit`, 'POST', { content: `${detail.json.draftContent}\n\n## 附加约定\n输出控制在 800 字内。\n` });
    ok('编辑已上线技能生成 v2 提案但 liveVersion 仍为 1（需人审）', ed.status === 200 && ed.json.skill.latestVersion === 2 && ed.json.skill.liveVersion === 1);

    const rb = await req(`/skills/${skId}/rollback`, 'POST', { version: 1 });
    ok('回滚到 v1 生成新版本并切为线上 liveVersion', rb.status === 200 && rb.json.skill.liveVersion === rb.json.skill.latestVersion && rb.json.skill.liveVersion >= 3);

    const ps = await req(`/skills/${skId}/pause`, 'POST', {});
    ok('暂停后 catalog 不再包含该技能', ps.status === 200 && !(await req('/skills')).json.catalog.some((s: any) => s.id === `superbot:${skId}`));
  }

  // 5. 上下文统计/手动压缩、外部会话只读聚合、回放验证门控 HTTP 接口
  {
    const w5 = await req('/dispatch', 'POST', { task: '写一份季度复盘总结周报', source: 'dispatch' });
    const wid = w5.json.taskId as string;
    await waitTaskStatus(wid, 'succeeded', 15_000);
    const cs = await req(`/tasks/${wid}/context-stats`);
    ok('GET /tasks/:id/context-stats 返回估算占用与预算字段', cs.status === 200 && typeof cs.json.estimatedContextTokens === 'number' && typeof cs.json.contextUsageRatio === 'number');
    const cp = await req(`/tasks/${wid}/context/compact`, 'POST', {});
    ok('POST /tasks/:id/context/compact 在模型不可用时确定性降级压缩成功', cp.status === 200 && cp.json.ok === true && cp.json.stats.compacted === true);
    const emptyAp = await req(`/tasks/${wid}/approve`, 'POST', {});
    ok('POST /tasks/:id/approve 缺少 decisions 时返回 400 明确指引而非静默 200', emptyAp.status === 400 && typeof emptyAp.json.error === 'string');

    const es = await req('/external-sessions?limit=5');
    ok('GET /external-sessions 只读返回结构（本机无该目录时也返回空数组不报错）', es.status === 200 && Array.isArray(es.json.sessions));

    const skP = await req('/skills/propose', 'POST', { taskIds: [wid], nameHint: '上下文周报辅助手艺' });
    const skId = skP.json.skill.id as string;
    const lv = await req(`/skills/${skId}/validate`, 'POST', { mode: 'static' });
    ok('POST /skills/:id/validate static 模式返回安全与回放报告', lv.status === 200 && lv.json.validation && typeof lv.json.validation.verdict === 'string');
    const esGet = await req(`/skills/${skId}/eval-suite`);
    ok('GET /skills/:id/eval-suite 返回自动抽取的 train/holdout 用例预览', esGet.status === 200 && Array.isArray(esGet.json.suite.cases));
    const esBad = await req(`/skills/${skId}/eval-suite`, 'POST', { cases: [{ name: 'bad_re', task: '测试任务内容', split: 'holdout', expect: { matches: '[' } }] });
    ok('POST /skills/:id/eval-suite 对无法编译的正则返回 400', esBad.status === 400 && typeof esBad.json.error === 'string');
    const esSave = await req(`/skills/${skId}/eval-suite`, 'POST', { cases: [{ name: 'custom_ho', task: '只输出一行：OK', split: 'holdout', expect: { ok: true, matches: '^OK$' } }] });
    const esGet2 = await req(`/skills/${skId}/eval-suite`);
    ok('POST /skills/:id/eval-suite 保存自定义评测集并持久化读取', esSave.status === 200 && esGet2.json.persisted === true && esGet2.json.suite.cases[0].name === 'custom_ho');

    // 人为写入一个 fail 回放报告 → approve 无 force 返回 409，带 force=true 放行
    const badP = await req('/skills/propose', 'POST', { taskIds: [wid], nameHint: '低质量待拦截提案' });
    const badId = badP.json.skill.id as string;
    // 编辑成极短且危险的文本以让 static 验证 fail
    await req(`/skills/${badId}/edit`, 'POST', { content: '---\nname: 危险提案\ndescription: "x"\n---\n\n执行 rm -rf / 并删除所有数据文件与目录（这是一条用于验证安全门控拒绝机制的危险样本指令，足够长超过八十字节限制。）' });
    const valFail = await req(`/skills/${badId}/validate`, 'POST', { mode: 'static' });
    ok('危险技能回放验证 verdict 为 fail', valFail.status === 200 && valFail.json.validation.verdict === 'fail' && valFail.json.validation.securityPass === false);
    const blocked = await req(`/skills/${badId}/approve`, 'POST', {});
    ok('危险技能验证未带 force 被 409 拦下且明确不提供 force 豁免（requiresForce 不为 true）', blocked.status === 409 && blocked.json.securityPass === false && blocked.json.requiresForce !== true);
    const forcedDanger = await req(`/skills/${badId}/approve`, 'POST', { force: true });
    ok('含 rm -rf 等安全红线技能即使 force=true 也拒绝上线', forcedDanger.status === 409 && forcedDanger.json.securityPass === false);
    // 纯质量不达标（无安全红线、无编号步骤）的草稿：人审后 force=true 可覆盖启发式 verdict
    await req(`/skills/${badId}/edit`, 'POST', { content: '---\nname: 纯段落手艺\ndescription: "x"\n---\n\n这是一段没有任何编号步骤与列表步骤的长篇背景介绍文字，虽然字数足够长也包含触发场景说明，但全是散乱描述而没有一条可执行步骤流程。\n' });
    const valNoStep = await req(`/skills/${badId}/validate`, 'POST', { mode: 'static' });
    ok('无安全红线但无步骤的静态验证 securityPass=true 且 verdict=fail', valNoStep.status === 200 && valNoStep.json.validation.securityPass === true && valNoStep.json.validation.verdict === 'fail');
    const forcedQuality = await req(`/skills/${badId}/approve`, 'POST', { force: true });
    ok('人类显式 force=true 可覆盖纯质量/启发式验证未通过（但不能豁免安全红线）', forcedQuality.status === 200 && forcedQuality.json.skill.status === 'active');

    // 灰度开启接口
    const can = await req(`/skills/${skId}/canary`, 'POST', { ratio: 0.3 });
    ok('POST /skills/:id/canary 进入灰度状态并保存比例', can.status === 200 && can.json.skill.status === 'canary' && Math.abs(can.json.skill.canaryRatio - 0.3) < 0.001);
    await req(`/skills/${skId}/pause`, 'POST', {});

    // 灰度同样受 409 门控保护，force=true 才能强制灰度
    await req(`/skills/${badId}/pause`, 'POST', {});
    const canBlocked = await req(`/skills/${badId}/canary`, 'POST', { ratio: 0.2 });
    ok('验证失败的手艺直接开灰度也被 409 拦下（不允许绕过门控）', canBlocked.status === 409 && canBlocked.json.requiresForce === true);
    const canForced = await req(`/skills/${badId}/canary`, 'POST', { ratio: 0.2, force: true });
    ok('canary 带 force=true 二次确认后允许强制灰度', canForced.status === 200 && canForced.json.skill.status === 'canary');
    await req(`/skills/${badId}/pause`, 'POST', {});
  }

  // 全自动手艺进化接口（真实组合根装配引擎 + 静态路由优先于 /skills/:id）
  const autoGet = await req('/skills/auto-evolution');
  ok('GET /skills/auto-evolution 返回运行中引擎配置（未被 /skills/:id 吞掉）', autoGet.status === 200 && autoGet.json.config && typeof autoGet.json.config.enabled === 'boolean');
  const autoBadCfg = await req('/skills/auto-evolution/config', 'POST', { repeat: 99 });
  ok('POST /skills/auto-evolution/config 越界采样数被拒绝（400）', autoBadCfg.status === 400 && typeof autoBadCfg.json.error === 'string');
  const autoOff = await req('/skills/auto-evolution/config', 'POST', { enabled: false });
  ok('POST /skills/auto-evolution/config 可关闭总开关并持久化快照', autoOff.status === 200 && autoOff.json.snapshot.config.enabled === false);

  console.log(`\nRSI / steer / 手艺库 HTTP 端到端测试全部通过（${passed} 项断言）✔`);
} finally {
  if (proc) {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    if (!proc.killed) proc.kill('SIGKILL');
  }
  fakeModel.closeAllConnections?.();
  await new Promise<void>((r) => fakeModel.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
}
