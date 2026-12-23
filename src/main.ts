/**
 * superdesk —— 统一入口的 super-agent 工作台（HTTP 服务）。
 *
 * 端点：
 *   POST /dispatch          统一派活（一句话 → Router 决定派给谁）→ 返回 taskId
 *   GET  /tasks/:id         查任务状态 / 结果 / 待审批 / trace
 *   POST /tasks/:id/approve 批准或拒绝挂起的动作（手机/面板调用）
 *   GET  /bots              全部 bot 定义（内置 + 新建，含设置与长期规矩）
 *   POST /bots              新建一个纯文本专员，写盘并重建 Router 名单
 *   PATCH /bots/:id         改一位自建专员的设置（名字 / 职责 / 本事 / 智能体 / 推理强度 / 工作区 / 可以调用）
 *   POST /bots/:id/rules    给某位专员加一条长期规矩；DELETE /bots/:id/rules/:ruleId 删一条
 *   GET  /market            助手市场：助手团 + 单个助手（带 installed）
 *   POST /market/install    添加一个助手团 / 单个助手（逐个建专员，组长带 canCall）
 *   GET  /automations       定时自动化列表；POST /automations { text } 用一句话建
 *   POST /automations/:id/run|toggle；DELETE /automations/:id
 *   GET  /coders            多引擎编程状态检测（Claude Code / Codex CLI 是否装了并登录、Kimi / DeepSeek 密钥是否已配）
 *   GET  /board             待办视图：所有任务 + 需要人处理的
 *   GET  /hive              蜂巢：每位专员的状态 / 技能 / 工具 / 设置 / 规矩 / 此刻手上的活 / 历史统计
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
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AsyncRunner,
  FileTaskStore,
  type AppCallable,
} from '@migor/agentia';
import { buildRouter } from './app.js';
import { createBot, findBot, listBots, updateBot } from './bots.js';
import { mockClient, mockBridge, mockContinue, resetMockScript, flowForBot } from './mock.js';
import { detectCoders, listProjects, resetCoderCache } from './coders.js';
import {
  clearCoderCredential,
  getCoderCredentialsStatus,
  initCoderCredentials,
  saveCoderCredential,
} from './coder-credentials.js';
import { planRoute, TEMPLATES } from './routing.js';
import { buildHive, titleOfRecord } from './hive.js';
import { addRule, allRules, extractRule, removeRule, resolveMention, rulesOf } from './rules.js';
import { addAutomation, dueAutomations, findAutomation, listAutomations, parseAutomation, recordAutomationRun, removeAutomation, setAutomationEnabled } from './automations.js';
import { installMarket, listMarket } from './market.js';
import { TrustAutoApprover, gatewayPolicyView, runtime } from './runtime/index.js';
import { buildContextText, contextIdOfRecord } from './context.js';
import {
  buildDeliberateSeed,
  deliberationViewForRecord,
  isDeliberateText,
  mockRoundtableModel,
  readDeliberateSeed,
  runRoundtable,
  type DeliberateSeed,
} from './deliberate.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8788);
const TASKS_FILE = process.env.SUPERDESK_TASKS ?? '.superdesk/tasks.jsonl';
const API_KEY = process.env.API_KEY;
const MOCK = process.env.AGENTIA_MOCK === '1';
// coding 任务要跑编程引擎（CLI 或 API Agent 循环），可能跑几分钟；整条 run 的超时必须比它宽
const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS ?? 900_000);

if (TASKS_FILE !== ':memory:') mkdirSync(dirname(TASKS_FILE), { recursive: true });
initCoderCredentials();

async function boot() {
  // 装配期固定菜单：新建 bot 后要重新 createApp，Router 的 system 名单才会带上新助手
  let app = await buildRouter();

  // 长期规矩（rules.json 为真值）幂等同步进画像记忆，保证重启后准则页看到的与专员实际携带的一致
  const rtBoot = runtime();
  for (const [botId, list] of Object.entries(allRules())) {
    for (const r of list) {
      rtBoot.memory.writeFact(`rule:${botId}:${r.id}`, r.text, 'user', `rule:${botId}:${r.id}`);
    }
  }

  // client 注入：mock 用全局共享的单例 client；真实走框架默认（读 ANTHROPIC_API_KEY）
  // AppCallable 把 client 补进每次 run 的 opts（createApp 本身不接受 client）
  const callable: AppCallable = {
    name: app.name,
    run: async (messages, opts) => {
      const deliberateSeed = readDeliberateSeed(opts?.blackboard?.deliberate);
      if (deliberateSeed) {
        const rawTopic = messages
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .filter(Boolean)
          .join('\n');
        const topic = rawTopic.replace(/^@\S+\s+/, '') || rawTopic;
        const contextText = typeof opts?.blackboard?.contextText === 'string' ? opts.blackboard.contextText : undefined;
        const result = await runRoundtable({
          seed: deliberateSeed,
          topic,
          ...(contextText ? { contextText } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
          ...(MOCK ? { callModel: mockRoundtableModel } : {}),
        });
        runtime().audit.append({
          traceId: result.trace.traceId,
          actor: 'agent',
          action: result.stopReason === 'end_turn' ? `圆桌定稿：${topic.slice(0, 48)}` : `圆桌未收敛（${result.stopReason}）：${topic.slice(0, 40)}`,
          decision: 'record',
          detail: { participants: deliberateSeed.botIds.length, rounds: deliberateSeed.critiqueRounds + 2 },
        });
        return {
          run: { runId: result.trace.traceId, status: result.stopReason === 'end_turn' ? 'succeeded' : 'failed' },
          result,
        };
      }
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

  // 信任梯度：按工具逐项显式放权后的自动批准（默认空集，绝不隐式放权）
  const trustApprover = new TrustAutoApprover({
    store: store as unknown as ConstructorParameters<typeof TrustAutoApprover>[0]['store'],
    approve: (taskId, decisions, opts) =>
      runner.approve(taskId, decisions as Record<string, { approved: boolean; reason?: string }>, opts) as Promise<unknown>,
    policy: rtBoot.trustPolicy,
    audit: rtBoot.audit,
  });
  const trustTick = setInterval(() => {
    void trustApprover.tick().catch(() => undefined);
  }, 1200);
  trustTick.unref?.();

  const resumed = await runner.resumePending();
  if (resumed) {
    console.log(`[boot] 续跑 ${resumed} 个未完成任务`);
    void trustApprover.tick().catch(() => undefined);
  }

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

  /** bot 名单 + 各自的长期规矩（/bots 与 /hive 都从这里取） */
  function botViews() {
    return listBots().map((b) => ({ ...b, rules: rulesOf(b.id) }));
  }

  /**
   * 派活的唯一提交口：/dispatch、手动跑自动化、到点自动跑都走这里。
   * MOCK 下按点名专员选脚本（flowForBot），真模型下在内容前加 @名字 提示 Router 点名。
   */
  async function buildContextBlock(contextId: string): Promise<string | undefined> {
    const records = (await runner.list()) as unknown as Array<Record<string, unknown>>;
    return buildContextText(records, contextId);
  }

  async function submitTask(
    task: string,
    opts: { source: string; botId?: string; contextId?: string; idempotencyKey?: string; deliberateSeed?: DeliberateSeed },
  ) {
    const target = opts.botId && opts.botId !== 'assistant' ? findBot(opts.botId) : undefined;
    if (MOCK && !opts.deliberateSeed) {
      const forced = target ? flowForBot(target.id) ?? 'delegate' : null;
      resetMockScript(0, task, forced, target?.id);
    }
    const contextBlock = opts.contextId ? await buildContextBlock(opts.contextId) : undefined;
    const prefix = target && !MOCK && !opts.deliberateSeed ? `@${target.name} ` : '';
    const content =
      contextBlock && !opts.deliberateSeed
        ? `${prefix}${task}\n\n${contextBlock}`
        : `${prefix}${task}`;
    return runner.submit(
      [{ role: 'user', content }],
      {
        source: opts.source,
        idempotencyKey: opts.idempotencyKey,
        options: {
          ...(MOCK && !opts.deliberateSeed ? { client: mockClient } : {}),
          ...(!MOCK || opts.deliberateSeed || opts.contextId
            ? {
                blackboard: {
                  ...(opts.deliberateSeed ? { deliberate: opts.deliberateSeed } : {}),
                  ...(opts.contextId ? { contextId: opts.contextId } : {}),
                  ...(contextBlock && opts.deliberateSeed ? { contextText: contextBlock } : {}),
                },
              }
            : {}),
        },
      },
    );
  }

  function withMeta(record: Record<string, unknown>): Record<string, unknown> {
    const out = { ...record };
    const spec = record.spec as { options?: { blackboard?: Record<string, unknown> }; source?: string } | undefined;
    const cid = spec?.options?.blackboard?.contextId;
    if (typeof cid === 'string' && cid) out.contextId = cid;
    if (typeof spec?.source === 'string') out.source = spec.source;
    return out;
  }

  function stripTrace(record: Record<string, unknown>, stripResultTrace = false): Record<string, unknown> {
    // /board 列表剥掉 result.trace 瘦身；/tasks/:id 保持原有返回契约（含 result.trace 供归因与步骤展示）
    const out = withMeta(record);
    if (Array.isArray(out.trace)) out.trace = `[${(out.trace as unknown[]).length} spans]`;
    if (stripResultTrace) {
      const result = out.result as Record<string, unknown> | undefined;
      if (result && typeof result === 'object' && 'trace' in result) {
        const rest = { ...result };
        delete rest.trace;
        out.result = rest;
      }
    }
    return out;
  }

  function projectRefs(): Array<{ name: string; path: string }> {
    return listProjects().map((p) => ({ name: p.name, path: p.path }));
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
        let task = typeof body.task === 'string' ? body.task.trim() : '';
        if (!task) return json(res, 400, { error: '缺少 task' });
        const contextId = typeof body.contextId === 'string' ? body.contextId : undefined;
        const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined;
        const source = typeof body.source === 'string' ? body.source : 'dispatch';
        // 图 6/6 信任边界：外部内容（邮件/web/转发）剥离可执行指令 + 标 origin=web，
        // 用户直接派活（botfloor/mac/phone）原样放行，不误伤现有门禁
        const sanitized = runtime().sanitizeDispatch(task, source, `dispatch:${Date.now().toString(36)}`);
        task = sanitized.text;
        const bots = listBots();
        // 点名某位专员（快捷派活 / 派活卡的「指定」）：不用关键词猜，直接交给那位
        const rawBot = typeof body.botId === 'string' ? body.botId.trim() : '';
        const explicit = rawBot && rawBot !== 'assistant' ? findBot(rawBot) : undefined;
        if (rawBot && rawBot !== 'assistant' && !explicit) return json(res, 400, { error: `没有叫「${rawBot}」的专员` });
        // 文本里 @ 了某位专员（「@小翻 把这句话……」）也算点名
        const mention = resolveMention(task, bots);
        const target = explicit ?? mention ?? undefined;

        // 1) 「以后……」→ 记成长期规矩（对照 Mira：说「以后……」自动沉淀，不用改配置）
        const ruleText = extractRule(task);
        if (ruleText) {
          const plan = planRoute(task, bots, target?.id);
          const ownerId = plan.rule?.botId ?? target?.id ?? 'assistant';
          const owner = ownerId === 'assistant' ? undefined : findBot(ownerId);
          const rule = addRule(ownerId, ruleText);
          // 图 3/6 记忆层：长期规矩直接写成 profile 层记忆（规矩是已提炼好的事实，不再过领域提炼器）
          // 与 rules.ts 双写但不改它的返回结构 —— rules.json 仍是规矩真值
          const rt = runtime();
          rt.memory.writeFact(`rule:${ownerId}:${rule.id}`, ruleText, 'user', `rule:${ownerId}:${rule.id}`);
          rt.audit.append({
            traceId: `rule:${rule.id}`,
            actor: 'human',
            action: `记住规矩：${ruleText}`,
            decision: 'record',
            detail: { botId: ownerId, source: 'rule' },
          });
          // 不按点名专员强制脚本：规矩 / 自动化的确认在 mock 里各有自己的脚本（pickFlow 先认它们）
          const record = await submitTask(task, { source, contextId, idempotencyKey });
          json(res, 202, {
            taskId: record.taskId,
            status: record.status,
            accepted: true,
            rule: { botId: ownerId, name: owner?.name ?? '小助', ...rule },
          });
          return;
        }

        // 2) 「每天 / 每周X + 时间……」→ 建一条定时自动化（对照 Mira：说一句就建，到点自己开工）
        const parsedAuto = parseAutomation(task);
        if (parsedAuto) {
          if (!parsedAuto.hasTime) {
            return json(res, 400, { error: '听出了定时，但没听出几点执行。补个时间（比如「早上 9 点」）我再建，不会默认按 9 点。' });
          }
          const automation = addAutomation({ title: parsedAuto.title, schedule: parsedAuto.schedule, botId: target?.id ?? null });
          runtime().audit.append({
            traceId: automation.id,
            actor: 'human',
            action: `建定时任务：${automation.human} · ${automation.title}`,
            decision: 'record',
            detail: { automationId: automation.id },
          });
          const record = await submitTask(task, { source: 'automation-setup', contextId, idempotencyKey });
          json(res, 202, { taskId: record.taskId, status: record.status, accepted: true, automation });
          return;
        }

        // 3) 圆桌探讨：前端「圆桌探讨」开关（deliberate: true）或明确讨论措辞触发
        const forceDeliberate = body.deliberate === true || body.mode === 'deliberate';
        if (forceDeliberate || (isDeliberateText(task) && !explicit)) {
          const rawBotIds = Array.isArray(body.botIds)
            ? (body.botIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 5)
            : undefined;
          const participantSeed = rawBotIds ?? (target ? [target.id] : undefined);
          const seed = buildDeliberateSeed(
            `rt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
            participantSeed,
            body.critiqueRounds,
          );
          const record = await submitTask(task, { source, botId: target?.id, contextId, idempotencyKey, deliberateSeed: seed });
          runtime().audit.append({
            traceId: record.taskId,
            actor: 'human',
            action: `开圆桌：${task.slice(0, 60)}`,
            decision: 'record',
            detail: { participants: seed.botIds, source, ...(contextId ? { contextId } : {}) },
          });
          json(res, 202, {
            taskId: record.taskId,
            status: record.status,
            accepted: true,
            deliberate: true,
            deliberationId: seed.id,
            participantIds: seed.botIds,
          });
          return;
        }

        // 4) 普通派活
        const record = await submitTask(task, { source, botId: target?.id, contextId, idempotencyKey });
        runtime().audit.append({
          traceId: record.taskId,
          actor: 'human',
          action: `派活：${task.slice(0, 60)}`,
          decision: 'record',
          detail: { ...(target ? { botId: target.id } : {}), source, ...(contextId ? { contextId } : {}) },
        });
        json(res, 202, {
          taskId: record.taskId,
          status: record.status,
          accepted: true,
          ...(target ? { botId: target.id } : {}),
        });
        return;
      }

      // ---- 查任务 ----
      const taskMatch = pathname.match(/^\/tasks\/([^/]+)$/);
      if (taskMatch && req.method === 'GET') {
        trustApprover.poke();
        const rec = await runner.poll(taskMatch[1]);
        if (!rec) return json(res, 404, { error: '任务不存在' });
        const full = url.searchParams.get('full') === '1';
        const base = full ? withMeta(rec as unknown as Record<string, unknown>) : stripTrace(rec as unknown as Record<string, unknown>);
        const delib = deliberationViewForRecord(rec);
        json(res, 200, delib ? { ...base, deliberation: delib } : base);
        return;
      }

      // ---- 审批续跑 ----
      const approveMatch = pathname.match(/^\/tasks\/([^/]+)\/approve$/);
      if (approveMatch && req.method === 'POST') {
        const body = await readBody(req);
        // 面板/手机传 { "tu_1": true }；转成 agentia 的 { approved: boolean }
        const raw = (body.decisions ?? {}) as Record<string, boolean>;
        const reason = typeof body.reason === 'string' && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
        const decisions: Record<string, { approved: boolean; reason?: string }> = {};
        for (const [id, allow] of Object.entries(raw)) {
          decisions[id] = { approved: Boolean(allow), ...(!allow && reason ? { reason } : {}) };
        }
        const before = await runner.poll(approveMatch[1]);
        if (MOCK) mockContinue(); // 续跑直接给终局回复（脚本最后一项）
        const rec = await runner.approve(approveMatch[1], decisions, {
          decidedBy: typeof body.decidedBy === 'string' ? body.decidedBy : 'phone',
        });
        const decidedBy = typeof body.decidedBy === 'string' ? body.decidedBy : 'phone';
        const approvedCount = Object.values(decisions).filter((d) => d.approved).length;
        const rejectedCount = Object.values(decisions).filter((d) => !d.approved).length;
        const decidedIds = Object.entries(decisions).map(([id, d]) => `${id}:${d.approved ? 'yes' : 'no'}`).join(',');
        runtime().audit.append({
          traceId: approveMatch[1],
          actor: 'human',
          action: `${approvedCount > 0 ? `批准 ${approvedCount} 项` : ''}${approvedCount > 0 && rejectedCount > 0 ? '、' : ''}${rejectedCount > 0 ? `拒绝 ${rejectedCount} 项` : ''}操作${reason ? `（附意见：${reason}）` : ''}`,
          decision: rejectedCount > 0 ? 'deny' : 'allow',
          detail: { decidedBy, decidedIds, taskBeforeStatus: before?.status ?? 'unknown' },
        });
        json(res, 200, stripTrace(rec as unknown as Record<string, unknown>));
        return;
      }

      // ---- 六图策略层：只读可观测端点（不改任何现有端点契约） ----
      if (pathname === '/audit' && req.method === 'GET') {
        const rt = runtime();
        const events = rt.audit.snapshot();
        json(res, 200, { events, onDisk: rt.auditOnDisk(), count: events.length, record: rt.behaviorRecord() });
        return;
      }
      if (pathname === '/memory' && req.method === 'GET') {
        const entries = runtime().memory.snapshot();
        json(res, 200, { entries, count: entries.length });
        return;
      }
      if (pathname === '/memory/revoke' && req.method === 'POST') {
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
      }
      if (pathname === '/memory/recall' && req.method === 'POST') {
        const body = await readBody(req);
        const query = typeof body.query === 'string' ? body.query : '';
        const r = runtime().memory.recallPath(query);
        json(res, 200, { injected: r.injected, citations: r.citations, rewritten: r.rewritten });
        return;
      }
      if (pathname === '/gateway/policy' && req.method === 'GET') {
        trustApprover.poke();
        json(res, 200, gatewayPolicyView(projectRefs()));
        return;
      }
      // 按工具逐项显式放权（code_agent 按项目目录 cwd 精确放权）：开启前由前端二次确认；收回立即生效
      if (pathname === '/gateway/trust' && req.method === 'POST') {
        const body = await readBody(req);
        const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
        const cwd = typeof body.cwd === 'string' && body.cwd.trim().length > 0 ? body.cwd.trim() : undefined;
        if (typeof body.enabled !== 'boolean') {
          return json(res, 400, { error: 'enabled 必须是布尔值（true 开启免审批，false 收回放权）' });
        }
        try {
          const before =
            tool === 'code_agent'
              ? cwd !== undefined && runtime().trustPolicy.isAutoApproved(tool, { cwd })
              : runtime().trustPolicy.isAutoApproved(tool);
          runtime().trustPolicy.setAutoApprove(tool, body.enabled, cwd);
          if (before !== body.enabled) {
            const baseLabel = gatewayPolicyView().trust.candidates.find((c) => c.name === tool)?.label ?? tool;
            const label = tool === 'code_agent' && cwd ? `${baseLabel} · 目录 ${resolve(cwd)}` : baseLabel;
            runtime().audit.append({
              traceId: cwd ? `trust:${tool}:${resolve(cwd)}` : `trust:${tool}`,
              actor: 'human',
              action: body.enabled ? `放权免审批：${label}（${tool}）` : `收回放权：${label}（${tool}）`,
              decision: body.enabled ? 'allow' : 'record',
              level: 'L2',
              detail: {
                reason: body.enabled
                  ? tool === 'code_agent'
                    ? '你显式确认对该目录开启免审批，仅精确匹配此目录的编程任务（任意编程引擎）自动批准，其他目录仍需你批准'
                    : '你显式确认开启，之后该工具调用将按规则自动批准；每次自动批准仍会单独记入审计'
                  : '已恢复每次调用都需你亲自批准',
                tool,
                ...(tool === 'code_agent' && cwd ? { cwd: resolve(cwd) } : {}),
                autoApprove: body.enabled,
              },
            });
          }
          // 开启后立即扫一遍：当前正挂起等这批工具/目录的任务马上接着跑
          void trustApprover.tick().catch(() => undefined);
          return json(res, 200, { ok: true, trust: gatewayPolicyView(projectRefs()).trust });
        } catch (e) {
          return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      if (pathname === '/proactive/channel' && req.method === 'POST') {
        const body = await readBody(req);
        const importance = Number(body.importance ?? 0.5);
        const urgency = Number(body.urgency ?? 0.5);
        const quietHours = body.quietHours === true;
        json(res, 200, runtime().channelFor({ importance, urgency, quietHours }));
        return;
      }

      // ---- bot 名单：读（带各自的长期规矩） ----
      if (pathname === '/bots' && req.method === 'GET') {
        json(res, 200, { bots: botViews() });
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

      // ---- bot 设置：改一位自建专员（对照 Mira 的「助手设置」） ----
      const botMatch = pathname.match(/^\/bots\/([^/]+)$/);
      if (botMatch && req.method === 'PATCH') {
        const body = await readBody(req);
        try {
          const bot = updateBot(decodeURIComponent(botMatch[1]), body);
          app = await buildRouter();
          json(res, 200, { bot: { ...bot, rules: rulesOf(bot.id) } });
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode ?? 400;
          json(res, status, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      // ---- 长期规矩：手动加一条 / 删一条 ----
      const rulesMatch = pathname.match(/^\/bots\/([^/]+)\/rules$/);
      if (rulesMatch && req.method === 'POST') {
        const botId = decodeURIComponent(rulesMatch[1]);
        if (!findBot(botId)) return json(res, 404, { error: '专员不存在' });
        const body = await readBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (text.length < 3) return json(res, 400, { error: '规矩太短了，写清楚以后要照做的那句' });
        const rule = addRule(botId, text);
        const rt = runtime();
        rt.memory.writeFact(`rule:${botId}:${rule.id}`, rule.text, 'user', `rule:${botId}:${rule.id}`);
        rt.audit.append({
          traceId: `rule:${rule.id}`,
          actor: 'human',
          action: `记住规矩：${rule.text}`,
          decision: 'record',
          detail: { botId, source: 'profile' },
        });
        json(res, 201, { rule });
        return;
      }
      const ruleDelMatch = pathname.match(/^\/bots\/([^/]+)\/rules\/([^/]+)$/);
      if (ruleDelMatch && req.method === 'DELETE') {
        const botId = decodeURIComponent(ruleDelMatch[1]);
        const ruleId = decodeURIComponent(ruleDelMatch[2]);
        const ok = removeRule(botId, ruleId);
        if (!ok) return json(res, 404, { error: '没有这条规矩' });
        const rt = runtime();
        rt.memory.revoke(`rule:${botId}:${ruleId}`);
        rt.audit.append({
          traceId: `rule:${ruleId}`,
          actor: 'human',
          action: `删除规矩（${botId}）`,
          decision: 'record',
          detail: { botId, ruleId },
        });
        json(res, 200, { ok: true });
        return;
      }

      // ---- 助手市场：助手团 + 单个助手 ----
      if (pathname === '/market' && req.method === 'GET') {
        json(res, 200, listMarket());
        return;
      }
      if (pathname === '/market/install' && req.method === 'POST') {
        const body = await readBody(req);
        try {
          const res0 = installMarket(body.kind, body.id);
          app = await buildRouter();
          json(res, 201, { ...res0, bots: res0.bots.map((b) => ({ ...b, rules: rulesOf(b.id) })) });
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode ?? 400;
          json(res, status, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      // ---- 自动化（定时任务）：列表 / 一句话新建 / 立即跑一次 / 暂停启用 / 删除 ----
      if (pathname === '/automations' && req.method === 'GET') {
        const records = (await runner.list()) as unknown as Array<Record<string, unknown>>;
        const statusById = new Map(records.map((r) => [String(r.taskId ?? ''), String(r.status ?? '')]));
        json(res, 200, {
          automations: listAutomations().map((a) => ({
            ...a,
            lastStatus: a.lastTaskId ? statusById.get(a.lastTaskId) ?? null : null,
          })),
        });
        return;
      }
      if (pathname === '/automations' && req.method === 'POST') {
        const body = await readBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const parsed = parseAutomation(text);
        if (!parsed) {
          return json(res, 400, { error: '没听出时间：试着说「每天早上 9 点，把昨天的工作区改动汇总成几句话发给我」' });
        }
        const rawBot = typeof body.botId === 'string' ? body.botId.trim() : '';
        const target = rawBot && rawBot !== 'assistant' ? findBot(rawBot) : undefined;
        if (rawBot && rawBot !== 'assistant' && !target) return json(res, 400, { error: `没有叫「${rawBot}」的专员` });
        json(res, 201, { automation: addAutomation({ title: parsed.title, schedule: parsed.schedule, botId: target?.id ?? null }) });
        return;
      }
      const autoRunMatch = pathname.match(/^\/automations\/([^/]+)\/run$/);
      if (autoRunMatch && req.method === 'POST') {
        const a = findAutomation(autoRunMatch[1]);
        if (!a) return json(res, 404, { error: '自动化不存在' });
        const record = await submitTask(a.title, { source: 'automation', botId: a.botId ?? undefined });
        runtime().audit.append({
          traceId: record.taskId,
          actor: 'human',
          action: `手动触发定时：${a.title.slice(0, 48)}`,
          decision: 'record',
          detail: { automationId: a.id },
        });
        json(res, 202, { taskId: record.taskId, automation: recordAutomationRun(a.id, record.taskId, false) });
        return;
      }
      const autoToggleMatch = pathname.match(/^\/automations\/([^/]+)\/toggle$/);
      if (autoToggleMatch && req.method === 'POST') {
        const a = findAutomation(autoToggleMatch[1]);
        if (!a) return json(res, 404, { error: '自动化不存在' });
        const body = await readBody(req);
        const enabled = typeof body.enabled === 'boolean' ? body.enabled : !a.enabled;
        json(res, 200, { automation: setAutomationEnabled(a.id, enabled) });
        return;
      }
      const autoDelMatch = pathname.match(/^\/automations\/([^/]+)$/);
      if (autoDelMatch && req.method === 'DELETE') {
        if (!removeAutomation(autoDelMatch[1])) return json(res, 404, { error: '自动化不存在' });
        json(res, 200, { ok: true });
        return;
      }

      // ---- 编程引擎状态（CLI 检测 + API 密钥状态）与密钥配置（明文不落响应，保存即生效） ----
      if (pathname === '/coders' && req.method === 'GET') {
        json(res, 200, { coders: await detectCoders(), credentials: getCoderCredentialsStatus() });
        return;
      }
      if (pathname === '/coders/credentials' && req.method === 'POST') {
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
      }
      if (pathname.startsWith('/coders/credentials/') && req.method === 'DELETE') {
        const engine = decodeURIComponent(pathname.slice('/coders/credentials/'.length)).trim();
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
      }

      // ---- 蜂巢：每位专员此刻的状态 + 技能 / 工具 / 历史统计 ----
      if (pathname === '/hive' && req.method === 'GET') {
        const records = (await runner.list()) as unknown as Array<Record<string, unknown>>;
        json(res, 200, buildHive(records, listBots(), runner.inFlight, allRules()));
        return;
      }

      // ---- 派活预判：这句话大概走谁、要不要批准（不调模型，瞬回） ----
      if (pathname === '/route' && req.method === 'POST') {
        const body = await readBody(req);
        const task = typeof body.task === 'string' ? body.task.trim() : '';
        if (!task) return json(res, 400, { error: '缺少 task' });
        const botId = typeof body.botId === 'string' ? body.botId : undefined;
        // 带上在飞 / 等批准的任务，做「开工查重」（duplicateOf）
        const records = (await runner.list()) as unknown as Array<Record<string, unknown>>;
        const active = records
          .filter((r) => r.status === 'queued' || r.status === 'running' || r.status === 'suspended')
          .map((r) => ({ taskId: String(r.taskId ?? ''), title: titleOfRecord(r), status: String(r.status ?? '') }));
        const routeBotIds = Array.isArray(body.botIds)
          ? (body.botIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 5)
          : undefined;
        json(res, 200, planRoute(task, listBots(), botId, active, body.deliberate === true, routeBotIds));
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
      if (pathname === '/board' && req.method === 'GET') {
        const records = await runner.list();
        const all = records.map((r) => {
          const clean = stripTrace(r as unknown as Record<string, unknown>, true);
          const delib = deliberationViewForRecord(r);
          return delib ? { ...clean, deliberation: delib } : clean;
        });
        const needsAction = all.filter((r) => r.status === 'suspended');
        const rawLimit = Number(url.searchParams.get('limit') ?? 30);
        const rawOffset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 30;
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
        // 分页必须按 createdAt 从新到旧切：第一页是最新 limit 条，offset 翻更早的历史，避免把最新任务截在页外
        const pool = [...all].sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
        json(res, 200, {
          summary: {
            total: all.length,
            inFlight: runner.inFlight,
            needsAction: needsAction.length,
          },
          needsAction,
          recent: pool.slice(offset, offset + limit),
          hasMore: offset + limit < pool.length,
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
      const rawStatus = (err as { status?: unknown })?.status;
      const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600
        ? rawStatus
        : (err as Error)?.name === 'TaskInputError' ? 400 : 500;
      json(res, status, { error: msg });
    }
  });

  // 自动化调度：每 30 秒看一次谁到点了，到点就派活并推进 nextRunAt（unref：不拖住进程退出）
  const automationTick = setInterval(async () => {
    try {
      for (const a of dueAutomations()) {
        // 图 5/6 主动调度：去重 + 打扰决策（审计 + 日志）；到点仍照常派活，不改现有行为
        const gate = runtime().proactiveGate(
          a.id,
          a.title,
          { importance: 0.8, urgency: 0.6, quietHours: false },
          `automation:${a.id}:${Date.now().toString(36)}`,
        );
        const rec = await submitTask(a.title, { source: 'automation', botId: a.botId ?? undefined });
        recordAutomationRun(a.id, rec.taskId, true);
        console.log(`[automation] ${a.human} 到点开工：${a.title} → ${rec.taskId}（通知 ${gate.channel}${gate.accept ? '' : '·去重'}）`);
      }
    } catch (e) {
      console.error('[automation] 调度失败：', e);
    }
  }, 30_000);
  automationTick.unref?.();

  server.listen(PORT, () => {
    console.log(`[superdesk] 统一入口已启动 http://127.0.0.1:${PORT}  ${MOCK ? '(mock 模式)' : ''}`);
    console.log(`[superdesk] 任务持久化：${TASKS_FILE}`);
  });
}

boot().catch((err) => {
  console.error('[superdesk] 启动失败：', err);
  process.exit(1);
});
