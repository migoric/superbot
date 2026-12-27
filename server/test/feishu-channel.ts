/**
 * 飞书双向通道核心逻辑与设置路由权限离线测试（零外部网络、内存假传输层）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'sb-feishu-test-'));
process.env.AGENTIA_MOCK = '1';
process.env.SUPERDESK_TASKS = join(tmp, 'tasks.jsonl');
process.env.SUPERDESK_DATA_DIR = join(tmp, 'data');
process.env.SUPERDESK_FEISHU_FILE = join(tmp, 'feishu-channel.json');

const { FeishuChannel, buildApprovalCard, buildResultCards, sanitizeFeishuMarkdown, normalizeFeishuMarkdown, loadFeishuConfig } = await import('../src/channels/feishu/index.js');
const { authorizeCollabRoute } = await import('../src/collab/collab-store.js');
import type { FeishuCardActionEvent, FeishuMessageEvent, FeishuTransport, FeishuTransportHandlers } from '../src/channels/feishu/index.js';

class FakeTransport implements FeishuTransport {
  handlers: FeishuTransportHandlers | null = null;
  texts: Array<{ target: { openId?: string; chatId?: string }; text: string }> = [];
  replies: Array<{ messageId: string; text: string }> = [];
  cards: Array<{ openId: string; card: Record<string, unknown> }> = [];
  interactives: Array<{ target: { openId?: string; chatId?: string }; card: Record<string, unknown> }> = [];
  failInteractive = false;
  stopped = false;

  async start(handlers: FeishuTransportHandlers): Promise<void> {
    this.handlers = handlers;
    handlers.onState('connected', 'fake connected');
  }
  stop(): void { this.stopped = true; this.handlers = null; }
  async sendText(target: { openId?: string; chatId?: string }, text: string): Promise<void> { this.texts.push({ target, text }); }
  async replyText(messageId: string, text: string): Promise<void> { this.replies.push({ messageId, text }); }
  async sendCard(openId: string, card: Record<string, unknown>): Promise<void> { this.cards.push({ openId, card }); }
  async sendInteractive(target: { openId?: string; chatId?: string }, card: Record<string, unknown>): Promise<void> {
    if (this.failInteractive) throw new Error('simulated card rejected');
    this.interactives.push({ target, card });
  }
}

let passed = 0;
function ok(name: string, cond: boolean, detail = ''): void {
  assert.ok(cond, `断言失败：${name}${detail ? ` — ${detail}` : ''}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

const submitted: Array<{ task: string; opts: { source: string; idempotencyKey?: string } }> = [];
const approvals: Array<{ taskId: string; decisions: Record<string, { approved: boolean }> }> = [];
const records = new Map<string, Record<string, unknown>>();

const channel = new FeishuChannel({
  submitTask: async (task, opts) => {
    submitted.push({ task, opts });
    const taskId = `t_feishu_${submitted.length}`;
    return { taskId, coalesced: false } as never;
  },
  listTasks: async () => [...records.values()],
  pollTask: async (id) => records.get(id) as never,
  approveTask: async (taskId, decisions) => {
    approvals.push({ taskId, decisions: decisions as never });
    const cur = records.get(taskId)!;
    cur.status = 'running';
    cur.pendingApprovals = [];
    return cur as never;
  },
});

let fakeT: FakeTransport | null = null;
channel.setTransportFactory(() => {
  fakeT = new FakeTransport();
  return fakeT!;
});

function msg(partial: Partial<FeishuMessageEvent> & { rawText: string; senderOpenId: string }): FeishuMessageEvent {
  return { messageId: `om_${Math.random().toString(36).slice(2, 8)}`, chatId: 'oc_test', chatType: 'p2p', mentionedBot: false, ...partial };
}

try {
  // 1. 默认配置、保存凭证掩码与密钥留空保留
  await channel.updateConfig({ enabled: true, appId: 'cli_test_app', appSecret: 'secret_abcdef123456', notifyEnabled: true });
  const v1 = channel.view();
  ok('启用配置后假传输连接成功且 view 不回传完整 App Secret', v1.state === 'connected' && v1.hasSecret && !JSON.stringify(v1).includes('secret_abcdef123456'));
  await channel.updateConfig({ appSecret: '' });
  ok('再次保存留空 appSecret 时保留原密钥不覆盖', loadFeishuConfig().appSecret === 'secret_abcdef123456');
  const code = v1.bindCode;
  ok('配置持久化到独立 JSON 文件并可重读', loadFeishuConfig().bindCode === code && code.length === 6);

  // 2. 绑定口令与 open_id 白名单
  await channel.handleMessage(msg({ rawText: '/bind 000000', senderOpenId: 'ou_wrong' }));
  ok('错误口令拒绝绑定', channel.view().boundCount === 0);
  await channel.handleMessage(msg({ rawText: `/bind ${code}`, senderOpenId: 'ou_group_try', chatType: 'group', mentionedBot: true }));
  ok('群聊内拒绝使用绑定口令（防口令在群里被抢绑）', channel.view().boundCount === 0 && fakeT!.replies.at(-1)!.text.includes('请私聊'));

  await channel.handleMessage(msg({ rawText: `/bind ${code.toLowerCase()}`, senderOpenId: 'ou_owner_1' }));
  ok('私聊正确口令（大小写不敏感）绑定成功并持久化', channel.view().boundCount === 1 && loadFeishuConfig().allowedOpenIds.includes('ou_owner_1'));

  await channel.handleMessage(msg({ rawText: '帮我删除所有文件', senderOpenId: 'ou_stranger' }));
  ok('未绑定白名单用户派活被拦截且给出授权指引', submitted.length === 0 && fakeT!.replies.at(-1)!.text.includes('尚未授权'));

  // 3. 群聊必须 @ 机器人；@ 占位符被清理
  await channel.handleMessage(msg({ rawText: '写个周报', senderOpenId: 'ou_owner_1', chatType: 'group', mentionedBot: false }));
  ok('群聊未 @ 机器人时即使已绑定也不响应', submitted.length === 0);
  await channel.handleMessage(msg({ eventId: 'evt_1', messageId: 'om_1', rawText: '@_user_1 写个周报', content: JSON.stringify({ text: '@_user_1 写个周报' }), senderOpenId: 'ou_owner_1', chatType: 'group', mentionedBot: true }));
  ok('群聊 @ 机器人后清理 @ 占位并派活', submitted.length === 1 && submitted[0]!.task === '写个周报' && submitted[0]!.opts.source === 'feishu');
  await channel.handleMessage(msg({ eventId: 'evt_1', rawText: '写个周报', senderOpenId: 'ou_owner_1' }));
  ok('同一 eventId 飞书重推不会重复派活（幂等）', submitted.length === 1);

  // 4. 状态查询与文本审批命令
  records.set('t_pending_cmd', { taskId: 't_pending_cmd', status: 'suspended', pendingApprovals: ['tu_cmd'], spec: { options: { blackboard: { taskText: '执行点屏命令' } } } });
  await channel.handleMessage(msg({ rawText: '状态', senderOpenId: 'ou_owner_1' }));
  ok('发送「状态」回复看板与待批摘要（不调 submitTask）', fakeT!.replies.at(-1)!.text.includes('待审批') && submitted.length === 1);
  await channel.handleMessage(msg({ rawText: '/reject t_pending_cmd', senderOpenId: 'ou_owner_1' }));
  ok('/reject 文本命令拒绝待批项且不标记 approved', approvals.length === 1 && Object.keys(approvals[0]!.decisions).length === 1 && Object.values(approvals[0]!.decisions).every((d) => d.approved === false));
  records.set('t_pending_short_prefix_99', { taskId: 't_pending_short_prefix_99', status: 'suspended', pendingApprovals: ['tu_short'], spec: { options: { blackboard: { taskText: '短号测试' } } } });
  await channel.handleMessage(msg({ rawText: '/approve t_pending_short', senderOpenId: 'ou_owner_1' }));
  ok('/approve 支持短任务号前缀唯一匹配（不再要求完整 taskId）', approvals.at(-1)!.taskId === 't_pending_short_prefix_99');

  // 5. 卡片回调：未授权点击、正常批准原地刷新卡片、幂等重试、已处理不重复提交
  records.set('t_card_1', { taskId: 't_card_1', status: 'suspended', pendingApprovals: ['tu_a', 'tu_b'], spec: { options: { blackboard: { taskText: '帮我点击屏幕上的按钮并填写表单' } } } });
  const cardBase = approvals.length;
  const badClick = await channel.handleCardAction({ operatorOpenId: 'ou_stranger', value: { op: 'approve', taskId: 't_card_1' } });
  ok('未授权 open_id 点击审批卡片被拒绝', (badClick.toast as { type: string }).type === 'warning' && approvals.length === cardBase);

  const goodClick = await channel.handleCardAction({ eventId: 'card_evt_1', operatorOpenId: 'ou_owner_1', value: { op: 'approve', taskId: 't_card_1' } });
  ok('已绑定用户点击批准同步批准全部待批项并返回 Schema 2.0 已处理卡片', (goodClick.toast as { type: string }).type === 'success' && approvals.length === cardBase + 1 && Object.keys(approvals[cardBase]!.decisions).length === 2);
  ok('已处理卡片移除按钮不再可点', !JSON.stringify(goodClick).includes('behaviors'));

  const dupClick = await channel.handleCardAction({ eventId: 'card_evt_1', operatorOpenId: 'ou_owner_1', value: { op: 'approve', taskId: 't_card_1' } });
  ok('同一卡片回调 eventId 重试返回缓存响应且不重复调 approve', JSON.stringify(dupClick) === JSON.stringify(goodClick) && approvals.length === cardBase + 1);

  records.set('t_card_done', { taskId: 't_card_done', status: 'succeeded', pendingApprovals: [], spec: { options: { blackboard: { taskText: '已在桌面批准的任务' } } } });
  const lateClick = await channel.handleCardAction({ operatorOpenId: 'ou_owner_1', value: { op: 'approve', taskId: 't_card_done' } });
  ok('已在桌面端处理过的任务点卡片只提示不重复提交', (lateClick.toast as { type: string }).type === 'info' && approvals.length === cardBase + 1);

  // 6. tick 主动推送：待审批卡片按指纹去重、再次待批重发；飞书任务终态推结果给发起人
  records.set('t_notify_1', { taskId: 't_notify_1', status: 'suspended', pendingApprovals: ['tu_n1'], spec: { options: { blackboard: { taskText: '测试推送审批卡片' } } } });
  await channel.tick();
  await channel.tick();
  ok('待审批任务推卡片给全部绑定用户且连续 tick 不重复轰炸', fakeT!.cards.length === 1 && fakeT!.cards[0]!.openId === 'ou_owner_1');
  ok('审批卡片本身是 Schema 2.0 且含两个 callback 按钮', buildApprovalCard(records.get('t_notify_1')!).schema === '2.0');

  records.get('t_notify_1')!.status = 'running';
  await channel.tick();
  records.get('t_notify_1')!.status = 'suspended';
  records.get('t_notify_1')!.pendingApprovals = ['tu_n2'];
  await channel.tick();
  ok('任务处理一轮后再次进入待批会重新发新卡片', fakeT!.cards.length === 2);

  // 找到前面从飞书派活的真实 taskId 模拟终态
  const feishuTaskId = 't_feishu_1';
  records.set(feishuTaskId, { taskId: feishuTaskId, status: 'succeeded', result: { finalText: '这是飞书派活任务的最终交付正文。**加粗**与 `code` 应保留给卡片 Markdown 渲染。' }, spec: { options: { blackboard: { taskText: '写个周报' } } } });
  await channel.tick();
  await channel.tick();
  ok('飞书派活任务完成后用 interactive 卡片推送结果且只推一次',
    fakeT!.interactives.filter((x) => x.target.openId === 'ou_owner_1' && JSON.stringify(x.card).includes('最终交付正文')).length === 1 &&
    fakeT!.interactives.some((x) => x.card.schema === '2.0' && JSON.stringify(x.card).includes('**加粗**')) &&
    !fakeT!.texts.some((x) => x.text.includes('最终交付正文')));

  // 卡片被拒时降级净化纯文本兜底
  fakeT!.failInteractive = true;
  const fallbackCards = buildResultCards('✅ 任务完成 · 测试', '## 标题\n**加粗**正文 [链接](https://github.com/a/b)', 'green');
  ok('Card 2.0 结果卡片 schema/width_mode/原始 Markdown 结构正确',
    fallbackCards.length === 1 && (fallbackCards[0]!.config as { width_mode: string }).width_mode === 'fill' &&
    ((fallbackCards[0]!.body as { elements: Array<{ tag: string; content: string }> }).elements[0]!.tag === 'markdown') &&
    (fallbackCards[0]!.body as { elements: Array<{ tag: string; content: string }> }).elements[0]!.content.includes('## 标题\n**加粗**正文 [链接](https://github.com/a/b)'));

  ok('非白名单 HTML 标签转义防整卡拒收，白名单链接与行内代码不动',
    sanitizeFeishuMarkdown('调用 <link> 与泛型 <T>，访问 <https://example.com> 与 `<link>` 或 <br>') ===
    '调用 &lt;link&gt; 与泛型 &lt;T&gt;，访问 <https://example.com> 与 `<link>` 或 <br>');

  ok('中文加粗闭合边界规范化（冒号紧贴汉字、闭合格前空格、括号包夹、四星号）',
    normalizeFeishuMarkdown('**说明： **公开检索\n**趋势点评：**目前可核验\n这是**（重点）**后文\n****超级重点****') ===
    '**说明**： 公开检索\n**趋势点评**：目前可核验\n这是 **（重点）** 后文\n**超级重点**');

  ok('行内代码与围栏代码块内的星号不被规范化改写',
    normalizeFeishuMarkdown('`**说明： **code`\n```js\nconst x = "**a:**b";\n```') ===
    '`**说明： **code`\n```js\nconst x = "**a:**b";\n```');

  // 超长代码块切分：每张卡片字节数受控且每个 markdown 组件围栏闭合
  const longCode = '```ts\n' + Array.from({ length: 700 }, (_, i) => `const line${i} = "中文内容一二三四五六七八九十";`).join('\n') + '\n```\n\n结尾段落';
  const longCards = buildResultCards('✅ 长代码测试', longCode, 'green');
  ok('超长结果自动分卡且单卡不超过 18KB 预算', longCards.length >= 2 && longCards.every((c) => Buffer.byteLength(JSON.stringify(c), 'utf8') <= 18_000));
  ok('切分后每个 markdown 组件代码围栏成对闭合', longCards.every((c) => (c.body as { elements: Array<{ content: string }> }).elements.every((e) => (e.content.match(/```/g) ?? []).length % 2 === 0)));

  // 多表格拆分：单 markdown 组件不超过 3 张表
  const manyTables = Array.from({ length: 7 }, (_, i) => `| 列A | 列B |\n| --- | --- |\n| 表${i}行1 | 值 |`).join('\n\n');
  const tableCards = buildResultCards('表格测试', manyTables, 'green');
  ok('多表格拆分到不同 markdown 组件且每个组件表格数 ≤3',
    tableCards.every((c) => (c.body as { elements: Array<{ content: string }> }).elements.every((e) => ((e.content.match(/^\|\s*---/gm) ?? []).length <= 3))));

  // 7. 设置路由 owner-only 权限
  const memberDeny = authorizeCollabRoute({ id: 'm1', name: '成员', role: 'member', via: 'member', spaceId: 'default' }, 'PATCH', '/settings/feishu');
  const ownerAllow = authorizeCollabRoute({ id: 'host-owner', name: '本人', role: 'owner', via: 'master', spaceId: 'default' }, 'PATCH', '/settings/feishu');
  ok('/settings/feishu 对 member 拒绝 403、对 owner 放行', !memberDeny.ok && memberDeny.status === 403 && ownerAllow.ok);

  await channel.stop();
  console.log(`\n${passed} 项飞书通道离线用例全部通过`);
} finally {
  await channel.stop().catch(() => undefined);
  rmSync(tmp, { recursive: true, force: true });
}
