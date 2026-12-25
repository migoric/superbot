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
import { createDataBackup } from '../../tasks/export-backup.js';

export function createGovernanceRoutes(s: HttpServices): RouteDef[] {
  void s;
  return [
  {
    method: 'GET',
    pattern: '/audit',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const rt = runtime();
      const events = rt.audit.snapshot();
      json(res, 200, { events, onDisk: rt.auditOnDisk(), count: events.length, record: rt.behaviorRecord() });
      return;
    },
  },
  {
    method: 'GET',
    pattern: '/memory',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const entries = runtime().memory.snapshot();
      json(res, 200, { entries, count: entries.length });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/memory/revoke',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      const key = typeof body.key === 'string' ? body.key : '';
      const rt = runtime();
      const entry = rt.memory.snapshot().find((e) => e.key === key && !e.revoked);
      if (!entry) return json(res, 404, { error: '这条记忆不存在或已经撤销' });
      rt.memory.revoke(key);
      // 画像记忆与长期规矩真值（rules.json）联动：规矩记忆撤销时同步删掉对应规矩，不再注入 prompt
      let removedRule = false;
      if (key.startsWith('rule:')) {
      const rest = key.slice(5);
      const sep = rest.lastIndexOf(':');
      if (sep > 0) {
        const botId = rest.slice(0, sep);
        const ruleId = rest.slice(sep + 1);
        removedRule = removeRule(botId, ruleId);
      }
      }
      rt.audit.append({
      traceId: `memory:${key}`,
      actor: 'human',
      action: `${removedRule || key.startsWith('rule:') ? '撤销规矩记忆' : '撤销记忆'}：${entry.value.slice(0, 48)}`,
      decision: 'record',
      detail: { key, removedRule },
      });
      json(res, 200, { ok: true, removedRule, entries: rt.memory.snapshot() });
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
      const key = `fact:${topic}`;
      const rt = runtime();
      const r = rt.memory.writeFact(key, text, 'user', 'ui-memory');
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
      return json(res, 200, { ok: true, key, entries: rt.memory.snapshot() });
    },
  },
  {
    method: 'POST',
    pattern: '/memory/recall',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      const query = typeof body.query === 'string' ? body.query : '';
      const r = runtime().memory.recallPath(query);
      json(res, 200, { injected: r.injected, citations: r.citations, rewritten: r.rewritten });
      return;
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
    method: ['GET', 'POST'],
    pattern: '/backup',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const saved = createDataBackup();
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
