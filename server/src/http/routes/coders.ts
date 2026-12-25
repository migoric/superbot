/**
 * 编程引擎状态检测与 API 密钥管理路由。
 */
import type { HttpServices } from '../services.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { runtime } from '../../runtime/index.js';
import { detectCoders, resetCoderCache } from '../../coding/coders.js';
import {
  clearCoderCredential, getCoderCredentialsStatus, saveCoderCredential,
} from '../../coding/coder-credentials.js';

export function createCoderRoutes(s: HttpServices): RouteDef[] {
  void s;
  return [
  {
    method: 'GET',
    pattern: '/coders',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      json(res, 200, { coders: await detectCoders(), credentials: getCoderCredentialsStatus() });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/coders/credentials',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      try {
      saveCoderCredential(body);
      resetCoderCache();
      const engine = body.engine as 'deepseek' | 'kimi';
      const status = getCoderCredentialsStatus()[engine];
      runtime().audit.append({
        traceId: `coder-keys:${engine}`,
        actor: 'human',
        action: `配置编程引擎密钥：${engine === 'deepseek' ? 'DeepSeek' : 'Kimi Code'}`,
        decision: 'record',
        level: 'L2',
        detail: {
          reason: '在准则页保存 API 编程引擎密钥到本机 coder-keys.json（0600），立即生效；响应与审计只记脱敏尾号',
          engine,
          preview: status.preview,
          model: status.model,
        },
      });
      json(res, 200, { ok: true, credentials: getCoderCredentialsStatus(), coders: await detectCoders(true) });
      } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    },
  },
  {
    method: 'DELETE',
    pattern: '/coders/credentials/:engine',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const engine = params.engine.trim();
      try {
      clearCoderCredential(engine);
      resetCoderCache();
      runtime().audit.append({
        traceId: `coder-keys:${engine}`,
        actor: 'human',
        action: `清除编程引擎已存密钥：${engine === 'deepseek' ? 'DeepSeek' : 'Kimi Code'}`,
        decision: 'record',
        level: 'L2',
        detail: { reason: '清除本机 coder-keys.json 中该引擎的密钥；若原本由环境变量提供密钥则回退到环境变量', engine },
      });
      json(res, 200, { ok: true, credentials: getCoderCredentialsStatus(), coders: await detectCoders(true) });
      } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    },
  },
  ];
}
