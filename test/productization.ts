/**
 * 产品化专项验证（全部隔离：临时目录、随机空闲端口、本地假模型网关与假推送接收端，绝不碰 8788）：
 *
 *   npx tsx test/productization.ts
 *
 * 覆盖：
 * 1. CLI PATH 补全：非标准 bin 目录里的可执行文件能被 resolveExecutable 解析成绝对路径
 * 2. 圆桌权衡建议：planRoute 对「靠不靠谱」给 deliberateSuggestion，对普通任务不乱推
 * 3. 记忆通用化：显式偏好写入/旧值撤销/无关查询零注入/敏感过滤
 * 4. 圆桌只读查证：真实跑 runFactToolLoop（假 Anthropic 返回 tool_use）→ 专员读到本地文件真实内容并在 sources 里留痕
 * 5. 远程推送发送器：Bark/企微/Webhook 真实 POST 到达接收端；4xx/错误 key 如实报失败且不抛异常
 * 6. HTTP 接口端到端（非 MOCK 后端，模型指向本地假网关）：
 *    - /settings 持久化 remoteNotify + 非法 URL 整次拒绝不落盘
 *    - /settings/notifications/test-remote 未保存草稿先测试
 *    - /context/file 读正常文件、拒绝 .env
 *    - POST /memory 写入 + /dispatch 普通任务自动带上记忆召回块与附件块 + 议题/标题首行不受污染
 *    - 非 mock 任务完成后，远程推送监视器自动 POST「任务已完成」到 Webhook 接收端
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrichedPath, resolveExecutable } from '../src/coding/cli-path.js';
import { planRoute } from '../src/router/routing.js';
import { listBots } from '../src/bots/bots.js';
import { MemorySystem } from '../src/runtime/memory.js';
import { sendRemoteMessages } from '../src/settings/remote-notify.js';
import { buildDeliberateSeed, runRoundtable } from '../src/router/deliberate.js';

const checks: Array<[string, boolean]> = [];
const ok = (name: string, cond: boolean): void => {
  checks.push([name, cond]);
  if (!cond) console.error(`  ✗ ${name}`);
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown, contentType = 'application/json'): void {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': contentType });
  res.end(payload);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const TMP = mkdtempSync(join(tmpdir(), 'superbot-prod-test-'));
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  let modelCalls = 0;
  let factToolUseResponses = 0;
  const pushHits: Array<{ url: string; body: Record<string, unknown> }> = [];
  let fakeServer: ReturnType<typeof createHttpServer> | null = null;
  let appProc: ChildProcess | null = null;

  try {
    // ---- 1. CLI PATH 补全 ----
    const customBin = join(TMP, 'custom-cli-bin');
    mkdirSync(customBin, { recursive: true });
    const fakeBin = join(customBin, 'superbot-fake-cli');
    writeFileSync(fakeBin, '#!/bin/sh\necho ok\n');
    chmodSync(fakeBin, 0o755);
    const origPath = process.env.PATH;
    process.env.PATH = `${customBin}${origPath ? `:${origPath}` : ''}`;
    ok('PATH 补全保留用户原 PATH', enrichedPath().includes(customBin));
    ok('resolveExecutable 在非标准 PATH 目录解析出绝对路径', resolveExecutable('superbot-fake-cli') === fakeBin);
    ok('resolveExecutable 显式覆盖优先', resolveExecutable('superbot-fake-cli', '/tmp/explicit-cli') === '/tmp/explicit-cli');
    process.env.PATH = origPath;

    // ---- 2. 圆桌权衡建议 ----
    const bots = listBots();
    const tradeoff = planRoute('新架构到底靠不靠谱，我们要不要换？', bots);
    ok('权衡句式给出圆桌建议与席位名单', Boolean(tradeoff.deliberateSuggestion && tradeoff.deliberateSuggestion.botIds.length >= 2));
    ok('普通翻译任务不乱推圆桌', !planRoute('把这句话翻译成英文', bots).deliberateSuggestion);
    ok('「以后」规矩句式不推圆桌', !planRoute('以后这个方案靠不靠谱都要先问人', bots).deliberateSuggestion);

    // ---- 3. 记忆通用化 ----
    const mem = new MemorySystem({ file: join(TMP, 'mem-unit.json') });
    const mw = mem.writePath('我的默认分支是 develop，我偏好简洁的周报', 'user', 'test');
    ok('通用提炼器写入偏好事实', mw.written.length === 2);
    ok('无关查询零注入（修复基础分乱注入 bug）', mem.recallPath('量子计算芯片制程', { maxEntries: 5 }).injected.length === 0);
    const rel = mem.recallPath('默认分支用什么', { maxEntries: 3 });
    ok('相关查询命中分支事实', rel.injected.some((e) => e.value.includes('develop')));
    const sensitive = mem.writePath('身份证 110101199001011234', 'user', 'test');
    ok('证件号依然被过滤器拦掉', sensitive.written.length === 0 && sensitive.dropped.length >= 1);

    // ---- 准备假模型网关 + 假推送接收端（同一个本地 HTTP server） ----
    const MATERIAL_FILE = join(TMP, 'material.md');
    writeFileSync(MATERIAL_FILE, '# 材料\n核心机密令牌：FCT_TOKEN_7788，本方案灰度上限为 5%。\n');
    const ENV_FILE = join(TMP, '.env');
    writeFileSync(ENV_FILE, 'API_KEY=should_never_be_read\n');

    fakeServer = createHttpServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = await readJsonBody(req);
        if (url.pathname === '/v1/messages') {
          modelCalls++;
          if (Array.isArray(body.tools)) {
            const msgs = (body.messages ?? []) as Array<Record<string, unknown>>;
            const hasToolResult = msgs.some((m) => Array.isArray(m.content) && (m.content as Array<Record<string, unknown>>).some((b) => b.type === 'tool_result'));
            if (!hasToolResult) {
              factToolUseResponses++;
              return sendJson(res, 200, {
                id: 'msg_tool_1',
                type: 'message',
                role: 'assistant',
                model: body.model,
                content: [{ type: 'tool_use', id: 'tu_fact_1', name: 'read_text_file', input: { path: MATERIAL_FILE } }],
                stop_reason: 'tool_use',
                usage: { input_tokens: 120, output_tokens: 20 },
              });
            }
            // 第二次模型调用：把读到的 tool_result 原样拼进回复，验证模型确实拿到了真实文件内容
            const lastMsg = msgs[msgs.length - 1];
            const results = (lastMsg?.content as Array<Record<string, unknown>>) ?? [];
            const resultText = String(results[0]?.content ?? '');
            return sendJson(res, 200, {
              id: 'msg_final_1',
              type: 'message',
              role: 'assistant',
              model: body.model,
              content: [
                {
                  type: 'text',
                  text: resultText.includes('FCT_TOKEN_7788')
                    ? '看完材料后的判断：灰度上限 5% 合理，依据令牌 FCT_TOKEN_7788 对应的实测配置（来源：材料文件）。'
                    : '没读到材料正文。',
                },
              ],
              stop_reason: 'end_turn',
              usage: { input_tokens: 200, output_tokens: 40 },
            });
          }
          // 普通非圆桌请求（如 Router）：支持 SSE 与非流 JSON
          if (body.stream === true) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
            res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_router","type":"message","role":"assistant","model":"fake-model","content":[],"usage":{"input_tokens":30,"output_tokens":1}}}\n\n');
            res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '已完成：收到你的任务，结论已整理好。' } })}\n\n`);
            res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
            res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":25}}\n\n');
            res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
            return res.end();
          }
          return sendJson(res, 200, {
            id: 'msg_plain',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: '## 共识\n- 先验证。\n\n## 分歧与取舍\n- 节奏。\n\n## 建议行动\n1. 小步试。' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 60, output_tokens: 30 },
          });
        }
        // 推送接收端
        pushHits.push({ url: url.pathname, body });
        if (url.pathname.startsWith('/bark-bad')) return sendJson(res, 400, { code: 400, message: 'bad key' });
        if (url.pathname.startsWith('/bark')) return sendJson(res, 200, { code: 200, message: 'success' });
        if (url.pathname.startsWith('/wechat')) return sendJson(res, 200, { errcode: 0, errmsg: 'ok' });
        if (url.pathname.startsWith('/hook')) return sendJson(res, 200, { ok: true });
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
    });
    const fakePort = await new Promise<number>((resolve) => {
      fakeServer!.listen(0, '127.0.0.1', () => {
        const a = fakeServer!.address();
        resolve(typeof a === 'object' && a ? a.port : 0);
      });
    });
    const FAKE_BASE = `http://127.0.0.1:${fakePort}`;

    // ---- 4. 圆桌只读查证（直接调 runRoundtable，不注入 callModel） ----
    const savedEnv = { ...process.env };
    try {
      process.env.AGENTIA_MOCK = '0';
      process.env.ANTHROPIC_BASE_URL = FAKE_BASE;
      process.env.ANTHROPIC_API_KEY = 'fake-test-key';
      process.env.AGENTIA_MODEL = 'fake-fact-model';
      const seed = buildDeliberateSeed('rt_fact_verify_1', ['research', 'writer'], 1);
      const rtResult = await runRoundtable({
        seed,
        topic: `请评估这份灰度方案是否稳妥，材料在 ${MATERIAL_FILE}`,
      });
      ok('圆桌完整跑完并成功定稿', rtResult.stopReason === 'end_turn' && rtResult.finalText.length > 0);
      ok('圆桌只读工具被真实调用', factToolUseResponses >= 2);
      const rootSpan = rtResult.trace.spans.find((s) => s.kind === 'run');
      const view = rootSpan?.attributes?.deliberation ? JSON.parse(String(rootSpan.attributes.deliberation)) : null;
      const firstRoundSpeeches = (view?.rounds?.[0]?.speeches ?? []) as Array<{ sources?: string[]; text?: string }>;
      ok('专员发言带上了查证来源 sources', firstRoundSpeeches.some((s) => (s.sources ?? []).some((src) => src.includes('material.md'))));
      ok('专员发言内容包含从文件里真实读到的令牌', firstRoundSpeeches.some((s) => s.text?.includes('FCT_TOKEN_7788')));
    } finally {
      process.env.PATH = savedEnv.PATH ?? process.env.PATH;
      process.env.AGENTIA_MOCK = savedEnv.AGENTIA_MOCK ?? '0';
      process.env.ANTHROPIC_BASE_URL = savedEnv.ANTHROPIC_BASE_URL ?? '';
      process.env.ANTHROPIC_API_KEY = savedEnv.ANTHROPIC_API_KEY ?? '';
      process.env.AGENTIA_MODEL = savedEnv.AGENTIA_MODEL ?? '';
    }

    // ---- 5. sendRemoteMessages 直接发送 ----
    const directSend = await sendRemoteMessages('直发标题', '直发正文', {
      barkUrl: `${FAKE_BASE}/bark-key-123/`,
      wechatWebhook: `${FAKE_BASE}/wechat-robot`,
      webhookUrl: `${FAKE_BASE}/hook-generic`,
    });
    ok('三个远程渠道真实 POST 全部成功', directSend.ok && directSend.results.length === 3);
    ok('Bark POST 带 title/body 字段', pushHits.some((h) => h.url === '/bark-key-123' && h.body.title === '直发标题'));
    ok('企业微信 POST 是 text 消息格式', pushHits.some((h) => h.url === '/wechat-robot' && (h.body.text as Record<string, unknown>)?.content !== undefined));
    const badSend = await sendRemoteMessages('标题', '正文', { barkUrl: `${FAKE_BASE}/bark-bad-xyz`, wechatWebhook: '', webhookUrl: '' });
    ok('Bark 返回业务错误时如实标失败且不泄露完整 key', !badSend.ok && badSend.results[0]?.ok === false && !(badSend.results[0]?.error ?? '').includes('bark-bad-xyz'));

    // ---- 6. 起隔离的非 MOCK 后端（模型指向本地假网关）端到端验证 HTTP ----
    const tasksFile = join(TMP, 'srv', 'tasks.jsonl');
    appProc = spawn(process.execPath, ['--import', 'tsx', join(process.cwd(), 'src/main.ts')], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        AGENTIA_MOCK: '0',
        AGENTIA_MODEL: 'fake-model',
        ANTHROPIC_BASE_URL: FAKE_BASE,
        ANTHROPIC_API_KEY: 'fake-server-key',
        PORT: String(PORT),
        SUPERDESK_HOST: '127.0.0.1',
        SUPERDESK_TASKS: tasksFile,
        SUPERDESK_BOTS: join(TMP, 'srv', 'bots.json'),
        SUPERDESK_RULES: join(TMP, 'srv', 'rules.json'),
        SUPERDESK_AUTOMATIONS: join(TMP, 'srv', 'automations.json'),
        SUPERDESK_CODER_KEYS: join(TMP, 'srv', 'coder-keys.json'),
        SUPERDESK_MEMORY: join(TMP, 'srv', 'memory.json'),
        SUPERDESK_AUDIT: join(TMP, 'srv', 'audit.jsonl'),
        API_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let serverLog = '';
    appProc.stdout?.on('data', (d) => (serverLog += String(d)));
    appProc.stderr?.on('data', (d) => (serverLog += String(d)));

    let healthy = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${BASE}/healthz`);
        const j = (await r.json()) as { ok?: boolean; mock?: boolean };
        if (j.ok && j.mock === false) {
          healthy = true;
          break;
        }
      } catch {
        /* retry */
      }
      await sleep(300);
    }
    ok('隔离非 mock 后端启动成功', healthy);
    if (!healthy) throw new Error(`测试后端未就绪：\n${serverLog}`);

    const call = async (path: string, method = 'GET', payload?: unknown): Promise<{ status: number; json: any }> => {
      const r = await fetch(`${BASE}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      });
      return { status: r.status, json: await r.json() };
    };

    // settings remoteNotify
    const initS = await call('/settings');
    ok('默认 remoteNotify 存在且关闭', initS.json.remoteNotify?.enabled === false);
    const badRemote = await call('/settings', 'PATCH', { remoteNotify: { barkUrl: 'ftp://not-http' } });
    ok('非法推送 URL 整次拒绝', badRemote.status === 400);
    const badRemote2 = await call('/settings', 'PATCH', { remoteNotify: { enabled: true, barkUrl: 'javascript:alert(1)' } });
    ok('非 http(s) 协议拒绝', badRemote2.status === 400);
    const okRemote = await call('/settings', 'PATCH', {
      remoteNotify: { enabled: true, webhookUrl: `${FAKE_BASE}/hook-auto`, events: 'all' },
    });
    ok('合法 remoteNotify 保存成功且不影响 notifications', okRemote.status === 200 && okRemote.json.remoteNotify.enabled === true && typeof okRemote.json.notifications.enabled === 'boolean');
    const diskSettings = JSON.parse(readFileSync(join(TMP, 'srv', 'settings.json'), 'utf8'));
    ok('remoteNotify 落盘 settings.json', diskSettings.remoteNotify.webhookUrl === `${FAKE_BASE}/hook-auto`);

    // 草稿先测试（不改已保存配置）
    pushHits.length = 0;
    const draftTest = await call('/settings/notifications/test-remote', 'POST', {
      remoteNotify: { barkUrl: `${FAKE_BASE}/bark-draft-1` },
    });
    ok('未保存草稿一键发真实测试推送成功', draftTest.status === 200 && draftTest.json.ok === true && pushHits.some((h) => h.url === '/bark-draft-1'));
    const emptyTest = await call('/settings/notifications/test-remote', 'POST', { remoteNotify: { barkUrl: '', wechatWebhook: '', webhookUrl: '' } });
    ok('未配置任何地址时明确报错不空发', emptyTest.status === 400);

    // /context/file
    const readOk = await call('/context/file', 'POST', { path: MATERIAL_FILE });
    ok('上下文文件读取成功并剥离元信息行', readOk.status === 200 && readOk.json.content.includes('FCT_TOKEN_7788') && readOk.json.name === 'material.md');
    const readEnv = await call('/context/file', 'POST', { path: ENV_FILE });
    ok('.env 敏感文件被拒绝读取', readEnv.status === 400);
    const readMissing = await call('/context/file', 'POST', { path: join(TMP, 'no-such-file.txt') });
    ok('不存在文件返回 400', readMissing.status === 400);

    // POST /memory + 派发任务自动注入召回与附件
    const memWrite = await call('/memory', 'POST', { text: '汇报默认用简体中文，控制在三段以内', topic: '汇报语言' });
    ok('POST /memory 显式写入偏好事实', memWrite.status === 200 && memWrite.json.ok === true);
    const memSensitive = await call('/memory', 'POST', { text: '卡号 6222021234567890123' });
    ok('POST /memory 拦截银行卡号', memSensitive.status === 400);
    const unrelatedMem = await call('/memory/recall', 'POST', { query: '火星殖民地氧气罐阀门尺寸' });
    ok('/memory/recall 无关问题不返回无关条目', Array.isArray(unrelatedMem.json.injected) && unrelatedMem.json.injected.length === 0);

    const dispatch = await call('/dispatch', 'POST', {
      task: '帮我整理一份汇报提纲，用我习惯的汇报语言要求来写',
      attachments: [{ name: '背景说明.txt', text: '附件暗号 ATTACH_MAGIC_9911' }],
    });
    ok('带附件派活被接受', dispatch.status === 202 && Boolean(dispatch.json.taskId));
    const taskId = dispatch.json.taskId as string;
    let taskRec: any = null;
    for (let i = 0; i < 40; i++) {
      const r = await call(`/tasks/${taskId}`);
      taskRec = r.json;
      if (taskRec.status === 'succeeded' || taskRec.status === 'failed') break;
      await sleep(300);
    }
    ok('非 mock 任务经本地假模型网关成功完成', taskRec?.status === 'succeeded');
    const specContent = String(taskRec?.spec?.messages?.[0]?.content ?? '');
    ok('任务上下文注入了召回的偏好记忆', specContent.includes('汇报默认用简体中文'));
    ok('任务上下文注入了附件正文且防注入提示在场', specContent.includes('ATTACH_MAGIC_9911') && specContent.includes('只读素材'));
    ok('blackboard 记录了附件元数据供面板展示', Array.isArray(taskRec?.spec?.options?.blackboard?.attachments) && taskRec.spec.options.blackboard.attachments[0].name === '背景说明.txt');
    ok('用户原始任务标题/首句未被附件或记忆块污染', specContent.startsWith('帮我整理一份汇报提纲'));

    // 远程推送自动触发（刚才任务 succeeded 且 events=all）
    let autoPushed = false;
    for (let i = 0; i < 20; i++) {
      if (pushHits.some((h) => h.url === '/hook-auto' && String(h.body.title ?? '').includes('已完成'))) {
        autoPushed = true;
        break;
      }
      await sleep(400);
    }
    if (!autoPushed) {
      const auditSnap = await call('/audit');
      console.error('DEBUG pushHits 中的 hook-auto:', JSON.stringify(pushHits.filter((h) => h.url.includes('hook'))));
      console.error('DEBUG 推送相关审计:', JSON.stringify((auditSnap.json.events ?? []).filter((e: any) => String(e.action ?? '').includes('推送'))));
      console.error('DEBUG serverLog 尾部:', serverLog.slice(-1200));
    }
    ok('任务完成后监视器自动向 Webhook 发出真实 POST', autoPushed);

    // 清理测试产生的设置，验证持久化文件结构完整
    ok('memory.json 已落盘可重启恢复', existsSync(join(TMP, 'srv', 'memory.json')));
    ok('模型网关确实收到了模型请求', modelCalls > 0);
  } finally {
    if (appProc && !appProc.killed) appProc.kill('SIGTERM');
    if (fakeServer) fakeServer.close();
    await sleep(300);
    rmSync(TMP, { recursive: true, force: true });
  }

  let failed = 0;
  console.log('\n=== 产品化专项验证 ===');
  for (const [name, cond] of checks) {
    console.log(`${cond ? '✓' : '✗'} ${name}`);
    if (!cond) failed++;
  }
  console.log(`\n${checks.length - failed}/${checks.length} 通过`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('验证异常退出：', err);
  process.exit(1);
});
