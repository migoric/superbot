/**
 * 一键验证：自己起一个临时服务（mock 模式），跑完整链路，断言，然后关掉。
 *
 *   npm run verify
 *
 * 验证项：
 * 1. 统一入口派活 → 返回 taskId
 * 2. Router 分派 + 本地工具触发审批 → status=suspended
 * 3. 待办面板列出该任务
 * 4. 批准 → 任务完成，finalText 非空
 * 5. bot 定义：名单 / 新建 / 校验 / 重启持久化
 * 6. coding：claude_code 审批 → 调本机 Claude Code（这里用假脚本，不花用户的额度）
 * 7. 重启后任务仍在（FileTaskStore 持久化）
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectCoders, resetCoderCache, runClaudeCode } from '../src/coders.js';

/** 拿一个真正空闲的端口，避免和机器上别的服务冲突 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const TEMP_DIR = mkdtempSync(join(tmpdir(), 'superdesk-verify-'));
const TASKS_FILE = join(TEMP_DIR, 'tasks.jsonl');
const BOTS_FILE = join(TEMP_DIR, 'bots.json');

// ---- coding 场景的假项目 + 假 claude（不花真实额度，只验参数、cwd、结果链路）----
const PROJECTS_ROOT = join(TEMP_DIR, 'projects');
const PROJECT_DIR = join(PROJECTS_ROOT, 'demo-app');
mkdirSync(PROJECT_DIR, { recursive: true });
writeFileSync(join(PROJECT_DIR, 'package.json'), JSON.stringify({ name: 'demo-app', version: '0.0.1', private: true }));
writeFileSync(join(PROJECT_DIR, 'calc.js'), 'export const add = (a, b) => a + b + 1;\n');
const FAKE_LOG = join(TEMP_DIR, 'fake-claude.log');

const FAKE_CLAUDE = join(TEMP_DIR, 'fake-claude.sh');
writeFileSync(
  FAKE_CLAUDE,
  `#!/bin/sh
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
{
  echo "cwd=$(pwd)"
  for a in "$@"; do printf 'arg=%s\\n' "$a"; done
} >> "$FAKE_CLAUDE_LOG"
cat <<'JSON'
{"type":"result","subtype":"success","is_error":false,"result":"已修改 calc.js：去掉多余的 +1，并跑通 2 个测试。","num_turns":3,"duration_ms":120,"total_cost_usd":0.012,"session_id":"sess_fake"}
JSON
exit 0
`,
);
chmodSync(FAKE_CLAUDE, 0o755);

const NOAUTH_CLAUDE = join(TEMP_DIR, 'fake-claude-nologin.sh');
writeFileSync(
  NOAUTH_CLAUDE,
  `#!/bin/sh
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; fi
cat <<'JSON'
{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login","num_turns":1,"total_cost_usd":0,"session_id":"sess_noauth"}
JSON
exit 1
`,
);
chmodSync(NOAUTH_CLAUDE, 0o755);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(path: string, opts?: RequestInit): Promise<Record<string, unknown>> {
  const r = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts?.headers ?? {}) },
  });
  return (await r.json()) as Record<string, unknown>;
}

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error('服务未在 10 秒内就绪');
}

async function waitForStatus(taskId: string, want: string, timeoutMs = 8000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = await api(`/tasks/${taskId}`);
    if (rec.status === want) return rec;
    if (rec.status === 'failed') throw new Error(`任务失败：${JSON.stringify(rec)}`);
    await sleep(200);
  }
  throw new Error(`等待 status=${want} 超时`);
}

let proc: ChildProcess | undefined;

function startServer(): ChildProcess {
  const child = spawn('npx', ['tsx', 'src/main.ts'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env,
      AGENTIA_MOCK: '1',
      PORT: String(PORT),
      SUPERDESK_TASKS: TASKS_FILE,
      SUPERDESK_BOTS: BOTS_FILE,
      SUPERDESK_CLAUDE_BIN: FAKE_CLAUDE,
      FAKE_CLAUDE_LOG: FAKE_LOG,
      SUPERDESK_MOCK_CWD: PROJECT_DIR,
      SUPERDESK_PROJECT_ROOTS: PROJECTS_ROOT,
      SUPERDESK_CODING_TIMEOUT_MS: '15000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => process.stdout.write(`[server] ${d}`));
  child.stderr?.on('data', (d) => process.stderr.write(`[server:err] ${d}`));
  return child;
}

function hbs(b: Record<string, unknown> | undefined): boolean {
  return b !== undefined && Array.isArray(b.skills) && (b.skills as unknown[]).length > 0;
}

async function main(): Promise<void> {
  const checks: Array<[string, boolean]> = [];
  proc = startServer();
  await waitForHealth();

  try {
    // 1. 派活
    const dispatched = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '帮我打开邮件写一封测试邮件', source: 'verify' }),
    });
    const taskId = dispatched.taskId as string;
    checks.push(['统一入口返回 taskId', typeof taskId === 'string' && taskId.startsWith('task_')]);
    checks.push(['派活被接受', dispatched.accepted === true]);

    // 2. 挂起待审批
    const suspended = await waitForStatus(taskId, 'suspended');
    const result = suspended.result as Record<string, unknown>;
    checks.push(['Router 分派后挂起', suspended.status === 'suspended']);
    checks.push(['返回待审批项', Array.isArray(result?.pendingApprovals) && (result.pendingApprovals as string[]).includes('tu_click')]);

    // 3. 待办面板
    const board = await api('/board');
    const needsAction = board.needsAction as Array<Record<string, unknown>>;
    checks.push(['待办面板列出该任务', needsAction.some((t) => t.taskId === taskId)]);

    // 4. 批准续跑
    await api(`/tasks/${taskId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ decisions: { tu_click: true }, decidedBy: 'verify' }),
    });
    const done = await waitForStatus(taskId, 'succeeded');
    const doneResult = done.result as Record<string, unknown>;
    checks.push(['批准后任务完成', done.status === 'succeeded']);
    checks.push(['有最终文本', typeof doneResult?.finalText === 'string' && doneResult.finalText.length > 0]);

    // 5. bot 定义：读名单 → 新建 → 持久化（重启后还在）→ 校验拒绝
    const beforeBots = (await api('/bots')).bots as Array<Record<string, unknown>>;
    checks.push([
      'GET /bots 列出 5 个内置 bot（小研/小墨/小翻/小操/小码）',
      beforeBots.length === 5 &&
        beforeBots.every((b) => b.builtin === true) &&
        beforeBots.some((b) => b.id === 'coder' && b.kind === 'code') &&
        beforeBots.some((b) => b.id === 'translator' && b.kind === 'text' && Array.isArray(b.skills)),
    ]);
    const created = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({ name: '小译', role: '翻译', brief: '把中英文材料互译，保留术语。', hue: 4 }),
    });
    const newBot = created.bot as Record<string, unknown>;
    checks.push(['POST /bots 返回新 bot', typeof newBot?.id === 'string' && newBot.name === '小译' && newBot.kind === 'text']);
    const afterCreate = (await api('/bots')).bots as Array<Record<string, unknown>>;
    checks.push(['新 bot 进了 GET /bots 名单', afterCreate.some((b) => b.id === newBot.id)]);
    const dup = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({ name: '小译', brief: '重复的名字' }),
    });
    checks.push(['同名 bot 被拒绝', typeof dup.error === 'string' && dup.error.includes('小译')]);
    const opsTry = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({ name: '小刃', brief: '想自己点鼠标', kind: 'ops' }),
    });
    checks.push(['自建 ops bot 被拒绝（需审批闸的能力不能自建）', typeof opsTry.error === 'string']);
    const codeTry = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({ name: '小码二号', brief: '想自己改代码', kind: 'code' }),
    });
    checks.push(['自建 code bot 被拒绝（固定是内置小码）', typeof codeTry.error === 'string' && codeTry.error.includes('小码')]);
    const health = await api('/healthz');
    checks.push(['/healthz 带上 bot 数', health.bots === 6]);

    // 5.5 本机 coding CLI 检测
    const coders = (await api('/coders')).coders as Array<Record<string, unknown>>;
    const claude = coders.find((c) => c.id === 'claude');
    checks.push([
      'GET /coders 报 Claude Code 已装、版本、已登录',
      claude?.available === true && claude?.ready === true && claude?.version === '9.9.9 (Claude Code)',
    ]);

    // 5.6 coding 任务：派活 → claude_code 挂起审批 → 批准 → 调 Claude Code → 结果回到 finalText
    const codeDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '在 demo-app 里修复 calc 的 bug', source: 'verify' }),
    });
    const codeTaskId = codeDispatch.taskId as string;
    const codeSuspended = await waitForStatus(codeTaskId, 'suspended');
    const codePending = (codeSuspended.result as Record<string, unknown>)?.pendingApprovals as string[] | undefined;
    checks.push(['coding 任务挂在 claude_code 的审批上', Array.isArray(codePending) && codePending.includes('tu_code')]);
    const codeBoard = await api('/board');
    checks.push([
      'coding 任务出现在待办 needsAction',
      (codeBoard.needsAction as Array<Record<string, unknown>>).some((t) => t.taskId === codeTaskId),
    ]);
    await api(`/tasks/${codeTaskId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ decisions: { tu_code: true }, decidedBy: 'verify' }),
    });
    const codeDone = await waitForStatus(codeTaskId, 'succeeded', 15000);
    const codeResult = codeDone.result as Record<string, unknown>;
    checks.push([
      '批准后 Claude Code 的输出进了 finalText',
      typeof codeResult?.finalText === 'string' && codeResult.finalText.includes('已修改 calc.js'),
    ]);
    const fakeLog = readFileSync(FAKE_LOG, 'utf8');
    checks.push([
      '以 claude -p --output-format json 调用',
      fakeLog.includes('arg=-p') && fakeLog.includes('arg=--output-format') && fakeLog.includes('arg=json'),
    ]);
    checks.push(['edit 模式带 --dangerously-skip-permissions', fakeLog.includes('arg=--dangerously-skip-permissions')]);
    // macOS 上 /var 是 /private/var 的符号链接：sh 的 pwd 给的是物理路径
    checks.push(['cwd 落在项目目录', fakeLog.includes(`cwd=${realpathSync(PROJECT_DIR)}`)]);
    checks.push([
      'prompt 带上任务与交付要求',
      fakeLog.includes('把用户提的问题修好') && fakeLog.includes('superdesk 统一工作台派给你的 coding 任务'),
    ]);
    const full = await api(`/tasks/${codeTaskId}?full=1`);
    checks.push(['trace 里能归因到 claude_code', JSON.stringify(full).includes('claude_code')]);

    // 5.7 直接调适配器：plan 模式的参数、未登录时的提示（本进程里把 bin 指到假脚本）
    process.env.SUPERDESK_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.FAKE_CLAUDE_LOG = FAKE_LOG;
    const planRes = await runClaudeCode({ cwd: PROJECT_DIR, task: '只看不改：说说 calc.js 有什么问题', mode: 'plan' });
    const planLog = readFileSync(FAKE_LOG, 'utf8');
    checks.push([
      'plan 模式走 --permission-mode plan',
      planLog.includes('arg=--permission-mode') && planLog.includes('arg=plan') && planRes.text.includes('Claude Code 完成了'),
    ]);
    process.env.SUPERDESK_CLAUDE_BIN = NOAUTH_CLAUDE;
    let noauthMsg = '';
    try {
      await runClaudeCode({ cwd: PROJECT_DIR, task: '随便改点什么', mode: 'edit' });
    } catch (e) {
      noauthMsg = e instanceof Error ? e.message : String(e);
    }
    // 未登录时 claude auth status 退出码为 1 但仍输出 loggedIn:false —— 检测不能把非 0 当成「未知」而当成就绪
    resetCoderCache();
    const noauthInfo = (await detectCoders(true)).find((c) => c.id === 'claude');
    checks.push([
      '/coders 对未登录给出 ready=false 与提示',
      noauthInfo?.available === true && noauthInfo?.ready === false && (noauthInfo?.note ?? '').includes('还没登录'),
    ]);
    process.env.SUPERDESK_CLAUDE_BIN = FAKE_CLAUDE;
    checks.push(['未登录时给出可执行的提示（去 /login）', noauthMsg.includes('还没登录') && noauthMsg.includes('/login')]);

    // 5.8 多 agent 会话：一次派活里 researcher → writer 各开一段独立会话
    const multiDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '帮我调研 NSH 的动效写法，再整理成一份周报', source: 'verify' }),
    });
    const multiDone = await waitForStatus(multiDispatch.taskId as string, 'succeeded');
    const multiFull = await api(`/tasks/${multiDispatch.taskId}?full=1`);
    const multiSpans =
      (((multiFull.result as Record<string, unknown>)?.trace as { spans?: Array<Record<string, unknown>> })?.spans) ?? [];
    const subagents = multiSpans
      .filter((s) => s.kind === 'capability')
      .map((s) => (s.attributes as Record<string, unknown>)?.subagent);
    const multiTrace = JSON.stringify(multiSpans);
    checks.push([
      '多 agent：researcher 与 writer 各有一段独立上下文（capability span）',
      subagents.includes('researcher') && subagents.includes('writer'),
    ]);
    checks.push([
      '多 agent：两次交办与回报都进了 trace 与 finalText',
      multiTrace.includes('tu_research') &&
        multiTrace.includes('tu_writer') &&
        String((multiDone.result as Record<string, unknown>)?.finalText ?? '').includes('小墨'),
    ]);

    // 5.9 路由预判（/route，不调模型）+ 快捷起手式（/suggestions）
    const routeMulti = await api('/route', {
      method: 'POST',
      body: JSON.stringify({ task: '帮我调研 NSH 的动效写法，再整理成一份周报' }),
    });
    const rmSteps = (routeMulti.steps ?? []) as Array<Record<string, unknown>>;
    checks.push([
      '/route 预判多专员：小研 → 小墨，0 次批准',
      rmSteps.length === 2 && rmSteps[0].botId === 'research' && rmSteps[1].botId === 'writer' && routeMulti.approvals === 0 && routeMulti.intent === 'multi',
    ]);
    const routeOps = await api('/route', { method: 'POST', body: JSON.stringify({ task: '帮我打开邮件写一封测试邮件' }) });
    const roSteps = (routeOps.steps ?? []) as Array<Record<string, unknown>>;
    checks.push(['/route 预判小操并标明需要 1 次批准', roSteps[0]?.botId === 'ops' && routeOps.approvals === 1 && routeOps.intent === 'ops']);
    const routeTrans = await api('/route', { method: 'POST', body: JSON.stringify({ task: '把这句话翻译成英文' }) });
    checks.push([
      '/route 预判翻译交给小翻',
      routeTrans.intent === 'translate' && ((routeTrans.steps as Array<Record<string, unknown>>)[0]?.botId === 'translator'),
    ]);
    const routeSwarm = await api('/route', {
      method: 'POST',
      body: JSON.stringify({ task: '同时帮我查一下 MCP 和 A2A 两个方向，并行对比后给结论' }),
    });
    const rsSteps = (routeSwarm.steps ?? []) as Array<Record<string, unknown>>;
    checks.push([
      '/route 预判并行调研（两路小研）',
      routeSwarm.intent === 'swarm' && rsSteps.length === 2 && rsSteps.every((s) => s.botId === 'research'),
    ]);
    const routeDirect = await api('/route', {
      method: 'POST',
      body: JSON.stringify({ task: '帮我把这段话说得正式一点', botId: 'writer' }),
    });
    checks.push([
      '/route 点名专员时直接出单人计划',
      routeDirect.intent === 'direct' && ((routeDirect.steps as Array<Record<string, unknown>>)[0]?.botId === 'writer'),
    ]);
    const sugg = await api('/suggestions');
    const suggT = (sugg.templates ?? []) as Array<Record<string, unknown>>;
    const suggR = (sugg.recent ?? []) as Array<Record<string, unknown>>;
    checks.push([
      '/suggestions 给出快捷起手式 + 最近派过的活',
      suggT.length >= 5 && suggT.every((t) => typeof t.label === 'string' && typeof t.prompt === 'string') && suggR.some((r) => String(r.title).includes('周报')),
    ]);

    // 5.10 小翻（translator）+ 点名派活（botId 绕过关键词）+ 蜂群并行（一次 turn 两路 researcher）
    const trDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '把“今天天气不错”翻译成地道的英文', source: 'verify' }),
    });
    const trDone = await waitForStatus(trDispatch.taskId as string, 'succeeded');
    const trFull = await api(`/tasks/${trDispatch.taskId}?full=1`);
    checks.push([
      '翻译任务由小翻（translator）在独立上下文执行',
      JSON.stringify(trFull).includes('"subagent":"translator"') && JSON.stringify(trFull).includes('tu_translate'),
    ]);
    checks.push([
      '译文回到 finalText',
      String((trDone.result as Record<string, unknown>)?.finalText ?? '').includes('小翻翻译'),
    ]);
    const directDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '把这句话换个说法：今天心情很好', botId: 'translator', source: 'verify' }),
    });
    const directDone = await waitForStatus(directDispatch.taskId as string, 'succeeded');
    const directFull = await api(`/tasks/${directDispatch.taskId}?full=1`);
    checks.push([
      '点名 botId 绕过关键词，文本不含「翻译」也走小翻，标题保持原样',
      JSON.stringify(directFull).includes('tu_translate') && JSON.stringify(directDone).includes('把这句话换个说法：今天心情很好'),
    ]);
    const delDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '帮我把这段英文润一下色', botId: String(newBot.id), source: 'verify' }),
    });
    const delDone = await waitForStatus(delDispatch.taskId as string, 'succeeded');
    checks.push(['点名自建专员经 delegate 在独立上下文执行', JSON.stringify(delDone).includes('tu_delegate')]);
    const swarmDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '同时帮我查一下 MCP 和 A2A 两个方向，并行对比后给结论', source: 'verify' }),
    });
    const swarmDone = await waitForStatus(swarmDispatch.taskId as string, 'succeeded', 12000);
    const swarmFull = await api(`/tasks/${swarmDispatch.taskId}?full=1`);
    const swarmSpans =
      (((swarmFull.result as Record<string, unknown>)?.trace as { spans?: Array<Record<string, unknown>> })?.spans) ?? [];
    const swarmSub = swarmSpans.filter(
      (s) => s.kind === 'capability' && (s.attributes as Record<string, unknown>)?.subagent === 'researcher',
    ).length;
    checks.push(['蜂群：一次派活并行两路 researcher（两段 capability span）', swarmSub >= 2]);
    checks.push([
      '蜂群：两路回报后 Router 汇总',
      String((swarmDone.result as Record<string, unknown>)?.finalText ?? '').includes('两路调研'),
    ]);

    // 5.11 蜂巢投影（/hive）
    const hive = await api('/hive');
    const hb = (hive.bots ?? []) as Array<Record<string, unknown>>;
    const hs = (hive.summary ?? {}) as Record<string, unknown>;
    const hResearch = hb.find((b) => b.id === 'research');
    const hTrans = hb.find((b) => b.id === 'translator');
    const hRouter = hb.find((b) => b.id === 'assistant');
    checks.push([
      '/hive 第一位是小助（调度台），带 5 位内置 + 自建专员',
      hRouter?.kind === 'router' &&
        hb.some((b) => b.id === 'translator') &&
        hb.some((b) => b.id === newBot.id) &&
        hb.length === 7,
    ]);
    checks.push([
      '/hive 专员带技能、工具与信任级别',
      Array.isArray(hResearch?.skills) &&
        (hResearch?.skills as unknown[]).length > 0 &&
        (hResearch?.tools as unknown[]).includes('researcher') &&
        hResearch?.trust === 'auto' &&
        hb.find((b) => b.id === 'ops')?.trust === 'approval' &&
        (hb.find((b) => b.id === 'coder')?.tools as unknown[]).includes('claude_code') &&
        hbs(hb.find((b) => b.id === newBot.id)),
    ]);
    checks.push([
      '/hive 统计归到真正动手的专员（小研 / 小翻 / 小助）',
      Number((hResearch?.stats as Record<string, unknown>)?.total) >= 2 &&
        Number((hTrans?.stats as Record<string, unknown>)?.done) >= 2 &&
        Number((hRouter?.stats as Record<string, unknown>)?.total) >= 1,
    ]);
    checks.push([
      '/hive 汇总带任务总量、tokens 与成本',
      Number(hs.total) >= 7 && Number(hs.tokensTotal) > 0 && typeof hs.costTotal === 'number' && hs.idle !== undefined,
    ]);

    // 6. 重启持久化（任务 + bot 定义）
    proc?.kill('SIGTERM');
    await sleep(500);
    proc = startServer();
    await waitForHealth();
    const afterRestart = await api(`/tasks/${taskId}`);
    checks.push(['重启后任务仍在', afterRestart.status === 'succeeded']);
    const botsAfterRestart = (await api('/bots')).bots as Array<Record<string, unknown>>;
    checks.push(['重启后新建的 bot 仍在', botsAfterRestart.some((b) => b.name === '小译')]);
  } finally {
    proc?.kill('SIGTERM');
    await sleep(200);
    rmSync(TEMP_DIR, { recursive: true, force: true });
  }

  console.log('\n=== 验证结果 ===');
  let failed = 0;
  for (const [name, ok] of checks) {
    console.log(`  ${ok ? '✓' : '✗'} ${name}`);
    if (!ok) failed++;
  }
  console.log(`\n${checks.length - failed}/${checks.length} 通过`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('验证失败：', err);
  proc?.kill('SIGTERM');
  process.exit(1);
});
