/**
 * 鉴权前公开路由：/healthz、外部 Webhook 入口 /hooks/:id（独立 token 校验）、静态面板 '/'。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { RouteDef } from './router.js';
import { json, readBody } from './router.js';
import type { HttpServices } from './services.js';
import { runtime } from '../runtime/index.js';
import { degradedSnapshot } from '../runtime/degrade.js';
import { listBots } from '../bots/bots.js';
import { localBridgeAvailable } from '../bridge/mac.js';
import { sharedResourceLocks } from '../runtime/resource-scheduler.js';
import {
  authenticateWebhook, findWebhookDto, recordWebhookTrigger,
} from '../automations/webhooks.js';
import { DEFAULT_SPACE_ID, recordTaskRequester } from '../collab/collab-store.js';

export function createPublicRoutes(s: HttpServices, webRoot: string): Array<RouteDef<any>> {
  const { runner, modelBreaker, mock: MOCK, runtimeBuild, submitTask } = s;
  return [
    {
      method: 'GET',
      pattern: '/healthz',
      handler: (_req, res) => {
        json(res, 200, {
          ok: true,
          mock: MOCK,
          runtimeBuild,
          protocolVersion: 1,
          inFlight: runner.inFlight,
          suspended: runner.suspendedSummary,
          bots: listBots().length,
          bridge: MOCK ? 'mock' : localBridgeAvailable() ? 'mac-ax' : 'none',
          scheduler: {
            resourceLocks: sharedResourceLocks.snapshot(),
            modelCircuit: modelBreaker.snapshot(),
            maxConcurrentTasks: Number(process.env.SUPERDESK_MAX_CONCURRENT_TASKS ?? 6),
            queuedWaitingSlot: runner.queued,
            maxQueued: Number(process.env.SUPERDESK_MAX_QUEUED_TASKS ?? 100),
          },
          // 可恢复失败的降级登记（旁路 catch 不再静默吞掉：areas>0 表示有后台能力处于降级态）
          degraded: degradedSnapshot(),
        });
      },
    },
    {
      method: 'POST',
      pattern: '/hooks/:id',
      handler: async (req, res, ctx) => {
        const hookId = ctx.params.id;
        const headerToken = req.headers['x-webhook-token'];
        const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        const token = (Array.isArray(headerToken) ? headerToken[0] : headerToken) || bearer;
        const authHook = authenticateWebhook(hookId, token ?? '');
        if (!authHook.ok) return json(res, authHook.status, { error: authHook.error });
        const hook = authHook.webhook;
        const body = await readBody(req, 256 * 1024);
        const payloadText = JSON.stringify(body, null, 2).slice(0, 20_000) || '{}';
        // 投递给挂起任务模式：不新建任务，直接把事件 signalTask 给目标挂起任务（timer 挂起会被提前叫醒）
        if (hook.targetTaskId) {
          const deliveryId = String(req.headers['x-delivery-id'] ?? req.headers['x-github-delivery'] ?? '').slice(0, 140);
          const eventId = deliveryId ? `wh_${hook.id}_${deliveryId}` : `wh_${hook.id}_${createHash('sha256').update(`${hook.id}:${payloadText}`).digest('hex').slice(0, 24)}`;
          const tagForSignal = runtime().trust.sanitize(payloadText, 'web', 'http-webhook', `webhook:${hook.id}`);
          const eventPayload = `${hook.task}\n\n${tagForSignal.wrapped}`.slice(0, 8_000);
          try {
            await runner.signalTask(hook.targetTaskId, { eventId, type: `webhook.${hook.id}`, payload: eventPayload });
          } catch (e) {
            const st = (e as { status?: unknown })?.status;
            const msg = e instanceof Error ? e.message : String(e);
            // 同一 eventId 重复投递（幂等去重命中）：如实返回 200 deduplicated，不报错
            if (st === 409 && /eventId|重复|已投递|delivered/i.test(msg)) {
              return json(res, 200, { ok: true, deduplicated: true, signaled: false, taskId: hook.targetTaskId });
            }
            return json(res, typeof st === 'number' ? st : 409, { error: `投递给挂起任务失败：${msg}` });
          }
          recordWebhookTrigger(hook.id, hook.targetTaskId);
          runtime().audit.append({
            traceId: hook.targetTaskId,
            actor: 'system',
            action: `外部 Webhook 叫醒挂起任务：${hook.name.slice(0, 40)} → ${hook.targetTaskId}`,
            decision: 'allow',
            detail: { webhookId: hook.id, eventId, targetTaskId: hook.targetTaskId },
          });
          return json(res, 202, { ok: true, signaled: true, taskId: hook.targetTaskId, eventId, webhook: findWebhookDto(hook.id) });
        }
        // 预设任务指令是用户在管理端写的；外部 payload 单独按 web 数据处理，不能覆盖预设意图。
        const tagged = runtime().trust.sanitize(payloadText, 'web', 'http-webhook', `webhook:${hook.id}:${Date.now().toString(36)}`);
        const combined = `${hook.task}\n\n${tagged.wrapped}`;
        const delivery = String(req.headers['x-delivery-id'] ?? req.headers['x-github-delivery'] ?? '').slice(0, 160);
        const hookSpaceId = hook.spaceId ?? DEFAULT_SPACE_ID;
        // 零模型合批只针对「同一次投递重发」或「无 deliveryId 时的同内容重复触发」；不同 delivery / 不同 payload 绝不互相吞掉
        const payloadHash = createHash('sha256').update(payloadText).digest('hex').slice(0, 16);
        const webhookCoalesceKey = delivery ? `webhook:${hook.id}:delivery:${delivery}` : `webhook:${hook.id}:hash:${payloadHash}`;
        const rec = await submitTask(combined, {
          source: 'http-webhook',
          ...(hook.botId ? { botId: hook.botId } : {}),
          ...(delivery ? { idempotencyKey: `webhook:${hook.id}:${delivery}` } : {}),
          spaceId: hookSpaceId,
          coalesce: true,
          coalesceKey: webhookCoalesceKey,
        });
        if (!rec.coalesced) {
          recordTaskRequester(rec.taskId, { id: `webhook:${hook.id}`, name: `Webhook · ${hook.name.slice(0, 20)}`, role: 'member', via: 'loopback' }, hookSpaceId);
        }
        const updated = recordWebhookTrigger(hook.id, rec.taskId);
        runtime().audit.append({
          traceId: rec.taskId,
          actor: 'system',
          action: `外部 Webhook 触发：${hook.name.slice(0, 48)}`,
          decision: 'record',
          detail: { webhookId: hook.id, taskId: rec.taskId, origin: tagged.origin, strippedCount: tagged.stripped.length, coalesced: rec.coalesced === true },
        });
        return json(res, 202, { taskId: rec.taskId, status: rec.status, accepted: true, ...(rec.coalesced ? { coalesced: true } : {}), webhook: updated ?? findWebhookDto(hook.id) });
      },
    },
    {
      method: 'GET',
      pattern: '/',
      handler: (_req: IncomingMessage, res: ServerResponse) => {
        const candidates = [webRoot, `${webRoot}/../../src/web/index.html`];
        const htmlPath = candidates.find((p: string) => existsSync(p));
        if (htmlPath) {
          const html = readFileSync(htmlPath, 'utf8');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(html);
        } else {
          json(res, 200, { name: 'superdesk', hint: '面板文件缺失，用 API' });
        }
      },
    },
  ];
}
