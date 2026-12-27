/**
 * 轻量声明式 HTTP 路由器（零第三方依赖，替代原 main.ts 1400 行手写 pathname 正则分派）。
 *
 * - pattern 支持精确路径（'/board'）与命名参数段（'/tasks/:id/meta'）；
 * - 按注册顺序首个匹配生效（与原先 if 顺序语义一致）；
 * - handler 抛出的错误统一由 create-http-server 映射为 { error } JSON（保留 err.status / TaskInputError 语义）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CollabIdentity } from '../collab/collab-store.js';

export function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

const parsedBodyCache = new WeakMap<IncomingMessage, Record<string, unknown>>();

export async function readBody(req: IncomingMessage, maxBytes = 2_000_000): Promise<Record<string, unknown>> {
  const cached = parsedBodyCache.get(req);
  if (cached) return cached;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    bytes += buf.length;
    if (bytes > maxBytes) throw Object.assign(new Error('请求体超过大小上限'), { status: 413 });
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 });
  }
  const obj = parsed as Record<string, unknown>;
  parsedBodyCache.set(req, obj);
  return obj;
}

export interface PublicRouteContext {
  url: URL;
  pathname: string;
  params: Record<string, string>;
}

export interface RouteContext extends PublicRouteContext {
  identity: CollabIdentity;
  spaceId: string;
}

export type RouteHandler<Ctx> = (req: IncomingMessage, res: ServerResponse, ctx: Ctx) => Promise<void> | void;

export interface RouteDef<Ctx = RouteContext> {
  method: string | string[];
  pattern: string;
  /** 可选运行时入参校验（在 handler 前执行，抛 { status, message } 或返回错误字符串） */
  validate?: (body: Record<string, unknown>) => string | undefined;
  handler: RouteHandler<Ctx>;
}

interface CompiledRoute<Ctx> extends RouteDef<Ctx> {
  methods: Set<string>;
  regex: RegExp | null;
  paramNames: string[];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compile<Ctx>(r: RouteDef<Ctx>): CompiledRoute<Ctx> {
  const methods = new Set((Array.isArray(r.method) ? r.method : [r.method]).map((m) => m.toUpperCase()));
  const parts = r.pattern.split('/').filter((x) => x.length > 0);
  const hasParam = parts.some((p) => p.startsWith(':'));
  const paramNames: string[] = [];
  const regex = hasParam
    ? new RegExp(
        '^/' +
          parts
            .map((p) => {
              if (p.startsWith(':')) {
                paramNames.push(p.slice(1));
                return '([^/]+)';
              }
              return escapeRegExp(p);
            })
            .join('/') +
          '$',
      )
    : null;
  return { ...r, methods, regex, paramNames };
}

export function createRouter<Ctx extends PublicRouteContext>(defs: Array<RouteDef<Ctx>>) {
  const compiled = defs.map(compile);
  return {
    routes: compiled.map(({ method, pattern }) => ({ method, pattern })),
    async dispatch(req: IncomingMessage, res: ServerResponse, base: Ctx): Promise<boolean> {
      const method = (req.method ?? 'GET').toUpperCase();
      for (const r of compiled) {
        if (!r.methods.has(method)) continue;
        let params: Record<string, string> = base.params;
        if (r.regex) {
          const m = r.regex.exec(base.pathname);
          if (!m) continue;
          params = {};
          r.paramNames.forEach((name, i) => {
            try {
              params[name] = decodeURIComponent(m[i + 1]!);
            } catch {
              throw Object.assign(new Error('路径参数 URL 编码不合法'), { status: 400 });
            }
          });
        } else if (base.pathname !== r.pattern) {
          continue;
        }
        if (r.validate) {
          const body = await readBody(req);
          parsedBodyCache.set(req, body);
          const errMsg = r.validate(body);
          if (errMsg) {
            json(res, 400, { error: errMsg });
            return true;
          }
        }
        await r.handler(req, res, { ...base, params });
        return true;
      }
      return false;
    },
  };
}
