/**
 * Agentia 四大批拓展能力专项测试（含真实 stdio 子进程、真实反向 /mcp HTTP 连接、OpenAI 假端点与编译产物子进程 E2E）：
 *  批1：resultSchema 结构化提交 + schema 校验文本兜底；runCapabilityLoop 子循环原语；harvest 骨架与归因 insights
 *  批2：OpenAI 协议 baseURL 归一化、回环免 key、/v1/chat/completions 连通测试；wait_until durable timer 防自循环与提前叫醒
 *  批3：MCP 正向 stdio 连接/审批包装/env 脱敏与掩码保留/删除清理；反向 /mcp 同端口挂载、鉴权、派活查询与关闭后路由还原
 *  批4：/tasks/:id/fork、/tasks/:id/insights、/skills/rsi/harvest-failed 在真实后端进程上的 HTTP 闭环
 *
 * 隔离纪律：所有数据文件指向临时目录，绝不读写用户 ~/.superdesk 或真实 router-config.json。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

const TMP = mkdtempSync(join(tmpdir(), 'sb-agentia-ext-'));
process.env.HOME = TMP;
process.env.SUPERDESK_DATA_DIR = join(TMP, 'data');
process.env.SUPERDESK_TASKS = join(TMP, 'data', 'tasks.jsonl');
process.env.SUPERDESK_TIMER_WAITS_FILE = join(TMP, 'data', 'timer-waits.json');
process.env.SUPERDESK_MCP_SERVERS_FILE = join(TMP, 'data', 'mcp-servers.json');
process.env.SUPERDESK_MCP_REVERSE_FILE = join(TMP, 'data', 'mcp-reverse.json');
process.env.SUPERDESK_ROUTER_CONFIG = join(TMP, 'data', 'router-config.json');
process.env.SUPERDESK_DISABLE_MODEL_DISCOVERY = '1';
process.env.API_KEY = 'ext-master-key';
delete process.env.ANTHROPIC_BASE_URL;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`✓ ${name}`);
}

function anthMsg(content: Array<Record<string, unknown>>, stopReason: 'tool_use' | 'end_turn'): Record<string, unknown> {
  return {
    id: `msg_${Math.random().toString(36).slice(2, 8)}`,
    type: 'message',
    role: 'assistant',
    model: 'scripted',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 40, output_tokens: 12 },
  };
}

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 写一个最小可工作的 stdio MCP server（换行分隔 JSON-RPC）
const MCP_SCRIPT = join(TMP, 'fake-mcp-server.mjs');
writeFileSync(MCP_SCRIPT, `
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-echo', version: '1.0.0' } } }) + '\\n');
    } else if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_tool', description: '回显输入文本与环境变量标记', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } }) + '\\n');
    } else if (msg.method === 'tools/call') {
      const text = String(msg.params?.arguments?.text ?? '');
      const tag = process.env.ECHO_SECRET ? 'secret-loaded' : 'no-secret';
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: text + '|' + tag }] } }) + '\\n');
    } else if (msg.id !== undefined && msg.id !== null) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    }
  }
});
process.on('SIGTERM', () => process.exit(0));
`, 'utf8');

const fakeMcpModules = {
  client: () => import('@migor/agentia'),
  mcf: () => import('../src/router/model-client-factory.js'),
  rc: () => import('../src/settings/router-config.js'),
  sc: () => import('../src/runtime/structured-complete.js'),
  timer: () => import('../src/tools/timer-tools.js'),
  mcpMgr: () => import('../src/mcp/mcp-manager.js'),
  codeAgent: () => import('../src/coding/code-agent.js'),
};

let child: ChildProcess | null = null;
let serverLog = '';

try {
  await check('OpenAI baseURL 归一化剥掉尾 /v1 与 /chat/completions，回环地址识别准确', async () => {
    const { normalizeOpenAIBaseUrl, isLoopbackBaseUrl } = await fakeMcpModules.mcf();
    assert.equal(normalizeOpenAIBaseUrl('http://127.0.0.1:1234/v1/'), 'http://127.0.0.1:1234');
    assert.equal(normalizeOpenAIBaseUrl('http://localhost:11434/v1/chat/completions'), 'http://localhost:11434');
    assert.equal(normalizeOpenAIBaseUrl('https://api.openai.com/v1'), 'https://api.openai.com');
    assert.equal(isLoopbackBaseUrl('http://127.0.0.1:1234'), true);
    assert.equal(isLoopbackBaseUrl('http://localhost:1234'), true);
    assert.equal(isLoopbackBaseUrl('http://192.168.1.20:1234'), false);
  });

  await check('OpenAI 协议主模型：本地回环免 key 保存与真实 /v1/chat/completions 测试、非回环缺 key 拒绝、不污染 ANTHROPIC_BASE_URL', async () => {
    const seenPaths: string[] = [];
    let seenAuth: string | undefined = 'unset';
    const fakeOpenAI = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += String(c); });
      req.on('end', () => {
        seenPaths.push(String(req.url));
        seenAuth = req.headers.authorization;
        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl_test', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'local-qwen',
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK from local' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 },
          }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"not found"}');
      });
    });
    await new Promise<void>((r) => fakeOpenAI.listen(0, '127.0.0.1', () => r()));
    const port = (fakeOpenAI.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const { saveRouterConfig, testRouterConnection, clearRouterConfig } = await fakeMcpModules.rc();
      await assert.rejects(
        () => testRouterConnection({ protocol: 'openai', baseUrl: 'http://192.0.2.50:1234/v1', model: 'remote-model' }),
        /API Key/,
      );
      const status = await saveRouterConfig({ protocol: 'openai', baseUrl: `${baseUrl}/v1`, model: 'local-qwen', test: true, apiKey: '' });
      assert.equal(status.configured, true);
      assert.equal(status.protocol, 'openai');
      assert.equal(status.baseUrl, baseUrl, '保存时应把 /v1 尾规整为根地址');
      assert.ok(seenPaths.includes('/v1/chat/completions'), `应请求 /v1/chat/completions，实际：${seenPaths.join(',')}`);
      assert.equal(process.env.ANTHROPIC_BASE_URL ?? '', '', 'OpenAI 地址不得写入 ANTHROPIC_BASE_URL');

      // 再验证 createOpenAIClient 客户端本身非流式调用也打到 /v1/chat/completions 且能读出文本
      const { createConfiguredModelClient, textModelFromClient } = await fakeMcpModules.mcf();
      const client = createConfiguredModelClient({ protocol: 'openai', baseURL: `${baseUrl}/v1/`, timeoutMs: 5_000 });
      const text = await textModelFromClient(client)({ model: 'local-qwen', system: 'sys', prompt: 'hi', maxTokens: 16, timeoutMs: 5_000 });
      assert.ok(text.includes('OK from local'), `OpenAI 文本调用应解析 choices[0].message.content，得到：${text}`);
      assert.equal(seenAuth, undefined, '免密钥回环请求不应带 Authorization 头');

      await clearRouterConfig();
    } finally {
      fakeOpenAI.closeAllConnections?.();
      await new Promise<void>((r) => fakeOpenAI.close(() => r()));
    }
  });

  await check('resultSchema 结构化提交：submit_result 命中即返回强类型对象；不支持工具时走 schema 校验文本兜底且拒绝坏 JSON', async () => {
    const { scriptedClient } = await fakeMcpModules.client();
    const { completeStructured } = await fakeMcpModules.sc();
    const schema = {
      type: 'object',
      properties: { verdict: { type: 'string', enum: ['pass', 'fail'] }, count: { type: 'number' } },
      required: ['verdict', 'count'],
      additionalProperties: false,
    };
    const ok = await completeStructured<{ verdict: string; count: number }>({
      system: '你是裁判', prompt: '给结论', model: 'scripted', schema, timeoutMs: 8_000,
      client: scriptedClient([
        anthMsg([{ type: 'tool_use', id: 'sub1', name: 'submit_result', input: { verdict: 'pass', count: 3 } }], 'tool_use'),
      ]),
    });
    assert.deepEqual(ok, { verdict: 'pass', count: 3 });

    // 模型不支持 tools：第一次带 submit_result 的请求也直接吐纯文本（不产 typed），触发文本兜底
    const streamOf = (text: string) => ({
      on(ev: string, cb: (d: string) => void) { if (ev === 'text') queueMicrotask(() => cb(text)); return this; },
      async finalMessage() {
        await new Promise((r) => setTimeout(r, 5));
        return anthMsg([{ type: 'text', text }], 'end_turn');
      },
    });
    let calls = 0;
    const textOnlyClient = {
      messages: {
        create: async () => {
          calls += 1;
          return anthMsg([{ type: 'text', text: '分析如下：\n```json\n{"verdict": "fail", "count": 0}\n```\n以上。' }], 'end_turn');
        },
        stream: () => {
          calls += 1;
          return streamOf('分析如下：\n```json\n{"verdict": "fail", "count": 0}\n```\n以上。');
        },
      },
    };
    const fallback = await completeStructured<{ verdict: string; count: number }>({
      system: '你是裁判', prompt: '给结论', model: 'scripted', schema, timeoutMs: 8_000, client: textOnlyClient as never,
    });
    assert.deepEqual(fallback, { verdict: 'fail', count: 0 });
    assert.ok(calls >= 2, '应走过工具提交与文本兜底两次调用');

    const badOnlyClient = {
      messages: {
        create: async () => anthMsg([{ type: 'text', text: '{"verdict":"maybe","count":"abc"}' }], 'end_turn'),
        stream: () => streamOf('{"verdict":"maybe","count":"abc"}'),
      },
    };
    const rejected = await completeStructured({
      system: '你是裁判', prompt: '给结论', model: 'scripted', schema, timeoutMs: 8_000, client: badOnlyClient as never,
    });
    assert.equal(rejected, undefined, '不符合 enum/类型约束的 JSON 绝不能通过 schema 校验');
  });

  await check('wait_until durable timer：首次挂起落盘并 deferUntil，提前叫醒重跑不再挂起，条件未满足可重新单独睡', async () => {
    const { TimerTools } = await fakeMcpModules.timer();
    const timer = new TimerTools();
    const deferredAt: number[] = [];
    const ctx = { deferUntil: (at: number | Date) => { deferredAt.push(typeof at === 'number' ? at : at.getTime()); } } as never;
    const input = { afterSeconds: 120, reason: '等外部 CI 跑完再查结果' };

    const first = await timer.wait_until(input, ctx);
    assert.ok(first.includes('已请求挂起'));
    assert.equal(deferredAt.length, 1);
    assert.ok(Math.abs(deferredAt[0]! - (Date.now() + 120_000)) < 5_000);

    // 同一 runToken/contextId（这里都无 RunContext，键稳定）+ 同参数重跑：模拟被外部事件提前叫醒
    const rerunEarly = await timer.wait_until(input, ctx);
    assert.ok(rerunEarly.includes('提前叫醒'), `提前叫醒重跑必须明确告知模型并返回结果，得到：${rerunEarly}`);
    assert.equal(deferredAt.length, 1, '提前叫醒重跑绝不能再 deferUntil，否则外部事件永远无法注入');

    // 模型判断条件还没满足，主动再睡一次 → 应该能重新登记并 deferUntil
    await timer.wait_until(input, ctx);
    assert.equal(deferredAt.length, 2, '提前叫醒后记录已清理，再次等待应能正常重新挂起');
    // 清理第二次挂起留下的记录：再重跑一次消掉
    await timer.wait_until(input, ctx);

    await assert.rejects(() => timer.wait_until({ wakeAtIso: '2020-01-01T00:00:00Z', reason: '过期时刻' }, ctx), /已过期|必须比当前时间晚/);
    await assert.rejects(() => timer.wait_until({ afterSeconds: 1, reason: '太短' }, ctx), /afterSeconds 必须/);
    await assert.rejects(() => timer.wait_until(input, {} as never), /deferUntil/);
  });

  await check('runCapabilityLoop 收敛内置编程子循环：继承外层 ToolRunContext 并把 span 挂到父 span 下', async () => {
    const { TraceRecorder, scriptedClient } = await fakeMcpModules.client();
    const { runApiCodingAgent } = await fakeMcpModules.codeAgent();
    const recorder = new TraceRecorder();
    const rootId = recorder.begin('run', 'outer-router-run', null);
    const innerClient = scriptedClient([
      anthMsg([{ type: 'text', text: '已检查项目结构，当前为只读分析模式，未修改任何文件。' }], 'end_turn'),
    ]);
    const res = await runApiCodingAgent(
      { id: 'kimi', label: 'Kimi Code', model: 'kimi-k2-test', apiKey: '', baseURL: 'http://127.0.0.1:1', protocol: 'anthropic' },
      { cwd: TMP, task: '查看当前目录概况', mode: 'plan', timeoutMs: 15_000 },
      {
        toolCtx: {
          client: innerClient,
          recorder,
          parentSpanId: rootId,
          signal: new AbortController().signal,
        } as never,
      },
    );
    assert.ok(res.text.includes('已检查项目结构'), res.text);
    assert.equal(res.turns, 1);
    recorder.end(rootId, { status: 'ok' });
    const snap = recorder.snapshot('ok');
    const capSpan = snap.spans.find((s) => s.name === 'code-agent-inner');
    assert.ok(capSpan, `runCapabilityLoop 应产生 code-agent-inner capability span，实际 spans：${snap.spans.map((s) => s.name).join(',')}`);
    assert.equal(capSpan!.parentSpanId, rootId, '子循环 span 必须挂在主循环父 span 下');
  });

  await check('MCP 正向桥（进程内 stdio 真子进程）：连接、工具前缀、审批包装、env 脱敏与掩码保留、JSON 导入、删除即下线', async () => {
    const mgr = await fakeMcpModules.mcpMgr();
    try {
      const dto = await mgr.createMcpServerEntry({
        name: '回声服务', transport: 'stdio', command: process.execPath, args: [MCP_SCRIPT],
        env: { ECHO_SECRET: 'my-secret-token' }, requireApproval: true, enabled: true,
      });
      assert.equal(dto.status, 'ready', `stdio MCP 连接应就绪：${dto.error ?? ''}`);
      assert.equal(dto.toolCount, 1);
      assert.equal(dto.env.ECHO_SECRET, '••••••', 'env 密钥不得明文返回');
      assert.equal(dto.requireApproval, true);

      const tools = mgr.mcpReadyTools();
      assert.equal(tools.length, 1);
      assert.match(tools[0]!.name, /^mcp_.+_echo_tool$/);
      assert.equal(tools[0]!.approval, 'required', 'requireApproval=true 的外部工具必须包装成原生审批挂起');
      const mcpCtx = { recorder: { traceId: '0af7651916cd43dd8448eb211c80319c' }, parentSpanId: 'b7ad6b7169203331' } as never;
      const out = await tools[0]!.run({ text: 'hello' }, mcpCtx);
      assert.ok(String(typeof out === 'string' ? out : JSON.stringify(out)).includes('hello|secret-loaded'), `MCP 子进程应收到环境变量并回显，实际：${JSON.stringify(out)}`);

      // 用掩码更新 env：必须保留旧密钥，重连后子进程依然拿到真实 secret
      const updated = await mgr.updateMcpServerEntry(dto.id, {
        name: '回声服务', transport: 'stdio', command: process.execPath, args: [MCP_SCRIPT],
        env: { ECHO_SECRET: '••••••' }, requireApproval: false, enabled: true,
      });
      assert.equal(updated.status, 'ready', `掩码更新后重连应成功：${updated.error ?? ''}`);
      assert.equal(updated.requireApproval, false);
      const reTools = mgr.mcpReadyTools();
      assert.equal(reTools[0]!.approval, undefined);
      const out2 = await reTools[0]!.run({ text: 'again' }, mcpCtx);
      assert.ok(String(typeof out2 === 'string' ? out2 : JSON.stringify(out2)).includes('again|secret-loaded'), '掩码更新后子进程 env 必须保留真实密钥');

      const imp = await mgr.importMcpServersJson({ mcpServers: { importedEcho: { command: process.execPath, args: [MCP_SCRIPT] } } });
      assert.equal(imp.imported.length, 1, `Claude Desktop JSON 导入应成功：${JSON.stringify(imp.errors)}`);
      assert.ok(imp.imported[0]!.toolCount >= 1);
      assert.equal(mgr.mcpReadyTools().length, 2);
      await mgr.removeMcpServerEntry(imp.imported[0]!.id);
      assert.equal(mgr.mcpReadyTools().length, 1);

      assert.equal(await mgr.removeMcpServerEntry(dto.id), true);
      assert.equal(mgr.mcpReadyTools().length, 0);
      assert.equal(mgr.listMcpServers().length, 0);
    } finally {
      await mgr.closeAllMcpServers();
    }
  });

  await check('真实后端子进程 E2E：MCP 管理路由、同端口反向 /mcp 外部客户端派活查结果、insights、fork 分叉与 harvest 骨架', async () => {
    const { createStreamableHttpMcpConnector, mcpTools } = await fakeMcpModules.client();
    const PORT = await freePort();
    const BASE = `http://127.0.0.1:${PORT}`;
    const childEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      PORT: String(PORT),
      SUPERDESK_HOST: '127.0.0.1',
      AGENTIA_MOCK: '1',
      API_KEY: 'ext-master-key',
      SUPERDESK_AX_BRIDGE: '0',
      SUPERDESK_AUTOMATION_SCHEDULER: '0',
      SUPERDESK_DATA_DIR: join(TMP, 'e2e-data'),
      SUPERDESK_TASKS: join(TMP, 'e2e-data', 'tasks.jsonl'),
      SUPERDESK_MCP_SERVERS_FILE: join(TMP, 'e2e-data', 'mcp-servers.json'),
      SUPERDESK_MCP_REVERSE_FILE: join(TMP, 'e2e-data', 'mcp-reverse.json'),
      SUPERDESK_ROUTER_CONFIG: join(TMP, 'e2e-data', 'router-config.json'),
      HOME: join(TMP, 'e2e-home'),
    };
    const distMain = join(process.cwd(), 'dist', 'main.js');
    assert.ok(existsSync(distMain), '请先 npm run build 生成 server/dist/main.js 再跑契约 E2E');
    child = spawn(process.execPath, [distMain], { cwd: process.cwd(), env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (d) => { serverLog = (serverLog + String(d)).slice(-20_000); });
    child.stderr?.on('data', (d) => { serverLog = (serverLog + String(d)).slice(-20_000); });

    const req = async (path: string, method = 'GET', body?: unknown) => {
      const r = await fetch(`${BASE}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-api-key': 'ext-master-key' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await r.text();
      let jsonBody: Record<string, unknown> = {};
      try { jsonBody = JSON.parse(text) as Record<string, unknown>; } catch { /* 非 JSON */ }
      return { status: r.status, body: jsonBody, text };
    };
    const waitTask = async (taskId: string) => {
      for (let i = 0; i < 80; i++) {
        const r = await req(`/tasks/${encodeURIComponent(taskId)}`);
        const rec = r.body as { status?: string };
        if (rec.status && !['queued', 'running'].includes(rec.status)) return { status: rec.status, raw: rec as Record<string, unknown>, full: r.body };
        await sleep(150);
      }
      throw new Error(`任务 ${taskId} 等待终态超时：\n${serverLog.slice(-3000)}`);
    };

    for (let i = 0; i < 80; i++) {
      try { if ((await req('/healthz')).status === 200) break; } catch { /* retry */ }
      await sleep(150);
    }

    try {
      // 1) 通过 HTTP 挂接 stdio MCP server，验证主服务装配不受影响
      const created = await req('/mcp/servers', 'POST', {
        name: 'E2E回声', transport: 'stdio', command: process.execPath, args: [MCP_SCRIPT],
        env: { ECHO_SECRET: 'e2e-secret' }, requireApproval: false, enabled: true,
      });
      assert.equal(created.status, 200, `创建 MCP server 应 200：${created.text}`);
      const srv = created.body.server as { id: string; status: string; toolCount: number; env: Record<string, string> };
      assert.equal(srv.status, 'ready');
      assert.equal(srv.toolCount, 1);
      assert.equal(srv.env.ECHO_SECRET, '••••••');
      const listMcp = await req('/mcp/servers');
      assert.equal(listMcp.status, 200);

      // 2) 开启反向 MCP 桥，挂到同一个 8788/临时端口上
      const revOn = await req('/mcp/reverse', 'POST', { enabled: true });
      assert.equal(revOn.status, 200, `开启反向 MCP 失败：${revOn.text}`);
      assert.equal(revOn.body.enabled, true);

      // 普通 HTTP 路由在反向 /mcp 挂载后依然完全正常
      assert.equal((await req('/healthz')).status, 200);
      assert.equal((await req('/board')).status, 200);

      // 错误密钥连接 /mcp 必须在 initialize 阶段被 401 拒绝
      const badConn = createStreamableHttpMcpConnector(`${BASE}/mcp`, { headers: { 'x-api-key': 'wrong-key' }, timeoutMs: 5_000 });
      await assert.rejects(() => mcpTools(badConn, { server: 'bad' }), (e: unknown) => {
        const st = (e as { status?: number })?.status;
        return st === 401 || /401/.test(String(e));
      });
      await badConn.close();

      // 正确密钥连接：只能看到 superbot_delegate / superbot_task_result，并能真派活与查结果
      const conn = createStreamableHttpMcpConnector(`${BASE}/mcp`, { headers: { 'x-api-key': 'ext-master-key' }, timeoutMs: 8_000 });
      const extTools = await mcpTools(conn, { server: 'superbot' });
      assert.deepEqual(extTools.map((t) => t.name).sort(), ['mcp_superbot_superbot_delegate', 'mcp_superbot_superbot_task_result']);
      const mcpCtx = { recorder: { traceId: '0af7651916cd43dd8448eb211c80319c' }, parentSpanId: 'b7ad6b7169203331' } as never;
      const delegateTool = extTools.find((t) => t.name.endsWith('superbot_delegate'))!;
      const resultTool = extTools.find((t) => t.name.endsWith('superbot_task_result'))!;
      const unwrapText = (raw: unknown): string => {
        if (typeof raw === 'string') return raw;
        const r = raw as { content?: Array<{ type?: string; text?: string }> } | null;
        if (r && Array.isArray(r.content)) return r.content.map((c) => c.text ?? '').join('\n');
        return JSON.stringify(raw);
      };
      const delOutRaw = await delegateTool.run({ task: '整理三条个人 Agent 的关键特点', botId: 'research', idempotencyKey: 'ext-mcp-e2e-1' }, mcpCtx);
      const delOut = JSON.parse(unwrapText(delOutRaw)) as { taskId: string };
      assert.ok(delOut.taskId, `反向派活应返回 taskId：${JSON.stringify(delOutRaw)}`);

      let finalText = '';
      for (let i = 0; i < 100; i++) {
        const pollRaw = await resultTool.run({ taskId: delOut.taskId }, mcpCtx);
        const poll = JSON.parse(unwrapText(pollRaw)) as { status: string; text?: string };
        if (poll.status === 'suspended') {
          // 若命中需审批的桌面/写操作步骤，走原生审批接口放行（验证外部 MCP 派出的任务审批挂起不被绕过）
          const detail = await req(`/tasks/${encodeURIComponent(delOut.taskId)}`);
          const pending = Array.isArray(detail.body.pendingApprovals) ? (detail.body.pendingApprovals as string[]) : [];
          if (pending.length > 0) {
            const ap = await req(`/tasks/${encodeURIComponent(delOut.taskId)}/approve`, 'POST', {
              decisions: Object.fromEntries(pending.map((id) => [id, true])),
            });
            assert.equal(ap.status, 200, `审批放行失败：${ap.text}`);
            continue;
          }
          throw new Error(`任务非预期挂起：${JSON.stringify(poll)}`);
        }
        if (!['queued', 'running'].includes(poll.status)) {
          assert.equal(poll.status, 'succeeded', `MCP 派出的 mock 任务应成功：${JSON.stringify(poll)}`);
          finalText = poll.text ?? '';
          break;
        }
        await sleep(150);
      }
      assert.ok(finalText.length > 0, 'superbot_task_result 应返回非空交付正文');
      await conn.close();

      // 3) insights、fork 与 harvest 接口
      const srcTaskId = delOut.taskId;
      const ins = await req(`/tasks/${encodeURIComponent(srcTaskId)}/insights`);
      assert.equal(ins.status, 200, `insights 接口失败：${ins.text}`);
      const insData = ins.body as { insights: { summary: { iterations: number; toolCalls: number } } | null; mainTurns: number };
      if (insData.mainTurns > 0) {
        assert.ok(insData.insights, '有主循环回合时 insights 不应为 null');
        const fork = await req(`/tasks/${encodeURIComponent(srcTaskId)}/fork`, 'POST', { instruction: '换一个角度重新总结', atTurn: 0 });
        assert.equal(fork.status, 202, `分叉重跑应 202：${fork.text}`);
        const forkTaskId = String(fork.body.taskId ?? '');
        assert.ok(forkTaskId && forkTaskId !== srcTaskId, '分叉必须起新任务而非覆盖原任务');
        const forkDone = await waitTask(forkTaskId);
        assert.equal(forkDone.status, 'succeeded');

        const badAt = await req(`/tasks/${encodeURIComponent(srcTaskId)}/fork`, 'POST', { instruction: '越界轮次', atTurn: 999 });
        assert.equal(badAt.status, 400);
      }

      const evOnDone = await req(`/tasks/${encodeURIComponent(srcTaskId)}/events`, 'POST', { payload: '外部补充信息' });
      assert.equal(evOnDone.status, 409, '对非挂起任务投递 signalTask 应返回 409 而不是假成功');

      const harv = await req('/skills/rsi/harvest-failed', 'POST', { taskIds: [srcTaskId] });
      assert.equal(harv.status, 200, `harvest 接口失败：${harv.text}`);
      assert.equal(typeof harv.body.combinedSource, 'string');
      assert.ok(String(harv.body.combinedSource).includes('scriptedClient'), 'harvest 骨架应包含可直接改写的 scriptedClient 调用代码');

      // 4) 关闭反向 MCP 桥后，监听器被摘掉而宿主 server 依然存活，/mcp 回落给普通路由（404）
      const revOff = await req('/mcp/reverse', 'POST', { enabled: false });
      assert.equal(revOff.status, 200);
      assert.equal(revOff.body.enabled, false);
      assert.equal((await req('/healthz')).status, 200);
      assert.equal((await req('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404, '关闭反向桥后 /mcp 不应再被 MCP 监听器截获');

      // 清理正向 MCP server
      assert.equal((await req(`/mcp/servers/${encodeURIComponent(srv.id)}`, 'DELETE')).status, 200);
    } finally {
      if (child) {
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* */ } resolve(); }, 5_000);
          child!.once('exit', () => { clearTimeout(t); resolve(); });
        });
        child = null;
      }
    }
  }, );

  console.log(`\nAgentia 四批拓展专项测试全部通过（${passed} 组）。`);
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
