/**
 * 飞书扫码一键创建应用（registerApp Device Flow）离线测试：
 * 通过注入假 registrar 与假 WS 传输，零外部网络覆盖二维码生成、域名白名单、自动绑定、取消/过期/拒绝与竞态忽略。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'sb-feishu-qr-test-'));
process.env.AGENTIA_MOCK = '1';
process.env.SUPERDESK_TASKS = join(tmp, 'tasks.jsonl');
process.env.SUPERDESK_DATA_DIR = join(tmp, 'data');
process.env.SUPERDESK_FEISHU_FILE = join(tmp, 'feishu-channel.json');

const { FeishuChannel } = await import('../src/integrations/feishu-channel.js');
const { isAllowedFeishuQrUrl, qrMatrixForUrl } = await import('../src/integrations/feishu-qr.js');
const { authorizeCollabRoute } = await import('../src/collab/collab-store.js');
import type { FeishuTransport, FeishuTransportHandlers } from '../src/integrations/feishu-channel.js';
import type { QrRegisterOptions, QrRegisterResult } from '../src/integrations/feishu-qr.js';

class FakeTransport implements FeishuTransport {
  async start(handlers: FeishuTransportHandlers): Promise<void> {
    handlers.onState('connected', 'fake ws ready');
  }
  stop(): void {}
  async sendText(): Promise<void> {}
  async replyText(): Promise<void> {}
  async sendCard(): Promise<void> {}
}

let passed = 0;
function ok(name: string, cond: boolean, detail = ''): void {
  assert.ok(cond, `断言失败：${name}${detail ? ` — ${detail}` : ''}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

async function waitFor(pred: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

const channel = new FeishuChannel({
  submitTask: async () => ({ taskId: 't_qr', coalesced: false }) as never,
  listTasks: async () => [],
  pollTask: async () => null,
  approveTask: async () => ({}) as never,
});
channel.setTransportFactory(() => new FakeTransport());

try {
  ok('授权链接域名白名单只放行官方 https 链接',
    isAllowedFeishuQrUrl('https://open.feishu.cn/page/launcher?user_code=ABCD-1234') &&
    isAllowedFeishuQrUrl('https://accounts.feishu.cn/page/launcher?user_code=ABCD-1234') &&
    !isAllowedFeishuQrUrl('http://open.feishu.cn/page/launcher?user_code=ABCD-1234') &&
    !isAllowedFeishuQrUrl('https://open.feishu.cn.evil.com/page/launcher?user_code=ABCD-1234') &&
    !isAllowedFeishuQrUrl('https://user:pass@open.feishu.cn/page/launcher?user_code=ABCD-1234') &&
    !isAllowedFeishuQrUrl('https://evil.example.com/?next=https://open.feishu.cn'));

  const m = qrMatrixForUrl('https://open.feishu.cn/page/launcher?user_code=TEST-1234');
  ok('二维码矩阵为正方形 0/1 网格且定位角正确', m.length >= 21 && m[0]!.length === m.length && m.every((r) => /^[01]+$/.test(r)) && m[0]![0] === '1' && m[0]![6] === '1' && m[6]![0] === '1');

  let regCount = 0;
  let lastOpts: QrRegisterOptions | null = null;
  let pendingResolve: ((r: QrRegisterResult) => void) | null = null;
  let pendingReject: ((e: unknown) => void) | null = null;

  function mockDeferredRegistrar(opts: QrRegisterOptions): Promise<QrRegisterResult> {
    regCount += 1;
    lastOpts = opts;
    queueMicrotask(() => {
      opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=ABCD-1234&from=sdk', expireIn: 600 });
    });
    return new Promise<QrRegisterResult>((resolve, reject) => {
      pendingResolve = resolve;
      pendingReject = reject;
    });
  }

  channel.setQrRegistrarForTest(mockDeferredRegistrar);
  const s1 = await channel.startQrRegistration();
  ok('发起扫码返回 waiting 与非空二维码矩阵', s1.status === 'waiting' && s1.matrix.length > 0 && s1.url.includes('user_code=ABCD-1234'));
  ok('预填 createOnly=true 防止覆盖已有应用，且带最小消息/回调增量配置',
    lastOpts!.createOnly === true &&
    (lastOpts!.addons?.scopes?.tenant ?? []).includes('im:message') &&
    (lastOpts!.addons?.callbacks?.items ?? []).includes('card.action.trigger'));

  const s2 = await channel.startQrRegistration();
  ok('进行中重复点击复用同一会话不重复发起 Device Flow', regCount === 1 && s2.sessionId === s1.sessionId);

  pendingResolve!({ client_id: 'cli_qr_auto', client_secret: 'sec_qr_super_secret_999', user_info: { open_id: 'ou_qr_owner_1', tenant_brand: 'feishu' } });
  await waitFor(() => channel.qrStatus().status === 'connected');
  const done = channel.qrStatus();
  const view = channel.view();
  ok('扫码完成后状态 connected 且清空二维码链接与矩阵', done.status === 'connected' && done.url === '' && done.matrix.length === 0);
  ok('自动保存凭据并启动长连接', view.enabled === true && view.appId === 'cli_qr_auto' && view.hasSecret === true && view.state === 'connected');
  ok('自动把扫码人 open_id 加进白名单（无需再输绑定口令）', view.allowedOpenIds.includes('ou_qr_owner_1'));
  ok('扫码状态 DTO 任何字段都不回传 App Secret', !JSON.stringify(done).includes('sec_qr_super_secret_999'));

  // 取消路径：signal 被 abort，晚到的 resolve 被忽略不覆盖配置
  channel.setQrRegistrarForTest((opts) => {
    lastOpts = opts;
    opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=ZZ99-XXXX', expireIn: 600 });
    return new Promise<QrRegisterResult>((resolve) => { pendingResolve = resolve; });
  });
  await channel.startQrRegistration();
  const cancelled = channel.cancelQrRegistration();
  ok('主动取消后状态 cancelled 且底层 AbortSignal 已中止', cancelled.status === 'cancelled' && lastOpts!.signal?.aborted === true);
  pendingResolve!({ client_id: 'cli_late_bad', client_secret: 'sec_late', user_info: { open_id: 'ou_late' } });
  await new Promise((r) => setTimeout(r, 40));
  ok('取消后晚到的扫码结果不会覆盖已保存凭证', channel.view().appId === 'cli_qr_auto');

  // 过期路径
  channel.setQrRegistrarForTest((opts) => {
    opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=EXP1-2222', expireIn: 60 });
    return Promise.reject(Object.assign(new Error('Polling timed out'), { code: 'expired_token' }));
  });
  await channel.startQrRegistration();
  await waitFor(() => channel.qrStatus().status === 'expired');
  ok('二维码过期错误映射为 expired 并提示重新生成', channel.qrStatus().status === 'expired' && channel.qrStatus().message.includes('过期'));

  // access_denied 路径
  channel.setQrRegistrarForTest((opts) => {
    opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=DENY-1111', expireIn: 600 });
    return Promise.reject(Object.assign(new Error('access denied'), { code: 'access_denied' }));
  });
  await channel.startQrRegistration();
  await waitFor(() => channel.qrStatus().status === 'cancelled');
  ok('用户在飞书拒绝授权映射为 cancelled 且不报错', channel.qrStatus().status === 'cancelled' && channel.qrStatus().message.includes('取消'));

  // 钓鱼域名拒绝
  channel.setQrRegistrarForTest((opts) => {
    opts.onQRCodeReady({ url: 'https://evil.example.com/launcher?user_code=PHISH-1', expireIn: 600 });
    return new Promise<QrRegisterResult>(() => undefined);
  });
  const phish = await channel.startQrRegistration();
  ok('非官方域名的授权链接拒绝生成二维码并返回 error', phish.status === 'error' && phish.matrix.length === 0 && phish.message.includes('白名单'));
  channel.cancelQrRegistration();

  // Lark 国际版品牌自动切换 domain
  channel.setQrRegistrarForTest((opts) => {
    opts.onQRCodeReady({ url: 'https://open.larksuite.com/page/launcher?user_code=LARK-1234', expireIn: 600 });
    return Promise.resolve({ client_id: 'cli_lark_1', client_secret: 'sec_lark_1', user_info: { open_id: 'ou_lark_u1', tenant_brand: 'lark' } });
  });
  await channel.startQrRegistration();
  await waitFor(() => channel.qrStatus().status === 'connected');
  ok('Lark 租户扫码后自动切换 domain=lark', channel.view().domain === 'lark' && channel.view().appId === 'cli_lark_1');

  const memberDenyStart = authorizeCollabRoute({ id: 'm1', name: '成员', role: 'member', via: 'member', spaceId: 'default' }, 'POST', '/settings/feishu/qr/start');
  const memberDenyPoll = authorizeCollabRoute({ id: 'm1', name: '成员', role: 'member', via: 'member', spaceId: 'default' }, 'GET', '/settings/feishu/qr');
  const ownerAllowStart = authorizeCollabRoute({ id: 'host-owner', name: '本人', role: 'owner', via: 'master', spaceId: 'default' }, 'POST', '/settings/feishu/qr/start');
  ok('扫码开始与轮询接口均为 owner 专属（member 403）', !memberDenyStart.ok && memberDenyStart.status === 403 && !memberDenyPoll.ok && ownerAllowStart.ok);

  await channel.stop();
  console.log(`\n${passed} 项飞书扫码创建离线用例全部通过`);
} finally {
  await channel.stop().catch(() => undefined);
  rmSync(tmp, { recursive: true, force: true });
}
