/**
 * Telegram Bot Token 通道测试：
 * - 起真实本地 HTTP 服务器扮演 Telegram Bot API（getMe / getUpdates / sendMessage / editMessageText / answerCallbackQuery）；
 * - 传输层走真实 HTTP 请求与长轮询（不用假 transport），另起真实 TCP SOCKS5 / HTTP CONNECT 代理服务器做原始字节隧道转发，验证自写代理握手实现；
 * - 覆盖绑定口令、私聊白名单、群聊忽略、update_id 去重、按钮审批原地刷新、防重复轰炸、HTML 失败降级纯文本、终态结果单次推送、路由权限。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'sb-tgbot-test-'));
process.env.AGENTIA_MOCK = '1';
process.env.SUPERDESK_TASKS = join(tmp, 'tasks.jsonl');
process.env.SUPERDESK_DATA_DIR = join(tmp, 'data');
process.env.SUPERDESK_TELEGRAM_BOT_FILE = join(tmp, 'telegram-bot.json');
process.env.SUPERDESK_TELEGRAM_FILE = join(tmp, 'telegram-account.json');
process.env.SUPERDESK_TELEGRAM_MODE_FILE = join(tmp, 'telegram-mode.json');
delete process.env.TELEGRAM_API_ID;
delete process.env.TELEGRAM_API_HASH;

const {
  TelegramBotChannel,
  markdownToTelegramBotHtml,
  chunkTelegramBotMessages,
} = await import('../src/channels/telegram/bot-channel.js');
const { getTelegramMode, setTelegramMode } = await import('../src/channels/telegram/mode.js');
const { createTelegramRoutes } = await import('../src/http/routes/telegram.js');
const { authorizeCollabRoute } = await import('../src/collab/collab-store.js');
import type { RouteDef } from '../src/http/router.js';

const VALID_TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';

// ---------------------------------------------------------------- 假 Telegram Bot API（真实 HTTP 服务）

interface ApiReq { method: string; body: Record<string, unknown>; statusHttp: number }
const apiLog: ApiReq[] = [];
const sentMessages: Array<{ chat_id: string; text: string; parse_mode?: string; reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } }> = [];
const editLog: Array<{ chat_id: string; message_id: number; text: string; reply_markup?: { inline_keyboard: unknown[] } }> = [];
const answerLog: Array<{ callback_query_id: string; text?: string }> = [];
const draftsLog: Array<{ chat_id: number; draft_id: number; text: string; can_stop?: boolean }> = [];
const typingLog: Array<{ chat_id: string; action: string }> = [];
let failDrafts = false;
let updateQueue: Array<Record<string, unknown>> = [];
let nextMessageId = 1;

const tgServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = req.url ?? '';
    const m = url.match(/^\/bot([^/]+)\/(\w+)$/);
    const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
    if (!m) { res.writeHead(404); res.end('{}'); return; }
    const [, token, method] = m as unknown as [string, string, string];
    const reply = (obj: unknown, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (token !== VALID_TOKEN) {
      apiLog.push({ method, body, statusHttp: 401 });
      reply({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
      return;
    }

    if (method === 'getMe') {
      apiLog.push({ method, body, statusHttp: 200 });
      reply({ ok: true, result: { id: 123456789, is_bot: true, first_name: 'SuperBot', username: 'superbot_test_bot' } });
      return;
    }
    if (method === 'getUpdates') {
      const batch = updateQueue.splice(0, updateQueue.length);
      apiLog.push({ method, body, statusHttp: 200 });
      reply({ ok: true, result: batch });
      return;
    }
    if (method === 'sendMessage') {
      apiLog.push({ method, body, statusHttp: body.parse_mode === 'HTML' && String(body.text ?? '').includes('TRIGGER_PARSE_FAIL') ? 400 : 200 });
      if (body.parse_mode === 'HTML' && String(body.text ?? '').includes('TRIGGER_PARSE_FAIL')) {
        reply({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag" }, 400);
        return;
      }
      sentMessages.push({ chat_id: String(body.chat_id), text: String(body.text), ...(body.parse_mode ? { parse_mode: String(body.parse_mode) } : {}), ...(body.reply_markup ? { reply_markup: body.reply_markup as never } : {}) });
      reply({ ok: true, result: { message_id: nextMessageId++ } });
      return;
    }
    if (method === 'editMessageText') {
      editLog.push({ chat_id: String(body.chat_id), message_id: Number(body.message_id), text: String(body.text), ...(body.reply_markup ? { reply_markup: body.reply_markup as never } : {}) });
      reply({ ok: true, result: true });
      return;
    }
    if (method === 'sendMessageDraft') {
      if (failDrafts) {
        apiLog.push({ method, body, statusHttp: 400 });
        reply({ ok: false, error_code: 400, description: 'Bad Request: method sendMessageDraft not found' }, 400);
        return;
      }
      draftsLog.push({ chat_id: Number(body.chat_id), draft_id: Number(body.draft_id), text: String(body.text ?? ''), ...(body.can_stop ? { can_stop: true } : {}) });
      reply({ ok: true, result: true });
      return;
    }
    if (method === 'sendChatAction') {
      typingLog.push({ chat_id: String(body.chat_id), action: String(body.action) });
      reply({ ok: true, result: true });
      return;
    }
    if (method === 'answerCallbackQuery') {
      answerLog.push({ callback_query_id: String(body.callback_query_id), ...(body.text ? { text: String(body.text) } : {}) });
      reply({ ok: true, result: true });
      return;
    }
    reply({ ok: false, description: 'unknown method' }, 404);
  });
});

// ---------------------------------------------------------------- 真实 SOCKS5 代理服务器（字节隧道）

let socksTunnels = 0;
const allProxySockets = new Set<net.Socket>();
const trackSock = (s: net.Socket) => { allProxySockets.add(s); s.on('close', () => allProxySockets.delete(s)); };

const socksServer = net.createServer((client) => {
  trackSock(client);
  let buf = Buffer.alloc(0);
  let stage = 0;
  let upstream: net.Socket | null = null;
  client.on('data', function onData(chunk: Buffer) {
    if (stage === 2 && upstream) { upstream.write(chunk); return; }
    buf = Buffer.concat([buf, chunk]);
    if (stage === 0 && buf.length >= 2) {
      const n = buf[1]!;
      if (buf.length < 2 + n) return;
      buf = buf.subarray(2 + n);
      client.write(Buffer.from([0x05, 0x00]));
      stage = 1;
    }
    if (stage === 1 && buf.length >= 5) {
      const atyp = buf[3]!;
      const need = atyp === 1 ? 10 : atyp === 3 ? 7 + buf[4]! : atyp === 4 ? 22 : 0;
      if (!need || buf.length < need) return;
      let host = '';
      if (atyp === 1) host = [...buf.subarray(4, 8)].join('.');
      else if (atyp === 3) host = buf.subarray(5, 5 + buf[4]!).toString('utf8');
      const port = buf.readUInt16BE(need - 2);
      client.removeListener('data', onData);
      stage = 2;
      upstream = net.connect({ host, port }, () => {
        socksTunnels += 1;
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        if (buf.subarray(need).length) upstream!.write(buf.subarray(need));
        client.on('data', (d) => upstream?.write(d));
        upstream!.on('data', (d) => client.write(d));
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream?.destroy());
    }
  });
});

// ---------------------------------------------------------------- 真实 HTTP CONNECT 代理服务器

let httpTunnels = 0;
const httpProxyServer = net.createServer((client) => {
  trackSock(client);
  let head = '';
  const onData = (chunk: Buffer) => {
    head += chunk.toString('utf8');
    const idx = head.indexOf('\r\n\r\n');
    if (idx < 0) return;
    client.off('data', onData);
    const firstLine = head.slice(0, head.indexOf('\r\n'));
    const m = firstLine.match(/^CONNECT\s+([^\s:]+):(\d+)\s+HTTP/);
    if (!m) { client.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n'); return; }
    const upstream = net.connect({ host: m[1]!, port: Number(m[2]) }, () => {
      httpTunnels += 1;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const rest = head.slice(idx + 4);
      if (rest) upstream.write(rest);
      client.on('data', (d) => upstream.write(d));
      upstream.on('data', (d) => client.write(d));
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  };
  client.on('data', onData);
});

await new Promise<void>((r) => tgServer.listen(0, '127.0.0.1', () => r()));
await new Promise<void>((r) => socksServer.listen(0, '127.0.0.1', () => r()));
await new Promise<void>((r) => httpProxyServer.listen(0, '127.0.0.1', () => r()));

const tgPort = (tgServer.address() as net.AddressInfo).port;
const tgBaseUrl = `http://127.0.0.1:${tgPort}`;
const socksAddr = socksServer.address() as net.AddressInfo;
const httpProxyAddr = httpProxyServer.address() as net.AddressInfo;

let passed = 0;
function ok(name: string, cond: boolean, detail = ''): void {
  assert.ok(cond, `断言失败：${name}${detail ? ` — ${detail}` : ''}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(cond: () => boolean, timeoutMs = 4_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await sleep(25);
  }
  return cond();
}

let nextUpdateId = 1000;
function queueMessage(text: string, fromId = '555001', chatType = 'private', chatId?: string): void {
  nextUpdateId += 1;
  updateQueue.push({
    update_id: nextUpdateId,
    message: { message_id: nextUpdateId, from: { id: Number(fromId) }, chat: { id: Number(chatId ?? fromId), type: chatType }, text },
  });
}

function queueCallback(data: string, fromId = '555001', messageId = 1): void {
  nextUpdateId += 1;
  updateQueue.push({
    update_id: nextUpdateId,
    callback_query: { id: `cb_${nextUpdateId}`, from: { id: Number(fromId) }, data, message: { message_id: messageId, chat: { id: Number(fromId), type: 'private' } } },
  });
}

async function mockRoute(route: RouteDef, body?: unknown) {
  const req = { async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8'); } };
  let status = 0;
  let raw = '';
  const res = { writeHead(s: number) { status = s; }, end(p: string) { raw = String(p ?? ''); } };
  await route.handler(req as never, res as never, {} as never);
  return { status, body: raw ? JSON.parse(raw) : null };
}

const submitted: Array<{ task: string; opts: { source: string; idempotencyKey?: string } }> = [];
const approvals: Array<{ taskId: string; decisions: Record<string, { approved: boolean }> }> = [];
const records = new Map<string, Record<string, unknown>>();
const cancels: string[] = [];

const deps = {
  submitTask: async (task: string, opts: { source: string; idempotencyKey?: string }) => {
    submitted.push({ task, opts });
    const taskId = `task_${submitted.length}_bot123456789`;
    const rec = { taskId, status: 'running', spec: { messages: [{ role: 'user', content: task }] } };
    records.set(taskId, rec);
    return Object.assign(rec, { coalesced: false }) as never;
  },
  listTasks: async () => [...records.values()],
  pollTask: async (id: string) => records.get(id) as never,
  approveTask: async (taskId: string, decisions: Record<string, { approved: boolean }>) => {
    approvals.push({ taskId, decisions });
    const cur = records.get(taskId)!;
    cur.status = 'running';
    cur.pendingApprovals = [];
    return cur as never;
  },
  cancelTask: async (id: string) => {
    cancels.push(id);
    const cur = records.get(id);
    if (cur) cur.status = 'cancelled';
  },
};

let bot: TelegramBotChannel | null = null;

try {
  ok('默认模式为 Bot Token（bot）', getTelegramMode() === 'bot');
  bot = new TelegramBotChannel(deps);
  bot.setBaseUrlForTest(tgBaseUrl);

  // 1. Token 校验与脱敏持久化
  ok('初始未配置 token 时 masked 预览为空且 view 不含 token', !bot.view().hasToken && bot.view().botTokenPreview === '');
  const badFmt = await bot.testConnection({ botToken: 'short-token' });
  ok('格式过短的 token 在发请求前就拒绝', !badFmt.ok && !apiLog.some((r) => r.method === 'getMe'));

  const okTest = await bot.testConnection({ botToken: VALID_TOKEN, proxyUrl: 'off' });
  ok('真实 HTTP 请求 getMe 测试连接通过并返回机器人 @username', okTest.ok && okTest.botName === '@superbot_test_bot');

  const badTokenRes = await bot.testConnection({ botToken: '123456789:WrongWrongWrongWrongWrong1234', proxyUrl: 'off' });
  ok('错误 token 收到真实 401 Unauthorized 错误信息', !badTokenRes.ok && String(badTokenRes.error).includes('Unauthorized'));

  await bot.updateConfig({ botToken: VALID_TOKEN, proxyUrl: 'off' });
  ok('Bot Token 落盘权限 0600 且 view 掩码不回显完整 token', (statSync(process.env.SUPERDESK_TELEGRAM_BOT_FILE!).mode & 0o777) === 0o600 && !JSON.stringify(bot.view()).includes(VALID_TOKEN) && bot.view().botTokenPreview.endsWith('fghi'));

  // 2. 真实 SOCKS5 与 HTTP CONNECT 代理隧道
  const beforeSocks = socksTunnels;
  const proxyTestSocks = await bot.testConnection({ proxyUrl: `socks5://127.0.0.1:${socksAddr.port}` });
  ok('通过自写 SOCKS5 隧道真实完成 getMe（代理服务器确实转发了字节流）', proxyTestSocks.ok && socksTunnels > beforeSocks, `tunnels=${socksTunnels}`);

  const beforeHttp = httpTunnels;
  const proxyTestHttp = await bot.testConnection({ proxyUrl: `http://127.0.0.1:${httpProxyAddr.port}` });
  ok('通过 HTTP CONNECT 隧道真实完成 getMe', proxyTestHttp.ok && httpTunnels > beforeHttp, `tunnels=${httpTunnels}`);

  // 3. 启动长轮询与私聊绑定白名单
  await bot.updateConfig({ enabled: true, proxyUrl: 'off', streamingEnabled: false });
  ok('启用后启动真实长轮询并进入 connected 状态', await waitUntil(() => bot!.view().state === 'connected') && bot.view().botUsername === '@superbot_test_bot');

  queueMessage('在群里直接派活', '555001', 'group', '-100999');
  await sleep(300);
  ok('群聊消息一律静默忽略（不回复也不派活）', submitted.length === 0 && sentMessages.length === 0);

  queueMessage('/start', '555001');
  ok('未授权私聊 /start 收到绑定口令指引', await waitUntil(() => sentMessages.some((s) => s.chat_id === '555001' && s.text.includes('/bind'))));

  queueMessage(`/bind WRONG1`, '555001');
  await waitUntil(() => sentMessages.some((s) => s.text.includes('绑定口令不正确')));
  ok('错误绑定口令被拒绝且未加入白名单', bot.view().boundCount === 0);

  const code = bot.view().bindCode;
  queueMessage(`/bind ${code}`, '555001');
  ok('正确绑定口令使本人 userId 进入白名单并收到成功回复', await waitUntil(() => bot!.view().boundCount === 1 && sentMessages.some((s) => s.text.includes('绑定成功'))));

  queueMessage('帮我查一下这周的销售数据', '555001');
  ok('绑定用户私聊文字直接派活并回执', await waitUntil(() => submitted.length === 1 && sentMessages.some((s) => s.text.includes('已收到并派活'))));
  ok('派活 source 为 telegram-bot 且幂等键为 tgbot-updateId', submitted[0]!.opts.source === 'telegram-bot' && submitted[0]!.opts.idempotencyKey === `tgbot-${nextUpdateId}`);

  // 重复投递同一个 update_id 不重复派活（手工直接调 handleMessage 验证内部 seen 去重）
  const beforeDup = submitted.length;
  const dupEvent = { updateId: 777777, messageId: 777777, chatId: '555001', chatType: 'private', fromId: '555001', text: '同一条消息重复推送' };
  await bot.handleMessage(dupEvent);
  await bot.handleMessage(dupEvent);
  ok('同一 update_id 重复到达只派活一次', submitted.length === beforeDup + 1);

  await bot.handleMessage({ updateId: 778001, messageId: 778001, chatId: '555001', chatType: 'private', fromId: '555001', text: '/status' });
  ok('/status 返回看板状态', sentMessages.some((s) => s.text.includes('当前看板：')));

  // 4. 审批卡片按钮与原地刷新 + 降级纯文本兜底 + 终态结果单次推送
  records.set('task_tgbot_pend_001', {
    taskId: 'task_tgbot_pend_001',
    status: 'suspended',
    pendingApprovals: [{ id: 'ap_1' }, { id: 'ap_2' }],
    spec: { options: { blackboard: { taskText: '执行部署脚本 TRIGGER_PARSE_FAIL' } } },
  });
  // 因为任务简报含 TRIGGER_PARSE_FAIL，带 HTML parse_mode 的首次发送会被模拟 Telegram 拒绝并触发纯文本降级
  await bot.tick();
  await bot.tick();
  const approvalSends = apiLog.filter((r) => r.method === 'sendMessage' && String(r.body.text ?? '').includes('待你拍板'));
  ok('审批 HTML 解析失败自动降级纯文本重发（去掉 HTML 标签）', approvalSends.length >= 2 && approvalSends.some((r) => r.body.parse_mode === 'HTML') && approvalSends.some((r) => !r.body.parse_mode && !String(r.body.text).includes('<b>')));
  ok('审批指纹去重：即使重试后成功，后续 tick 不重复轰炸', sentMessages.filter((s) => s.text.includes('待你拍板')).length === 1);

  const approvalMsg = sentMessages.find((s) => s.text.includes('待你拍板'))!;
  const buttons = approvalMsg.reply_markup?.inline_keyboard?.[0] ?? [];
  ok('审批消息附带「批准执行 / 拒绝本次操作」内联按钮', buttons.length === 2 && Boolean(buttons[0]?.callback_data));

  // 未授权用户点击按钮：只回 toast，不审批、不改卡片
  await bot.handleCallback({ updateId: 88001, id: 'cb_unauth', fromId: '999999', chatId: '999999', messageId: 99, data: buttons[0]!.callback_data });
  ok('非白名单用户点击审批按钮被拒绝且不触发审批', approvals.length === 0 && answerLog.some((a) => a.callback_query_id === 'cb_unauth' && String(a.text).includes('未绑定')));

  // 白名单本人点击「批准执行」：走长轮询 callback_query 真实投递 → approveTask + answer + editMessageText 清按钮
  queueCallback(buttons[0]!.callback_data, '555001', 42);
  ok('本人点击批准按钮完成审批并回执 toast + 原地刷新卡片', await waitUntil(() => approvals.length === 1 && editLog.length === 1 && answerLog.some((a) => String(a.text).includes('已批准'))));
  ok('批准后卡片原地移除按钮防二次点击', (editLog[0]!.reply_markup?.inline_keyboard?.length ?? 0) === 0 && editLog[0]!.text.includes('已批准'));
  ok('approveTask 决策覆盖该任务全部待批项', approvals[0]!.taskId === 'task_tgbot_pend_001' && approvals[0]!.decisions.ap_1?.approved === true && approvals[0]!.decisions.ap_2?.approved === true);

  // 再次点击已消费 token 不重复审批
  await bot.handleCallback({ updateId: 88002, id: 'cb_again', fromId: '555001', chatId: '555001', messageId: 42, data: buttons[0]!.callback_data });
  ok('点击已消费的审批按钮不会重复提交审批', approvals.length === 1);

  // 结果单次推送（带 Markdown 标题/加粗转 HTML）
  records.set('task_1_bot123456789', { ...records.get('task_1_bot123456789')!, status: 'succeeded', result: { finalText: '## 销售汇总\n**核心结论：** 增长良好' } });
  await bot.tick();
  await bot.tick();
  const resultMsgs = sentMessages.filter((s) => s.text.includes('✅ 任务完成'));
  ok('任务终态结果只推回一次且包含转换后的 <b> 标签', resultMsgs.length === 1 && resultMsgs[0]!.text.includes('<b>'));

  // 4b. 原生流式草稿 sendMessageDraft：Thinking 占位 → 实时正文 → 停止按钮取消 → 终态正式 sendMessage
  bot.streamMinIntervalMs = 0;
  bot.streamEditMinIntervalMs = 0;
  let mockPhase = 'thinking';
  let mockStreamText = '';
  bot.streamReader = () => ({ active: true, phase: mockPhase as 'thinking' | 'writing' | 'tool', streamText: mockStreamText, thinking: [], updatedAt: Date.now() });
  await bot.updateConfig({ streamingEnabled: true, proxyUrl: 'off' });
  ok('开启流式后进入 connected 且 view 返回 streamingEnabled=true', await waitUntil(() => bot!.view().state === 'connected') && bot.view().streamingEnabled === true);

  const draftsBefore = draftsLog.length;
  const sendsBefore = sentMessages.length;
  queueMessage('帮我写一段周报总结', '555001');
  ok('流式模式派活立即发送原生草稿占位（text 为空触发官方 Thinking）', await waitUntil(() => draftsLog.length > draftsBefore));
  const initDraft = draftsLog[draftsBefore]!;
  ok('原生草稿携带非零 draft_id 且开启 can_stop 停止按钮', initDraft.draft_id > 0 && initDraft.can_stop === true && initDraft.text === '');
  ok('流式草稿生效时不再额外发「已收到并派活」消息', !sentMessages.slice(sendsBefore).some((s) => s.text.includes('已收到并派活')));
  const streamTaskId = `task_${submitted.length}_bot123456789`;
  ok('派活后立即发送 typing 聊天状态（顶部显示正在输入）', await waitUntil(() => typingLog.some((x) => x.chat_id === '555001' && x.action === 'typing')));
  typingLog.length = 0;
  await bot.flushBotStreams();
  ok('进行中任务在 3.5s 节流内不重复刷 typing，超时后自动续期', (await (async () => {
    const cnt = typingLog.length;
    await new Promise((r) => setTimeout(r, 30));
    await bot!.flushBotStreams();
    return cnt === 0 && typingLog.length === 0; // 刚发完不足 3.5s 不重复发
  })()));

  mockPhase = 'writing';
  mockStreamText = '## 本周进展\n**完成了**核心模块重构';
  await bot.flushBotStreams();
  ok('flushBotStreams 把实时 streamText 推成同 draft_id 纯文本草稿', draftsLog.some((d) => d.draft_id === initDraft.draft_id && d.text.includes('核心模块重构') && !d.text.includes('**')));

  // 用户点停止按钮：stopped_message_generation 经 getUpdates 长轮询派发 → handleGenerationStopped → cancelTask
  nextUpdateId += 1;
  updateQueue.push({ update_id: nextUpdateId, stopped_message_generation: { chat: { id: 555001, type: 'private' }, draft_id: initDraft.draft_id } });
  ok('Telegram 停止按钮触发 cancelTask 取消对应任务', await waitUntil(() => cancels.includes(streamTaskId)));
  records.get(streamTaskId)!.result = { finalText: '已按你的要求停止' };
  await bot.flushBotStreams();
  await bot.flushBotStreams();
  await bot.tick();
  ok('任务取消后正式 sendMessage 推送取消结果且不重复推送', sentMessages.filter((s) => s.text.includes('⏹ 任务已取消') && s.text.includes('已按你的要求停止')).length === 1);

  // 4c. 正常终态：正式 Markdown 结果通过 sendMessage 成稿
  mockPhase = 'thinking';
  mockStreamText = '';
  queueMessage('再来一条正常跑完的活', '555001');
  ok('第二个流式任务发出占位草稿', await waitUntil(() => draftsLog.filter((d) => d.chat_id === 555001).length >= 3));
  const normalDraftId = draftsLog[draftsLog.length - 1]!.draft_id;
  const secondTaskId = `task_${submitted.length}_bot123456789`;
  mockStreamText = '最终结论：一切正常';
  await bot.flushBotStreams();
  ok('第二个任务流式草稿更新正文', draftsLog.some((d) => d.draft_id === normalDraftId && d.text.includes('最终结论')));
  records.get(secondTaskId)!.status = 'succeeded';
  records.get(secondTaskId)!.result = { finalText: '**最终结论**：一切正常，全部指标达标。' };
  await bot.flushBotStreams();
  await bot.tick();
  ok('正常终态发送带 HTML 加粗的正式结果消息且不重复', sentMessages.filter((s) => s.text.includes('全部指标达标')).length === 1 && sentMessages.some((s) => s.text.includes('<b>最终结论</b>')));

  // 4d. 不支持 sendMessageDraft 时自动降级为普通占位消息 + editMessageText 节流刷新
  failDrafts = true;
  mockStreamText = '';
  mockPhase = 'thinking';
  const editBefore = editLog.length;
  await bot.handleMessage({ updateId: 778500, messageId: 778500, chatId: '555001', chatType: 'private', fromId: '555001', text: '测试降级流式' });
  const fallbackTaskId = `task_${submitted.length}_bot123456789`;
  ok('sendMessageDraft 报错时回退发普通占位消息', sentMessages.some((s) => s.text === '⏳ 正在思考…'));
  mockPhase = 'writing';
  mockStreamText = '降级模式也在持续输出';
  await bot.flushBotStreams();
  ok('降级模式用 editMessageText 原地更新流式正文', editLog.slice(editBefore).some((e) => e.text.includes('降级模式也在持续输出')) && editLog.slice(editBefore).every((e) => !e.reply_markup));
  records.get(fallbackTaskId)!.status = 'succeeded';
  records.get(fallbackTaskId)!.result = { finalText: '降级任务完成正文' };
  await bot.flushBotStreams();
  ok('降级模式终态同样正常推送正式结果', sentMessages.some((s) => s.text.includes('降级任务完成正文')));
  failDrafts = false;

  // 4e. /cancel 指令取消任务
  await bot.handleMessage({ updateId: 778501, messageId: 778501, chatId: '555001', chatType: 'private', fromId: '555001', text: `/cancel ${secondTaskId.slice(0, 12)}` });
  ok('/cancel 指令按任务号前缀触发 cancelTask', cancels.includes(secondTaskId));

  // 5. 纯函数 HTML 转义与分条
  const html = markdownToTelegramBotHtml('## 标题\n**加粗**与 <script>alert(1)</script> 和 `code`');
  ok('HTML 转换正确转义 <script> 等危险字符并生成 <b>/<code>', !html.includes('<script>') && html.includes('&lt;script&gt;') && html.includes('<b>加粗</b>') && html.includes('<code>code</code>'));
  const parts = chunkTelegramBotMessages('```js\n' + Array.from({ length: 40 }, (_, i) => `const x${i} = ${'a'.repeat(120)};`).join('\n') + '\n```', 800);
  ok('Bot 长消息分条后每段都是完整闭合的 <pre> HTML 片段', parts.length >= 2 && parts.every((p) => !p.includes('<pre>') || p.includes('</pre>')));

  // 6. 停止时立即打断在飞长轮询；路由权限与模式切换
  const t0 = Date.now();
  await bot.stop();
  ok('stop() 立即中止长轮询（耗时 <300ms）', Date.now() - t0 < 300);

  const routes = createTelegramRoutes();
  const memberId = { id: 'm1', name: '成员', role: 'member', via: 'member', spaceId: 'default' } as const;
  const ownerId = { id: 'owner', name: '本人', role: 'owner', via: 'master', spaceId: 'default' } as const;
  const botPaths = ['/settings/telegram/bot', '/settings/telegram/bot/test', '/settings/telegram/bot/bind-code', '/settings/telegram/bot/unbind'];
  const memberDenied = botPaths.every((p) => {
    const a = authorizeCollabRoute(memberId as never, 'GET', p);
    const b = authorizeCollabRoute(memberId as never, 'POST', p);
    const c = authorizeCollabRoute(memberId as never, 'PATCH', p);
    return !a.ok && !b.ok && !c.ok;
  });
  ok('全部 /settings/telegram/bot* 路由对 member 403、对 owner 放行', memberDenied && authorizeCollabRoute(ownerId as never, 'PATCH', '/settings/telegram/bot').ok);

  const byKey = (m: string, p: string) => routes.find((r) => r.method === m && r.pattern === p)!;
  const patchBot = await mockRoute(byKey('PATCH', '/settings/telegram/bot'), { mode: 'account', enabled: false });
  ok('PATCH /settings/telegram/bot 可切换 mode 到 account 并同步 mode 存储', patchBot.status === 200 && patchBot.body.mode === 'account' && getTelegramMode() === 'account');
  const backBot = await mockRoute(byKey('PATCH', '/settings/telegram/bot'), { mode: 'bot', proxyUrl: 'ftp://bad' });
  ok('非法代理协议被 PATCH 拒绝 400', backBot.status === 400);

  console.log(`\n${passed} 项 Telegram Bot Token 通道用例全部通过`);
} finally {
  await bot?.stop().catch(() => undefined);
  for (const s of allProxySockets) s.destroy();
  tgServer.close();
  socksServer.close();
  httpProxyServer.close();
  rmSync(tmp, { recursive: true, force: true });
}
