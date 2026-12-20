/**
 * superdesk —— 统一入口的 super-agent 工作台（HTTP 服务）。
 *
 * 端点：
 *   POST /dispatch          统一派活（一句话 → Router 决定派给谁）→ 返回 taskId
 *   GET  /tasks/:id         查任务状态 / 结果 / 待审批 / trace
 *   POST /tasks/:id/approve 批准或拒绝挂起的动作（手机/面板调用）
 *   GET  /bots              全部 bot 定义（内置 + 新建）
 *   POST /bots              新建一个纯文本专员，写盘并重建 Router 名单
 *   GET  /coders            本机 coding CLI 检测（Claude Code 是否装了 / 登录了）
 *   GET  /board             待办视图：所有任务 + 需要人处理的
 *   GET  /hive              蜂巢：每位专员的状态 / 技能 / 工具 / 此刻手上的活 / 历史统计
 *   POST /route             派活预判：这句话大概走哪几位专员、要不要批准（不调模型）
 *   GET  /suggestions       快捷派活的起手式（模板）+ 最近派过的活
 *   GET  /healthz           活着
 *   GET  /                  待办面板（静态 HTML）
 *
 * 统一入口的语义：Mac 快捷输入、手机、面板都打 /dispatch，
 * 用户不需要知道系统里有几个 agent、派给了谁。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AsyncRunner,
  FileTaskStore,
  type AppCallable,
} from '@migor/agentia';
import { buildRouter } from './app.js';
import { createBot, findBot, listBots } from './bots.js';
import { mockClient, mockBridge, mockContinue, resetMockScript, flowForBot } from './mock.js';
import { detectCoders } from './coders.js';
import { planRoute, TEMPLATES } from './routing.js';
import { buildHive, titleOfRecord } from './hive.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8788);
const TASKS_FILE = process.env.SUPERDESK_TASKS ?? '.superdesk/tasks.jsonl';
const API_KEY = process.env.API_KEY;
const MOCK = process.env.AGENTIA_MOCK === '1';
// coding 任务要调本机 Claude Code，可能跑几分钟；整条 run 的超时必须比它宽
const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS ?? 900_000);

if (TASKS_FILE !== ':memory:') mkdirSync(dirname(TASKS_FILE), { recursive: true });

async function boot() {
  // 装配期固定菜单：新建 bot 后要重新 createApp，Router 的 system 名单才会带上新助手
  let app = await buildRouter();

  // client 注入：mock 用全局共享的单例 client；真实走框架默认（读 ANTHROPIC_API_KEY）
  // AppCallable 把 client 补进每次 run 的 opts（createApp 本身不接受 client）
  const callable: AppCallable = {
    name: app.name,
    run: (messages, opts) => {
      const bridge = MOCK ? mockBridge : undefined;
      return app.run(messages, {
        ...opts,
        ...(MOCK ? { client: mockClient } : {}),
        blackboard: { ...(opts?.blackboard ?? {}), ...(bridge ? { bridge } : {}) },
      });
    },
  };

  const store = new FileTaskStore(TASKS_FILE);
  const runner = new AsyncRunner(callable, {
    store,
    ...(MOCK ? { client: mockClient } : {}),
    runTimeoutMs: RUN_TIMEOUT_MS,
  });

  const resumed = await runner.resumePending();
  if (resumed) console.log(`[boot] 续跑 ${resumed} 个未完成任务`);

  // ---- HTTP helpers ----
  function json(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
  }

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return {};
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new Error('请求体不是合法 JSON');
    }
  }

  function authorized(req: IncomingMessage): boolean {
    if (!API_KEY) return true;
    return req.headers['x-api-key'] === API_KEY;
  }

  function stripTrace(record: Record<string, unknown>): Record<string, unknown> {
    // 面板/手机只需摘要，trace 太大；?full=1 时保留
    const out = { ...record };
    if (Array.isArray(out.trace)) out.trace = `[${(out.trace as unknown[]).length} spans]`;
    return out;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const { pathname } = url;

      if (pathname === '/healthz') {
        json(res, 200, { ok: true, mock: MOCK, inFlight: runner.inFlight, suspended: runner.suspendedSummary, bots: listBots().length });
        return;
      }
      if (!authorized(req)) {
        json(res, 401, { error: '无效凭据：需要 x-api-key' });
        return;
      }

      // ---- 统一入口：派活 ----
      if (pathname === '/dispatch' && req.method === 'POST') {
        const body = await readBody(req);
        const task = typeof body.task === 'string' ? body.task.trim() : '';
        if (!task) return json(res, 400, { error: '缺少 task' });
        const contextId = typeof body.contextId === 'string' ? body.contextId : undefined;
        // 点名某位专员（快捷派活 / 派活卡的「指定」）：不用关键词猜，直接交给那位
        const rawBot = typeof body.botId === 'string' ? body.botId.trim() : '';
        const target = rawBot && rawBot !== 'assistant' ? findBot(rawBot) : undefined;
        if (rawBot && rawBot !== 'assistant' && !target) return json(res, 400, { error: `没有叫「${rawBot}」的专员` });
        if (MOCK) {
          // mock 下按点名专员选脚本；文本保持原样（任务标题干净）
          resetMockScript(0, task, target ? flowForBot(target.id) : null, target?.id);
          if (target && flowForBot(target.id) === null) {
            // 理论上 flowForBot 对任何非内置 id 都返回 'delegate'，兜底
            resetMockScript(0, task, 'delegate', target.id);
          }
        }
        const record = runner.submit(
          // 真模型下用 @ 提示 Router 点名；mock 下文本保持原样（任务标题干净，脚本按 botId 选）
          [{ role: 'user', content: target && !MOCK ? `@${target.name} ${task}` : task }],
          {
            source: typeof body.source === 'string' ? body.source : 'dispatch',
            idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
            options: {
              ...(contextId ? { sessionId: `ctx#${contextId}` } : {}),
              ...(MOCK ? { client: mockClient } : {}),
            },
          },
        );
        json(res, 202, { taskId: record.taskId, status: record.status, accepted: true });
        return;
      }

      // ---- 查任务 ----
      const taskMatch = pathname.match(/^\/tasks\/([^/]+)$/);
      if (taskMatch && req.method === 'GET') {
        const rec = await runner.poll(taskMatch[1]);
        if (!rec) return json(res, 404, { error: '任务不存在' });
        const full = url.searchParams.get('full') === '1';
        json(res, 200, full ? (rec as unknown as Record<string, unknown>) : stripTrace(rec as unknown as Record<string, unknown>));
        return;
      }

      // ---- 审批续跑 ----
      const approveMatch = pathname.match(/^\/tasks\/([^/]+)\/approve$/);
      if (approveMatch && req.method === 'POST') {
        const body = await readBody(req);
        // 面板/手机传 { "tu_1": true }；转成 agentia 的 { approved: boolean }
        const raw = (body.decisions ?? {}) as Record<string, boolean>;
        const decisions: Record<string, { approved: boolean }> = {};
        for (const [id, allow] of Object.entries(raw)) decisions[id] = { approved: Boolean(allow) };
        if (MOCK) mockContinue(); // 续跑直接给终局回复（脚本最后一项）
        const rec = await runner.approve(approveMatch[1], decisions, {
          decidedBy: typeof body.decidedBy === 'string' ? body.decidedBy : 'phone',
        });
        json(res, 200, stripTrace(rec as unknown as Record<string, unknown>));
        return;
      }

      // ---- bot 名单：读 ----
      if (pathname === '/bots' && req.method === 'GET') {
        json(res, 200, { bots: listBots() });
        return;
      }

      // ---- bot 名单：新建（写盘 → 立刻重建 Router 让新助手进 system 名单）----
      if (pathname === '/bots' && req.method === 'POST') {
        const body = await readBody(req);
        try {
          const bot = createBot(body);
          app = await buildRouter();
          json(res, 201, { bot });
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode ?? 400;
          json(res, status, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      // ---- 本机 coding CLI：装了没 / 登录了没 ----
      if (pathname === '/coders' && req.method === 'GET') {
        json(res, 200, { coders: await detectCoders() });
        return;
      }

      // ---- 蜂巢：每位专员此刻的状态 + 技能 / 工具 / 历史统计 ----
      if (pathname === '/hive' && req.method === 'GET') {
        const records = (await runner.list()) as unknown as Array<Record<string, unknown>>;
        json(res, 200, buildHive(records, listBots(), runner.inFlight));
        return;
      }

      // ---- 派活预判：这句话大概走谁、要不要批准（不调模型，瞬回） ----
      if (pathname === '/route' && req.method === 'POST') {
        const body = await readBody(req);
        const task = typeof body.task === 'string' ? body.task.trim() : '';
        if (!task) return json(res, 400, { error: '缺少 task' });
        const botId = typeof body.botId === 'string' ? body.botId : undefined;
        json(res, 200, planRoute(task, listBots(), botId));
        return;
      }

      // ---- 快捷派活的起手式 + 最近派过的活 ----
      if (pathname === '/suggestions' && req.method === 'GET') {
        const records = (await runner.list()) as unknown as Array<Record<string, unknown>>;
        const recent = [...records]
          .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))
          .slice(0, 4)
          .map((r) => ({ taskId: String(r.taskId ?? ''), title: titleOfRecord(r), status: String(r.status ?? '') }));
        json(res, 200, { templates: TEMPLATES, recent });
        return;
      }

      // ---- 待办面板数据 ----
      if (pathname === '/board' && req.method === 'GET') {        const records = await runner.list();
        const all = records.map((r) => stripTrace(r as unknown as Record<string, unknown>));
        const needsAction = all.filter((r) => r.status === 'suspended');
        json(res, 200, {
          summary: {
            total: all.length,
            inFlight: runner.inFlight,
            needsAction: needsAction.length,
          },
          needsAction,
          recent: all.slice(0, 30),
        });
        return;
      }

      // ---- 静态面板 ----
      if (pathname === '/' && req.method === 'GET') {
        // dev(tsx) 时 __dirname=src，build 后=dist；两处都试
        const candidates = [
          join(__dirname, 'web', 'index.html'),
          join(__dirname, '..', 'src', 'web', 'index.html'),
        ];
        const htmlPath = candidates.find((p) => existsSync(p));
        if (htmlPath) {
          const html = readFileSync(htmlPath, 'utf8');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(html);
        } else {
          json(res, 200, { name: 'superdesk', hint: '面板文件缺失，用 API' });
        }
        return;
      }

      json(res, 404, { error: 'not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      json(res, 500, { error: msg });
    }
  });

  server.listen(PORT, () => {
    console.log(`[superdesk] 统一入口已启动 http://127.0.0.1:${PORT}  ${MOCK ? '(mock 模式)' : ''}`);
    console.log(`[superdesk] 任务持久化：${TASKS_FILE}`);
  });
}

boot().catch((err) => {
  console.error('[superdesk] 启动失败：', err);
  process.exit(1);
});
