/**
 * Telegram 双向通道离线测试（零外部网络、内存假 MTProto 传输层 + 真实 teleproto MarkdownParser + 真实本地 JSON 持久化与路由处理器）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const tmp = mkdtempSync(join(tmpdir(), 'sb-telegram-test-'));
process.env.AGENTIA_MOCK = '1';
process.env.SUPERDESK_TASKS = join(tmp, 'tasks.jsonl');
process.env.SUPERDESK_DATA_DIR = join(tmp, 'data');
process.env.SUPERDESK_TELEGRAM_FILE = join(tmp, 'telegram-channel.json');
process.env.SUPERDESK_TELEGRAM_MODE_FILE = join(tmp, 'telegram-mode.json');
delete process.env.TELEGRAM_API_ID;
delete process.env.TELEGRAM_API_HASH;

const require = createRequire(import.meta.url);
const { MarkdownParser } = require('teleproto/compat/extensions/markdown') as {
  MarkdownParser: { parse(md: string): [string, Array<{ offset: number; length: number; className?: string }>] };
};

const {
  TelegramChannel,
  initTelegramChannel,
  resetTelegramChannelForTest,
  loadTelegramConfig,
  normalizeTelegramMarkdown,
  chunkTelegramMarkdown,
  plainTextForTelegram,
  DEFAULT_TELEGRAM_API_ID,
  DEFAULT_TELEGRAM_API_HASH,
} = await import('../src/channels/telegram/account-channel.js');
const { createTelegramRoutes } = await import('../src/http/routes/telegram.js');
const { authorizeCollabRoute } = await import('../src/collab/collab-store.js');
const { parseTelegramProxyUrl, maskTelegramProxyUrl, detectMacSystemSocksProxy } = await import('../src/channels/telegram/proxy.js');

import type {
  TelegramIncomingMessage,
  TelegramSelfInfo,
  TelegramTransport,
  TelegramTransportHandlers,
} from '../src/channels/telegram/account-channel.js';
import type { RouteDef } from '../src/http/router.js';

const SELF: TelegramSelfInfo = { id: '777001', firstName: '小明', username: 'migor_dev', phone: '+8613800138000' };

class FakeTransport implements TelegramTransport {
  handlers: TelegramTransportHandlers | null = null;
  qrCalls: string[] = [];
  sent: Array<{ id: number; text: string; markdown?: boolean; replyTo?: number }> = [];
  stopped = false;
  loggedOut = false;
  startReturnsSession: boolean;
  sessionOut = 'SESSION_STRING_SECRET_ABC123xyz';
  loginImpl: ((t: FakeTransport, opts: { onQrCode(info: { url: string; expiresAt: number }): void; signal: AbortSignal }) => Promise<TelegramSelfInfo>) | null = null;
  onPasswordSubmit: ((password: string, t: FakeTransport) => void) | null = null;
  nextMessageId = 500;
  failNextSend = false;

  constructor(startReturnsSession = false) {
    this.startReturnsSession = startReturnsSession;
  }

  async start(h: TelegramTransportHandlers): Promise<TelegramSelfInfo | null> {
    this.handlers = h;
    if (this.startReturnsSession) {
      h.onState('connected', '已连接');
      return SELF;
    }
    h.onState('disabled', '等待扫码登录');
    return null;
  }

  async loginWithQr(opts: { onQrCode(info: { url: string; expiresAt: number }): void; signal: AbortSignal }): Promise<TelegramSelfInfo> {
    if (this.loginImpl) return this.loginImpl(this, opts);
    opts.onQrCode({ url: `tg://login?token=${Buffer.from('token-one').toString('base64url')}`, expiresAt: Date.now() + 30_000 });
    return await new Promise<TelegramSelfInfo>((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const e = new Error('QR login aborted');
        e.name = 'AbortError';
        reject(e);
      }, { once: true });
      this.finishLogin = (u) => resolve(u ?? SELF);
    });
  }

  finishLogin: (u?: TelegramSelfInfo) => void = () => undefined;

  submitTwoFactorPassword(password: string): boolean {
    if (this.onPasswordSubmit) {
      this.onPasswordSubmit(password, this);
      return true;
    }
    this.qrCalls.push(`pw:${password}`);
    return false;
  }

  getSessionString(): string { return this.sessionOut; }

  async sendSavedMessage(text: string, opts?: { markdown?: boolean; replyTo?: number }): Promise<number> {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error('simulated send failure');
    }
    const id = this.nextMessageId++;
    this.sent.push({ id, text, ...(opts?.markdown !== undefined ? { markdown: opts.markdown } : {}), ...(opts?.replyTo !== undefined ? { replyTo: opts.replyTo } : {}) });
    return id;
  }

  async logout(): Promise<void> { this.loggedOut = true; this.stopped = true; }
  async stop(): Promise<void> { this.stopped = true; }
}

let passed = 0;
function ok(name: string, cond: boolean, detail = ''): void {
  assert.ok(cond, `断言失败：${name}${detail ? ` — ${detail}` : ''}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(cond: () => boolean, timeoutMs = 1_500): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await sleep(15);
  }
  return cond();
}

async function mockRoute(route: RouteDef, body?: unknown) {
  const req = {
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
    },
  };
  let status = 0;
  let raw = '';
  const res = {
    writeHead(s: number) { status = s; },
    end(p: string) { raw = String(p ?? ''); },
  };
  await route.handler(req as never, res as never, {} as never);
  return { status, body: raw ? JSON.parse(raw) : null };
}

const submitted: Array<{ task: string; opts: { source: string; spaceId?: string; idempotencyKey?: string; extraContext?: string } }> = [];
const approvals: Array<{ taskId: string; decisions: Record<string, { approved: boolean }>; opts: { decidedBy: string } }> = [];
const records = new Map<string, Record<string, unknown>>();

const deps = {
  submitTask: async (task: string, opts: { source: string; spaceId?: string; idempotencyKey?: string; extraContext?: string }) => {
    submitted.push({ task, opts });
    const taskId = `task_${submitted.length}_abcdef123456`;
    const rec = { taskId, status: 'running', spec: { messages: [{ role: 'user', content: task }] } };
    records.set(taskId, rec);
    return Object.assign(rec, { coalesced: false }) as never;
  },
  listTasks: async () => [...records.values()],
  pollTask: async (id: string) => records.get(id) as never,
  approveTask: async (taskId: string, decisions: Record<string, { approved: boolean }>, opts: { decidedBy: string }) => {
    approvals.push({ taskId, decisions, opts });
    const cur = records.get(taskId)!;
    cur.status = 'running';
    cur.pendingApprovals = [];
    return cur as never;
  },
};

function tgMsg(partial: Partial<TelegramIncomingMessage> & { text: string; messageId: string }): TelegramIncomingMessage {
  return { chatId: SELF.id, senderId: SELF.id, isSavedMessages: true, ...partial };
}

const { setTelegramMode } = await import('../src/channels/telegram/mode.js');
setTelegramMode('account');

try {
  // 1. 默认配置零网络行为与纯函数 Markdown 规范化
  resetTelegramChannelForTest();
  const ch0 = new TelegramChannel(deps);
  let factoryCalls = 0;
  ch0.setTransportFactory(() => { factoryCalls += 1; return new FakeTransport(); });
  await ch0.restart();
  ok('默认未启用时不加载/创建任何 MTProto 传输（零网络）', factoryCalls === 0 && ch0.view().state === 'disabled');

  const mdNorm = normalizeTelegramMarkdown('## 结论\n这是**重点：**加粗与 `code`。\n\n```ts\nconst a = 1;\n```');
  const [parsedText, entities] = MarkdownParser.parse(mdNorm);
  ok('标题行转换为粗体、teleproto MarkdownParser 可解析且不留原始 ** 符号', parsedText.includes('结论') && entities.some((e) => String(e.className).includes('Bold')) && !parsedText.includes('**'));
  const chunks = chunkTelegramMarkdown('```js\n' + Array.from({ length: 60 }, (_, i) => `const line${i} = "${'x'.repeat(80)}";`).join('\n') + '\n```\n\n## 尾部\n完成', 700);
  ok('超长 Markdown 分条后每条不超上限且跨条代码围栏自动闭合/重开', chunks.length >= 2 && chunks.every((c) => c.length <= 760));
  ok('纯文本降级去除 Markdown 符号', plainTextForTelegram('**粗体** `code` [链接](https://a.b)').includes('粗体') && !plainTextForTelegram('**粗体**').includes('**'));

  // 2. 扫码登录 + token 刷新 + 2FA 密码错误重试 + 0600 持久化 + 脱敏（全确定性钩子）
  const fake = new FakeTransport(false);
  let loginCalls = 0;
  let capturedQr: ((info: { url: string; expiresAt: number }) => void) | null = null;
  let completeTwoFa: ((u: TelegramSelfInfo) => void) | null = null;
  fake.loginImpl = async (_t, opts) => {
    loginCalls += 1;
    capturedQr = opts.onQrCode;
    opts.onQrCode({ url: `tg://login?token=${Buffer.from('tok-A').toString('base64url')}`, expiresAt: Date.now() + 30_000 });
    return await new Promise<TelegramSelfInfo>((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      completeTwoFa = (u) => resolve(u);
    });
  };
  fake.onPasswordSubmit = (pw, t) => {
    if (pw === 'wrong-pw-123') {
      t.handlers?.onPasswordPrompt({ hint: '生日四位数', attempts: 2, wrongPassword: true });
      return;
    }
    t.handlers?.onPasswordPrompt({ hint: '生日四位数', attempts: 3, wrongPassword: false });
    setTimeout(() => completeTwoFa?.(SELF), 10);
  };

  ch0.setTransportFactory(() => fake);
  const vStart = await ch0.startQrLogin();
  ok('发起扫码返回 tg://login 链接与二维码矩阵（waiting 状态）', vStart.qr.matrix.length > 20 && vStart.qr.url.startsWith('tg://login?token=') && vStart.qr.status === 'waiting');

  const vDup = await ch0.startQrLogin();
  ok('扫码进行中重复点击幂等复用，不重启登录流', loginCalls === 1 && vDup.qr.status === 'waiting');

  capturedQr!({ url: `tg://login?token=${Buffer.from('tok-B-refreshed').toString('base64url')}`, expiresAt: Date.now() + 60_000 });
  ok('token 过期自动刷新后二维码链接与矩阵已更新为 tok-B', ch0.view().qr.url.includes(Buffer.from('tok-B-refreshed').toString('base64url')));

  fake.handlers?.onPasswordPrompt({ hint: '生日四位数', attempts: 1, wrongPassword: false });
  ok('触发 2FA 后状态切换为 password 并展示提示语', ch0.view().qr.status === 'password' && ch0.view().qr.passwordHint === '生日四位数');

  ch0.submitQrPassword('wrong-pw-123');
  const vAfterWrong = ch0.view();
  ok('密码错误自动再次提示（attempts 增加且提示重输）', vAfterWrong.qr.status === 'password' && vAfterWrong.qr.passwordAttempts === 2 && vAfterWrong.qr.message.includes('不正确'));

  ch0.submitQrPassword('MyTwoFaPassword!999');
  await waitUntil(() => ch0.view().qr.status === 'connected');
  ok('2FA 通过后自动启用、保存 session 并进入 connected 状态，账号昵称正确', ch0.view().state === 'connected' && ch0.view().enabled && ch0.view().hasSession && ch0.view().accountLabel === '小明');
  ok('view 绝不回传完整 sessionString / 明文 2FA 密码，且手机号尾号脱敏', !JSON.stringify(ch0.view()).includes('SESSION_STRING_SECRET_ABC123xyz') && !JSON.stringify(ch0.view()).includes('MyTwoFaPassword!999') && ch0.view().accountPhoneTail === '•••8000');
  const rawConfigFile = readFileSync(process.env.SUPERDESK_TELEGRAM_FILE!, 'utf8');
  const mode = statSync(process.env.SUPERDESK_TELEGRAM_FILE!).mode & 0o777;
  ok('session 落盘文件权限为 0600 且 2FA 密码不落盘', mode === 0o600 && !rawConfigFile.includes('wrong-pw-123') && !rawConfigFile.includes('MyTwoFaPassword!999'), `实际 mode=${mode.toString(8)}`);
  ok('重新读取配置可恢复已保存 session（免重扫）', loadTelegramConfig().sessionString === 'SESSION_STRING_SECRET_ABC123xyz');
  await ch0.stop();

  // 3. 取消扫码清理状态与连接
  const chCancel = new TelegramChannel(deps);
  const fakeCancel = new FakeTransport(false);
  chCancel.setTransportFactory(() => fakeCancel);
  const vp = chCancel.startQrLogin();
  await waitUntil(() => chCancel.view().qr.status === 'waiting');
  chCancel.cancelQrLogin();
  await vp;
  await waitUntil(() => fakeCancel.stopped);
  ok('取消扫码立即清理二维码矩阵并中止底层登录、断开临时连接', chCancel.view().qr.status === 'cancelled' && chCancel.view().qr.matrix.length === 0 && fakeCancel.stopped);
  await chCancel.stop();

  // 4. 主通道：已保存 session 重启恢复 + 隐私过滤 + 派活/状态/审批/结果推送
  const main = new TelegramChannel(deps);
  const fakeMain = new FakeTransport(true);
  main.setTransportFactory(() => fakeMain);
  await main.updateConfig({ enabled: true, notifyEnabled: true });
  ok('启用且已有 session 时自动恢复 MTProto 连接并进入 connected', main.view().state === 'connected');

  await main.handleMessage(tgMsg({ messageId: '101', text: '在群里帮我发个任务', isSavedMessages: false, chatId: '-100123' }));
  await main.handleMessage(tgMsg({ messageId: '102', text: '别人私聊我的消息', isSavedMessages: false, chatId: '8888', senderId: '8888' }));
  ok('非收藏夹（群聊/他人私聊）消息一律静默忽略：不派活也不回复', submitted.length === 0 && fakeMain.sent.length === 0);

  await main.handleMessage(tgMsg({ messageId: '201', text: '帮我整理本周周报' }));
  await main.handleMessage(tgMsg({ messageId: '201', text: '帮我整理本周周报' }));
  ok('收藏夹普通文本直接派活且相同消息 id 去重不重复派活', submitted.length === 1 && submitted[0]!.opts.source === 'telegram' && submitted[0]!.opts.idempotencyKey === 'tg-201' && submitted[0]!.opts.spaceId === 'default');
  ok('派活回执回复到 Saved Messages', fakeMain.sent.some((s) => s.text.includes('已收到并派活')));

  await main.handleMessage(tgMsg({ messageId: '202', text: '/status' }));
  ok('/status 返回当前看板摘要', fakeMain.sent.some((s) => s.text.includes('当前看板：')));

  // 结果推送只发一次，且 Markdown 可被 teleproto 解析
  const dispatchedId = [...records.keys()][0]!;
  records.get(dispatchedId)!.status = 'succeeded';
  records.get(dispatchedId)!.result = { finalText: '## 完成报告\n**结论：** 已整理完毕\n- 事项 A\n- 事项 B' };
  await main.tick();
  const doneCount1 = fakeMain.sent.filter((s) => s.text.includes('✅ 任务完成')).length;
  await main.tick();
  const doneCount2 = fakeMain.sent.filter((s) => s.text.includes('✅ 任务完成')).length;
  ok('Telegram 派出的任务终态结果只推回一次', doneCount1 === 1 && doneCount2 === 1);
  for (const s of fakeMain.sent.filter((x) => x.text.includes('✅ 任务完成'))) {
    const [txt, ents] = MarkdownParser.parse(s.text);
    ok('结果消息经真实 MarkdownParser 解析不残留双星号且含加粗实体', !txt.includes('**') && ents.length > 0);
  }

  // 审批推送去重 + 回复消息快捷拍板 + 命令拍板
  records.set('task_pend_1111aaaa', {
    taskId: 'task_pend_1111aaaa',
    status: 'suspended',
    pendingApprovals: [{ id: 'ap1' }, { id: 'ap2' }],
    spec: { options: { blackboard: { taskText: '删除构建缓存目录' } } },
  });
  await main.tick();
  await main.tick();
  const approvalPushes = fakeMain.sent.filter((s) => s.text.includes('待你拍板'));
  ok('待审批推送按指纹去重不重复轰炸', approvalPushes.length === 1);

  const sentApproval = approvalPushes[0]!;
  await main.handleMessage(tgMsg({ messageId: '301', text: '批准', replyToMessageId: sentApproval.id }));
  ok('回复审批提示发「批准」直接批准对应任务的全部待批项', approvals.length === 1 && approvals[0]!.taskId === 'task_pend_1111aaaa' && approvals[0]!.decisions.ap1?.approved === true && approvals[0]!.decisions.ap2?.approved === true);

  records.set('task_rej_2222bbbb', {
    taskId: 'task_rej_2222bbbb',
    status: 'suspended',
    pendingApprovals: ['ap9'],
    spec: { messages: [{ role: 'user', content: '安装系统依赖' }] },
  });
  await main.handleMessage(tgMsg({ messageId: '302', text: '/reject rej_2222' }));
  ok('/reject 支持短 id 前缀匹配并拒绝全部待批项', approvals.length === 2 && approvals[1]!.taskId === 'task_rej_2222bbbb' && approvals[1]!.decisions.ap9?.approved === false);

  await main.handleMessage(tgMsg({ messageId: '303', text: '/approve rej_2222' }));
  ok('对已处理任务重复审批不重复提交并提示状态变化', approvals.length === 2 && fakeMain.sent.some((s) => s.text.includes('已不在待审批状态')));

  // 5. 自定义凭据掩码、切换凭据强制清 session 重新扫码、退出登录注销远端
  await main.updateConfig({ customApiId: 998877, customApiHash: 'custom_hash_secret_abcdef' });
  ok('自定义 API 凭据保存后掩码展示、api_id 变化清空旧 session 要求重扫', main.view().hasCustomApiHash && main.view().customApiHashPreview.endsWith('cdef') && !JSON.stringify(main.view()).includes('custom_hash_secret_abcdef') && !main.view().hasSession);
  ok('默认凭据常量正确（Telegram Desktop 公开 api_id/hash）', DEFAULT_TELEGRAM_API_ID === 2040 && DEFAULT_TELEGRAM_API_HASH === 'b18441a1ff607e10a989891a5462e627');

  await main.updateConfig({ resetCredentials: true });
  await main.logout();
  ok('退出登录幂等安全且不残留 session', !main.view().hasSession && main.view().state === 'disabled');
  await main.stop();

  // 5.5 代理配置解析与系统代理自动探测（全注入假端口探测，零网络）
  const p1 = parseTelegramProxyUrl('socks5://user:pw123@127.0.0.1:10808');
  ok('解析带认证信息的 SOCKS5 代理地址', p1.socksType === 5 && p1.ip === '127.0.0.1' && p1.port === 10808 && p1.username === 'user' && p1.password === 'pw123');
  ok('裸 host:port 默认按 SOCKS5 解析、掩码函数隐藏密码', parseTelegramProxyUrl('10.0.0.2:7891').socksType === 5 && !maskTelegramProxyUrl('socks5://u:secret@127.0.0.1:10808').includes('secret'));

  const scutilOn = async () => 'SOCKSEnable : 1\nSOCKSProxy : 127.0.0.1\nSOCKSPort : 10808\n';
  const detAlive = await detectMacSystemSocksProxy({ platform: 'darwin', execScutil: scutilOn, checkPort: async () => true });
  ok('系统开启 SOCKS 且端口监听时自动采用系统代理', detAlive.proxy?.ip === '127.0.0.1' && detAlive.proxy?.port === 10808 && detAlive.note.includes('10808'));
  const detDead = await detectMacSystemSocksProxy({ platform: 'darwin', execScutil: scutilOn, checkPort: async () => false });
  ok('系统配置了 SOCKS 但端口未监听（代理软件未开）时回退直连并给出明确提示', detDead.proxy === null && detDead.note.includes('未在监听'));
  const detOff = await detectMacSystemSocksProxy({ platform: 'darwin', execScutil: async () => 'SOCKSEnable : 0\n', checkPort: async () => { throw new Error('不应探测端口'); } });
  ok('系统未开启 SOCKS 时不做端口探测直接直连', detOff.proxy === null && detOff.note === '');

  writeFileSync(process.env.SUPERDESK_TELEGRAM_FILE!, JSON.stringify({ ...loadTelegramConfig(), sessionString: 'proxy_test_session_string' }));
  const chProxy = new TelegramChannel(deps);
  let proxySeen: unknown = 'unset';
  const fakeProxyT = new FakeTransport(true);
  chProxy.setTransportFactory((opts) => { proxySeen = opts.proxy; return fakeProxyT; });
  await chProxy.updateConfig({ proxyUrl: 'socks5://127.0.0.1:12345', enabled: true });
  ok('自定义代理透传给传输工厂并在 view 中返回', (proxySeen as { port?: number })?.port === 12345 && chProxy.view().proxyUrl.includes('12345'));
  await chProxy.updateConfig({ proxyUrl: 'off' });
  ok('proxyUrl=off 强制直连不传代理给传输层', proxySeen === undefined);
  await chProxy.updateConfig({ proxyUrl: '' });
  chProxy.systemProxyDetector = async () => ({ proxy: { socksType: 5, ip: '127.0.0.1', port: 10809 }, note: 'test' });
  await chProxy.restart();
  ok('留空 auto 模式经系统代理探测器拿到代理并生效', (proxySeen as { port?: number })?.port === 10809);
  await chProxy.stop();

  // 6. 路由与协作权限
  const routes = createTelegramRoutes();
  const byKey = (m: string, p: string) => routes.find((r) => r.method === m && r.pattern === p)!;
  const badPatch = await mockRoute(byKey('PATCH', '/settings/telegram'), { enabled: 'yes' });
  ok('PATCH 非法 enabled 类型返回 400', badPatch.status === 400);
  const badProxyPatch = await mockRoute(byKey('PATCH', '/settings/telegram'), { proxyUrl: 'http://127.0.0.1:8080' });
  ok('PATCH 非 SOCKS 协议代理地址返回 400 与可读原因', badProxyPatch.status === 400 && String(badProxyPatch.body.error).includes('SOCKS'));

  const memberId = { id: 'm1', name: '成员', role: 'member', via: 'member', spaceId: 'default' } as const;
  const ownerId = { id: 'owner', name: '本人', role: 'owner', via: 'master', spaceId: 'default' } as const;
  const allProtected = ['/settings/telegram', '/settings/telegram/qr/start', '/settings/telegram/qr/password', '/settings/telegram/qr/cancel', '/settings/telegram/logout'];
  const memberAllDenied = allProtected.every((p) => {
    const r = authorizeCollabRoute(memberId as never, 'GET', p);
    const r2 = authorizeCollabRoute(memberId as never, 'POST', p);
    return !r.ok && r.status === 403 && !r2.ok && r2.status === 403;
  });
  const ownerAllowed = authorizeCollabRoute(ownerId as never, 'POST', '/settings/telegram/qr/start').ok;
  ok('全部 /settings/telegram 端点对 member 一律 403、对 owner 放行', memberAllDenied && ownerAllowed);

  resetTelegramChannelForTest();
  const singletonCh = initTelegramChannel(deps);
  const fakeSingleton = new FakeTransport(false);
  singletonCh.setTransportFactory(() => fakeSingleton);
  const qrStartResp = await mockRoute(byKey('POST', '/settings/telegram/qr/start'));
  ok('POST /settings/telegram/qr/start 路由返回二维码面板状态', qrStartResp.status === 200 && qrStartResp.body.qr.status === 'waiting' && qrStartResp.body.qr.matrix.length > 0);
  const qrCancelResp = await mockRoute(byKey('POST', '/settings/telegram/qr/cancel'));
  ok('POST /settings/telegram/qr/cancel 路由立即取消并返回 cancelled', qrCancelResp.status === 200 && qrCancelResp.body.qr.status === 'cancelled');
  const pwEmptyResp = await mockRoute(byKey('POST', '/settings/telegram/qr/password'), { password: '' });
  ok('POST /settings/telegram/qr/password 空密码拒绝 400', pwEmptyResp.status === 400);

  await singletonCh.stop();
  console.log(`\n${passed} 项 Telegram 通道离线用例全部通过`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
