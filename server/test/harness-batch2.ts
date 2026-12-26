/**
 * 第二批 Harness 专项验证：
 * 1. 自动化零模型预检（纯函数、只读沙箱真实拦截写盘、跳过历史记录不计失败）
 * 2. 代码任务确定性硬路由（参数解析/cwd 匹配/工具层锁定入参 + 验收 requireTools 未调用 code_agent 判硬伤）
 * 3. HANDOFF 状态文件（0600 原子落盘、防路径穿越、续派注入与剥离防嵌套）
 * 4. 隔离 MOCK 服务 HTTP 端到端：dispatch 后 blackboard 硬路由锁定、终态写 HANDOFF 文件、同 contextId 续派注入 HANDOFF
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

const tmp = mkdtempSync(join(tmpdir(), 'sb-batch2-'));
process.env.SUPERDESK_AUTOMATIONS = join(tmp, 'automations.json');
process.env.SUPERDESK_TASKS = join(tmp, 'unit-tasks.jsonl');

const { normalizePrecheck, runAutomationPrecheck } = await import('../src/automations/precheck.js');
const {
  addAutomation,
  recordAutomationSkip,
  updateAutomation,
  settleAutomationRun,
  resetAutomationCache,
} = await import('../src/automations/automations.js');
const { runBashSafeDetailed, probeReadOnlySandbox } = await import('../src/workers/shell-runner.js');
const { resolveHardCodeRoute, buildHardCodeBlock } = await import('../src/coding/hard-route.js');
const { verifyDelivery, shouldSkipModelReview } = await import('../src/runtime/acceptance.js');
const { writeTaskHandoff, buildHandoffBlock, handoffFilePath, handoffDir } = await import('../src/tasks/handoff.js');
const { buildContextText } = await import('../src/tasks/context.js');

const tasksFile = join(tmp, 'unit-tasks.jsonl');
const ok = (msg: string) => console.log(`✓ ${msg}`);

try {
  // ---- 1. 预检纯逻辑与只读沙箱 ----
  assert.throws(() => normalizePrecheck({ type: 'url_change', url: 'file:///etc/passwd' }), /http\/https/);
  assert.throws(() => normalizePrecheck({ type: 'command', command: '' }), /预检命令长度/);
  const pCmd = normalizePrecheck({ type: 'command', command: ' git status --porcelain ' });
  assert.equal(pCmd?.type === 'command' ? pCmd.command : '', 'git status --porcelain');
  assert.equal(normalizePrecheck(null), undefined);

  const failCmd = await runAutomationPrecheck(pCmd!, undefined, 1000, {
    runCommand: async () => ({ code: 1, timedOut: false, text: 'nothing' }),
  });
  assert.equal(failCmd.pass, false);
  assert.match(failCmd.reason, /退出码 1/);
  const passCmd = await runAutomationPrecheck(pCmd!, undefined, 1000, {
    runCommand: async () => ({ code: 0, timedOut: false, text: '' }),
  });
  assert.equal(passCmd.pass, true);

  // 真实只读沙箱：touch 写文件被拦截，目标文件绝不落盘；退出码判定准确
  const forbiddenTarget = join(tmp, 'precheck-write-probe.txt');
  const touchRes = await runBashSafeDetailed({ command: `touch "${forbiddenTarget}"`, timeout_seconds: 10 }, { readOnly: true });
  assert.equal(existsSync(forbiddenTarget), false, '只读预检绝不能写出文件');
  assert.ok(touchRes.blockedReason || touchRes.code !== 0);
  const echoRes = await runBashSafeDetailed({ command: 'echo ok' }, { readOnly: true });
  if (await probeReadOnlySandbox()) assert.equal(echoRes.code, 0);
  else assert.ok(echoRes.blockedReason, '内核沙箱不可用时只读 bash 必须 fail-closed 拒绝，不得降级执行');
  const realPre = await runAutomationPrecheck({ type: 'command', command: `touch "${forbiddenTarget}"` }, undefined);
  assert.equal(realPre.pass, false);

  // url_change 哈希基线：首次建基线跑、相同跳过、变化放行、抓取失败 fail-closed
  const uPre = { type: 'url_change', url: 'https://example.com/feed' } as const;
  const u1 = await runAutomationPrecheck(uPre, undefined, 1000, { fetchText: async () => 'hello-v1' });
  assert.equal(u1.pass, true);
  assert.ok(u1.state.lastHash);
  const u2 = await runAutomationPrecheck(uPre, u1.state, 2000, { fetchText: async () => 'hello-v1' });
  assert.equal(u2.pass, false);
  assert.match(u2.reason, /无变化/);
  const u3 = await runAutomationPrecheck(uPre, u2.state, 3000, { fetchText: async () => 'hello-v2' });
  assert.equal(u3.pass, true);
  const u4 = await runAutomationPrecheck(uPre, u3.state, 4000, { fetchText: async () => { throw new Error('timeout'); } });
  assert.equal(u4.pass, false);

  // 跳过记录：推进排期、不占 taskId、不清 lastTaskId、不计失败、once 改为 5 分钟后重试条件
  const auto = addAutomation({
    title: '测试预检跳过记录',
    schedule: { freq: 'interval', hour: 0, minute: 0, intervalMinutes: 60 },
    precheck: { type: 'command', command: 'false' },
    now: 10_000,
  });
  const nextBefore = auto.nextRunAt;
  const skipped = recordAutomationSkip(auto.id, '预检条件未满足', true, 20_000, 'auto', { lastResult: 'exit_1' });
  assert.equal(skipped?.runs?.[0]?.status, 'skipped');
  assert.equal(skipped?.runs?.[0]?.taskId, undefined);
  assert.ok((skipped?.nextRunAt ?? 0) > nextBefore);
  assert.equal(skipped?.lastTaskId, null);
  assert.equal(skipped?.consecutiveFailures, 0);
  assert.equal(skipped?.enabled, true);
  settleAutomationRun(auto.id, 'nonexistent', 'failed');
  const cleared = updateAutomation(auto.id, { precheck: null });
  assert.equal(cleared?.precheck, undefined);
  assert.equal(cleared?.precheckState, undefined);

  // once 单次自动化预检重试宽限期：5 分钟间隔重试但锚点不顺延，到期自动停用并标 needsAttention
  const { ONCE_PRECHECK_RETRY_WINDOW_MS } = await import('../src/automations/automations.js');
  assert.equal(ONCE_PRECHECK_RETRY_WINDOW_MS, 30 * 60_000);
  const realNow = Date.now();
  const onceAuto = addAutomation({
    title: '单次预检宽限期验证',
    schedule: { freq: 'once', hour: 0, minute: 0, runAt: realNow + 120_000 },
    precheck: { type: 'command', command: 'false' },
  });
  const t0 = onceAuto.nextRunAt;
  assert.equal(onceAuto.schedule.runAt, t0);
  for (const mins of [0, 5, 10, 15, 20, 25]) {
    const s = recordAutomationSkip(onceAuto.id, '预检退出码 1', true, t0 + mins * 60_000, 'auto');
    assert.equal(s?.enabled, true, `${mins} 分钟时应仍在宽限期内允许重试`);
    assert.equal(s?.precheckRetrySince, t0, '重试锚点必须保持原定触发时刻不顺延');
    assert.equal(Boolean(s?.needsAttention), false);
  }
  // 25 分钟那次已把下次重试排到 deadline（T0+30min），读取当前存储状态确认
  const { listAutomations } = await import('../src/automations/automations.js');
  const after25 = listAutomations().find((x) => x.id === onceAuto.id);
  assert.equal(after25?.nextRunAt, t0 + 30 * 60_000, '第 6 次跳过后的重试时刻应收敛到 30 分钟截止点');
  const givenUp = recordAutomationSkip(onceAuto.id, '预检退出码 1', true, t0 + 30 * 60_000, 'auto');
  assert.equal(givenUp?.enabled, false, '到达宽限期仍未通过应自动停用 once');
  assert.equal(givenUp?.needsAttention, true);
  assert.equal(givenUp?.precheckRetrySince, undefined);
  assert.match(givenUp?.runs?.[0]?.skipReason ?? '', /已自动停用/);
  assert.equal(givenUp?.consecutiveFailures, 0, '预检跳过停用不算运行失败，不增连续失败计数');
  assert.equal(givenUp?.lastTaskId, null);

  resetAutomationCache();
  ok('自动化零模型预检：只读沙箱拦截写盘、url_change 哈希基线、跳过历史不计失败且可清空配置');

  // ---- 2. 代码硬路由纯函数与验收 requireTools ----
  const projects = [
    { name: 'app', path: '/repo/app', mtime: 5 },
    { name: 'superbot', path: '/repo/superbot', mtime: 2 },
  ];
  const fakeCwd = (p: string) => p.startsWith('/repo/');
  const r1 = resolveHardCodeRoute({
    task: '修一下 superbot 的登录 bug',
    botId: 'coder',
    codeDefaults: { engine: 'claude', mode: 'edit', cwd: '' },
    projects,
    cwdExists: fakeCwd,
  });
  assert.equal(r1.hard, true);
  assert.equal(r1.reason, 'bot_id_coder');
  assert.equal(r1.codeOpts?.engine, 'claude');
  assert.equal(r1.codeOpts?.cwd, '/repo/superbot');
  assert.equal(r1.cwdSource, 'project_name');

  const r2 = resolveHardCodeRoute({
    task: '看看 /repo/app 这里为啥报错',
    codeOpts: { engine: 'codex', mode: 'plan' },
    projects,
    cwdExists: fakeCwd,
  });
  assert.equal(r2.reason, 'explicit_code_opts');
  assert.equal(r2.codeOpts?.cwd, '/repo/app');
  assert.equal(r2.codeOpts?.engine, 'codex');
  assert.equal(r2.codeOpts?.mode, 'plan');

  const r3 = resolveHardCodeRoute({
    task: '帮我优化一下这个项目',
    botId: 'coder',
    codeOpts: { mode: 'plan' },
    projects,
    cwdExists: fakeCwd,
  });
  // 项目名匹配不到时，多项目环境不乱猜 cwd，但 engine/mode 仍锁定
  assert.equal(r3.codeOpts?.mode, 'plan');
  assert.equal(r3.codeOpts?.cwd, undefined);
  assert.equal('cwd' in (r3.codeOpts ?? {}), false);

  assert.equal(resolveHardCodeRoute({ task: '写一首诗', botId: 'writer', projects, cwdExists: fakeCwd }).hard, false);
  const block = buildHardCodeBlock(r1);
  assert.match(block, /编程硬路由/);
  assert.match(block, /必须实际调用 code_agent/);
  assert.doesNotMatch(block, /纯文本任务忽略/);

  const shortDraft = '已修好登录问题。';
  const vMiss = await verifyDelivery({
    taskText: '修一下 superbot 的登录 bug',
    finalText: shortDraft,
    criteria: [],
    toolNames: [],
    mock: true,
    requireTools: ['code_agent'],
  });
  assert.equal(vMiss.verification.status, 'issues_found');
  assert.match(vMiss.verification.issues.join(' '), /code_agent/);
  const vOk = await verifyDelivery({
    taskText: '修一下 superbot 的登录 bug',
    finalText: shortDraft,
    criteria: [],
    toolNames: ['code_agent'],
    mock: true,
    requireTools: ['code_agent'],
  });
  assert.equal(vOk.verification.status, 'passed');
  assert.equal(
    shouldSkipModelReview({ taskText: '修 bug', finalText: shortDraft, criteria: [], toolNames: [], requireTools: ['code_agent'] }),
    false,
  );
  ok('代码硬路由：cwd/engine/mode 确定性锁定、未锁定目录不乱猜、验收拦截纯文本冒充编程');

  // ---- 3. HANDOFF 落盘与注入/剥离 ----
  const fakeRec = {
    taskId: 'task_h1',
    status: 'succeeded',
    createdAt: 1000,
    spec: {
      options: { blackboard: { contextId: 'chain_batch2_test', taskText: '给登录模块补单元测试', codeOpts: { cwd: '/repo/superbot' } } },
      messages: [{ role: 'user', content: '给登录模块补单元测试' }],
    },
    result: {
      finalText: '已补充 6 个单元测试用例并通过 npm test。',
      verification: { status: 'passed', issues: [] },
      trace: {
        spans: [
          {
            events: [
              { time: 1, name: 'tool.input', body: { tool: 'edit_file', tool_use_id: 'a', input: JSON.stringify({ path: '/repo/superbot/src/auth.test.ts' }) } },
            ],
          },
        ],
      },
    },
  };
  const file = writeTaskHandoff(fakeRec, tasksFile, 5000);
  assert.ok(file && existsSync(file));
  assert.ok(file!.startsWith(handoffDir(tasksFile)));
  assert.equal(statSync(file!).mode & 0o777, 0o600);
  const md = readFileSync(file!, 'utf8');
  assert.match(md, /给登录模块补单元测试/);
  assert.match(md, /\/repo\/superbot\/src\/auth\.test\.ts/);
  const hBlock = buildHandoffBlock('chain_batch2_test', tasksFile);
  assert.ok(hBlock?.includes('完整交接状态文件：'));

  // 防路径穿越：contextId 带 ../../ 也只落在 handoffs 目录里
  const evilPath = handoffFilePath('../../etc/passwd', tasksFile)!;
  assert.equal(dirname(evilPath), handoffDir(tasksFile));

  // 默认路径一致性回归：不传 tasksFile 时落盘位置必须与 handoffFilePath / TASKS_FILE 目录完全一致
  // （线上桌面端未设 SUPERDESK_TASKS 环境变量，曾因此把 HANDOFF 写进系统 tmpdir 而 blackboard 指向 data/handoffs）
  const { TASKS_FILE } = await import('../src/paths.js');
  assert.equal(dirname(handoffFilePath('chain_default_dir')!), handoffDir());
  const defaultWritten = writeTaskHandoff(
    { ...fakeRec, spec: { ...fakeRec.spec, options: { blackboard: { contextId: 'chain_default_dir', taskText: '默认路径一致性' } } } },
    undefined,
    6000,
  );
  assert.ok(defaultWritten && defaultWritten === handoffFilePath('chain_default_dir'));
  assert.ok(defaultWritten!.startsWith(TASKS_FILE === ':memory:' ? handoffDir() : join(dirname(TASKS_FILE), 'handoffs')));

  // 本地工具事件口径回归：code_agent 只在根 span 的 tool.input/tool.output 事件里（挂起恢复后尤其如此），
  // 没有 capability span，toolNamesFromResult 也必须识别出来，否则 requireTools 误伤真实硬路由执行
  const { toolNamesFromResult, shouldSkipModelReview: skipReview } = await import('../src/runtime/acceptance.js');
  const resumedTraceResult = {
    trace: {
      spans: [
        {
          kind: 'run',
          name: 'superdesk-router',
          events: [
            { time: 1, name: 'tool.input', body: { tool: 'code_agent', tool_use_id: 'tool_x', input: '{"mode":"plan"}' } },
            { time: 2, name: 'tool.output', body: { tool: 'code_agent', tool_use_id: 'tool_x', ok: true } },
          ],
        },
        { kind: 'llm.turn', name: 'kimi-k2.5', events: [] },
      ],
    },
  };
  const detectedTools = toolNamesFromResult(resumedTraceResult);
  assert.ok(detectedTools.includes('code_agent'), `应识别事件中的 code_agent，实际 ${JSON.stringify(detectedTools)}`);
  assert.ok(!detectedTools.includes('bash'));
  const vResumedOk = await verifyDelivery({
    taskText: '读取 package.json 的 version',
    finalText: 'version 是 0.0.6',
    criteria: [],
    toolNames: detectedTools,
    mock: true,
    requireTools: ['code_agent'],
  });
  assert.equal(vResumedOk.verification.status, 'passed');
  assert.equal(skipReview({ taskText: '改代码', finalText: '改好了', criteria: [], toolNames: detectedTools }), false);

  // 旧记录没有 blackboard.taskText 时，剥离 HANDOFF 与承接上下文块不污染用户原话
  const legacyRec = {
    taskId: 'task_legacy',
    status: 'succeeded',
    createdAt: 2000,
    spec: { options: { blackboard: { contextId: 'chain_batch2_test' } }, messages: [{ role: 'user', content: `原始追问\n\n${hBlock}` }] },
    result: { finalText: '上一轮结果' },
  };
  const ctxText = buildContextText([legacyRec], 'chain_batch2_test');
  assert.ok(ctxText?.includes('用户此前：原始追问'));
  assert.ok(!ctxText?.includes('用户此前：原始追问\n\n【HANDOFF'));
  ok('HANDOFF 状态文件：0600 原子落盘、trace 文件归因、路径防穿越与上下文防嵌套剥离');

  // 同链并发落盘加固：随机临时文件名 + 原子 rename，不残留 .tmp、最终文件始终完整可读
  const { readdirSync } = await import('node:fs');
  const beforeTmpCount = readdirSync(handoffDir(tasksFile)).filter((f) => f.endsWith('.tmp')).length;
  const chainConcurrency = 'chain_concurrent_handoff';
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      Promise.resolve().then(() =>
        writeTaskHandoff(
          {
            taskId: `task_conc_${i}`,
            status: i % 2 === 0 ? 'succeeded' : 'failed',
            createdAt: 1000 + i,
            finishedAt: 2000 + i,
            spec: { options: { blackboard: { contextId: chainConcurrency, taskText: `并发任务 ${i}` } } },
            result: { finalText: `第 ${i} 号并发任务的完整交接摘要，足够长度验证内容不交错。` },
          },
          tasksFile,
        ),
      ),
    ),
  );
  const finalConcFile = handoffFilePath(chainConcurrency, tasksFile)!;
  assert.ok(results.every((r) => r === finalConcFile));
  const afterTmpCount = readdirSync(handoffDir(tasksFile)).filter((f) => f.endsWith('.tmp')).length;
  assert.equal(afterTmpCount, beforeTmpCount, '并发落盘后绝不能残留 .tmp 临时文件');
  const concMd = readFileSync(finalConcFile, 'utf8');
  assert.match(concMd, /# 交接状态（HANDOFF）/);
  assert.ok(concMd.length > 100 && concMd.endsWith('\n'));

  // plan 模式引擎内部噪音清洗：剔除 ExitPlanMode 不可用说明，保留正文与真实文件名讨论
  const { stripPlanModeNoise } = await import('../src/coding/coders.js');
  const noisyPlan = '已完成只读分析。\n\n**方案**：1. 修改 src/login.ts；2. 补单元测试。\n\n补充说明：改动范围可控。另外执行引擎提示 `ExitPlanMode` 工具在当前会话不可用，但本任务就是纯只读查询，不影响结果。';
  const cleanPlan = stripPlanModeNoise(noisyPlan);
  assert.ok(!cleanPlan.includes('ExitPlanMode'), `清洗后不应再出现 ExitPlanMode：${cleanPlan}`);
  assert.ok(cleanPlan.includes('**方案**：1. 修改 src/login.ts；2. 补单元测试。'));
  assert.ok(cleanPlan.endsWith('补充说明：改动范围可控。'));
  const keepFileName = stripPlanModeNoise('已修改 ExitPlanMode.ts 中的类型定义，未提及其它工具。');
  assert.equal(keepFileName, '已修改 ExitPlanMode.ts 中的类型定义，未提及其它工具。');
  ok('并发 HANDOFF 随机临时文件无残留 + plan 模式 ExitPlanMode 噪音精准清洗');

  // plan 模式模型复核提示词带「只读方案与截断」语义说明，避免把未来文件改动建议误判成违背不改盘要求
  let capturedPrompt = '';
  const vPlanReview = await verifyDelivery(
    {
      taskText: '只读分析给出修改方案，不要改任何文件',
      finalText: '方案建议未来新增 server/test/precheck.test.ts 并在 package.json 加脚本（本轮未修改任何文件）。',
      criteria: [],
      toolNames: ['code_agent'],
      planMode: true,
      evidenceText: 'Claude Code 完成了（2 轮）：package.json scripts 包含 test...（返回被截断）',
    },
    {
      callModel: async (req) => {
        capturedPrompt = req.prompt;
        return '{"pass":true,"issues":[],"note":"方案合理"}';
      },
      modelName: 'mock-verifier',
    },
  );
  assert.equal(vPlanReview.verification.status, 'passed');
  assert.ok(capturedPrompt.includes('只读方案（plan）任务') && capturedPrompt.includes('截断不代表未发生'), '复核 prompt 必须带 plan 模式说明');
  ok('plan 模式交付复核提示词语义说明（未来改动建议 ≠ 已改盘、证据截断说明）验证通过');

  // ---- 4. 隔离 MOCK 服务端到端验证 submitTask 与 HANDOFF 闭环 ----
  const projRoot = join(tmp, 'proj-roots');
  const projDir = join(projRoot, 'hardproj_alpha');
  mkdirSync(join(projDir, '.git'), { recursive: true });
  writeFileSync(join(projDir, 'package.json'), JSON.stringify({ name: 'hardproj_alpha' }));

  const port = 24000 + Math.floor(Math.random() * 8000);
  const base = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      SUPERDESK_HOST: '127.0.0.1',
      API_KEY: '',
      AGENTIA_MOCK: '1',
      SUPERDESK_PROJECT_ROOTS: projRoot,
      SUPERDESK_TASKS: join(tmp, 'srv-tasks.jsonl'),
      SUPERDESK_TASK_META: join(tmp, 'srv-task-meta.json'),
      SUPERDESK_MOCK_TASKS: join(tmp, 'srv-mock-tasks.json'),
      SUPERDESK_WEBHOOKS_FILE: join(tmp, 'srv-webhooks.json'),
      SUPERDESK_SETTINGS: join(tmp, 'srv-settings.json'),
      SUPERDESK_BOTS: join(tmp, 'srv-bots.json'),
      SUPERDESK_RULES: join(tmp, 'srv-rules.json'),
      SUPERDESK_AUTOMATIONS: join(tmp, 'srv-automations.json'),
      SUPERDESK_COLLAB_FILE: join(tmp, 'srv-collab.json'),
      SUPERDESK_AUDIT: join(tmp, 'srv-audit.jsonl'),
      SUPERDESK_MEMORY: join(tmp, 'srv-memory.json'),
      SUPERDESK_TRUST: join(tmp, 'srv-trust.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvLog = '';
  child.stdout?.on('data', (d) => { srvLog += String(d); });
  child.stderr?.on('data', (d) => { srvLog += String(d); });

  try {
    let up = false;
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(`${base}/healthz`);
        if (r.ok) { up = true; break; }
      } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!up) throw new Error(`隔离服务未启动：${srvLog.slice(-1500)}`);

    const postJson = async (path: string, body: unknown) => {
      const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };
    const getTask = async (id: string) => (await (await fetch(`${base}/tasks/${encodeURIComponent(id)}`)).json()) as Record<string, any>;

    // 4a. 翻译 mock 任务秒完成 → 写 HANDOFF；同 contextId 续派注入 HANDOFF 块
    const t1 = await postJson('/dispatch', { task: '把 hello world 翻译成中文', botId: 'translator', quiet: true });
    const id1 = t1.body.taskId as string;
    let d1 = await getTask(id1);
    for (let i = 0; i < 60 && !['succeeded', 'failed', 'cancelled'].includes(d1.status); i++) {
      await new Promise((r) => setTimeout(r, 250));
      d1 = await getTask(id1);
    }
    assert.equal(d1.status, 'succeeded', `首任务未完成：${JSON.stringify(d1).slice(0, 400)}`);
    const chainId = d1.spec.options.blackboard.contextId as string;
    const dirFiles = await (await import('node:fs/promises')).readdir(join(tmp, 'handoffs'));
    assert.ok(dirFiles.some((f) => f.startsWith(`${chainId.replace(/[^a-zA-Z0-9_-]/g, '_')}-`) && f.endsWith('.md')), `HANDOFF 文件未生成（contextId=${chainId}）`);

    const t2 = await postJson('/dispatch', { task: '再把它翻成英文', botId: 'translator', contextId: chainId, quiet: true });
    const d2 = await getTask(t2.body.taskId as string);
    const prompt2 = String(d2.spec.messages[0].content);
    assert.ok(prompt2.includes('【HANDOFF 交接状态'), `续派未注入 HANDOFF：${prompt2.slice(-600)}`);
    await postJson(`/tasks/${d2.taskId}/cancel`, {});
    ok('端到端 HANDOFF：终态落盘 handoffs/<chain>.md，同 contextId 续派自动注入交接块');

    // 4b. 显式 codeOpts 硬路由：未传 cwd 但任务点名项目 → 锁定 cwd/engine/mode 并写进 blackboard
    const h1 = await postJson('/dispatch', {
      task: '在 hardproj_alpha 项目里实现批量导出功能',
      codeOpts: { engine: 'kimi', mode: 'plan' },
      quiet: true,
    });
    const hd = await getTask(h1.body.taskId as string);
    const bb = hd.spec.options.blackboard;
    assert.equal(bb.codeHardRoute?.hard, true);
    assert.equal(bb.codeOpts?.engine, 'kimi');
    assert.equal(bb.codeOpts?.mode, 'plan');
    assert.equal(bb.codeOpts?.cwd, projDir);
    assert.match(String(hd.spec.messages[0].content), /编程硬路由（强制编程执行契约）/);
    assert.ok(!String(hd.spec.messages[0].content).includes('纯文本任务忽略'));
    await postJson(`/tasks/${hd.taskId}/cancel`, {});
    ok('端到端代码硬路由：显式 codeOpts + 项目名解析锁定 cwd/engine/mode 写入 blackboard');
  } finally {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(r, 3000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }

  console.log('\n第二批 Harness 优化专项测试全部通过。');
} finally {
  resetAutomationCache();
  rmSync(tmp, { recursive: true, force: true });
}
