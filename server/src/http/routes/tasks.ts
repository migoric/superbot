/**
 * 看板聚合、任务详情/取消/元数据/审批/改动 diff/导出、项目与起手式路由。
 */
import type { HttpServices } from '../services.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { attachScore, forkMessages, type Trace } from '@migor/agentia';
import { runtime } from '../../runtime/index.js';
import { checkMemberQuota,
  DEFAULT_SPACE_ID, HOST_OWNER_ID, memberMetaFor, updateMemberMeta, taskCollabDetail, taskCollabSummary, canApproveByPolicy,
} from '../../collab/collab-store.js';
import { publishCollabEvent } from '../../collab/collab-events.js';
import { titleOfRecord } from '../../bots/hive.js';
import { TEMPLATES } from '../../router/routing.js';
import { mockContinue } from '../../mock.js';
import { taskMetaView, updateTaskMeta, mockTaskIdSet, markTaskSteeredTo, markMockTask } from '../../tasks/task-meta.js';
import { writeTaskHandoff, handoffFilePath, buildHandoffBlock } from '../../tasks/handoff.js';
import { contextIdOfRecord } from '../../tasks/context.js';
import { extractSteerMaterial, buildSteerExtraContext } from '../../tasks/steer-context.js';
import { steerQueue, drainSteerQueueWithRunner } from '../../tasks/steer-queue.js';
import { computeChainContextStats, compactTaskChain } from '../../tasks/chain-compact.js';
import { abortChildrenForTask, liveStreamFor, bindRunToken } from '../../tasks/live.js';
import { buildTaskInsights } from '../../runtime/rsi-evidence.js';
import { recordTaskRequester } from '../../collab/collab-store.js';
import { mockClient } from '../../mock.js';
import { withMeta, stripTraceView as stripTrace } from '../../tasks/view-helpers.js';
import { deliberationViewForRecord } from '../../router/deliberate.js';
import { getCodingRun } from '../../coding/coding-runs.js';
import { buildTaskMarkdown, saveTaskExport } from '../../tasks/export-backup.js';
import { safeRelativePath } from '../../coding/git-inspect.js';
import { taskSpaceOfRecord, isMockRecord } from '../../tasks/task-space.js';
import { searchPaletteFiles } from '../../tasks/palette-file-search.js';
import { toBoardSummary } from '../../protocol/conformance.js';
import { autoLearnFromBareCriticism, autoLearnFromFeedbackNote } from '../../runtime/memory-auto-learn.js';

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
    pattern: '/search/files',
    handler: async (_req, res, ctx) => {
      const { url } = ctx;
      const q = (url.searchParams.get('q') ?? '').trim();
      if (!q || q.length > 120) return json(res, 200, { files: [], truncated: false });
      const roots: string[] = [];
      const cwdParam = (url.searchParams.get('cwd') ?? '').trim();
      if (cwdParam) roots.push(cwdParam);
      for (const p of projectRefs()) {
        if (p?.path) roots.push(p.path);
      }
      const result = await searchPaletteFiles({ query: q, roots, maxResults: 12, budgetMs: 450, maxDepth: 4 });
      json(res, 200, result);
    },
  },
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
      const body = await readBody(req);
      try {
        const bb = (cur.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard;
        runtime().feedback.record({
          signal: 'task_cancelled_human',
          taskId: id,
          ...(typeof bb?.contextId === 'string' ? { chainId: bb.contextId } : {}),
          ...(typeof bb?.botId === 'string' ? { botId: bb.botId } : {}),
          text: typeof body.reason === 'string' ? body.reason.slice(0, 300) : undefined,
        });
      } catch { /* 反馈异常不影响取消 */ }
      runtime().audit.append({
        traceId: id,
        actor: 'human',
        action: `取消任务：${titleOfRecord(cur as unknown as Record<string, unknown>).slice(0, 48)}`,
        decision: 'deny',
        level: 'L1',
        detail: { previousStatus: cur.status, memberId: identity.id, memberName: identity.name },
      });
      publishCollabEvent('board', id, spaceId);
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
    pattern: '/tasks/:id/feedback',
    handler: async (req, res, ctx) => {
      const { params, spaceId, identity } = ctx;
      const id = decodeURIComponent(params.id);
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const body = await readBody(req);
      if (body.rating !== 'up' && body.rating !== 'down') return json(res, 400, { error: 'rating 只能是 up（这单不错）或 down（需要返工/不满意）' });
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 400) : '';
      const bb = (cur.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
      const botId = typeof bb.botId === 'string' ? bb.botId : (bb.routeDecision as { botId?: string } | undefined)?.botId;
      runtime().feedback.record({
        signal: body.rating === 'up' ? 'task_praised' : 'task_criticized',
        taskId: id,
        ...(typeof bb.contextId === 'string' ? { chainId: bb.contextId } : {}),
        ...(botId ? { botId } : {}),
        ...(note ? { text: note } : {}),
        meta: { by: identity.name },
      });
      runtime().audit.append({
        traceId: id,
        actor: 'human',
        action: `${body.rating === 'up' ? '点赞本次交付（正向手艺信号）' : '点踩本次交付（负向改进信号）'}${note ? `：${note.slice(0, 40)}` : ''}`,
        decision: 'record',
        detail: { rating: body.rating, botId },
      });
      if (note.length >= 4) {
        // 附带文字说明的赞踩自动异步提炼为记忆（主观主张/低置信走待确认门控），不阻塞响应
        void autoLearnFromFeedbackNote(runtime(), {
          taskId: id,
          note,
          rating: body.rating,
          ...(botId ? { botId } : {}),
          taskText: titleOfRecord(cur as unknown as Record<string, unknown>),
        }).catch(() => undefined);
      } else if (body.rating === 'down') {
        // 裸点👎或极短说明（1–3 字，如「太长」「错了」）：有验收疑点/打转证据时合并提炼，短备注原话不丢弃
        void autoLearnFromBareCriticism(runtime(), {
          taskId: id,
          ...(botId ? { botId } : {}),
          spaceId,
          ...(note ? { note } : {}),
          record: cur as unknown as Record<string, unknown>,
        }).catch(() => undefined);
      }
      // 同步把人类赞/踩分挂到任务 trace 根（attachScore 标准 score 事件），供 insights 展示与后续数据筛选
      try {
        const trace = (cur.result as { trace?: Trace } | undefined)?.trace;
        if (trace) {
          attachScore(trace, { name: 'human_rating', value: body.rating === 'up' ? 1 : 0, source: 'human', ...(note ? { comment: note.slice(0, 160) } : {}) });
          await Promise.resolve(runner.store.save(cur));
        }
      } catch { /* trace 回写失败不影响已落账的反馈 */ }
      return json(res, 200, { ok: true, rating: body.rating });
    },
  },
  {
    // 事件投递（agentia signalTask）：向处于挂起（等审批/等时间）的任务投送外部输入；对 timer 挂起即提前叫醒
    method: 'POST',
    pattern: '/tasks/:id/events',
    handler: async (req, res, ctx) => {
      const id = decodeURIComponent(ctx.params.id);
      const { identity, spaceId } = ctx;
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const body = await readBody(req);
      const payload = typeof body.payload === 'string' ? body.payload.trim() : (typeof body.text === 'string' ? body.text.trim() : '');
      if (!payload) return json(res, 400, { error: 'payload（事件内容）不能为空' });
      if (payload.length > 8_000) return json(res, 400, { error: '单条事件内容不能超过 8000 字' });
      const type = typeof body.type === 'string' && body.type.trim() ? body.type.trim().slice(0, 80) : 'user.input';
      if (!/^[a-zA-Z0-9_.:-]+$/.test(type)) return json(res, 400, { error: 'type 只能是字母/数字/点/下划线/冒号/短横线' });
      const eventId = typeof body.eventId === 'string' && body.eventId.trim() ? body.eventId.trim().slice(0, 160) : `ev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      try {
        const rec = await runner.signalTask(id, { eventId, type, payload });
        runtime().audit.append({
          traceId: id,
          actor: "human",
          action: `投递事件给挂起任务（${type}）：${payload.slice(0, 60)}`,
          decision: 'allow',
          detail: { eventId, type, spaceId },
        });
        publishCollabEvent('board', id, spaceId);
        return json(res, 200, { ok: true, eventId, status: rec.status, taskId: id });
      } catch (e) {
        const st = (e as { status?: number })?.status;
        const msg = e instanceof Error ? e.message : String(e);
        if (st === 409 && /eventId|重复|已投递/i.test(msg)) {
          return json(res, 200, { ok: true, deduplicated: true, eventId, status: 'suspended', taskId: id });
        }
        const status = st === 404 ? 404 : st === 409 ? 409 : 400;
        return json(res, status, { error: st === 409 && /上限|64/.test(msg) ? '任务待处理事件已达 64 条上限，请先让它继续运行' : msg });
      }
    },
  },
  {
    // 分叉重跑（agentia forkMessages）：从主循环第 N 回合之前截断真实历史，拼上新指令起一条新任务（非原任务续跑）
    method: 'POST',
    pattern: '/tasks/:id/fork',
    handler: async (req, res, ctx) => {
      const id = decodeURIComponent(ctx.params.id);
      const { identity, spaceId } = ctx;
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const quota = checkMemberQuota(identity);
      if (!quota.ok) return json(res, quota.status, { error: quota.error });
      const body = await readBody(req);
      const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
      if (!instruction) return json(res, 400, { error: '请填写分叉后的新指令（例如：换用 X 方案，别再走之前的思路）' });
      if (instruction.length > 10_000) return json(res, 400, { error: '新指令过长（最多 10000 字）' });
      const trace = (cur.result as { trace?: Trace } | undefined)?.trace;
      if (!trace || !Array.isArray(trace.spans)) return json(res, 400, { error: '该任务暂无可分叉的执行轨迹' });
      const mainTurns = trace.spans.filter((s) => s.kind === 'llm.turn' && s.parentSpanId === trace.rootSpanId);
      if (mainTurns.length === 0) return json(res, 400, { error: '该任务主循环尚未产生模型回合，无法从中间分叉' });
      const rawAtTurn = body.atTurn === undefined ? mainTurns.length - 1 : Number(body.atTurn);
      if (!Number.isInteger(rawAtTurn) || rawAtTurn < 0 || rawAtTurn >= mainTurns.length) {
        return json(res, 400, { error: `atTurn 需在 0 到 ${mainTurns.length - 1} 之间（该任务主循环共 ${mainTurns.length} 个回合）` });
      }
      let forkedMessages;
      try {
        forkedMessages = forkMessages(trace, {
          atTurn: rawAtTurn,
          append: [{ role: 'user', content: `${instruction}\n\n（注：这是从分叉点重新开始的新任务；上方是此前真实的工具与对话历史，已完成且正确的步骤不必重做。）` }],
        });
      } catch (e) {
        return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
      const runToken = `rt_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const contextIdRaw = (cur.spec as { options?: { blackboard?: { contextId?: unknown } } })?.options?.blackboard?.contextId;
      const contextId = typeof contextIdRaw === 'string' && contextIdRaw ? contextIdRaw : `chain_fork_${randomUUID().slice(0, 8)}`;
      const rec = runner.submit(forkedMessages, {
        source: 'fork',
        options: {
          ...(MOCK ? { client: mockClient } : {}),
          blackboard: {
            runToken,
            spaceId,
            contextId,
            taskText: `【从第 ${rawAtTurn + 1} 轮分叉】${instruction}`.slice(0, 4000),
            taskSource: 'fork',
            forkedFromTaskId: id,
            forkAtTurn: rawAtTurn,
          },
        },
      });
      if (MOCK) markMockTask(rec.taskId);
      recordTaskRequester(rec.taskId, identity, spaceId);
      bindRunToken(rec.taskId, runToken);
      publishCollabEvent('board', rec.taskId, spaceId);
      runtime().audit.append({
        traceId: id,
        actor: "human",
        action: `从第 ${rawAtTurn + 1} 回合分叉重跑 → 新任务 ${rec.taskId}`,
        decision: 'allow',
        detail: { forkedFromTaskId: id, atTurn: rawAtTurn, newTaskId: rec.taskId },
      });
      return json(res, 202, { taskId: rec.taskId, status: rec.status, forkedFrom: id, atTurn: rawAtTurn, mainTurns: mainTurns.length });
    },
  },
  {
    method: 'GET',
    pattern: '/tasks/:id/insights',
    handler: async (_req, res, ctx) => {
      const id = decodeURIComponent(ctx.params.id);
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== ctx.spaceId) return json(res, 404, { error: '任务不存在' });
      const trace = (cur.result as { trace?: Trace } | undefined)?.trace;
      if (!trace || !Array.isArray(trace.spans)) return json(res, 200, { insights: null, mainTurns: 0 });
      const insights = buildTaskInsights(trace);
      const mainTurns = trace.spans.filter((s) => s.kind === 'llm.turn' && s.parentSpanId === trace.rootSpanId).length;
      return json(res, 200, {
        insights: { ...insights, summary: { ...insights.summary, peakContextTokens: insights.summary.peakContextTokens ?? null } },
        mainTurns,
      });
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
      publishCollabEvent('meta', id, spaceId);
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
      // 标准契约：{ decisions: { "tu_1": true } }；同时兼容脚本调用方直接传 { "tool_xxx": true } 的顶层布尔键，避免格式误解静默不生效
      const rawFromObj = body.decisions && typeof body.decisions === 'object' && !Array.isArray(body.decisions) ? body.decisions as Record<string, boolean> : {};
      const rawFlat = Object.fromEntries(
        Object.entries(body).filter(([k, v]) => typeof v === 'boolean' && k !== 'decisions'),
      ) as Record<string, boolean>;
      const raw = { ...rawFlat, ...rawFromObj };
      const reason = typeof body.reason === 'string' && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
      const decisions: Record<string, { approved: boolean; reason?: string }> = {};
      for (const [id, allow] of Object.entries(raw)) {
      decisions[id] = { approved: Boolean(allow), ...(!allow && reason ? { reason } : {}) };
      }
      if (Object.keys(decisions).length === 0) {
        const pending = Array.isArray((before as unknown as Record<string, unknown>).pendingApprovals)
          ? (before as unknown as Record<string, unknown>).pendingApprovals
          : [];
        return json(res, 400, {
          error: '缺少有效的审批 decisions：请传 { decisions: { "<tool_use_id>": true|false } }（顶层 tool_xxx: true 也可识别）',
          pendingApprovals: pending,
        });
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
      try {
        const bb = (before.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard;
        const baseFb = {
          taskId: approveTaskId,
          ...(typeof bb?.contextId === 'string' ? { chainId: bb.contextId } : {}),
          ...(typeof bb?.botId === 'string' ? { botId: bb.botId } : {}),
        };
        if (approvedCount > 0) runtime().feedback.record({ ...baseFb, signal: 'tool_approved', meta: { approvedCount, decidedBy } });
        if (rejectedCount > 0) runtime().feedback.record({ ...baseFb, signal: 'tool_rejected', text: reason, meta: { rejectedCount, decidedBy } });
      } catch { /* 反馈异常不影响审批 */ }
      publishCollabEvent('board', approveTaskId);
      json(res, 200, stripTrace(rec as unknown as Record<string, unknown>, false, identity.id));
      return;
    },
  },
  {
    method: 'GET',
    pattern: '/tasks/:id/live-stream',
    handler: async (_req, res, ctx) => {
      const { params, spaceId } = ctx;
      const id = decodeURIComponent(params.id);
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const snap = liveStreamFor(id);
      const runningNow = cur.status === 'running' || cur.status === 'queued';
      return json(res, 200, { ...snap, active: runningNow, phase: runningNow ? snap.phase : 'writing' });
    },
  },
  {
    method: 'GET',
    pattern: '/tasks/:id/context-stats',
    handler: async (_req, res, ctx) => {
      const { params, spaceId } = ctx;
      const id = decodeURIComponent(params.id);
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const chainId = contextIdOfRecord(cur as unknown as Record<string, unknown>) ?? id;
      const raw = (await runner.list()) as unknown as Array<Record<string, unknown>>;
      const spaceRecs = raw.filter((r) => taskSpaceOfRecord(r) === spaceId);
      return json(res, 200, computeChainContextStats(spaceRecs, chainId, s.tasksFile === ':memory:' ? undefined : s.tasksFile));
    },
  },
  {
    method: 'POST',
    pattern: '/tasks/:id/context/compact',
    handler: async (_req, res, ctx) => {
      const { params, spaceId } = ctx;
      const id = decodeURIComponent(params.id);
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const chainId = contextIdOfRecord(cur as unknown as Record<string, unknown>) ?? id;
      const raw = (await runner.list()) as unknown as Array<Record<string, unknown>>;
      const spaceRecs = raw.filter((r) => taskSpaceOfRecord(r) === spaceId);
      const result = await compactTaskChain({ allRecords: spaceRecs, chainId, tasksFile: s.tasksFile === ':memory:' ? undefined : s.tasksFile });
      if ('error' in result) return json(res, 400, { error: result.error });
      runtime().audit.append({
        traceId: id,
        actor: 'human',
        action: `手动压缩本话题上下文：${result.beforeChars} → ${result.afterChars} 字（省 ${result.savedPct}%）`,
        decision: 'record',
        detail: { chainId, savedPct: result.savedPct, method: result.method },
      });
      return json(res, 200, result);
    },
  },
  {
    method: 'GET',
    pattern: '/tasks/:id/queue',
    handler: async (req, res, ctx) => {
      const { params, spaceId } = ctx;
      const id = decodeURIComponent(params.id);
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const chainId = contextIdOfRecord(cur as unknown as Record<string, unknown>) ?? id;
      const items = steerQueue().listForChain(chainId);
      return json(res, 200, { chainId, items, pendingCount: items.filter((i) => i.status === 'pending').length });
    },
  },
  {
    method: 'POST',
    pattern: '/tasks/:id/queue/cancel',
    handler: async (req, res, ctx) => {
      const { params, spaceId } = ctx;
      const id = decodeURIComponent(params.id);
      const body = await readBody(req);
      const queueId = typeof body.queueId === 'string' ? body.queueId : '';
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const ok = steerQueue().cancel(queueId, spaceId);
      return json(res, ok ? 200 : 404, { ok });
    },
  },
  {
    method: 'POST',
    pattern: '/tasks/:id/steer',
    validate: (body) => (body.text !== undefined && typeof body.text !== 'string' ? 'text 必须是字符串' : body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'steer' ? 'mode 必须是 queue 或 steer' : undefined),
    handler: async (req, res, ctx) => {
      const { params, spaceId, identity } = ctx;
      const id = decodeURIComponent(params.id);
      const cur = await runner.poll(id);
      if (!cur || taskSpaceOfRecord(cur as unknown as Record<string, unknown>) !== spaceId) return json(res, 404, { error: '任务不存在' });
      const body = await readBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) return json(res, 400, { error: '请输入要交代的指令内容' });
      if (text.length > 4000) return json(res, 400, { error: '单次插话内容请控制在 4000 字以内' });
      const quota = checkMemberQuota(identity);
      if (!quota.ok) return json(res, quota.status, { error: quota.error });
      const mode = body.mode === 'queue' ? 'queue' : 'steer';
      const recObj = cur as unknown as Record<string, unknown>;
      const bb = (cur.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
      const chainId = contextIdOfRecord(recObj) ?? id;
      const prevBotId = typeof bb.botId === 'string' ? bb.botId : (bb.routeDecision as { botId?: string } | undefined)?.botId;
      const botId = typeof body.botId === 'string' && body.botId.trim() ? body.botId.trim() : prevBotId;
      const prevCodeOpts = bb.codeOpts as { engine?: 'auto'|'claude'|'codex'|'kimi'|'deepseek'; mode?: 'edit'|'plan'; cwd?: string } | undefined;
      const onAudit = (item: { id: string; originTaskId: string; chainId: string }, ok: boolean, detail: string): void => {
        runtime().audit.append({
          traceId: item.originTaskId,
          actor: 'system',
          action: detail,
          decision: ok ? 'allow' : 'deny',
          detail: { queueId: item.id, chainId: item.chainId },
        });
        publishCollabEvent('board', item.originTaskId);
      };

      if (mode === 'queue') {
        const item = steerQueue().enqueue({
          chainId,
          originTaskId: id,
          spaceId,
          text,
          source: 'followup',
          ...(botId ? { botId } : {}),
          ...(prevCodeOpts ? { codeOpts: prevCodeOpts } : {}),
          requester: identity,
        });
        // 若当前链已不在跑则立即触发一次 drain（当场续派，不必等下一个轮询周期）
        await drainSteerQueueWithRunner({ runner, submit: s.submitTask, chainId, spaceId, onAudit });
        const fresh = steerQueue().listForChain(chainId);
        const after = fresh.find((x) => x.id === item.id);
        return json(res, 200, {
          ok: true,
          mode: 'queue',
          queued: true,
          dispatched: after?.status === 'dispatched',
          ...(after?.dispatchedTaskId ? { taskId: after.dispatchedTaskId } : {}),
          queueItem: after,
          items: fresh,
        });
      }

      // mode === 'steer'（中止重开）：中止当前 run + 携带已抓 URL/正文摘录作为交接材料派一条新任务（非原进程热改指令），避免从零重搜
      const isActive = cur.status === 'queued' || cur.status === 'running' || cur.status === 'suspended';
      if (isActive) {
        try {
          await runner.cancel(id);
        } catch (e) {
          const st = (e as { status?: number }).status;
          if (st !== 409) throw e;
        }
        abortChildrenForTask(id);
      }
      const settled = (await runner.poll(id)) ?? cur;
      writeTaskHandoff(settled as unknown as Record<string, unknown>);
      const material = extractSteerMaterial(settled as unknown as Record<string, unknown>);
      const handoffBlock = buildHandoffBlock(chainId, s.tasksFile === ':memory:' ? undefined : s.tasksFile);
      const extraContext = [buildSteerExtraContext(material, id), handoffBlock].filter(Boolean).join('\n\n');

      runtime().feedback.record({
        signal: 'task_steered',
        taskId: id,
        chainId,
        ...(botId ? { botId } : {}),
        text: text.slice(0, 400),
        meta: { sourceUrlsCount: material.urls.length, excerptsCount: material.excerpts.length, by: identity.name },
      });
      runtime().audit.append({
        traceId: id,
        actor: 'human',
        action: `在跑插话接管：${isActive ? '中止当前执行并' : '基于刚结束任务'}携带已抓材料继续——${text.slice(0, 40)}`,
        decision: 'record',
        level: 'L1',
        detail: { previousStatus: cur.status, chainId, sourceUrlsCount: material.urls.length },
      });

      const next = await s.submitTask(text, {
        source: 'steer',
        contextId: chainId,
        spaceId,
        ...(botId ? { botId } : {}),
        ...(prevCodeOpts ? { codeOpts: prevCodeOpts } : {}),
        extraContext,
        steeredFromTaskId: id,
        requester: identity,
      });
      markTaskSteeredTo(id, next.taskId);
      publishCollabEvent('board', id, spaceId);
      return json(res, 200, {
        ok: true,
        mode: 'steer',
        previousStatus: cur.status,
        taskId: next.taskId,
        task: stripTrace(next as unknown as Record<string, unknown>, false, identity.id),
        handoffFile: handoffFilePath(chainId, s.tasksFile === ':memory:' ? undefined : s.tasksFile),
      });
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
