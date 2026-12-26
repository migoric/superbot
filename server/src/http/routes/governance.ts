/**
 * 审计、记忆、上下文附件读取与数据备份路由（权限由 authorizeCollabRoute 统一限定为负责人）。
 */
import type { HttpServices } from '../services.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { runtime } from '../../runtime/index.js';
import { removeRule } from '../../bots/rules.js';
import { readTextFileSafe } from '../../tools/research-tools.js';
import { createDataBackupAsync, listDataBackups, restoreDataBackup } from '../../tasks/export-backup.js';
import type { MemoryKind, MemoryScope } from '../../runtime/types.js';
import { LlmExtractStrategy } from '../../runtime/memory-llm-extractor.js';
import { sourceStats } from '../../tools/source-stats.js';
import { scanExternalClaudeSessions } from '../../tasks/external-sessions.js';
import type { FeedbackSignal } from '../../runtime/feedback-ledger.js';

export function createGovernanceRoutes(s: HttpServices): RouteDef[] {
  return [
  {
    method: 'GET',
    pattern: '/audit',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const rt = runtime();
      const limitRaw = Number(url.searchParams.get('limit') ?? 200);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 200;
      const beforeRaw = Number(url.searchParams.get('beforeSeq') ?? '');
      const beforeSeq = Number.isInteger(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined;
      const page = rt.audit.page({ limit, ...(beforeSeq ? { beforeSeq } : {}) });
      const events = page.events;
      json(res, 200, { events, onDisk: rt.auditOnDisk(), count: events.length, total: page.totalInMemory, hasMore: page.hasMore, ...(page.nextBeforeSeq ? { nextBeforeSeq: page.nextBeforeSeq } : {}), record: rt.behaviorRecord(events) });
      return;
    },
  },
  {
    method: 'GET',
    pattern: '/memory',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const sp = url.searchParams;
      const kindRaw = sp.get('kind') ?? '';
      const kind = kindRaw === 'fact' || kindRaw === 'preference' || kindRaw === 'guardrail' ? kindRaw : undefined;
      const scopeRaw = sp.get('scopeKind') ?? '';
      const scopeKind = scopeRaw === 'global' || scopeRaw === 'workspace' || scopeRaw === 'project' || scopeRaw === 'bot' ? scopeRaw : undefined;
      const entries = runtime().memory.list({
        ...(sp.get('q') ? { q: sp.get('q')! } : {}),
        ...(kind ? { kind } : {}),
        ...(scopeKind ? { scopeKind } : {}),
        ...(sp.get('pending') === '1' ? { onlyPending: true } : {}),
        ...(sp.get('includeRevoked') === '1' ? { includeRevoked: true } : {}),
        ...(sp.get('limit') ? { limit: Number(sp.get('limit')) || 500 } : {}),
      });
      json(res, 200, { entries, count: entries.length, pendingCount: runtime().memory.pendingCount() });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/memory/revoke',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      const key = typeof body.key === 'string' ? body.key : (typeof body.id === 'string' ? body.id : '');
      const rt = runtime();
      const entry = rt.memory.list({ includeRevoked: true, limit: 2000 }).find((e) => !e.revoked && (e.id === key || e.key === key));
      if (!entry) return json(res, 404, { error: '这条记忆不存在或已经撤销' });
      rt.memory.revoke(entry.id ?? key);
      // 按真实存储的 entry.key 判断是否专员规矩（前端传的是实例 id m_xxx，不能拿入参判 rule: 前缀）
      let removedRule = false;
      const ruleKey = entry.key.startsWith('rule:') ? entry.key : (typeof entry.id === 'string' && entry.id.startsWith('rule:') ? entry.id : '');
      if (ruleKey) {
        const rest = ruleKey.slice(5);
        const sep = rest.lastIndexOf(':');
        if (sep > 0) {
          const botId = rest.slice(0, sep);
          const ruleId = rest.slice(sep + 1);
          removedRule = removeRule(botId, ruleId);
        }
      }
      // 规矩清单嵌在 Router system 里，删规矩后必须立刻重建 Router，否则顶层 Router 继续按旧规矩行事
      await s.rebuildRouter();
      rt.audit.append({
      traceId: `memory:${key}`,
      actor: 'human',
      action: `${ruleKey ? '撤销规矩记忆' : '撤销记忆'}：${entry.value.slice(0, 48)}`,
      decision: 'record',
      detail: { key, entryKey: entry.key, removedRule },
      });
      json(res, 200, { ok: true, removedRule, entries: rt.memory.list(), pendingCount: rt.memory.pendingCount() });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/memory',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) return json(res, 400, { error: '缺少记忆内容 text' });
      if (text.length > 300) return json(res, 400, { error: '一条记忆控制在 300 字以内更好记' });
      const topic = typeof body.topic === 'string' && body.topic.trim() ? body.topic.trim().slice(0, 40) : text.slice(0, 20);
      const kind: MemoryKind | undefined = body.kind === 'preference' || body.kind === 'guardrail' || body.kind === 'fact' ? body.kind : undefined;
      const prefix = kind === 'guardrail' ? 'guard' : kind === 'preference' ? 'pref' : 'fact';
      const key = `${prefix}:${topic}`;
      const scope = parseScopeBody(body.scope);
      const rt = runtime();
      const r = rt.memory.writeFact(key, text, 'user', 'ui-memory', {
        ...(kind ? { kind } : {}),
        ...(scope ? { scope } : {}),
      });
      if (r.written.length === 0 && r.superseded.length === 0 && r.dropped.length > 0) {
      return json(res, 400, { error: `未写入：${r.dropped[0]?.why ?? '不符合记忆规则'}` });
      }
      rt.audit.append({
      traceId: `memory:${key}`,
      actor: 'human',
      action: `记下一条偏好/事实：${text.slice(0, 48)}`,
      decision: 'record',
      detail: { key, source: 'ui-memory' },
      });
      return json(res, 200, { ok: true, key, entries: rt.memory.list(), pendingCount: rt.memory.pendingCount() });
    },
  },
  {
    method: 'POST',
    pattern: '/memory/recall',
    handler: async (req, res, ctx) => {
      const { spaceId } = ctx;
      const body = await readBody(req);
      const query = typeof body.query === 'string' ? body.query : '';
      const botId = typeof body.botId === 'string' && body.botId.trim() ? body.botId.trim() : undefined;
      const r = runtime().memory.recallPath(query, {
        scope: {
          ...(spaceId ? { spaceId } : {}),
          ...(botId ? { botId, allowBotIds: [botId] } : {}),
        },
      });
      json(res, 200, { injected: r.injected, citations: r.citations, rewritten: r.rewritten });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/memory/confirm',
    handler: async (req, res) => {
      const body = await readBody(req);
      const id = typeof body.key === 'string' ? body.key : (typeof body.id === 'string' ? body.id : '');
      const rt = runtime();
      const confirmed = rt.memory.confirm(id);
      if (!confirmed) return json(res, 404, { error: '找不到待确认的记忆（可能已处理）' });
      rt.audit.append({ traceId: `memory:${confirmed.key}`, actor: 'human', action: `确认记忆生效：${confirmed.value.slice(0, 48)}`, decision: 'record', detail: { key: confirmed.key } });
      return json(res, 200, { ok: true, entries: rt.memory.list(), pendingCount: rt.memory.pendingCount() });
    },
  },
  {
    method: 'POST',
    pattern: '/memory/reject',
    handler: async (req, res) => {
      const body = await readBody(req);
      const id = typeof body.key === 'string' ? body.key : (typeof body.id === 'string' ? body.id : '');
      const rt = runtime();
      const ok = rt.memory.rejectPending(id) || rt.memory.revoke(id);
      if (!ok) return json(res, 404, { error: '找不到这条记忆' });
      rt.audit.append({ traceId: `memory:${id}`, actor: 'human', action: `拒绝/删除待确认记忆（${id.slice(0, 32)}）`, decision: 'deny', detail: { id } });
      return json(res, 200, { ok: true, entries: rt.memory.list(), pendingCount: rt.memory.pendingCount() });
    },
  },
  {
    method: 'POST',
    pattern: '/memory/update',
    handler: async (req, res) => {
      const body = await readBody(req);
      const id = typeof body.key === 'string' ? body.key : (typeof body.id === 'string' ? body.id : '');
      const kind = body.kind === 'fact' || body.kind === 'preference' || body.kind === 'guardrail' ? body.kind : undefined;
      const scope = body.scope !== undefined ? (parseScopeBody(body.scope) ?? { kind: 'global' as const }) : undefined;
      const value = typeof body.text === 'string' ? body.text : typeof body.value === 'string' ? body.value : undefined;
      const updated = runtime().memory.updateEntry(id, {
        ...(value !== undefined ? { value } : {}),
        ...(kind ? { kind } : {}),
        ...(scope ? { scope } : {}),
      });
      if (!updated) return json(res, 400, { error: '未更新成功：记忆不存在、非生效状态或内容为空' });
      return json(res, 200, { ok: true, entries: runtime().memory.list(), pendingCount: runtime().memory.pendingCount() });
    },
  },
  {
    method: 'POST',
    pattern: '/memory/learn',
    handler: async (req, res) => {
      const body = await readBody(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (text.length < 4) return json(res, 400, { error: '请提供要提炼的经验材料文本（至少 4 字）' });
      if (text.length > 20_000) return json(res, 400, { error: '材料文本请控制在 20000 字以内' });
      const rt = runtime();
      const scope = parseScopeBody(body.scope) ?? (typeof body.botId === 'string' && body.botId ? { kind: 'bot' as const, id: body.botId } : undefined);
      const extractor = new LlmExtractStrategy({ allowMainFallback: true });
      const r = await rt.memory.learnWith(text, 'user', 'ui-learn', extractor, {
        persistPending: body.apply !== true,
        gateClaims: true,
        ...(scope ? { scope } : {}),
      });
      rt.audit.append({
        traceId: `memory:learn:${Date.now().toString(36)}`,
        actor: 'human',
        action: body.apply === true ? `手动提炼并立即写入 ${r.written.length} 条记忆` : `手动提炼经验：生成 ${r.needConfirm.length} 条待确认记忆`,
        decision: 'record',
        detail: { written: r.written.length, pending: r.needConfirm.length },
      });
      return json(res, 200, { ok: true, written: r.written.length, pending: r.needConfirm.length, entries: rt.memory.list(), pendingCount: rt.memory.pendingCount() });
    },
  },
  {
    method: 'GET',
    pattern: '/web/source-stats',
    handler: async (_req, res) => {
      const st = sourceStats();
      st.flush();
      return json(res, 200, { domains: st.list({ limit: 80 }), avoid: st.avoidList(20), hint: st.promptHint() });
    },
  },
  {
    method: 'POST',
    pattern: '/web/source-stats/reset',
    handler: async (req, res) => {
      const body = await readBody(req);
      const st = sourceStats();
      if (body.all === true) st.clearAll();
      else if (typeof body.domain === 'string' && body.domain) st.resetDomain(body.domain);
      else return json(res, 400, { error: '请传 domain 指定域名，或 all=true 清空全部' });
      st.flush();
      skillSourceRefreshHint();
      return json(res, 200, { ok: true, domains: st.list({ limit: 80 }), avoid: st.avoidList(20), hint: st.promptHint() });
    },
  },
  {
    method: 'GET',
    pattern: '/feedback',
    handler: async (_req, res, ctx) => {
      const lim = Number(ctx.url.searchParams.get('limit') ?? 100) || 100;
      const signalRaw = ctx.url.searchParams.get('signal') ?? '';
      const validSignals: FeedbackSignal[] = ['tool_approved','tool_rejected','task_steered','task_queued','task_followup','task_rerouted','task_cancelled_human','task_praised','task_criticized','outcome_succeeded','outcome_failed','outcome_cancelled','loop_guard_tripped','acceptance_failed'];
      const signal = (validSignals as string[]).includes(signalRaw) ? (signalRaw as FeedbackSignal) : undefined;
      return json(res, 200, {
        events: runtime().feedback.list({ ...(signal ? { signal } : {}), limit: Math.min(500, Math.max(1, lim)) }),
        summary7d: runtime().feedback.summary({ sinceMs: 7 * 24 * 60 * 60 * 1000 }),
        summaryAll: runtime().feedback.summary(),
      });
    },
  },
  {
    method: 'GET',
    pattern: '/external-sessions',
    handler: async (_req, res, ctx) => {
      const lim = Number(ctx.url.searchParams.get('limit') ?? 15) || 15;
      return json(res, 200, scanExternalClaudeSessions({ limit: Math.min(40, Math.max(1, lim)), force: ctx.url.searchParams.get('refresh') === '1' }));
    },
  },
  {
    method: 'POST',
    pattern: '/context/file',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      const inputPath = typeof body.path === 'string' ? body.path.trim() : '';
      if (!inputPath) return json(res, 400, { error: '缺少文件路径 path' });
      try {
      const expanded = inputPath.startsWith('~') ? join(process.env.HOME ?? '', inputPath.slice(1)) : inputPath;
      const abs = resolve(expanded);
      const content = readTextFileSafe(abs, 30_000);
      const bodyText = content.replace(/^文件：[^\n]*\n/, '');
      runtime().audit.append({
        traceId: `context-file:${Date.now().toString(36)}`,
        actor: 'human',
        action: `读取上下文附件：${basename(abs)}`,
        decision: 'record',
        detail: { path: abs, memberId: identity.id, by: identity.name },
      });
      return json(res, 200, {
        name: basename(abs),
        path: abs,
        chars: bodyText.length,
        content: bodyText,
      });
      } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: 'GET',
    pattern: '/backup/list',
    handler: async (_req, res) => {
      json(res, 200, { backups: listDataBackups() });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/backup/restore',
    handler: async (req, res) => {
      const body = await readBody(req);
      const filename = typeof body.filename === 'string' ? body.filename.trim() : '';
      if (!/^SuperBot-backup-[0-9T.Z-]+\.tar\.gz$/.test(filename) || basename(filename) !== filename) {
        return json(res, 400, { error: 'filename 必须是 /backup 导出的 SuperBot-backup-*.tar.gz 文件名（不支持任意路径）' });
      }
      const candidates = listDataBackups().map((b) => b.filename);
      if (!candidates.includes(filename)) return json(res, 404, { error: '备份目录中找不到该备份文件（请先在 /backup/list 查看）' });
      const { join } = await import('node:path');
      const { homedir } = await import('node:os');
      const backupDir = process.env.SUPERDESK_EXPORT_DIR?.trim() ? join(process.env.SUPERDESK_EXPORT_DIR.trim(), 'backups') : join(homedir(), 'Downloads', 'SuperBot', 'backups');
      const archivePath = join(backupDir, filename);
      try {
        const result = await restoreDataBackup({ archivePath, confirm: body.confirm === true });
        runtime().audit.append({
          traceId: `restore:${Date.now().toString(36)}`,
          actor: 'human',
          action: `从备份恢复 ${result.restored.length} 个数据文件（已自动创建恢复前快照）`,
          decision: 'record',
          level: 'L2',
          detail: { filename, restoredCount: result.restored.length, skipped: result.skipped, snapshotPath: result.snapshotPath },
        });
        return json(res, 200, result);
      } catch (e) {
        const status = (e as { status?: number })?.status ?? 500;
        return json(res, status, { error: e instanceof Error ? e.message : String(e) });
      }
    },
  },
  {
    method: ['GET', 'POST'],
    pattern: '/backup',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const saved = await createDataBackupAsync();
      if (req.method === 'POST') {
      runtime().audit.append({
        traceId: `backup:${Date.now().toString(36)}`,
        actor: 'human',
        action: '创建不含密钥的数据备份',
        decision: 'record',
        detail: { filename: saved.filename, files: saved.files.length },
      });
      return json(res, 200, saved);
      }
      const payload = readFileSync(saved.path);
      res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-disposition': `attachment; filename="${saved.filename}"`,
      'content-length': String(payload.length),
      });
      res.end(payload);
      return;
    },
  },
  ];
}

function parseScopeBody(v: unknown): MemoryScope | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const kind = o.kind === 'workspace' || o.kind === 'project' || o.kind === 'bot' || o.kind === 'global' ? o.kind : undefined;
  if (!kind || kind === 'global') return { kind: 'global' };
  const id = typeof o.id === 'string' ? o.id.trim().slice(0, 120) : '';
  if (!id) return undefined;
  return { kind, id };
}

function skillSourceRefreshHint(): void {
  try {
    void runtime().audit.append({
      traceId: 'source-stats:reset',
      actor: 'human',
      action: '重置网页来源可达性负面记录（立即生效于新任务提示与搜索标签）',
      decision: 'record',
    });
  } catch { /* 忽略 */ }
}
