/**
 * 统一派活入口与派活预判路由。
 */
import type { HttpServices } from '../services.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { runtime } from '../../runtime/index.js';
import { checkMemberQuota, recordTaskRequester, syncCollabUsage } from '../../collab/collab-store.js';
import { listBots } from '../../bots/bots.js';
import { findBot } from '../../bots/bots.js';
import { titleOfRecord } from '../../bots/hive.js';
import { addRule, extractRule, resolveMention } from '../../bots/rules.js';
import { planRoute, TEMPLATES } from '../../router/routing.js';
import { addAutomation, parseAutomation } from '../../automations/automations.js';
import { buildDeliberateSeed, isDeliberateText } from '../../router/deliberate.js';
import { localBridgeAvailable } from '../../bridge/mac.js';
import { parseAttachments, parseCodeOpts } from '../../tasks/task-input.js';
import { taskSpaceOfRecord } from '../../tasks/task-space.js';

export function createDispatchRoutes(s: HttpServices): RouteDef[] {
  const { runner, mock: MOCK, submitTask } = s;
  return [
  {
    method: 'POST',
    pattern: '/dispatch',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      let task = typeof body.task === 'string' ? body.task.trim() : '';
      if (!task) return json(res, 400, { error: '缺少 task' });
      try {
      syncCollabUsage((await runner.list()) as unknown as Array<Record<string, unknown>>);
      } catch { /* 计量快照读取异常不阻断派活 */ }
      const quota = checkMemberQuota(identity);
      if (!quota.ok) return json(res, quota.status, { error: quota.error });
      const contextId = typeof body.contextId === 'string' ? body.contextId : undefined;
      const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined;
      const source = typeof body.source === 'string' ? body.source : 'dispatch';
      // 图 6/6 信任边界：外部内容（邮件/web/转发）剥离可执行指令 + 标 origin=web，
      // 用户直接派活（botfloor/mac/phone）原样放行，不误伤现有门禁
      const sanitized = runtime().sanitizeDispatch(task, source, `dispatch:${Date.now().toString(36)}`);
      task = sanitized.text;
      const bots = listBots();
      // 结构化 @ 点名（前端候选弹窗选中后传 botIds）：存真实 botId，不受同名/半截名字影响
      const rawBotIds = Array.isArray(body.botIds)
        ? (body.botIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()).slice(0, 5)
        : [];
      const validBotIds = [...new Set(rawBotIds)].filter((id) => id !== 'assistant');
      const invalidBotId = validBotIds.find((id) => !findBot(id));
      if (invalidBotId) return json(res, 400, { error: `没有叫「${invalidBotId}」的专员` });
      const firstIdTarget = validBotIds.length > 0 ? (findBot(validBotIds[0]!) ?? undefined) : undefined;
      // 点名某位专员（快捷派活 / 派活卡的「指定」）：不用关键词猜，直接交给那位
      const rawBot = typeof body.botId === 'string' ? body.botId.trim() : '';
      const explicit = rawBot && rawBot !== 'assistant' ? findBot(rawBot) : undefined;
      if (rawBot && rawBot !== 'assistant' && !explicit) return json(res, 400, { error: `没有叫「${rawBot}」的专员` });
      // 文本里 @ 了某位专员（「@信雅 把这句话……」）也算点名
      const mention = resolveMention(task, bots);
      const target = explicit ?? firstIdTarget ?? mention ?? undefined;
      if (target?.id === 'ops' && !MOCK && !localBridgeAvailable()) {
      return json(res, 409, {
        error: '妙手的本机界面执行桥当前不可用（非 macOS 或 SUPERDESK_AX_BRIDGE=0）。可先交给鲁班改代码，或知微/主笔处理文本。',
        code: 'OPS_BRIDGE_UNAVAILABLE',
      });
      }
      const codeOpts = parseCodeOpts(body.codeOpts);
      const attachments = parseAttachments(body.attachments);
      const quiet = body.quiet === true;

      // 1) 「以后……」→ 记成长期规矩（对照 Mira：说「以后……」自动沉淀，不用改配置）
      const ruleText = extractRule(task);
      if (ruleText) {
      const plan = planRoute(task, bots, target?.id);
      const ownerId = plan.rule?.botId ?? target?.id ?? 'assistant';
      const owner = ownerId === 'assistant' ? undefined : findBot(ownerId);
      const rule = addRule(ownerId, ruleText);
      // Router system 里嵌了规矩清单，增删规矩后必须立即重建，否则顶层 Router 仍按旧规矩行事直到重启
      await s.rebuildRouter();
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
      const record = await submitTask(task, { source, contextId, idempotencyKey, attachments, spaceId, ...(quiet ? { quiet: true } : {}) });
      recordTaskRequester(record.taskId, identity, spaceId);
      json(res, 202, {
        taskId: record.taskId,
        status: record.status,
        accepted: true,
        ...(quiet ? { quiet: true } : {}),
        rule: { botId: ownerId, name: owner?.name ?? '中枢', ...rule },
      });
      return;
      }

      // 2) 「每天 / 每周X + 时间……」→ 建一条定时自动化（对照 Mira：说一句就建，到点自己开工）
      const parsedAuto = parseAutomation(task);
      if (parsedAuto) {
      if (!parsedAuto.hasTime) {
        return json(res, 400, { error: '听出了定时，但没听出几点执行。补个时间（比如「早上 9 点」）我再建，不会默认按 9 点。' });
      }
      const automation = addAutomation({ title: parsedAuto.title, schedule: parsedAuto.schedule, botId: target?.id ?? null, createdByName: identity.name, spaceId });
      await s.rebuildRouter();
      runtime().audit.append({
        traceId: automation.id,
        actor: 'human',
        action: `建定时任务：${automation.human} · ${automation.title}`,
        decision: 'record',
        detail: { automationId: automation.id },
      });
      const record = await submitTask(task, { source: 'automation-setup', contextId, idempotencyKey, attachments, spaceId, ...(quiet ? { quiet: true } : {}) });
      recordTaskRequester(record.taskId, identity, spaceId);
      json(res, 202, { taskId: record.taskId, status: record.status, accepted: true, automation });
      return;
      }

      // 3) 圆桌探讨：前端「圆桌探讨」开关（deliberate: true）或明确讨论措辞触发
      const forceDeliberate = body.deliberate === true || body.mode === 'deliberate';
      if (forceDeliberate || (isDeliberateText(task) && !explicit)) {
      const participantSeed = validBotIds.length > 0 ? validBotIds : (target ? [target.id] : undefined);
      const seed = buildDeliberateSeed(
        `rt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        participantSeed,
        body.critiqueRounds,
      );
      const record = await submitTask(task, { source, botId: target?.id, contextId, idempotencyKey, deliberateSeed: seed, attachments, spaceId, ...(quiet ? { quiet: true } : {}) });
      recordTaskRequester(record.taskId, identity, spaceId);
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
      const mentionedLabels = validBotIds.map((id) => `${findBot(id)?.name ?? id}（${id}）`).join('、');
      const mentionExtraContext = validBotIds.length >= 2
        ? `【用户 @ 点名协同】用户在输入框里通过 @ 明确点名了这些专员协同执行：${mentionedLabels}。请中枢优先委派给上述专员分工完成并汇总结果，不要把多份活全压给一个专员。`
        : undefined;
      const record = await submitTask(task, {
      source,
      botId: target?.id,
      contextId,
      idempotencyKey,
      ...(codeOpts ? { codeOpts } : {}),
      ...(mentionExtraContext ? { extraContext: mentionExtraContext } : {}),
      attachments,
      spaceId,
      ...(quiet ? { quiet: true } : {}),
      });
      recordTaskRequester(record.taskId, identity, spaceId);
      runtime().audit.append({
      traceId: record.taskId,
      actor: 'human',
      action: `派活：${task.slice(0, 60)}${identity.via === 'member' ? `（${identity.name}）` : ''}`,
      decision: 'record',
      detail: { memberId: identity.id, memberName: identity.name, ...(target ? { botId: target.id } : {}), source, ...(contextId ? { contextId } : {}), ...(codeOpts ? { codeOpts: codeOpts as Record<string, unknown> } : {}), ...(quiet ? { quiet: true, deliveryLevel: 'L0' } : {}) },
      });
      json(res, 202, {
      taskId: record.taskId,
      status: record.status,
      accepted: true,
      ...(quiet ? { quiet: true, deliveryLevel: 'L0' } : {}),
      ...(MOCK ? { mock: true } : {}),
      ...(target ? { botId: target.id } : {}),
      ...(codeOpts ? { codeOpts } : {}),
      });
      return;
    },
  },
  {
    method: 'POST',
    pattern: '/route',
    handler: async (req, res, ctx) => {
      const { params, url, identity, spaceId } = ctx;
      const body = await readBody(req);
      const task = typeof body.task === 'string' ? body.task.trim() : '';
      if (!task) return json(res, 400, { error: '缺少 task' });
      const botId = typeof body.botId === 'string' ? body.botId : undefined;
      // 带上在飞 / 等批准的任务，做「开工查重」（duplicateOf）
      const records = (await runner.list()) as unknown as Array<Record<string, unknown>>;
      const active = records
      .filter((r) => (r.status === 'queued' || r.status === 'running' || r.status === 'suspended') && taskSpaceOfRecord(r) === spaceId)
      .map((r) => ({ taskId: String(r.taskId ?? ''), title: titleOfRecord(r), status: String(r.status ?? '') }));
      const routeBotIds = Array.isArray(body.botIds)
      ? (body.botIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 5)
      : undefined;
      json(res, 200, planRoute(task, listBots(), botId, active, body.deliberate === true, routeBotIds));
      return;
    },
  },
  ];
}
