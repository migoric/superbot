/**
 * 看板聚合、任务详情/取消/元数据/审批/改动 diff/导出、项目与起手式路由。
 */
import type { HttpServices } from '../services.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { readFileSync } from 'node:fs';
import { runtime } from '../../runtime/index.js';
import {
  DEFAULT_SPACE_ID, HOST_OWNER_ID, memberMetaFor, updateMemberMeta, taskCollabDetail, taskCollabSummary, canApproveByPolicy,
} from '../../collab/collab-store.js';
import { publishCollabEvent } from '../../collab/collab-events.js';
import { titleOfRecord } from '../../bots/hive.js';
import { TEMPLATES } from '../../router/routing.js';
import { mockContinue } from '../../mock.js';
import { taskMetaView, updateTaskMeta, mockTaskIdSet } from '../../tasks/task-meta.js';
import { abortChildrenForTask } from '../../tasks/live.js';
import { withMeta, stripTraceView as stripTrace } from '../../tasks/view-helpers.js';
import { deliberationViewForRecord } from '../../router/deliberate.js';
import { getCodingRun } from '../../coding/coding-runs.js';
import { buildTaskMarkdown, saveTaskExport } from '../../tasks/export-backup.js';
import { safeRelativePath } from '../../coding/git-inspect.js';
import { taskSpaceOfRecord, isMockRecord } from '../../tasks/task-space.js';
import { toBoardSummary } from '../../protocol/conformance.js';

function matchesBoardQuery(r: Record<string, unknown>, customTitle: string | undefined, q: string): boolean {
  if (String(customTitle ?? '').toLowerCase().includes(q) || titleOfRecord(r).toLowerCase().includes(q)) return true;
  const res = r.result as { finalText?: unknown } | undefined;
  if (typeof res?.finalText === 'string' && res.finalText.toLowerCase().includes(q)) return true;
  const spec = r.spec as { messages?: Array<{ content?: unknown }> } | undefined;
  return (spec?.messages ?? []).some((m) => {
    if (typeof m.content === 'string') return m.content.toLowerCase().includes(q);
    if (Array.isArray(m.content)) {
      return m.content.some((b) => {
        if (b && typeof b === 'object' && 'text' in b) return String((b as { text?: unknown }).text ?? '').toLowerCase().includes(q);
        if (b && typeof b === 'object' && 'input' in b) return JSON.stringify((b as { input?: unknown }).input).toLowerCase().includes(q);
        return false;
      });
    }
    return false;
  });
}

export function createTaskRoutes(s: HttpServices): RouteDef[] {
  const { runner, trustApprover, mock: MOCK, projectRefs } = s;
  return [
  {
    method: 'GET',
    pattern: '/board',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
              const includeMock = url.searchParams.get('includeMock') === '1';
              const archivedOnly = url.searchParams.get('archived') === '1';
              const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
              const mockSet = MOCK ? new Set<string>() : mockTaskIdSet();
              const rawRecords = (await runner.list()) as unknown as Array<Record<string, unknown>>;

              // 读路径优化：先按轻量字段（mock/space/status/归档）筛选，只对过滤后页项与待批项做重投影（stripTrace/collab/deliberation）
              const isOwner = identity.id === HOST_OWNER_ID;
              const leanPool: Array<{ rec: Record<string, unknown>; archived: boolean; pinned: boolean }> = [];
              const suspendedRecs: Array<Record<string, unknown>> = [];
              for (const r of rawRecords) {
                if (!includeMock && isMockRecord(r, mockSet)) continue;
                if (taskSpaceOfRecord(r) !== spaceId) continue;
                if (r.status === 'suspended') suspendedRecs.push(r);
                const baseMeta = taskMetaView(String(r.taskId ?? ''));
                const meta = isOwner
                  ? baseMeta
                  : memberMetaFor(identity.id, String(r.taskId ?? ''), { archived: baseMeta.archived, pinned: baseMeta.pinned });
                if (archivedOnly ? !meta.archived : meta.archived) continue;
                leanPool.push({ rec: r, archived: meta.archived, pinned: meta.pinned });
              }
              const projectView = (r: Record<string, unknown>): Record<string, unknown> => {
                const clean = stripTrace(r, true, identity.id);
                const delib = deliberationViewForRecord(r);
                const withCollab: Record<string, unknown> = { ...clean, collab: taskCollabSummary(String(r.taskId ?? '')) };
                return delib ? { ...withCollab, deliberation: delib } : withCollab;
              };
              // 待批提醒不受归档筛选影响（归档里的待批任务也必须冒出来拍板）
              const needsAction = suspendedRecs.map(projectView);
              const totalAfterArchive = leanPool.length;
              const filteredLean = q
                ? leanPool.filter((x) => matchesBoardQuery(x.rec, taskMetaView(String(x.rec.taskId ?? '')).customTitle, q))
                : leanPool;
              // 置顶优先，再按 createdAt 从新到旧
              filteredLean.sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(b.rec.createdAt ?? 0) - Number(a.rec.createdAt ?? 0));
              const rawLimit = Number(url.searchParams.get('limit') ?? 30);
              const rawOffset = Number(url.searchParams.get('offset') ?? 0);
              const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 30;
              const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
              const pageItems = filteredLean.slice(offset, offset + limit).map((x) => projectView(x.rec));
              json(res, 200, {
      summary: toBoardSummary({ total: totalAfterArchive, filteredTotal: filteredLean.length, inFlight: runner.inFlight, needsAction: needsAction.length }),
                needsAction,
                recent: pageItems,
                hasMore: offset + limit < filteredLean.length,
              });
              return;
    },
  },
  {
    method: 'GET',
    pattern: '/tasks/:id',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      trustApprover.poke();
      const rec = await runner.poll(params.id);
      if (!rec || taskSpaceOfRecord(rec as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const full = url.searchParams.get('full') === '1';
      const base = full ? withMeta(rec as unknown as Record<string, unknown>, identity.id) : stripTrace(rec as unknown as Record<string, unknown>, false, identity.id);
      const delib = deliberationViewForRecord(rec);
      json(res, 200, { ...(delib ? { ...base, deliberation: delib } : base), collab: taskCollabDetail(rec.taskId) });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/tasks/:id/cancel',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const id = decodeURIComponent(params.id);
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      if (cur.status === 'succeeded' || cur.status === 'failed' || cur.status === 'cancelled') {
      return json(res, 200, { ...withMeta(cur as unknown as Record<string, unknown>, identity.id), alreadyFinished: true });
      }
      try {
      const rec = await runner.cancel(id);
      abortChildrenForTask(id);
      runtime().audit.append({
        traceId: id,
        actor: 'human',
        action: `取消任务：${titleOfRecord(cur as unknown as Record<string, unknown>).slice(0, 48)}`,
        decision: 'deny',
        level: 'L1',
        detail: { previousStatus: cur.status, memberId: identity.id, memberName: identity.name },
      });
      publishCollabEvent('board', id);
      return json(res, 200, stripTrace(rec as unknown as Record<string, unknown>, false, identity.id));
      } catch (e) {
      const st = (e as { status?: number }).status;
      if (st === 409) {
        // 取消收尾途中任务刚好自己跑完了：回读真实终态，幂等返回
        const again = await runner.poll(id);
        if (again && (again.status === 'succeeded' || again.status === 'failed' || again.status === 'cancelled')) {
          return json(res, 200, { ...withMeta(again as unknown as Record<string, unknown>, identity.id), alreadyFinished: true });
        }
      }
      throw e;
      }
    },
  },
  {
    method: 'POST',
    pattern: '/tasks/:id/meta',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const id = decodeURIComponent(params.id);
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const body = await readBody(req);
      let meta: { customTitle?: string; archived: boolean; pinned: boolean };
      if (identity.id === HOST_OWNER_ID) {
      meta = updateTaskMeta(id, body);
      } else {
      if (body.title !== undefined) updateTaskMeta(id, { title: body.title });
      try {
        const personal = updateMemberMeta(identity.id, id, {
          ...(body.archived !== undefined ? { archived: body.archived } : {}),
          ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
        });
        meta = { ...taskMetaView(id), ...personal };
      } catch (e) {
        return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      }
      publishCollabEvent('meta', id);
      runtime().audit.append({
      traceId: id,
      actor: 'human',
      action: `${meta.archived ? '归档' : meta.pinned ? '置顶/更新' : '整理'}任务：${titleOfRecord(cur as unknown as Record<string, unknown>).slice(0, 36)}`,
      decision: 'record',
      detail: { meta: meta as unknown as Record<string, unknown>, memberId: identity.id, memberName: identity.name },
      });
      return json(res, 200, { ok: true, meta });
    },
  },
  {
    method: 'POST',
    pattern: '/tasks/:id/approve',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const approveTaskId = decodeURIComponent(params.id);
      const before = await runner.poll(approveTaskId);
      if (!before || taskSpaceOfRecord(before as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const policyCheck = canApproveByPolicy(identity, approveTaskId);
      if (!policyCheck.ok) return json(res, policyCheck.status, { error: policyCheck.error });
      const body = await readBody(req);
      // 面板/手机传 { "tu_1": true }；转成 agentia 的 { approved: boolean }
      const raw = (body.decisions ?? {}) as Record<string, boolean>;
      const reason = typeof body.reason === 'string' && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
      const decisions: Record<string, { approved: boolean; reason?: string }> = {};
      for (const [id, allow] of Object.entries(raw)) {
      decisions[id] = { approved: Boolean(allow), ...(!allow && reason ? { reason } : {}) };
      }
      const decidedBy = identity.via === 'member' ? identity.name : (typeof body.decidedBy === 'string' ? body.decidedBy : 'phone');
      if (MOCK) mockContinue(); // 续跑直接给终局回复（脚本最后一项）
      const rec = await runner.approve(approveTaskId, decisions, {
      decidedBy,
      });
      const approvedCount = Object.values(decisions).filter((d) => d.approved).length;
      const rejectedCount = Object.values(decisions).filter((d) => !d.approved).length;
      const decidedIds = Object.entries(decisions).map(([id, d]) => `${id}:${d.approved ? 'yes' : 'no'}`).join(',');
      runtime().audit.append({
      traceId: params.id,
      actor: 'human',
      action: `${approvedCount > 0 ? `批准 ${approvedCount} 项` : ''}${approvedCount > 0 && rejectedCount > 0 ? '、' : ''}${rejectedCount > 0 ? `拒绝 ${rejectedCount} 项` : ''}操作${reason ? `（附意见：${reason}）` : ''}（${identity.name}）`,
      decision: rejectedCount > 0 ? 'deny' : 'allow',
      detail: { decidedBy, memberId: identity.id, memberName: identity.name, decidedIds, taskBeforeStatus: before?.status ?? 'unknown' },
      });
      publishCollabEvent('board', approveTaskId);
      json(res, 200, stripTrace(rec as unknown as Record<string, unknown>, false, identity.id));
      return;
    },
  },
  {
    method: 'GET',
    pattern: '/tasks/:id/changes',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const chId = decodeURIComponent(params.id);
      const chTask = await runner.poll(chId);
      if (!chTask || taskSpaceOfRecord(chTask as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const runRec = getCodingRun(chId);
      if (!runRec) return json(res, 200, { available: false, files: [] });
      json(res, 200, {
      available: true,
      cwd: runRec.git.cwd,
      isGit: runRec.git.isGit,
      engine: runRec.engine,
      mode: runRec.mode,
      collectedAt: runRec.git.collectedAt,
      files: runRec.git.files,
      });
      return;
    },
  },
  {
    method: 'GET',
    pattern: '/tasks/:id/diff',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const fileParam = url.searchParams.get('file') ?? '';
      const safe = safeRelativePath(fileParam);
      if (!safe) return json(res, 400, { error: '非法文件路径' });
      const diffTaskId = decodeURIComponent(params.id);
      const diffTask = await runner.poll(diffTaskId);
      if (!diffTask || taskSpaceOfRecord(diffTask as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const runRec = getCodingRun(diffTaskId);
      if (!runRec) return json(res, 404, { error: '该任务没有保存编程改动快照' });
      return json(res, 200, { file: safe, diff: runRec.git.diffs[safe] ?? '（该文件超出快照容量或未被跟踪为文本，未保存 diff 正文）' });
    },
  },
  {
    method: ['GET', 'POST'],
    pattern: '/tasks/:id/export',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const id = decodeURIComponent(params.id);
      const rec = await runner.poll(id);
      if (!rec || taskSpaceOfRecord(rec as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const full = withMeta(rec as unknown as Record<string, unknown>, identity.id) as Record<string, unknown>;
      const delib = deliberationViewForRecord(full);
      const view = delib ? { ...full, deliberation: delib } : full;
      if (req.method === 'POST') {
      const saved = saveTaskExport(view);
      runtime().audit.append({
        traceId: id,
        actor: 'human',
        action: '导出任务 Markdown 成品',
        decision: 'record',
        detail: { taskId: id, filename: saved.filename },
      });
      return json(res, 200, saved);
      }
      const markdown = buildTaskMarkdown(view);
      const filename = `superbot-${id.replace(/[^a-zA-Z0-9_-]/g, '') || 'task'}.md`;
      const payload = Buffer.from(markdown, 'utf8');
      res.writeHead(200, {
      'content-type': 'text/markdown; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'content-length': String(payload.length),
      });
      res.end(payload);
      return;
    },
  },
  {
    method: 'GET',
    pattern: '/projects',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      return json(res, 200, { projects: projectRefs() });
    },
  },
  {
    method: 'GET',
    pattern: '/suggestions',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const mockSet = MOCK ? new Set<string>() : mockTaskIdSet();
      const records = (await runner.list()) as unknown as Array<Record<string, unknown>>;
      const recent = records
      .filter((r) => !isMockRecord(r, mockSet) && taskSpaceOfRecord(r) === spaceId)
      .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))
      .slice(0, 4)
      .map((r) => ({ taskId: String(r.taskId ?? ''), title: titleOfRecord(r), status: String(r.status ?? '') }));
      json(res, 200, { templates: TEMPLATES, recent });
      return;
    },
  },
  ];
}
