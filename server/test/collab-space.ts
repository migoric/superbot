/** 多人协作空间：隔离真实进程验证成员令牌、RBAC、审批归属与策略、认领/指派乐观锁、备注与令牌轮换停用。 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'superbot-collab-test-'));
const checks: Array<[string, boolean]> = [];
const ok = (name: string, condition: boolean): void => {
  checks.push([name, condition]);
  if (!condition) console.error(`  ✗ ${name}`);
};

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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const collabFile = join(tmp, 'data', 'collab.json');
const MASTER = 'host-master-key-123';
let proc: ChildProcess | null = null;

async function call(path: string, opts: { method?: string; key?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.key !== undefined ? { 'x-api-key': opts.key } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const body = await res.json() as any;
  return { status: res.status, body };
}

async function waitStatus(taskId: string, target: string): Promise<any> {
  for (let i = 0; i < 50; i++) {
    const r = await call(`/tasks/${taskId}`, { key: MASTER });
    if (r.body?.status === target) return r.body;
    await sleep(200);
  }
  throw new Error(`任务 ${taskId} 未等到状态 ${target}`);
}

try {
  const env = { ...process.env, PORT: String(port), SUPERDESK_HOST: '127.0.0.1', API_KEY: MASTER, AGENTIA_MOCK: '1', SUPERDESK_DATA_DIR: join(tmp, 'data'), SUPERDESK_EXPORT_DIR: join(tmp, 'exports'), SUPERDESK_COLLAB_FILE: collabFile };
  proc = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout?.on('data', (d) => { log += String(d); });
  proc.stderr?.on('data', (d) => { log += String(d); });
  let healthy = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) { healthy = true; break; } } catch { /* retry */ }
    await sleep(200);
  }
  if (!healthy) throw new Error(`协作测试服务未启动：${log}`);

  // 1. 成员创建、令牌哈希存证、主机身份
  const hostState = await call('/collab/state', { key: MASTER });
  ok('主密钥调用方识别为 owner 且来源为 master，默认审批策略为仅负责人', hostState.status === 200 && hostState.body.me.role === 'owner' && hostState.body.me.via === 'master' && hostState.body.workspace.approvalPolicy === 'owner_only');

  const linRes = await call('/collab/members', { method: 'POST', key: MASTER, body: { name: '林岚', role: 'member' } });
  const anRes = await call('/collab/members', { method: 'POST', key: MASTER, body: { name: '阿楠', role: 'viewer' } });
  const boRes = await call('/collab/members', { method: 'POST', key: MASTER, body: { name: '小博', role: 'member' } });
  ok('创建成员返回一次 sbt_ 完整令牌', linRes.status === 201 && linRes.body.token.startsWith('sbt_') && anRes.status === 201 && boRes.status === 201);
  const linId = linRes.body.member.id as string;
  const anId = anRes.body.member.id as string;
  const boId = boRes.body.member.id as string;
  let linToken = linRes.body.token as string;
  const anToken = anRes.body.token as string;
  const boToken = boRes.body.token as string;

  const listed = await call('/collab/state', { key: MASTER });
  ok('成员列表与落盘文件均不含完整 token，文件权限 0600',
    !JSON.stringify(listed.body).includes(linToken)
    && existsSync(collabFile)
    && !readFileSync(collabFile, 'utf8').includes(linToken)
    && (statSync(collabFile).mode & 0o777) === 0o600);

  const wrongFromLoop = await call('/collab/state', { key: 'totally-wrong-key' });
  ok('回环来源带错误非空密钥也一律 401，绝不静默升级为负责人', wrongFromLoop.status === 401);
  ok('无凭据请求在配置了主密钥时被拒', (await call('/collab/state')).status === 401);

  // 2. 角色越权矩阵
  const memberState = await call('/collab/state', { key: linToken });
  ok('成员令牌识别出本人身份与角色（即使来自本机回环）', memberState.body.me.id === linId && memberState.body.me.role === 'member' && memberState.body.me.via === 'member');

  const viewerBoard = await call('/board', { key: anToken });
  const viewerDispatch = await call('/dispatch', { method: 'POST', key: anToken, body: { task: '翻译 hello' } });
  const viewerSettings = await call('/settings/router', { key: anToken });
  ok('viewer 可看任务但不能派活或读模型密钥配置', viewerBoard.status === 200 && viewerDispatch.status === 403 && viewerSettings.status === 403);

  const memberInvite = await call('/collab/members', { method: 'POST', key: linToken, body: { name: '越权者', role: 'member' } });
  const memberRouterSave = await call('/settings/router', { method: 'PATCH', key: linToken, body: { model: 'hack', test: false } });
  const memberBackup = await call('/backup', { method: 'POST', key: linToken });
  const memberTrust = await call('/gateway/trust', { method: 'POST', key: linToken, body: { tool: 'screen_click', enabled: true } });
  ok('member 不能拉人、改模型配置、做全量备份或开全局放权（均 403）',
    memberInvite.status === 403 && memberRouterSave.status === 403 && memberBackup.status === 403 && memberTrust.status === 403);

  const normalTxt = join(tmp, 'normal-note.txt');
  writeFileSync(normalTxt, '普通项目说明文档');
  ok('member 与 viewer 均不能调用 /context/file 读本机文件，也不能读全量审计与记忆',
    (await call('/context/file', { method: 'POST', key: linToken, body: { path: normalTxt } })).status === 403
    && (await call('/context/file', { method: 'POST', key: anToken, body: { path: normalTxt } })).status === 403
    && (await call('/audit', { key: linToken })).status === 403
    && (await call('/audit', { key: anToken })).status === 403
    && (await call('/memory', { key: linToken })).status === 403
    && (await call('/memory', { key: anToken })).status === 403);

  mkdirSync(join(tmp, '.kube'), { recursive: true });
  writeFileSync(join(tmp, '.kube', 'config'), 'token: kube-secret-token-xyz');
  writeFileSync(join(tmp, 'data', 'router-config.json'), JSON.stringify({ apiKey: 'sk-secret-router-xyz' }));
  writeFileSync(join(tmp, 'data', 'remote-access.json'), JSON.stringify({ apiKey: 'sbp_secret_pairing_xyz' }));
  const readRouter = await call('/context/file', { method: 'POST', key: MASTER, body: { path: join(tmp, 'data', 'router-config.json') } });
  const readRemote = await call('/context/file', { method: 'POST', key: MASTER, body: { path: join(tmp, 'data', 'remote-access.json') } });
  const readKube = await call('/context/file', { method: 'POST', key: MASTER, body: { path: join(tmp, '.kube', 'config') } });
  const readNormal = await call('/context/file', { method: 'POST', key: MASTER, body: { path: normalTxt } });
  await sleep(100);
  const ownerAudit = await call('/audit', { key: MASTER });
  ok('敏感凭据文件与本服务密钥配置即使 owner 读也返回 400 且不泄露明文，普通文件可读并写审计',
    readRouter.status === 400 && !JSON.stringify(readRouter.body).includes('sk-secret-router-xyz')
    && readRemote.status === 400 && !JSON.stringify(readRemote.body).includes('sbp_secret_pairing_xyz')
    && readKube.status === 400 && !JSON.stringify(readKube.body).includes('kube-secret-token-xyz')
    && readNormal.status === 200 && String(readNormal.body.content).includes('普通项目说明文档')
    && (ownerAudit.body.events as any[]).some((e) => e.action === '读取上下文附件：normal-note.txt'));

  // 3. 成员派活 → 发起人记录 → 审批实名与策略
  const opsTask = await call('/dispatch', { method: 'POST', key: linToken, body: { task: '帮我打开邮件写一封测试邮件' } });
  const opsId = opsTask.body.taskId as string;
  const opsDetail = await call(`/tasks/${opsId}`, { key: anToken });
  ok('member 派活成功，详情透出发起人 memberId 与姓名', opsTask.status === 202 && opsDetail.body.collab.requesterId === linId && opsDetail.body.collab.requesterName === '林岚');

  await waitStatus(opsId, 'suspended');
  const approveByViewer = await call(`/tasks/${opsId}/approve`, { method: 'POST', key: anToken, body: { decisions: { tu_click: true } } });
  ok('viewer 不能审批（403）', approveByViewer.status === 403);

  const policyOwnerOnly = await call('/collab/workspace', { method: 'PATCH', key: MASTER, body: { approvalPolicy: 'owner_only' } });
  const memberBlockedApprove = await call(`/tasks/${opsId}/approve`, { method: 'POST', key: linToken, body: { decisions: { tu_click: true } } });
  ok('空间设为 owner_only 后 member 审批被 403 拦截', policyOwnerOnly.status === 200 && memberBlockedApprove.status === 403);

  await call('/collab/workspace', { method: 'PATCH', key: MASTER, body: { approvalPolicy: 'members' } });
  const selfApprove = await call(`/tasks/${opsId}/approve`, { method: 'POST', key: linToken, body: { decisions: { tu_click: true } } });
  const approveByBo = await call(`/tasks/${opsId}/approve`, { method: 'POST', key: boToken, body: { decisions: { tu_click: true } } });
  await sleep(300);
  const auditRes = await call('/audit', { key: MASTER });
  const approveEvent = (auditRes.body.events as any[]).find((e) => e.traceId === opsId && e.detail?.memberId === boId && e.detail?.decidedBy === '小博');
  ok('members 策略下发起人自审自己派出的任务仍 403，其他成员审批 200 且审计记录实名',
    selfApprove.status === 403 && approveByBo.status === 200 && Boolean(approveEvent));

  // 4. 认领 / 指派乐观锁 / 协作备注
  const textTask = await call('/dispatch', { method: 'POST', key: MASTER, body: { task: '把 hello 翻译成中文' } });
  const textId = textTask.body.taskId as string;
  const claim = await call(`/tasks/${textId}/claim`, { method: 'POST', key: linToken, body: {} });
  ok('成员认领任务成功并递增版本号', claim.status === 200 && claim.body.collab.assigneeId === linId && claim.body.collab.version === 1);

  const note = await call(`/tasks/${textId}/notes`, { method: 'POST', key: anToken, body: { text: '我补充一下术语背景' } });
  ok('viewer 可以添加协作备注并触发版本递增', note.status === 200 && note.body.collab.notesCount === 1 && note.body.collab.version === 2);

  const staleAssign = await call(`/tasks/${textId}/assign`, { method: 'POST', key: boToken, body: { assigneeId: boId, expectedVersion: 1 } });
  ok('用过期 expectedVersion 指派返回 409 并附当前真实协作状态', staleAssign.status === 409 && staleAssign.body.current?.assigneeId === linId && staleAssign.body.current?.version === 2);

  const goodAssign = await call(`/tasks/${textId}/assign`, { method: 'POST', key: MASTER, body: { assigneeId: boId, expectedVersion: 2 } });
  ok('携带最新版本号指派成功', goodAssign.status === 200 && goodAssign.body.collab.assigneeName === '小博' && goodAssign.body.collab.version === 3);

  const badAssignee = await call(`/tasks/${textId}/assign`, { method: 'POST', key: MASTER, body: { assigneeId: 'mb_not_exist' } });
  const longNote = await call(`/tasks/${textId}/notes`, { method: 'POST', key: anToken, body: { text: 'x'.repeat(1001) } });
  ok('指派不存在的成员与超长备注均返回 400', badAssignee.status === 400 && longNote.status === 400);

  const detailAfter = await call(`/tasks/${textId}`, { key: linToken });
  const boardAfter = await call('/board', { key: anToken });
  const boardItem = (boardAfter.body.recent as any[]).find((t) => t.taskId === textId);
  ok('任务详情含完整备注作者与正文，看板列表含负责人姓名',
    detailAfter.body.collab.notes[0]?.authorName === '阿楠'
    && boardItem?.collab?.assigneeName === '小博');

  // 4.5 姓名查重、改名同步与自动化发起人归属
  const dupMember = await call('/collab/members', { method: 'POST', key: MASTER, body: { name: '林岚', role: 'member' } });
  const dupOwnerName = await call('/collab/members', { method: 'POST', key: MASTER, body: { name: '主机负责人', role: 'viewer' } });
  const dupRename = await call(`/collab/members/${boId}`, { method: 'PATCH', key: MASTER, body: { name: '林岚' } });
  const dupOwnerPatch = await call('/collab/workspace', { method: 'PATCH', key: MASTER, body: { ownerName: '林岚' } });
  ok('成员重名、与负责人同名、改名撞名、负责人改到成员名均返回 400',
    dupMember.status === 400 && dupOwnerName.status === 400 && dupRename.status === 400 && dupOwnerPatch.status === 400);

  const okRename = await call(`/collab/members/${boId}`, { method: 'PATCH', key: MASTER, body: { name: '小博二号' } });
  const boardRenamed = await call('/board', { key: anToken });
  const renamedItem = (boardRenamed.body.recent as any[]).find((t) => t.taskId === textId);
  ok('改名成功后列表负责人实时解析为新姓名',
    okRename.status === 200 && okRename.body.member.name === '小博二号' && renamedItem?.collab?.assigneeName === '小博二号');

  const autoCreate = await call('/automations', { method: 'POST', key: boToken, body: { schedule: { freq: 'daily', hour: 9, minute: 15 }, title: '每天汇总项目进展' } });
  const autoRun = await call(`/automations/${autoCreate.body.automation.id}/run`, { method: 'POST', key: boToken });
  const autoTaskDetail = await call(`/tasks/${autoRun.body.taskId}`, { key: MASTER });
  ok('成员手动触发自动化建的任务发起人记为该成员，自动化本身记录创建人',
    autoCreate.status === 201 && autoCreate.body.automation.createdByName === '小博二号'
    && autoRun.status === 202 && autoTaskDetail.body.collab?.requesterId === boId && autoTaskDetail.body.collab?.requesterName === '小博二号');

  // 5. 轮换、停用、移除令牌立即生效
  const rotated = await call(`/collab/members/${linId}/rotate`, { method: 'POST', key: MASTER });
  const oldTokenCall = await call('/collab/state', { key: linToken });
  const newTokenCall = await call('/collab/state', { key: rotated.body.token });
  ok('轮换令牌后旧 token 立即 401、新 token 正常可用', rotated.status === 200 && oldTokenCall.status === 401 && newTokenCall.status === 200);
  linToken = rotated.body.token;

  await call(`/collab/members/${linId}`, { method: 'PATCH', key: MASTER, body: { active: false } });
  const disabledCall = await call('/collab/state', { key: linToken });
  ok('停用成员后其令牌立即返回 403', disabledCall.status === 403);

  const delBo = await call(`/collab/members/${boId}`, { method: 'DELETE', key: MASTER });
  ok('移除成员后其令牌立即返回 401', delBo.status === 200 && (await call('/collab/state', { key: boToken })).status === 401);
} finally {
  if (proc && !proc.killed) proc.kill('SIGTERM');
  await sleep(300);
  rmSync(tmp, { recursive: true, force: true });
}

for (const [name, condition] of checks) if (condition) console.log(`✓ ${name}`);
const failed = checks.filter(([, condition]) => !condition);
if (failed.length) {
  console.error(`\n${failed.length}/${checks.length} 项失败`);
  process.exit(1);
}
console.log(`\n${checks.length}/${checks.length} 项多人协作空间用例通过`);
