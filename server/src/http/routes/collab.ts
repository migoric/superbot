/**
 * 协作空间、成员、成员推送与任务协作（认领/指派/备注）路由。
 */
import type { HttpServices } from '../services.js';
import {
  addTaskNote, assignTask, claimTask, collabSnapshotFor, createMember, createSpace, deleteSpace,
  draftPushProfileForTest, getMyPushSettings, getSpace, listSpacesFor, memberPushProfile,
  removeMember, rotateMemberToken, syncCollabUsage, updateMember, updateMyPushSettings,
  updateSpace, updateWorkspace,
} from '../../collab/collab-store.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { runtime } from '../../runtime/index.js';
import { sendRemoteMessages } from '../../settings/remote-notify.js';
import { titleOfRecord } from '../../bots/hive.js';
import { flushCollabEventWaiters, waitCollabEvents, publishCollabEvent } from '../../collab/collab-events.js';
import { taskSpaceOfRecord } from '../../tasks/task-space.js';

const pushTestTimestamps = new Map<string, number[]>();

export function createCollabRoutes(s: HttpServices): RouteDef[] {
  const { runner } = s;
  return [
  {
    method: 'GET',
    pattern: '/collab/state',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      try {
      syncCollabUsage((await runner.list()) as unknown as Array<Record<string, unknown>>);
      } catch { /* 计量快照异常不影响协作状态读取 */ }
      return json(res, 200, collabSnapshotFor(identity, spaceId));
    },
  },
  {
    method: 'GET',
    pattern: '/collab/events',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const batchPromise = waitCollabEvents(url.searchParams.get('since'), url.searchParams.get('timeout'), { spaceId });
      let onClose: (() => void) | null = null;
      const closed = new Promise<'closed'>((resolve) => {
      if (req.closed || res.writableEnded) {
        resolve('closed');
        return;
      }
      onClose = () => resolve('closed');
      req.once('close', onClose);
      });
      try {
      const winner = await Promise.race([
        batchPromise.then((b) => ({ type: 'batch' as const, b })),
        closed.then(() => ({ type: 'closed' as const })),
      ]);
      if (winner.type === 'closed' || res.writableEnded) return;
      return json(res, 200, winner.b);
      } finally {
      if (onClose) req.removeListener('close', onClose);
      }
    },
  },
  {
    method: 'GET',
    pattern: '/collab/spaces',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      return json(res, 200, { spaces: listSpacesFor(identity, spaceId), activeSpaceId: spaceId });
    },
  },
  {
    method: 'POST',
    pattern: '/collab/spaces',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      try {
      const space = createSpace(await readBody(req));
      runtime().audit.append({
        traceId: space.id, actor: 'human', action: `新建协作空间「${space.name}」`, decision: 'record',
        detail: { spaceId: space.id, by: identity.name, byMemberId: identity.id },
      });
      publishCollabEvent('collab');
      return json(res, 201, { space });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'GET',
    pattern: '/collab/me/push',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      return json(res, 200, { push: getMyPushSettings(identity.id) });
    },
  },
  {
    method: 'PATCH',
    pattern: '/collab/me/push',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      try {
      const push = updateMyPushSettings(identity.id, await readBody(req));
      runtime().audit.append({
        traceId: `push:${identity.id}`, actor: 'human', action: `更新本人远程推送设置（${identity.name}）`, decision: 'record',
        detail: { memberId: identity.id, enabled: push.enabled, bark: push.bark.configured, wechat: push.wechat.configured, webhook: push.webhook.configured },
      });
      return json(res, 200, { ok: true, push });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'POST',
    pattern: '/collab/me/push/test',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const nowMs = Date.now();
      const recentTimes = (pushTestTimestamps.get(identity.id) ?? []).filter((t) => nowMs - t < 60_000);
      if (recentTimes.length >= 6) return json(res, 429, { error: '测试推送太频繁，请一分钟后再试' });
      recentTimes.push(nowMs);
      pushTestTimestamps.set(identity.id, recentTimes);
      try {
      const draft = draftPushProfileForTest(identity.id, await readBody(req));
      if (!draft.barkUrl && !draft.wechatWebhook && !draft.webhookUrl) {
        return json(res, 400, { error: '请先填写至少一个推送地址再发送测试' });
      }
      const r = await sendRemoteMessages('SuperBot：成员推送测试', `${identity.name} 的成员专属推送通道已连通`, draft);
      runtime().audit.append({
        traceId: `push-test:${Date.now().toString(36)}`, actor: 'human', action: `测试成员自有远程推送（${identity.name}）`, decision: r.ok ? 'record' : 'deny',
        detail: { memberId: identity.id, ok: r.ok, results: r.results.map((x) => ({ channel: x.channel, ok: x.ok, status: x.status })) },
      });
      return json(res, r.ok ? 200 : 502, { ok: r.ok, results: r.results });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'PATCH',
    pattern: '/collab/workspace',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      try {
      const workspace = updateWorkspace(await readBody(req));
      publishCollabEvent('collab');
      runtime().audit.append({
        traceId: `collab:${Date.now().toString(36)}`, actor: 'human', action: '更新协作空间设置', decision: 'record',
        detail: { workspace: workspace as unknown as Record<string, unknown>, by: identity.name },
      });
      return json(res, 200, { ok: true, workspace });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'POST',
    pattern: '/collab/members',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      try {
      const created = createMember(await readBody(req));
      publishCollabEvent('member');
      runtime().audit.append({
        traceId: created.member.id, actor: 'human', action: `添加协作成员「${created.member.name}」（${created.member.role}）`, decision: 'record',
        detail: { memberId: created.member.id, role: created.member.role, by: identity.name },
      });
      return json(res, 201, { member: created.member, token: created.token });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: ['PATCH', 'DELETE'],
    pattern: '/collab/spaces/:id',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const targetSpaceId = params.id;
      try {
      if (req.method === 'DELETE') {
        deleteSpace(targetSpaceId);
        runtime().audit.append({
          traceId: targetSpaceId, actor: 'human', action: `删除协作空间 ${targetSpaceId}（任务归入默认空间）`, decision: 'deny',
          detail: { spaceId: targetSpaceId, by: identity.name },
        });
        publishCollabEvent('collab');
        return json(res, 200, { ok: true });
      }
      const space = updateSpace(targetSpaceId, await readBody(req));
      runtime().audit.append({
        traceId: space.id, actor: 'human', action: `更新协作空间「${space.name}」`, decision: 'record',
        detail: { spaceId: space.id, approvalPolicy: space.approvalPolicy, by: identity.name },
      });
      publishCollabEvent('collab');
      return json(res, 200, { space });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'DELETE',
    pattern: '/collab/members/:id',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      try {
        removeMember(params.id);
        publishCollabEvent('member');
        runtime().audit.append({ traceId: params.id, actor: 'human', action: `移除协作成员 ${params.id}`, decision: 'deny', detail: { by: identity.name } });
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'PATCH',
    pattern: '/collab/members/:id',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      try {
        const member = updateMember(params.id, await readBody(req));
        publishCollabEvent('member');
        runtime().audit.append({ traceId: params.id, actor: 'human', action: `更新协作成员「${member.name}」权限（${member.role}）`, decision: 'record', detail: { role: member.role, active: member.active, by: identity.name } });
        return json(res, 200, { member });
      } catch (e) {
        return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'POST',
    pattern: '/collab/members/:id/rotate',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      try {
        const rotated = rotateMemberToken(params.id);
        publishCollabEvent('member');
        runtime().audit.append({ traceId: params.id, actor: 'human', action: `轮换协作成员「${rotated.member.name}」令牌`, decision: 'record', detail: { by: identity.name } });
        return json(res, 200, { member: rotated.member, token: rotated.token });
      } catch (e) {
        return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'POST',
    pattern: '/tasks/:id/claim',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const kind: string = 'claim';
      const taskId = params.id;

      const cur = await runner.poll(taskId);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const body = await readBody(req);
      if (kind === 'claim') {
      const result = claimTask(taskId, identity, body.expectedVersion);
      if (!result.ok) return json(res, result.status, { error: result.error, current: result.current });
      publishCollabEvent('collab', taskId);
      runtime().audit.append({ traceId: taskId, actor: 'human', action: `认领任务：${identity.name}`, decision: 'record', detail: { memberId: identity.id, memberName: identity.name } });
      return json(res, 200, { ok: true, collab: result.value });
      }
      if (kind === 'assign') {
      const rawAssignee = body.assigneeId;
      if (rawAssignee !== null && typeof rawAssignee !== 'string') return json(res, 400, { error: 'assigneeId 必须是成员 ID 或 null' });
      const result = assignTask(taskId, rawAssignee === undefined ? null : rawAssignee, body.expectedVersion);
      if (!result.ok) return json(res, result.status, { error: result.error, current: result.current });
      publishCollabEvent('collab', taskId);
      const assigneeId = result.value.assigneeId;
      const awaitingHumanApproval =
        cur.status === 'suspended' && (cur as { suspendedReason?: unknown }).suspendedReason !== 'timer';
      if (assigneeId && assigneeId !== identity.id && !awaitingHumanApproval) {
        void (async () => {
          try {
            const prof = memberPushProfile(assigneeId);
            if (!prof.enabled) return;
            const t = titleOfRecord(cur as unknown as Record<string, unknown>).slice(0, 80);
            await sendRemoteMessages(`SuperBot：有任务指派给你`, `${identity.name} 把「${t}」指派给 ${result.value.assigneeName ?? prof.name}，打开 SuperBot 看板查看与处理。`, prof.cfg);
          } catch { /* 指派提醒失败不阻断指派操作 */ }
        })();
      }
      runtime().audit.append({ traceId: taskId, actor: 'human', action: `指派任务（负责人 ${result.value.assigneeName ?? '未指派'}）`, decision: 'record', detail: { by: identity.id, assigneeId: result.value.assigneeId } });
      return json(res, 200, { ok: true, collab: result.value });
      }
      const result = addTaskNote(taskId, identity, typeof body.text === 'string' ? body.text : '');
      if (!result.ok) return json(res, result.status, { error: result.error });
      publishCollabEvent('collab', taskId);
      runtime().audit.append({ traceId: taskId, actor: 'human', action: `${identity.name} 添加协作备注`, decision: 'record', detail: { memberId: identity.id, memberName: identity.name } });
      return json(res, 200, { ok: true, collab: result.value });
    },
  },
  {
    method: 'POST',
    pattern: '/tasks/:id/assign',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const kind: string = 'assign';
      const taskId = params.id;

      const cur = await runner.poll(taskId);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const body = await readBody(req);
      if (kind === 'claim') {
      const result = claimTask(taskId, identity, body.expectedVersion);
      if (!result.ok) return json(res, result.status, { error: result.error, current: result.current });
      publishCollabEvent('collab', taskId);
      runtime().audit.append({ traceId: taskId, actor: 'human', action: `认领任务：${identity.name}`, decision: 'record', detail: { memberId: identity.id, memberName: identity.name } });
      return json(res, 200, { ok: true, collab: result.value });
      }
      if (kind === 'assign') {
      const rawAssignee = body.assigneeId;
      if (rawAssignee !== null && typeof rawAssignee !== 'string') return json(res, 400, { error: 'assigneeId 必须是成员 ID 或 null' });
      const result = assignTask(taskId, rawAssignee === undefined ? null : rawAssignee, body.expectedVersion);
      if (!result.ok) return json(res, result.status, { error: result.error, current: result.current });
      publishCollabEvent('collab', taskId);
      const assigneeId = result.value.assigneeId;
      const awaitingHumanApproval =
        cur.status === 'suspended' && (cur as { suspendedReason?: unknown }).suspendedReason !== 'timer';
      if (assigneeId && assigneeId !== identity.id && !awaitingHumanApproval) {
        void (async () => {
          try {
            const prof = memberPushProfile(assigneeId);
            if (!prof.enabled) return;
            const t = titleOfRecord(cur as unknown as Record<string, unknown>).slice(0, 80);
            await sendRemoteMessages(`SuperBot：有任务指派给你`, `${identity.name} 把「${t}」指派给 ${result.value.assigneeName ?? prof.name}，打开 SuperBot 看板查看与处理。`, prof.cfg);
          } catch { /* 指派提醒失败不阻断指派操作 */ }
        })();
      }
      runtime().audit.append({ traceId: taskId, actor: 'human', action: `指派任务（负责人 ${result.value.assigneeName ?? '未指派'}）`, decision: 'record', detail: { by: identity.id, assigneeId: result.value.assigneeId } });
      return json(res, 200, { ok: true, collab: result.value });
      }
      const result = addTaskNote(taskId, identity, typeof body.text === 'string' ? body.text : '');
      if (!result.ok) return json(res, result.status, { error: result.error });
      publishCollabEvent('collab', taskId);
      runtime().audit.append({ traceId: taskId, actor: 'human', action: `${identity.name} 添加协作备注`, decision: 'record', detail: { memberId: identity.id, memberName: identity.name } });
      return json(res, 200, { ok: true, collab: result.value });
    },
  },
  {
    method: 'POST',
    pattern: '/tasks/:id/notes',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const kind: string = 'notes';
      const taskId = params.id;

      const cur = await runner.poll(taskId);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const body = await readBody(req);
      if (kind === 'claim') {
      const result = claimTask(taskId, identity, body.expectedVersion);
      if (!result.ok) return json(res, result.status, { error: result.error, current: result.current });
      publishCollabEvent('collab', taskId);
      runtime().audit.append({ traceId: taskId, actor: 'human', action: `认领任务：${identity.name}`, decision: 'record', detail: { memberId: identity.id, memberName: identity.name } });
      return json(res, 200, { ok: true, collab: result.value });
      }
      if (kind === 'assign') {
      const rawAssignee = body.assigneeId;
      if (rawAssignee !== null && typeof rawAssignee !== 'string') return json(res, 400, { error: 'assigneeId 必须是成员 ID 或 null' });
      const result = assignTask(taskId, rawAssignee === undefined ? null : rawAssignee, body.expectedVersion);
      if (!result.ok) return json(res, result.status, { error: result.error, current: result.current });
      publishCollabEvent('collab', taskId);
      const assigneeId = result.value.assigneeId;
      const awaitingHumanApproval =
        cur.status === 'suspended' && (cur as { suspendedReason?: unknown }).suspendedReason !== 'timer';
      if (assigneeId && assigneeId !== identity.id && !awaitingHumanApproval) {
        void (async () => {
          try {
            const prof = memberPushProfile(assigneeId);
            if (!prof.enabled) return;
            const t = titleOfRecord(cur as unknown as Record<string, unknown>).slice(0, 80);
            await sendRemoteMessages(`SuperBot：有任务指派给你`, `${identity.name} 把「${t}」指派给 ${result.value.assigneeName ?? prof.name}，打开 SuperBot 看板查看与处理。`, prof.cfg);
          } catch { /* 指派提醒失败不阻断指派操作 */ }
        })();
      }
      runtime().audit.append({ traceId: taskId, actor: 'human', action: `指派任务（负责人 ${result.value.assigneeName ?? '未指派'}）`, decision: 'record', detail: { by: identity.id, assigneeId: result.value.assigneeId } });
      return json(res, 200, { ok: true, collab: result.value });
      }
      const result = addTaskNote(taskId, identity, typeof body.text === 'string' ? body.text : '');
      if (!result.ok) return json(res, result.status, { error: result.error });
      publishCollabEvent('collab', taskId);
      runtime().audit.append({ traceId: taskId, actor: 'human', action: `${identity.name} 添加协作备注`, decision: 'record', detail: { memberId: identity.id, memberName: identity.name } });
      return json(res, 200, { ok: true, collab: result.value });
    },
  },
  ];
}
