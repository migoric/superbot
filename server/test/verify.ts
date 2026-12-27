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
 * 6. coding：code_agent 审批 → 调本机编程引擎（这里用假 CLI 脚本，不花用户的额度）
 * 7. 重启后任务仍在（FileTaskStore 持久化）
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectCoders, resetCoderCache, runClaudeCode, runCodingTask } from '../src/coding/coders.js';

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
const RULES_FILE = join(TEMP_DIR, 'rules.json');
const AUTOMATIONS_FILE = join(TEMP_DIR, 'automations.json');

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

const FAKE_CODEX_LOG = join(TEMP_DIR, 'fake-codex.log');
const FAKE_CODEX = join(TEMP_DIR, 'fake-codex.sh');
writeFileSync(
  FAKE_CODEX,
  `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.42.0"; exit 0; fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT"; exit 0; fi
{
  echo "cwd=$(pwd)"
  for a in "$@"; do printf 'arg=%s\\n' "$a"; done
} >> "$FAKE_CODEX_LOG"
LAST=""
PREV=""
for a in "$@"; do
  if [ "$PREV" = "-o" ]; then LAST="$a"; fi
  PREV="$a"
done
if [ -n "$LAST" ]; then echo "已用 Codex 修好 calc.js 并跑过检查（模拟）。" > "$LAST"; fi
echo "working..."
exit 0
`,
);
chmodSync(FAKE_CODEX, 0o755);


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
      SUPERDESK_RULES: RULES_FILE,
      SUPERDESK_AUTOMATIONS: AUTOMATIONS_FILE,
      SUPERDESK_CLAUDE_BIN: FAKE_CLAUDE,
      FAKE_CLAUDE_LOG: FAKE_LOG,
      SUPERDESK_CODEX_BIN: FAKE_CODEX,
      FAKE_CODEX_LOG: FAKE_CODEX_LOG,
      KIMI_API_KEY: '',
      MOONSHOT_API_KEY: '',
      DEEPSEEK_API_KEY: '',
      SUPERDESK_KIMI_API_KEY: '',
      SUPERDESK_CODER_KEYS: join(TEMP_DIR, 'coder-keys.json'),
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

function getDeepseekSaved(jsonText: string): string | undefined {
  try {
    const d = JSON.parse(jsonText) as { deepseek?: { apiKey?: string } };
    return d.deepseek?.apiKey;
  } catch {
    return undefined;
  }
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
      'GET /bots 列出 5 个内置 bot（知微/主笔/信雅/妙手/鲁班）',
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
      body: JSON.stringify({ name: '鲁班二号', brief: '想自己改代码', kind: 'code' }),
    });
    checks.push(['自建 code bot 被拒绝（固定是内置鲁班）', typeof codeTry.error === 'string' && codeTry.error.includes('鲁班')]);
    const health = await api('/healthz');
    checks.push(['/healthz 带上 bot 数', health.bots === 6]);

    // 5.5 本机 coding CLI 检测
    const coders = (await api('/coders')).coders as Array<Record<string, unknown>>;
    const claude = coders.find((c) => c.id === 'claude');
    checks.push([
      'GET /coders 报 Claude Code 已装、版本、已登录',
      claude?.available === true && claude?.ready === true && claude?.version === '9.9.9 (Claude Code)',
    ]);

    // 5.6 coding 任务：派活 → code_agent 挂起审批 → 批准 → 调编程引擎 → 结果回到 finalText
    const codeDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '在 demo-app 里修复 calc 的 bug', source: 'verify' }),
    });
    const codeTaskId = codeDispatch.taskId as string;
    const codeSuspended = await waitForStatus(codeTaskId, 'suspended');
    const codePending = (codeSuspended.result as Record<string, unknown>)?.pendingApprovals as string[] | undefined;
    checks.push(['coding 任务挂在 code_agent 的审批上', Array.isArray(codePending) && codePending.includes('tu_code')]);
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
      fakeLog.includes('把用户提的问题修好') && fakeLog.includes('SuperBot 统一工作台派给你的 coding 任务'),
    ]);
    const full = await api(`/tasks/${codeTaskId}?full=1`);
    checks.push(['trace 里能归因到 code_agent', JSON.stringify(full).includes('code_agent')]);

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

    // 5.7b 多引擎：/coders 四引擎状态、Codex CLI 沙箱参数、指定未就绪引擎不偷换、auto 选择优先级
    process.env.SUPERDESK_CODEX_BIN = FAKE_CODEX;
    process.env.FAKE_CODEX_LOG = FAKE_CODEX_LOG;
    process.env.KIMI_API_KEY = '';
    process.env.MOONSHOT_API_KEY = '';
    process.env.DEEPSEEK_API_KEY = '';
    delete process.env.SUPERDESK_CODE_ENGINES;
    resetCoderCache();
    const allCoders = await detectCoders(true);
    const codexInfo = allCoders.find((c) => c.id === 'codex');
    const kimiInfo = allCoders.find((c) => c.id === 'kimi');
    const dsInfo = allCoders.find((c) => c.id === 'deepseek');
    checks.push([
      '/coders 返回 Claude / Codex / Kimi / DeepSeek / DeepSeek Harness 五引擎且区分 CLI 与内置 API',
      allCoders.length === 5 && codexInfo?.kind === 'cli' && codexInfo?.ready === true && kimiInfo?.kind === 'api' && kimiInfo?.ready === false && dsInfo?.ready === false && allCoders.find((c) => c.id === 'dsh')?.kind === 'cli',
    ]);
    const codexEdit = await runCodingTask({ engine: 'codex', cwd: PROJECT_DIR, task: '修复 calc', mode: 'edit' });
    const codexEditLog = readFileSync(FAKE_CODEX_LOG, 'utf8');
    checks.push([
      'Codex edit 走 codex exec --sandbox workspace-write --full-auto 并读取 -o 最终回复',
      codexEdit.engine === 'codex' && codexEdit.text.includes('已用 Codex 修好 calc.js') &&
        codexEditLog.includes('arg=exec') && codexEditLog.includes('arg=workspace-write') && codexEditLog.includes('arg=--full-auto'),
    ]);
    writeFileSync(FAKE_CODEX_LOG, '');
    const codexPlan = await runCodingTask({ engine: 'codex', cwd: PROJECT_DIR, task: '只分析 calc', mode: 'plan' });
    const codexPlanLog = readFileSync(FAKE_CODEX_LOG, 'utf8');
    checks.push([
      'Codex plan 用 read-only 沙箱且不带 --full-auto',
      codexPlan.engine === 'codex' && codexPlanLog.includes('arg=read-only') && !codexPlanLog.includes('arg=--full-auto'),
    ]);
    let dsErr = '';
    const beforeClaudeSize = readFileSync(FAKE_LOG, 'utf8').length;
    try {
      await runCodingTask({ engine: 'deepseek', cwd: PROJECT_DIR, task: '改点东西', mode: 'edit' });
    } catch (e) {
      dsErr = e instanceof Error ? e.message : String(e);
    }
    checks.push([
      '显式指定未就绪的 DeepSeek 直接报配置提示，绝不偷换 Claude 执行',
      dsErr.includes('DEEPSEEK_API_KEY') && readFileSync(FAKE_LOG, 'utf8').length === beforeClaudeSize,
    ]);
    const autoCodeRun = await runCodingTask({ engine: 'auto', cwd: PROJECT_DIR, task: 'auto 修复', mode: 'plan' });
    checks.push(['auto 在 Claude 与 Codex CLI 都就绪时优先选 Claude Code', autoCodeRun.engine === 'claude']);
    process.env.SUPERDESK_CODE_ENGINES = 'codex';
    const onlyCodexAuto = await runCodingTask({ engine: 'auto', cwd: PROJECT_DIR, task: 'auto 修复', mode: 'plan' });
    checks.push(['SUPERDESK_CODE_ENGINES 限定后 auto 只挑被启用且就绪的引擎', onlyCodexAuto.engine === 'codex']);
    delete process.env.SUPERDESK_CODE_ENGINES;
    resetCoderCache();

    // 5.7c 密钥配置接口：保存即生效、0600 落盘、脱敏不回传明文、审计不含明文、清除恢复、非法参数 400
    const DS_FAKE_KEY = 'sk-ds-verify-9f8e7d6c5b4a3210';
    const KEY_FILE = join(TEMP_DIR, 'coder-keys.json');
    const beforeKeyStatus = await api('/coders') as { credentials?: { deepseek: { configured: boolean } } };
    const savedKeyRes = await api('/coders/credentials', {
      method: 'POST',
      body: JSON.stringify({ engine: 'deepseek', apiKey: DS_FAKE_KEY }),
    }) as {
      ok?: boolean;
      credentials?: { deepseek: { configured: boolean; source: string; preview: string | null; model: string } };
      coders?: Array<{ id: string; ready: boolean }>;
    };
    const dsAfterSave = (await api('/coders')) as { coders: Array<{ id: string; ready: boolean }> };
    checks.push([
      'POST /coders/credentials 保存 DeepSeek 密钥后无需重启立刻 ready=true 且 source=saved',
      beforeKeyStatus.credentials?.deepseek.configured === false &&
        savedKeyRes.ok === true && savedKeyRes.credentials?.deepseek.source === 'saved' &&
        savedKeyRes.coders?.find((c) => c.id === 'deepseek')?.ready === true &&
        dsAfterSave.coders.find((c) => c.id === 'deepseek')?.ready === true,
    ]);
    checks.push([
      '密钥接口只回脱敏尾号不回明文，落盘文件权限 0600，审计与 /coders 不含完整明文',
      savedKeyRes.credentials?.deepseek.preview === '••••3210' &&
        !JSON.stringify(savedKeyRes).includes(DS_FAKE_KEY) &&
        !JSON.stringify(await api('/coders')).includes(DS_FAKE_KEY) &&
        !JSON.stringify(await api('/audit')).includes(DS_FAKE_KEY) &&
        readFileSync(KEY_FILE, 'utf8').includes(DS_FAKE_KEY) &&
        (statSync(KEY_FILE).mode & 0o777) === 0o600,
    ]);
    const badKeyRes = await api('/coders/credentials', {
      method: 'POST',
      body: JSON.stringify({ engine: 'unknown', apiKey: 'x' }),
    });
    const badBaseRes = await api('/coders/credentials', {
      method: 'POST',
      body: JSON.stringify({ engine: 'deepseek', apiKey: 'sk-x', baseUrl: 'ftp://bad' }),
    });
    checks.push([
      '非法 engine 或非法 baseUrl 保存密钥返回明确 400 错误文案且不覆盖已存密钥',
      typeof badKeyRes.error === 'string' && typeof badBaseRes.error === 'string' &&
        getDeepseekSaved(readFileSync(KEY_FILE, 'utf8')) === DS_FAKE_KEY,
    ]);
    const clearKeyRes = await api('/coders/credentials/deepseek', { method: 'DELETE' }) as {
      credentials?: { deepseek: { configured: boolean } };
      coders?: Array<{ id: string; ready: boolean }>;
    };
    checks.push([
      'DELETE /coders/credentials/deepseek 清除后立即恢复未就绪',
      clearKeyRes.credentials?.deepseek.configured === false &&
        clearKeyRes.coders?.find((c) => c.id === 'deepseek')?.ready === false,
    ]);
    const kimiKeyRes = await api('/coders/credentials', {
      method: 'POST',
      body: JSON.stringify({ engine: 'kimi', apiKey: 'sk-kimi-verify-abcdef987654' }),
    }) as { credentials?: { kimi: { configured: boolean; preview: string | null } }; coders?: Array<{ id: string; ready: boolean }> };
    const clearKimiRes = await api('/coders/credentials/kimi', { method: 'DELETE' }) as { coders?: Array<{ id: string; ready: boolean }> };
    checks.push([
      'Kimi 密钥同样支持界面保存立即启用与清除关闭（保存只覆盖 SUPERDESK_KIMI_API_KEY）',
      kimiKeyRes.credentials?.kimi.preview === '••••7654' &&
        kimiKeyRes.coders?.find((c) => c.id === 'kimi')?.ready === true &&
        clearKimiRes.coders?.find((c) => c.id === 'kimi')?.ready === false,
    ]);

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
        String((multiDone.result as Record<string, unknown>)?.finalText ?? '').includes('主笔'),
    ]);

    // 5.9 路由预判（/route，不调模型）+ 快捷起手式（/suggestions）
    const routeMulti = await api('/route', {
      method: 'POST',
      body: JSON.stringify({ task: '帮我调研 NSH 的动效写法，再整理成一份周报' }),
    });
    const rmSteps = (routeMulti.steps ?? []) as Array<Record<string, unknown>>;
    checks.push([
      '/route 预判多专员：知微 → 主笔，0 次批准',
      rmSteps.length === 2 && rmSteps[0].botId === 'research' && rmSteps[1].botId === 'writer' && routeMulti.approvals === 0 && routeMulti.intent === 'multi',
    ]);
    const routeOps = await api('/route', { method: 'POST', body: JSON.stringify({ task: '帮我打开邮件写一封测试邮件' }) });
    const roSteps = (routeOps.steps ?? []) as Array<Record<string, unknown>>;
    checks.push(['/route 预判妙手并标明需要 1 次批准', roSteps[0]?.botId === 'ops' && routeOps.approvals === 1 && routeOps.intent === 'ops']);
    const routeTrans = await api('/route', { method: 'POST', body: JSON.stringify({ task: '把这句话翻译成英文' }) });
    checks.push([
      '/route 预判翻译交给信雅',
      routeTrans.intent === 'translate' && ((routeTrans.steps as Array<Record<string, unknown>>)[0]?.botId === 'translator'),
    ]);
    const routeSwarm = await api('/route', {
      method: 'POST',
      body: JSON.stringify({ task: '同时帮我查一下 MCP 和 A2A 两个方向，并行对比后给结论' }),
    });
    const rsSteps = (routeSwarm.steps ?? []) as Array<Record<string, unknown>>;
    checks.push([
      '/route 预判并行调研（两路知微）',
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

    // 5.10 信雅（translator）+ 点名派活（botId 绕过关键词）+ 蜂群并行（一次 turn 两路 researcher）
    const trDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '把“今天天气不错”翻译成地道的英文', source: 'verify' }),
    });
    const trDone = await waitForStatus(trDispatch.taskId as string, 'succeeded');
    const trFull = await api(`/tasks/${trDispatch.taskId}?full=1`);
    checks.push([
      '翻译任务由信雅（translator）在独立上下文执行',
      JSON.stringify(trFull).includes('"subagent":"translator"') && JSON.stringify(trFull).includes('tu_translate'),
    ]);
    checks.push([
      '译文回到 finalText',
      String((trDone.result as Record<string, unknown>)?.finalText ?? '').includes('信雅翻译'),
    ]);
    const directDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '把这句话换个说法：今天心情很好', botId: 'translator', source: 'verify' }),
    });
    const directDone = await waitForStatus(directDispatch.taskId as string, 'succeeded');
    const directFull = await api(`/tasks/${directDispatch.taskId}?full=1`);
    checks.push([
      '点名 botId 绕过关键词，文本不含「翻译」也走信雅，标题保持原样',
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
      '/hive 第一位是中枢（调度台），带 5 位内置 + 自建专员',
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
        (hb.find((b) => b.id === 'coder')?.tools as unknown[]).includes('code_agent') &&
        hbs(hb.find((b) => b.id === newBot.id)),
    ]);
    checks.push([
      '/hive 统计归到真正动手的专员（知微 / 信雅 / 中枢）',
      Number((hResearch?.stats as Record<string, unknown>)?.total) >= 2 &&
        Number((hTrans?.stats as Record<string, unknown>)?.done) >= 2 &&
        Number((hRouter?.stats as Record<string, unknown>)?.total) >= 1,
    ]);
    checks.push([
      '/hive 汇总带任务总量、tokens 与成本',
      Number(hs.total) >= 7 && Number(hs.tokensTotal) > 0 && typeof hs.costTotal === 'number' && hs.idle !== undefined,
    ]);

    // 5.12 长期规矩（「以后……」自动沉淀；手动加 / 删；@ 点名；中枢自己的规矩）
    const ruleDisp = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '以后翻译都保留术语，不要意译', source: 'verify' }),
    });
    const ruleInfo = (ruleDisp.rule ?? {}) as Record<string, unknown>;
    const ruleDone = await waitForStatus(ruleDisp.taskId as string, 'succeeded');
    checks.push([
      '「以后……」被记成信雅的长期规矩，并回一句确认',
      ruleInfo.botId === 'translator' &&
        ruleInfo.text === '翻译都保留术语，不要意译' &&
        String((ruleDone.result as Record<string, unknown>)?.finalText ?? '').includes('记下了'),
    ]);
    const ruleMention = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '@主笔 以后周报都控制在 300 字以内', source: 'verify' }),
    });
    const ruleMentionInfo = (ruleMention.rule ?? {}) as Record<string, unknown>;
    await waitForStatus(ruleMention.taskId as string, 'succeeded');
    checks.push([
      '@ 点名 + 「以后……」记到被点名的主笔名下',
      ruleMentionInfo.botId === 'writer' && ruleMentionInfo.text === '周报都控制在 300 字以内',
    ]);
    const ruleAssistant = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '记住拿不准的先问我', source: 'verify' }),
    });
    const ruleAssistantInfo = (ruleAssistant.rule ?? {}) as Record<string, unknown>;
    await waitForStatus(ruleAssistant.taskId as string, 'succeeded');
    checks.push(['泛泛的「记住……」算中枢自己的规矩', ruleAssistantInfo.botId === 'assistant']);
    const addedRule = await api('/bots/research/rules', {
      method: 'POST',
      body: JSON.stringify({ text: '引用数据要给出来源链接' }),
    });
    const addedRuleId = (addedRule.rule as Record<string, unknown>)?.id as string;
    const botsWithRule = (await api('/bots')).bots as Array<Record<string, unknown>>;
    const researchRuleTexts = ((botsWithRule.find((b) => b.id === 'research')?.rules ?? []) as Array<Record<string, unknown>>).map((r) => r.text);
    checks.push(['POST /bots/:id/rules 给知微加一条规矩', typeof addedRuleId === 'string' && researchRuleTexts.includes('引用数据要给出来源链接')]);
    const delRule = await api(`/bots/research/rules/${addedRuleId}`, { method: 'DELETE' });
    const botsAfterDel = (await api('/bots')).bots as Array<Record<string, unknown>>;
    const researchRuleTexts2 = ((botsAfterDel.find((b) => b.id === 'research')?.rules ?? []) as Array<Record<string, unknown>>).map((r) => r.text);
    checks.push(['DELETE /bots/:id/rules/:ruleId 删掉规矩', delRule.ok === true && !researchRuleTexts2.includes('引用数据要给出来源链接')]);

    // 5.13 助手市场（助手团 / 单个助手）+ 助手设置（PATCH）
    const market = await api('/market');
    const mTeams = (market.teams ?? []) as Array<Record<string, unknown>>;
    const mSingles = (market.singles ?? []) as Array<Record<string, unknown>>;
    checks.push([
      '/market 给出助手团 + 单个助手，初始都未添加',
      mTeams.some((t) => t.id === 'content' && t.installed === false && (t.bots as unknown[]).length === 3) &&
        mSingles.some((s) => s.id === 'meeting' && s.installed === false),
    ]);
    const installTeam = await api('/market/install', { method: 'POST', body: JSON.stringify({ kind: 'team', id: 'content' }) });
    const teamBots = (installTeam.bots ?? []) as Array<Record<string, unknown>>;
    const lead = teamBots.find((b) => b.name === '观澜');
    const leadCalls = (lead?.canCall ?? []) as string[];
    checks.push([
      '添加内容团：一次建 3 位专员，组长观澜的「可以调用」指向明鉴 / 琢玉',
      teamBots.length === 3 &&
        teamBots.map((b) => b.name).join(',') === '观澜,明鉴,琢玉' &&
        leadCalls.length === 2 &&
        teamBots.some((b) => b.name === '明鉴' && leadCalls.includes(String(b.id))) &&
        teamBots.some((b) => b.name === '琢玉' && leadCalls.includes(String(b.id))),
    ]);
    const installAgain = await api('/market/install', { method: 'POST', body: JSON.stringify({ kind: 'team', id: 'content' }) });
    checks.push(['重复添加同一个助手团被拒绝', typeof installAgain.error === 'string' && installAgain.error.includes('已经在蜂巢里')]);
    const installSingle = await api('/market/install', { method: 'POST', body: JSON.stringify({ kind: 'single', id: 'meeting' }) });
    checks.push(['添加单个助手「会议纪要」', ((installSingle.bots ?? []) as Array<Record<string, unknown>>)[0]?.name === '会议纪要']);
    const leadId = String(lead?.id ?? '');
    const patched = await api(`/bots/${leadId}`, {
      method: 'PATCH',
      body: JSON.stringify({ effort: 'xhigh', workspace: '/Users/demo/content', brief: '找选题、定角度，把念头变成能开工的提纲。' }),
    });
    const patchedBot = (patched.bot ?? {}) as Record<string, unknown>;
    checks.push([
      'PATCH /bots/:id 改设置（推理强度 / 工作区 / 职责）',
      patchedBot.effort === 'xhigh' && patchedBot.workspace === '/Users/demo/content' && String(patchedBot.brief).includes('能开工的提纲'),
    ]);
    const patchBuiltin = await api('/bots/research', { method: 'PATCH', body: JSON.stringify({ effort: 'low', brief: '改后的内置职责说明' }) });
    const patchBuiltinBot = (patchBuiltin.bot ?? {}) as Record<string, unknown>;
    const patchBuiltinForbidden = await api('/bots/research', { method: 'PATCH', body: JSON.stringify({ name: '换个名字' }) });
    checks.push([
      '内置专员推理强度与职责可改并落盘，名字固定拒绝改',
      patchBuiltinBot.effort === 'low' && patchBuiltinBot.brief === '改后的内置职责说明' &&
        typeof patchBuiltinForbidden.error === 'string',
    ]);
    const marketAgain = await api('/market');
    const contentTeam = ((marketAgain.teams ?? []) as Array<Record<string, unknown>>).find((t) => t.id === 'content');
    checks.push(['添加过的助手团在 /market 里标成 installed', contentTeam?.installed === true]);

    // 删除自建专员：内置拒绝 400、自建连同规矩与协作关系一起清掉、不存在返回 404
    const builtinDel = await api('/bots/research', { method: 'DELETE' });
    checks.push(['内置专员拒绝删除（400）', typeof builtinDel.error === 'string']);
    const tempBotRes = await api('/bots', {
      method: 'POST',
      body: JSON.stringify({ name: '临渊', role: '资料整理', brief: '整理资料' }),
    });
    const tempBotId = String((tempBotRes.bot as Record<string, unknown> | undefined)?.id ?? '');
    await api(`/bots/${tempBotId}/rules`, { method: 'POST', body: JSON.stringify({ text: '输出先给要点' }) });
    const delRes = await api(`/bots/${tempBotId}`, { method: 'DELETE' });
    const botsAfterCustomDel = ((await api('/bots')).bots ?? []) as Array<Record<string, unknown>>;
    checks.push([
      'DELETE /bots/:id 删除自建专员并清理规矩，重复删除返回 404',
      delRes.ok === true &&
        !botsAfterCustomDel.some((b) => b.id === tempBotId) &&
        typeof (await api(`/bots/${tempBotId}`, { method: 'DELETE' })).error === 'string',
    ]);

    // 5.14 自动化（定时任务）：一句话建 / 列表 / 立即跑一次 / 暂停启用 / 删除
    const autoCreate = await api('/automations', {
      method: 'POST',
      body: JSON.stringify({ text: '每天早上 9 点，把昨天这个工作区的改动汇总成几句话发给我' }),
    });
    const auto1 = (autoCreate.automation ?? {}) as Record<string, unknown>;
    checks.push([
      'POST /automations 听出「每天早上 9 点」并拆出要派的活',
      auto1.human === '每天 09:00' &&
        auto1.title === '把昨天这个工作区的改动汇总成几句话发给我' &&
        auto1.enabled === true &&
        Number(auto1.nextRunAt) > Date.now(),
    ]);
    const autoBad = await api('/automations', { method: 'POST', body: JSON.stringify({ text: '随便说点什么' }) });
    checks.push(['听不出时间的句子被拒绝（400）', typeof autoBad.error === 'string' && autoBad.error.includes('没听出时间')]);
    const autoDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '每周一 10:30，帮我整理上周的待办', source: 'verify' }),
    });
    const auto2 = (autoDispatch.automation ?? {}) as Record<string, unknown>;
    const autoSetupDone = await waitForStatus(autoDispatch.taskId as string, 'succeeded');
    checks.push([
      '/dispatch 说「每周一 10:30……」建出每周自动化，并回一句确认',
      auto2.human === '每周一 10:30' &&
        auto2.title === '帮我整理上周的待办' &&
        String((autoSetupDone.result as Record<string, unknown>)?.finalText ?? '').includes('已建好自动化'),
    ]);
    const autoList = await api('/automations');
    checks.push(['/automations 列出 2 条自动化', ((autoList.automations ?? []) as unknown[]).length === 2]);
    const autoRun = await api(`/automations/${String(auto1.id)}/run`, { method: 'POST' });
    const autoRunDone = await waitForStatus(autoRun.taskId as string, 'succeeded');
    const autoAfterRun = (autoRun.automation ?? {}) as Record<string, unknown>;
    checks.push([
      '立即跑一次：按标题派活（主笔汇总），并记下 lastTaskId',
      String((autoRunDone.result as Record<string, unknown>)?.finalText ?? '').includes('主笔') &&
        autoAfterRun.lastTaskId === autoRun.taskId &&
        Number(autoAfterRun.lastRunAt) > 0,
    ]);
    const autoToggle = await api(`/automations/${String(auto1.id)}/toggle`, { method: 'POST', body: JSON.stringify({ enabled: false }) });
    checks.push(['暂停自动化', (autoToggle.automation as Record<string, unknown>)?.enabled === false]);
    const autoDel = await api(`/automations/${String(auto2.id)}`, { method: 'DELETE' });
    const autoList2 = await api('/automations');
    checks.push(['删除自动化', autoDel.ok === true && ((autoList2.automations ?? []) as unknown[]).length === 1]);

    // 5.15 /route 认规矩 / 自动化 / @ 点名 + 开工查重 + @ 点名派活绕过关键词
    const routeRule = await api('/route', { method: 'POST', body: JSON.stringify({ task: '以后翻译都保留术语' }) });
    checks.push([
      '/route 认「以后……」：记成信雅的长期规矩',
      routeRule.intent === 'rule' &&
        (routeRule.rule as Record<string, unknown>)?.botId === 'translator' &&
        String(routeRule.summary).includes('长期规矩'),
    ]);
    const routeAuto = await api('/route', {
      method: 'POST',
      body: JSON.stringify({ task: '每天早上 9 点，把昨天的工作区改动汇总成几句话发给我' }),
    });
    checks.push([
      '/route 认「每天……点」：给出自动化的排期与要派的活',
      routeAuto.intent === 'automate' &&
        (routeAuto.automation as Record<string, unknown>)?.human === '每天 09:00' &&
        (routeAuto.automation as Record<string, unknown>)?.task === '把昨天的工作区改动汇总成几句话发给我',
    ]);
    const routeAt = await api('/route', { method: 'POST', body: JSON.stringify({ task: '@信雅 把这句话换个说法：今天心情很好' }) });
    checks.push([
      '/route 认 @ 点名：直接出信雅的单人计划',
      routeAt.intent === 'direct' && ((routeAt.steps ?? []) as Array<Record<string, unknown>>)[0]?.botId === 'translator',
    ]);
    const atDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '@信雅 把这句话换个说法：今天心情很好', source: 'verify' }),
    });
    const atDone = await waitForStatus(atDispatch.taskId as string, 'succeeded');
    const atFull = await api(`/tasks/${atDispatch.taskId}?full=1`);
    checks.push(['文本里 @信雅 也能点名（不传 botId 也走信雅）', JSON.stringify(atFull).includes('tu_translate') && JSON.stringify(atDone).includes('把这句话换个说法')]);
    // 开工查重：先挂起一条，再用很像的话问 /route
    const dupDispatch = await api('/dispatch', {
      method: 'POST',
      body: JSON.stringify({ task: '帮我打开邮件写一封测试邮件', source: 'verify' }),
    });
    await waitForStatus(dupDispatch.taskId as string, 'suspended');
    const routeDup = await api('/route', { method: 'POST', body: JSON.stringify({ task: '帮我打开邮件写一封测试邮件' }) });
    const routeNoDup = await api('/route', { method: 'POST', body: JSON.stringify({ task: '帮我查一下 MCP 和 A2A 的差异' }) });
    checks.push([
      '开工查重：和在飞任务很像时给 duplicateOf，不像的没有',
      (routeDup.duplicateOf as Record<string, unknown>)?.taskId === dupDispatch.taskId && routeNoDup.duplicateOf === undefined,
    ]);
    // 规矩 / 市场专员进了 /hive
    const hive2 = await api('/hive');
    const hb2 = (hive2.bots ?? []) as Array<Record<string, unknown>>;
    const hLead = hb2.find((b) => b.id === leadId);
    const hTrans2 = hb2.find((b) => b.id === 'translator');
    const hRouter2 = hb2.find((b) => b.id === 'assistant');
    checks.push([
      '/hive 带上长期规矩与助手设置（信雅的规矩、观澜的设置 / 可以调用、中枢的规矩）',
      ((hTrans2?.rules ?? []) as Array<Record<string, unknown>>).some((r) => r.text === '翻译都保留术语，不要意译') &&
        ((hRouter2?.rules ?? []) as Array<Record<string, unknown>>).some((r) => r.text === '拿不准的先问我') &&
        hLead?.effort === 'xhigh' &&
        hLead?.workspace === '/Users/demo/content' &&
        (hLead?.canCall as unknown[]).length === 2 &&
        typeof hLead?.agent === 'string' &&
        typeof hLead?.quota === 'string',
    ]);

    // 5.9 默认编程参数：读取默认值、400 校验、部分合并与重启落盘
    const defBefore = (await api('/settings/code-defaults')).codeDefaults as Record<string, unknown>;
    checks.push([
      '默认编程参数初始为 auto / edit / 自动目录',
      defBefore?.engine === 'auto' && defBefore?.mode === 'edit' && defBefore?.cwd === '',
    ]);
    const badEngRes = await fetch(`${BASE}/settings/code-defaults`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ engine: 'gpt5' }),
    });
    checks.push(['默认编程参数拒绝未知引擎并返回 400', badEngRes.status === 400]);
    const badCwdRes = await fetch(`${BASE}/settings/code-defaults`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: join(TEMP_DIR, 'no-such-dir') }),
    });
    checks.push(['默认编程参数拒绝不存在的目录并返回 400', badCwdRes.status === 400]);
    const savedDef = (await api('/settings/code-defaults', {
      method: 'PATCH',
      body: JSON.stringify({ engine: 'kimi', mode: 'plan', cwd: PROJECT_DIR }),
    })).codeDefaults as Record<string, unknown>;
    checks.push([
      '保存默认编程参数并合并返回',
      savedDef?.engine === 'kimi' && savedDef?.mode === 'plan' && savedDef?.cwd === PROJECT_DIR,
    ]);
    const partialDef = (await api('/settings/code-defaults', {
      method: 'PATCH',
      body: JSON.stringify({ mode: 'edit' }),
    })).codeDefaults as Record<string, unknown>;
    checks.push([
      '部分更新只改模式，引擎与目录保持不变',
      partialDef?.engine === 'kimi' && partialDef?.mode === 'edit' && partialDef?.cwd === PROJECT_DIR,
    ]);

    // 5.10 系统通知偏好：与编程参数同文件合并存储、校验原子拒绝、重启恢复
    const initSettings = (await api('/settings')) as Record<string, any>;
    checks.push([
      '通知偏好默认开启且范围为 all，且不覆盖已存编程参数',
      initSettings.notifications?.enabled === true &&
        initSettings.notifications?.scope === 'all' &&
        initSettings.codeDefaults?.engine === 'kimi',
    ]);
    const badScopeRes = await fetch(`${BASE}/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ notifications: { enabled: false, scope: 'loud' } }),
    });
    const afterBadScope = (await api('/settings')) as Record<string, any>;
    checks.push([
      '非法通知范围整次拒绝 400，同批 enabled 改动也不落盘',
      badScopeRes.status === 400 && afterBadScope.notifications?.enabled === true,
    ]);
    const savedNotif = (await api('/settings', {
      method: 'PATCH',
      body: JSON.stringify({ notifications: { enabled: false, scope: 'attention' } }),
    })) as Record<string, any>;
    checks.push([
      'PATCH /settings 保存通知偏好且不冲掉编程参数',
      savedNotif.notifications?.enabled === false &&
        savedNotif.notifications?.scope === 'attention' &&
        savedNotif.codeDefaults?.engine === 'kimi',
    ]);

    // 6. 重启持久化（任务 + bot 定义 + 规矩 + 自动化）
    proc?.kill('SIGTERM');
    await sleep(500);
    proc = startServer();
    await waitForHealth();
    const afterRestart = await api(`/tasks/${taskId}`);
    checks.push(['重启后任务仍在', afterRestart.status === 'succeeded']);
    const botsAfterRestart = (await api('/bots')).bots as Array<Record<string, unknown>>;
    checks.push(['重启后新建的 bot 仍在', botsAfterRestart.some((b) => b.name === '小译')]);
    checks.push(['重启后助手市场添加的专员仍在', botsAfterRestart.some((b) => b.name === '观澜') && botsAfterRestart.some((b) => b.name === '会议纪要')]);
    const transAfterRestart = botsAfterRestart.find((b) => b.id === 'translator');
    checks.push([
      '重启后长期规矩仍在',
      ((transAfterRestart?.rules ?? []) as Array<Record<string, unknown>>).some((r) => r.text === '翻译都保留术语，不要意译'),
    ]);
    const autosAfterRestart = await api('/automations');
    checks.push(['重启后自动化仍在', ((autosAfterRestart.automations ?? []) as Array<Record<string, unknown>>).length === 1]);
    const defAfterRestart = (await api('/settings/code-defaults')).codeDefaults as Record<string, unknown>;
    checks.push([
      '重启后默认编程参数仍在',
      defAfterRestart?.engine === 'kimi' && defAfterRestart?.mode === 'edit' && defAfterRestart?.cwd === PROJECT_DIR,
    ]);
    const settingsAfterRestart = (await api('/settings')) as Record<string, any>;
    checks.push([
      '重启后通知偏好仍在，且与编程参数互不覆盖',
      settingsAfterRestart.notifications?.enabled === false &&
        settingsAfterRestart.notifications?.scope === 'attention' &&
        settingsAfterRestart.codeDefaults?.engine === 'kimi',
    ]);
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
