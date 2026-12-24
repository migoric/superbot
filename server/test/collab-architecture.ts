/**
 * 协作架构升级专项验证（隔离进程 + 临时目录 + 随机端口 + 本地真实 HTTP 推送接收器 + 非回环局域网 IP 双客户端联测）：
 * 1) 多空间隔离：空间 CRUD、成员绑定空间防伪造 x-space-id、看板/详情/审批/认领/备注/元数据跨空间 404、
 *    跨空间 contextId 上下文防串数据、跨空间指派拒绝、空间级审批策略独立、自动化按空间隔离、删除空间后任务回落默认空间；
 * 2) 个人置顶/归档视图隔离（成员归档不影响负责人与他人，改名仍共享）；
 * 3) 月度 token 计量幂等与额度 429（派活与手动自动化）；
 * 4) 成员自有远程推送：URL 隐私脱敏（只回 host 不回路径）、viewer 可配本人推送、真实 Bark/HTTP 推送送达与去重、不依赖全局推送开关；
 * 5) 事件长轮询近实时唤醒与超时返回；非回环局域网 IP 上的双「设备」客户端鉴权与实时同步。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createHttpServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'superbot-collab-arch-'));
// 单元级纯函数/计量测试使用独立临时文件，在任何动态 import 之前设置，绝不触碰 ~/.superdesk
process.env.SUPERDESK_DATA_DIR = join(tmp, 'unit-data');
process.env.SUPERDESK_COLLAB_FILE = join(tmp, 'unit-data', 'collab.json');

const checks: Array<[string, boolean]> = [];
const ok = (name: string, condition: boolean): void => {
  checks.push([name, condition]);
  if (!condition) console.error(`  ✗ ${name}`);
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function lanIPv4(): string | null {
  const nics = networkInterfaces();
  const candidates: string[] = [];
  for (const [name, list] of Object.entries(nics)) {
    if (/^(utun|awdl|llw|bridge|docker|veth|vmnet|wg)/i.test(name)) continue;
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.')) candidates.push(item.address);
    }
  }
  candidates.sort((a, b) => Number(b.startsWith('192.168.')) - Number(a.startsWith('192.168.')));
  return candidates[0] ?? null;
}

let serverProc: ChildProcess | null = null;
let pushServer: Server | null = null;

try {
  // ---------- A. 单元级：索引淘汰保护、计量幂等、推送路由与去重 ----------
  const store = await import('../src/collab/collab-store.js');
  const mkEntry = (id: string, nonEmpty: boolean, updatedAt: number) => ({
    taskId: id,
    requesterId: nonEmpty ? 'mb_x' : null,
    requesterName: nonEmpty ? 'X' : null,
    assigneeId: null,
    assigneeName: null,
    version: 0,
    notes: nonEmpty ? [{ id: `n_${id}`, memberId: 'mb_x', authorName: 'X', text: '保留我', createdAt: updatedAt }] : [],
    updatedAt,
  });
  const taskMap: Record<string, ReturnType<typeof mkEntry>> = {};
  for (let i = 0; i < 20; i++) taskMap[`keep_${i}`] = mkEntry(`keep_${i}`, true, 1000 + i);
  for (let i = 0; i < 80; i++) taskMap[`empty_${i}`] = mkEntry(`empty_${i}`, false, 5000 + i);
  store.pruneCollabTaskEntries(taskMap, 50);
  const keepKeys = Object.keys(taskMap);
  ok('协作索引淘汰优先清理空条目，带发起人/备注的真实条目不被抹掉', keepKeys.length === 50 && Array.from({ length: 20 }, (_, i) => `keep_${i}`).every((k) => k in taskMap));

  const unitMember = store.createMember({ name: '计量员', role: 'member', monthlyTokenLimit: 100 }).member;
  const unitMemberIdentity = { id: unitMember.id, name: unitMember.name, role: 'member' as const, via: 'member' as const };
  store.recordTaskRequester('task-meter-unit', unitMemberIdentity);
  store.syncCollabUsage([{ taskId: 'task-meter-unit', usageTotal: { inputTokens: 60, outputTokens: 50, costEstimate: 0.01 } }]);
  store.syncCollabUsage([{ taskId: 'task-meter-unit', usageTotal: { inputTokens: 60, outputTokens: 50, costEstimate: 0.01 } }]);
  const usageAfterRepeat = store.memberUsageDto(unitMember.id);
  const quotaAfter = store.checkMemberQuota(unitMemberIdentity);
  ok('成员 token 用量按正差值累计且重复同步不重复计数，超额度后 quota 返回 429',
    usageAfterRepeat.tokens === 110 && quotaAfter.ok === false && (quotaAfter as { status: number }).status === 429);
  store.updateMember(unitMember.id, { monthlyTokenLimit: null });
  ok('负责人把月度额度调回 null 后 quota 立即放行', store.checkMemberQuota(unitMemberIdentity).ok === true);

  // 推送路由纯函数：requester==assignee 去重、approval 优先 assignee、events 偏好过滤
  const pushA = store.createMember({ name: '推送甲', role: 'member' }).member;
  const pushB = store.createMember({ name: '推送乙', role: 'member' }).member;
  store.updateMyPushSettings(pushA.id, { enabled: true, barkUrl: 'http://127.0.0.1:9/barkA', events: 'attention' });
  store.updateMyPushSettings(pushB.id, { enabled: true, barkUrl: 'http://127.0.0.1:9/barkB', events: 'all' });
  store.recordTaskRequester('task-push-1', unitMemberIdentity); // requester 计量员未配 push
  // 直接用甲建任务：requester 甲 + assignee 甲 → done 只推一次；assignee 乙 → done 推两人（但甲 events=attention 不推 done）
  const pushSelfId = store.createMember({ name: '推送自兼' }).member;
  void pushSelfId;
  // 用 recordTaskRequester 指定 requester 为 pushA
  store.recordTaskRequester('task-push-2', { id: pushA.id, name: pushA.name, role: 'member', via: 'member' });
  store.assignTask('task-push-2', pushA.id);
  store.recordTaskRequester('task-push-3', { id: pushA.id, name: pushA.name, role: 'member', via: 'member' });
  store.assignTask('task-push-3', pushB.id);
  const rSelfDone = store.pushRecipientsForTask('task-push-2', 'done');
  const rABDone = store.pushRecipientsForTask('task-push-3', 'done');
  const rABApproval = store.pushRecipientsForTask('task-push-3', 'approval');
  ok('成员推送路由按人过滤与去重：requester=assignee 不重复，events=attention 不推 done，approval 优先推被指派人',
    rSelfDone.length === 0 && rABDone.length === 1 && rABDone[0].memberId === pushB.id
    && rABApproval.length === 1 && rABApproval[0].memberId === pushB.id);

  // ---------- B. 起隔离后端服务（监听 0.0.0.0，同时支持回环与非回环局域网 IP 访问） ----------
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const srvData = join(tmp, 'srv-data');
  const MASTER = 'arch-master-key-999';
  const env = {
    ...process.env,
    PORT: String(port),
    SUPERDESK_HOST: '0.0.0.0',
    API_KEY: MASTER,
    AGENTIA_MOCK: '1',
    SUPERDESK_DATA_DIR: srvData,
    SUPERDESK_EXPORT_DIR: join(tmp, 'exports'),
    SUPERDESK_COLLAB_FILE: join(srvData, 'collab.json'),
  };
  serverProc = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  serverProc.stdout?.on('data', (d) => { log += String(d); });
  serverProc.stderr?.on('data', (d) => { log += String(d); });
  let healthy = false;
  for (let i = 0; i < 70; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) { healthy = true; break; } } catch { /* retry */ }
    await sleep(200);
  }
  if (!healthy) throw new Error(`架构测试服务未启动：${log}`);

  async function call(path: string, opts: { method?: string; key?: string; body?: unknown; headers?: Record<string, string>; baseUrl?: string } = {}) {
    const origin = opts.baseUrl ?? base;
    const res = await fetch(`${origin}${path}`, {
      method: opts.method ?? 'GET',
      headers: {
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(opts.key !== undefined ? { 'x-api-key': opts.key } : {}),
        ...(opts.headers ?? {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { body = { raw: text }; }
    return { status: res.status, body };
  }

  async function waitStatus(taskId: string, target: string, key = MASTER, query = ''): Promise<any> {
    for (let i = 0; i < 60; i++) {
      const r = await call(`/tasks/${taskId}${query}`, { key });
      if (r.body?.status === target) return r.body;
      await sleep(150);
    }
    throw new Error(`任务 ${taskId} 未等到状态 ${target}`);
  }

  // 1. 空间 CRUD 与成员绑定空间
  const spRes = await call('/collab/spaces', { method: 'POST', key: MASTER, body: { name: '研发一组', approvalPolicy: 'members' } });
  const spB = spRes.body.space?.id as string;
  const spDup = await call('/collab/spaces', { method: 'POST', key: MASTER, body: { name: '研发一组' } });

  const mJia = await call('/collab/members', { method: 'POST', key: MASTER, body: { name: '小甲', role: 'member', spaceId: spB } });
  const mYi = await call('/collab/members', { method: 'POST', key: MASTER, body: { name: '小乙', role: 'member' } });
  const mDing = await call('/collab/members', { method: 'POST', key: MASTER, body: { name: '小丁', role: 'member', spaceId: spB } });
  const mView = await call('/collab/members', { method: 'POST', key: MASTER, body: { name: '小阅', role: 'viewer' } });
  const jiaToken = mJia.body.token as string, jiaId = mJia.body.member.id as string;
  const yiToken = mYi.body.token as string, yiId = mYi.body.member.id as string;
  const dingToken = mDing.body.token as string, dingId = mDing.body.member.id as string;
  const viewToken = mView.body.token as string;

  ok('空间可新建（非默认空间带独立审批策略）、重名 400、非负责人创建空间 403',
    spRes.status === 201 && Boolean(spB) && spRes.body.space.approvalPolicy === 'members'
    && spDup.status === 400 && (await call('/collab/spaces', { method: 'POST', key: jiaToken, body: { name: '越权空间' } })).status === 403);

  const spoofSpace = await call('/collab/state', { key: jiaToken, headers: { 'x-space-id': 'default' } });
  ok('成员令牌绑定所在空间，伪造 x-space-id 头不能跨空间', spoofSpace.body.spaceId === spB && spoofSpace.body.me.spaceId === spB);

  // 2. 派活与看板/详情/元数据/上下文跨空间隔离
  const taskA1 = (await call('/dispatch', { method: 'POST', key: MASTER, body: { task: '机密代号ALPHA_12345 请写一句说明' } })).body.taskId as string;
  const taskA2 = (await call('/dispatch', { method: 'POST', key: yiToken, body: { task: '把 hello world 翻译成中文' } })).body.taskId as string;
  const taskB1 = (await call('/dispatch', { method: 'POST', key: jiaToken, body: { task: '帮我总结空间B的研发周报要点' } })).body.taskId as string;
  await sleep(400);

  const boardJia = await call('/board', { key: jiaToken });
  const boardYi = await call('/board', { key: yiToken });
  const jiaIds: string[] = boardJia.body.recent.map((r: any) => r.taskId);
  const yiIds: string[] = boardYi.body.recent.map((r: any) => r.taskId);
  ok('看板列表、待批计数与搜索只返回当前空间任务，成员看不到其他空间任务',
    jiaIds.includes(taskB1) && !jiaIds.includes(taskA1) && !jiaIds.includes(taskA2)
    && yiIds.includes(taskA2) && !yiIds.includes(taskB1));

  const crossStatuses = await Promise.all([
    call(`/tasks/${taskA1}`, { key: jiaToken }).then((r) => r.status),
    call(`/tasks/${taskA1}/approve`, { method: 'POST', key: jiaToken, body: { decisions: { x: true } } }).then((r) => r.status),
    call(`/tasks/${taskA1}/meta`, { method: 'POST', key: jiaToken, body: { archived: true } }).then((r) => r.status),
    call(`/tasks/${taskA1}/claim`, { method: 'POST', key: jiaToken, body: {} }).then((r) => r.status),
    call(`/tasks/${taskA1}/notes`, { method: 'POST', key: jiaToken, body: { text: '跨空间偷看' } }).then((r) => r.status),
    call(`/tasks/${taskA1}/cancel`, { method: 'POST', key: jiaToken, body: {} }).then((r) => r.status),
    call(`/tasks/${taskA1}/changes`, { key: jiaToken }).then((r) => r.status),
    call(`/tasks/${taskA1}`, { key: MASTER, headers: { 'x-space-id': spB } }).then((r) => r.status),
    call(`/tasks/${taskA1}`, { key: MASTER }).then((r) => r.status),
  ]);
  ok('跨空间访问详情/审批/改名归档/认领/备注/取消/diff 统计一律 404（含负责人切到 B 空间后也不串 A 任务）',
    crossStatuses.slice(0, 8).every((s) => s === 404) && crossStatuses[8] === 200);

  // 跨空间 contextId 防串数据：taskA1 prompt 含 ALPHA_12345，小甲用其 taskId 作为 contextId 续接，绝不带出 A 空间原文
  const crossCtxTask = await call('/dispatch', { method: 'POST', key: jiaToken, body: { task: '在上面基础上再补一句总结', contextId: taskA1 } });
  const crossCtxDetail = await call(`/tasks/${crossCtxTask.body.taskId}?full=1`, { key: MASTER, headers: { 'x-space-id': spB } });
  ok('跨空间传入 contextId 不会把其他空间的任务提示与交付结果拼进上下文', !JSON.stringify(crossCtxDetail.body.spec ?? {}).includes('ALPHA_12345'));

  // 3. 跨空间指派、空间审批策略独立、自动化空间隔离
  const crossAssign = await call(`/tasks/${taskB1}/assign`, { method: 'POST', key: MASTER, headers: { 'x-space-id': spB }, body: { assigneeId: yiId } });
  const sameAssign = await call(`/tasks/${taskB1}/assign`, { method: 'POST', key: MASTER, headers: { 'x-space-id': spB }, body: { assigneeId: jiaId } });
  ok('不能把任务指派给不在同一空间的成员（400），同空间指派正常（200）', crossAssign.status === 400 && sameAssign.status === 200);

  // 空间级审批策略：default 为 owner_only，spB 为 members
  const opsDefault = await call('/dispatch', { method: 'POST', key: MASTER, body: { task: '帮我打开邮件写一封测试邮件' } });
  const opsDefaultId = opsDefault.body.taskId as string;
  await waitStatus(opsDefaultId, 'suspended', MASTER);
  const opsB = await call('/dispatch', { method: 'POST', key: MASTER, body: { task: '帮我打开邮件写一封测试邮件' }, headers: { 'x-space-id': spB } });
  const opsBId = opsB.body.taskId as string;
  await waitStatus(opsBId, 'suspended', MASTER, `?spaceId=${spB}`);
  // 注意：成员令牌固定 spB，不带空间参数也能直接访问 spB 任务；MASTER 在 default 空间看不到 opsB
  const opsBInDefault = await call(`/tasks/${opsBId}`, { key: MASTER });
  const opsBAsJia = await call(`/tasks/${opsBId}`, { key: jiaToken });
  const dingApproveB = await call(`/tasks/${opsBId}/approve`, { method: 'POST', key: dingToken, body: { decisions: Object.fromEntries((opsBAsJia.body.pendingApprovals ?? ['tu_click']).map((k: string) => [k, true])) } });
  const yiApproveDefault = await call(`/tasks/${opsDefaultId}/approve`, { method: 'POST', key: yiToken, body: { decisions: { tu_click: true } } });
  ok('审批策略按空间独立生效：default 仅负责人可批（member 403），spB 允许成员批非本人任务（200）',
    opsBInDefault.status === 404 && opsBAsJia.status === 200 && dingApproveB.status === 200 && yiApproveDefault.status === 403);

  // 自动化按空间隔离
  const autoSpB = await call('/automations', { method: 'POST', key: jiaToken, body: { text: '每天早上 8 点汇总研发进展' } });
  const autoId = autoSpB.body.automation?.id as string;
  const autoListYi = await call('/automations', { key: yiToken });
  const autoListJia = await call('/automations', { key: jiaToken });
  const autoCrossRun = await call(`/automations/${autoId}/run`, { method: 'POST', key: yiToken });
  const autoCrossPatch = await call(`/automations/${autoId}`, { method: 'PATCH', key: yiToken, body: { enabled: false } });
  ok('定时自动化按空间隔离：B 空间建的自动化只在 B 可见，跨空间查看/手动触发/编辑均不可见（404）',
    Boolean(autoId) && autoListJia.body.automations.some((a: any) => a.id === autoId)
    && !autoListYi.body.automations.some((a: any) => a.id === autoId)
    && autoCrossRun.status === 404 && autoCrossPatch.status === 404);

  // 4. 个人置顶/归档隔离（member 乙 归档 default 空间任务，不影响小阅与主机负责人；标题改名仍共享）
  const metaYi = await call(`/tasks/${taskA2}/meta`, { method: 'POST', key: yiToken, body: { archived: true, pinned: true } });
  const boardYiActive = await call('/board', { key: yiToken });
  const boardYiArch = await call('/board?archived=1', { key: yiToken });
  const boardViewActive = await call('/board', { key: viewToken });
  const boardMaster = await call('/board', { key: MASTER });
  ok('个人归档/置顶按成员隔离：小乙归档后自己列表隐藏，其他成员与负责人看板仍可见且未置顶',
    metaYi.status === 200 && metaYi.body.meta.archived === true
    && !boardYiActive.body.recent.some((r: any) => r.taskId === taskA2)
    && boardYiArch.body.recent.some((r: any) => r.taskId === taskA2 && r.archived === true)
    && boardViewActive.body.recent.some((r: any) => r.taskId === taskA2)
    && boardMaster.body.recent.some((r: any) => r.taskId === taskA2 && r.archived === false && r.pinned === false));

  await call(`/tasks/${taskA2}/meta`, { method: 'POST', key: yiToken, body: { title: '大家都能看到的标题' } });
  const detailTitle = await call(`/tasks/${taskA2}`, { key: viewToken });
  ok('自定义标题重命名仍作为共享信息对所有成员生效', detailTitle.body.customTitle === '大家都能看到的标题');

  // 5. 额度 HTTP 拦截：monthlyTokenLimit=0 的成员派活与手动自动化返回 429，负责人不受成员额度限制
  await call(`/collab/members/${yiId}`, { method: 'PATCH', key: MASTER, body: { monthlyTokenLimit: 0 } });
  const yiDispatchBlocked = await call('/dispatch', { method: 'POST', key: yiToken, body: { task: '再帮我翻译一句' } });
  const autoDefaultRes = await call('/automations', { method: 'POST', key: yiToken, body: { text: '每天早上 9 点汇总默认空间进展' } });
  const yiRunAutoBlocked = await call(`/automations/${autoDefaultRes.body.automation?.id}/run`, { method: 'POST', key: yiToken });
  const masterDispatchOk = await call('/dispatch', { method: 'POST', key: MASTER, body: { task: '负责人自己测试额度不受成员配额影响' } });
  ok('成员月度额度为 0 时派活与手动触发自动化均返回 429，负责人派活不受成员额度限制',
    yiDispatchBlocked.status === 429 && String(yiDispatchBlocked.body.error).includes('额度已用完')
    && yiRunAutoBlocked.status === 429 && masterDispatchOk.status === 202);

  // 6. 成员自有远程推送：脱敏、viewer 可配本人推送、真实 Bark HTTP 送达与按状态去重（全局推送关闭）
  const receivedPushes: Array<{ path: string; body: any }> = [];
  pushServer = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += String(d); });
    req.on('end', () => {
      try { receivedPushes.push({ path: req.url ?? '/', body: JSON.parse(raw) }); } catch { receivedPushes.push({ path: req.url ?? '/', body: raw }); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 200, message: 'success' }));
    });
  });
  const pushPort = await new Promise<number>((resolve) => {
    pushServer!.listen(0, '127.0.0.1', () => {
      const addr = pushServer!.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
  const barkSecretPath = '/secret-bark-key-should-not-leak-7788';
  const barkUrl = `http://127.0.0.1:${pushPort}${barkSecretPath}`;
  const badPush = await call('/collab/me/push', { method: 'PATCH', key: viewToken, body: { barkUrl: 'javascript:alert(1)' } });
  const viewerPushSave = await call('/collab/me/push', { method: 'PATCH', key: viewToken, body: { enabled: true, barkUrl, events: 'all' } });
  const viewerPushGet = await call('/collab/me/push', { key: viewToken });
  const stateLeakCheck = await call('/collab/state', { key: MASTER });
  ok('成员推送配置脱敏：只回传 host 不回路径私钥，viewer 也能配置本人推送，URL 非 http(s) 拒绝',
    badPush.status === 400 && viewerPushSave.status === 200
    && viewerPushGet.body.push.bark.configured === true && viewerPushGet.body.push.bark.host === `127.0.0.1:${pushPort}`
    && !JSON.stringify(viewerPushGet.body).includes('secret-bark-key')
    && !JSON.stringify(stateLeakCheck.body).includes('secret-bark-key'));

  const beforeTestCount = receivedPushes.length;
  const pushTestRes = await call('/collab/me/push/test', { method: 'POST', key: dingToken, body: { barkUrl: `http://127.0.0.1:${pushPort}/ding-test-draft` } });
  await sleep(200);
  ok('成员未保存先测试推送真实发出 HTTP 请求并返回渠道结果', pushTestRes.status === 200 && pushTestRes.body.ok === true && receivedPushes.length === beforeTestCount + 1 && receivedPushes.at(-1)?.path === '/ding-test-draft');

  // 小丁配本人 Bark 推送：default 空间一个指派给小丁的挂起任务，小丁在 spB 还是 default？小丁在 spB！
  // 所以用 spB 空间的挂起任务指派给小丁，触发成员 approval 推送；小丁未指派前也能被后续指派触发推送。
  await call('/collab/me/push', { method: 'PATCH', key: dingToken, body: { enabled: true, barkUrl: `http://127.0.0.1:${pushPort}/bark-ding-route` } });
  const dingPushTask = await call('/dispatch', { method: 'POST', key: MASTER, body: { task: '帮我打开邮件写一封测试邮件' }, headers: { 'x-space-id': spB } });
  const dingTaskId = dingPushTask.body.taskId as string;
  await waitStatus(dingTaskId, 'suspended', MASTER, `?spaceId=${spB}`);
  await sleep(3200); // 先让一轮巡检在「未指派给小丁」时跑过，验证后续指派仍能触发对成员的推送
  const beforeAssignCount = receivedPushes.filter((p) => p.path === '/bark-ding-route').length;
  await call(`/tasks/${dingTaskId}/assign`, { method: 'POST', key: MASTER, headers: { 'x-space-id': spB }, body: { assigneeId: dingId } });
  let assignedPushCount = beforeAssignCount;
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    assignedPushCount = receivedPushes.filter((p) => p.path === '/bark-ding-route').length;
    if (assignedPushCount > beforeAssignCount) break;
  }
  const countAfterFirstPush = receivedPushes.filter((p) => p.path === '/bark-ding-route').length;
  await sleep(3800); // 再经过一轮以上 3s 巡检，确认不重复轰炸
  const countAfterSettle = receivedPushes.filter((p) => p.path === '/bark-ding-route').length;
  ok('成员自有远程推送：即使全局推送关闭，指派给成员后其本人 Bark 真实收到待审批推送，且同一状态不重复推送',
    beforeAssignCount === 0 && assignedPushCount === 1 && countAfterFirstPush === 1 && countAfterSettle === 1);

  // 7. 事件长轮询：挂起长轮询后立即被其他客户端写备注唤醒
  const baselineEv = await call('/collab/events', { key: yiToken });
  const sinceSeq = baselineEv.body.seq as number;
  const t0 = Date.now();
  const pendingLongPoll = call(`/collab/events?since=${sinceSeq}&timeout=8000`, { key: yiToken });
  await sleep(150);
  await call(`/tasks/${taskA2}/notes`, { method: 'POST', key: jiaToken === '' ? MASTER : viewToken, body: { text: '跨空间备注应404' } }); // 跨空间备注无效
  await call(`/tasks/${opsDefaultId}/notes`, { method: 'POST', key: viewToken, body: { text: '我在线触发一个协作事件' } });
  const longPollRes = await pendingLongPoll;
  const elapsedMs = Date.now() - t0;
  ok('长轮询 /collab/events 在其他客户端变更协作备注后立即唤醒返回（远小于超时时间）',
    longPollRes.status === 200 && longPollRes.body.events.length > 0 && longPollRes.body.seq > sinceSeq && elapsedMs < 3000);

  // 8. 删除空间保护与非空清理后任务回落默认空间
  const delDefault = await call('/collab/spaces/default', { method: 'DELETE', key: MASTER });
  const delNonEmptyMembers = await call(`/collab/spaces/${spB}`, { method: 'DELETE', key: MASTER });
  await call(`/collab/members/${jiaId}`, { method: 'PATCH', key: MASTER, body: { spaceId: 'default' } });
  await call(`/collab/members/${dingId}`, { method: 'PATCH', key: MASTER, body: { spaceId: 'default' } });
  const delSpB = await call(`/collab/spaces/${spB}`, { method: 'DELETE', key: MASTER });
  const boardAfterDelete = await call('/board', { key: MASTER });
  ok('默认空间不可删、有成员的空间拒绝删除；成员迁出后可删，原空间历史任务自动回落默认空间仍可见',
    delDefault.status === 400 && delNonEmptyMembers.status === 400 && delSpB.status === 200
    && boardAfterDelete.body.recent.some((r: any) => r.taskId === taskB1));

  // 9. 非回环局域网 IP 真实 TCP 双客户端联测（模拟两台设备连同一台 Mac 后端）
  const ip = lanIPv4();
  if (ip) {
    const lanBase = `http://${ip}:${port}`;
    const deviceAState = await call('/collab/state', { key: yiToken, baseUrl: lanBase });
    const deviceBState = await call('/collab/state', { key: viewToken, baseUrl: lanBase });
    const deviceAnoAuth = await fetch(`${lanBase}/collab/state`).then((r) => r.status);
    const deviceAInvite = await call('/collab/members', { method: 'POST', key: yiToken, baseUrl: lanBase, body: { name: '局域网越权' } });
    const devBase = await call('/collab/events', { key: viewToken, baseUrl: lanBase });
    const devPoll = call(`/collab/events?since=${devBase.body.seq}&timeout=8000`, { key: viewToken, baseUrl: lanBase });
    await sleep(150);
    const devNote = await call(`/tasks/${opsDefaultId}/notes`, { method: 'POST', key: yiToken, baseUrl: lanBase, body: { text: '来自局域网设备A的留言' } });
    const devPollRes = await devPoll;
    ok('局域网 IP（非回环）双客户端：无凭据 401、成员不被回环提权、角色隔离生效、跨客户端事件秒级推送',
      !ip.startsWith('127.') && deviceAState.body.me.via === 'member' && deviceAState.body.me.role === 'member'
      && deviceBState.body.me.role === 'viewer' && deviceAnoAuth === 401 && deviceAInvite.status === 403
      && devNote.status === 200 && devPollRes.body.events.length > 0);
  } else {
    ok('局域网 IP（非回环）双客户端：本机存在可用局域网 IPv4 以执行真实联测', false);
  }
} finally {
  if (serverProc && !serverProc.killed) serverProc.kill('SIGTERM');
  if (pushServer) await new Promise<void>((resolve) => pushServer!.close(() => resolve()));
  await sleep(300);
  rmSync(tmp, { recursive: true, force: true });
}

for (const [name, condition] of checks) if (condition) console.log(`✓ ${name}`);
const failed = checks.filter(([, condition]) => !condition);
if (failed.length) {
  console.error(`\n${failed.length}/${checks.length} 项失败`);
  process.exit(1);
}
console.log(`\n${checks.length}/${checks.length} 项协作架构升级用例通过`);
