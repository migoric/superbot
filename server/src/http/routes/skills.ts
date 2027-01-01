/**
 * 「专员手艺库」与按需技能目录路由（仅负责人可管理，由 authorizeCollabRoute 统一拦截非 owner）。
 * 安全语义：LLM/模板蒸馏产物一律先进 draft，人审 approve 后才成为线上 liveVersion；回滚保留全部历史快照。
 */
import type { HttpServices } from '../services.js';
import type { RouteDef } from '../router.js';
import { json, readBody } from '../router.js';
import { runtime } from '../../runtime/index.js';
import { skillStore } from '../../runtime/skill-store.js';
import { distillSkillProposal } from '../../runtime/skill-distill.js';
import { skillCatalog } from '../../tools/skill-catalog.js';
import { replayValidateSkill, checkSkillSecurity } from '../../runtime/skill-replay.js';
import { SkillValidationRunner } from '../../runtime/skill-eval/validate-service.js';
import { loadSkillEvalSuite, buildSkillEvalSuite, validateSuiteCases, saveSkillEvalSuite, resolveSkillEvalSuite } from '../../runtime/skill-eval/eval-suite.js';
import { buildAggregateInsights, harvestTraceSkeleton, sharedMetricsSink } from '../../runtime/rsi-evidence.js';
import { titleOfRecord } from '../../bots/hive.js';
import type { Trace } from '@migor/agentia';
import { taskViewsOf } from '../../tasks/task-view.js';

export function createSkillRoutes(s: HttpServices): RouteDef[] {
  const validationRunner = s.validationRunner ?? new SkillValidationRunner();
  const refreshAll = async (): Promise<void> => {
    skillCatalog().refresh();
    await s.rebuildRouter();
  };

  return [
    {
      // 注意：路由器按注册顺序首个匹配生效，静态路径必须放在 '/skills/:id' 之前
      method: 'GET',
      pattern: '/skills/auto-evolution',
      handler: async (_req, res) => {
        if (!s.autoEvolution) return json(res, 503, { error: '全自动手艺进化服务未装配' });
        return json(res, 200, s.autoEvolution.getSnapshot());
      },
    },
    {
      method: 'POST',
      pattern: '/skills/auto-evolution/config',
      handler: async (req, res) => {
        if (!s.autoEvolution) return json(res, 503, { error: '全自动手艺进化服务未装配' });
        const body = await readBody(req);
        const r = s.autoEvolution.updateConfig(body);
        if (!r.ok) return json(res, 400, { error: r.error });
        return json(res, 200, { ok: true, snapshot: r.snapshot });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/auto-evolution/run',
      handler: async (_req, res) => {
        if (!s.autoEvolution) return json(res, 503, { error: '全自动手艺进化服务未装配' });
        const result = await s.autoEvolution.runOnceManual();
        return json(res, 200, { ok: true, result, snapshot: s.autoEvolution.getSnapshot() });
      },
    },
    {
      method: 'GET',
      pattern: '/skills',
      handler: async (_req, res, ctx) => {
        const includeArchived = ctx.url.searchParams.get('archived') === '1';
        return json(res, 200, {
          skills: skillStore().list({ includeArchived }),
          catalog: skillCatalog().list(),
          consolidation: skillStore().consolidationSuggestions(),
        });
      },
    },
    {
      method: 'GET',
      pattern: '/skills/:id',
      handler: async (_req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        const meta = skillStore().get(id);
        if (!meta) return json(res, 404, { error: '手艺不存在' });
        const draftContent = skillStore().readContent(id, { version: 'latest' });
        const liveContent = meta.liveVersion !== null ? skillStore().readContent(id, { version: meta.liveVersion }) : null;
        return json(res, 200, { skill: meta, draftContent, liveContent });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/propose',
      handler: async (req, res, _ctx) => {
        const body = await readBody(req);
        const records = taskViewsOf(await s.runner.list());
        const strArr = (v: unknown): string[] | undefined =>
          Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 20) : undefined;
        const result = await distillSkillProposal(
          {
            records,
            ...(strArr(body.taskIds) ? { skillIds: strArr(body.taskIds) } : {}),
            ...(typeof body.chainId === 'string' && body.chainId ? { chainId: body.chainId } : {}),
            ...(typeof body.botId === 'string' && body.botId ? { botId: body.botId } : {}),
            ...(typeof body.skillId === 'string' && body.skillId ? { existingSkillId: body.skillId } : {}),
            ...(typeof body.nameHint === 'string' && body.nameHint.trim() ? { nameHint: body.nameHint.trim() } : {}),
            ...(typeof body.instruction === 'string' && body.instruction.trim() ? { instruction: body.instruction.trim() } : {}),
            feedback: runtime().feedback.list({ limit: 5_000 }),
          },
        );
        if ('error' in result) return json(res, 400, { error: result.error });
        runtime().audit.append({
          traceId: `skill:${result.skill.id}`,
          actor: 'human',
          action: `提炼手艺候选提案「${result.skill.name}」（v${result.skill.latestVersion}，模型蒸馏）`,
          decision: 'record',
          detail: { skillId: result.skill.id, sourceTaskIds: result.sourceTaskIds, distilledBy: result.distilledBy },
        });
        return json(res, 200, { ok: true, ...result });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/:id/approve',
      handler: async (req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        const body = await readBody(req);
        const version = typeof body.version === 'number' && Number.isInteger(body.version) ? body.version : undefined;
        const cur = skillStore().get(id);
        const targetV = version ?? cur?.latestVersion ?? 1;
        const targetContent = skillStore().readContent(id, { version: targetV });
        const sec = targetContent ? checkSkillSecurity(targetContent) : { pass: false, issues: ['版本快照不存在'] };
        if (!sec.pass) {
          return json(res, 409, { error: `安全红线检查未通过，禁止上线（force=true 也不能豁免注入/危险命令红线）：${sec.issues.join('；')}`, securityPass: false, securityIssues: sec.issues });
        }
        if (cur?.lastValidation && cur.lastValidation.version === targetV && cur.lastValidation.verdict === 'fail' && body.force !== true) {
          return json(res, 409, { error: '该版本回放验证未跑赢基线或未通过安全结构检查，请审阅验证报告后确认是否仍要强制启用（force=true）。', requiresForce: true, validation: cur.lastValidation });
        }
        const useCanary = body.canary === true;
        const ratio = typeof body.ratio === 'number' && Number.isFinite(body.ratio) ? body.ratio : undefined;
        const meta = skillStore().approve(id, useCanary ? { ...(version !== undefined ? { version } : {}), canary: true, ...(ratio !== undefined ? { ratio } : {}) } : version);
        if (!meta) return json(res, 404, { error: '手艺或指定版本不存在' });
        await refreshAll();
        runtime().audit.append({
          traceId: `skill:${id}`,
          actor: 'human',
          action: `启用专员手艺「${meta.name}」v${meta.liveVersion}`,
          decision: 'allow',
          detail: { skillId: id, liveVersion: meta.liveVersion },
        });
        return json(res, 200, { ok: true, skill: meta });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/:id/validate',
      handler: async (req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        const meta = skillStore().get(id);
        if (!meta) return json(res, 404, { error: '手艺不存在' });
        const content = skillStore().readContent(id, { version: 'latest' });
        if (!content) return json(res, 400, { error: '找不到该版本技能内容' });
        const body = await readBody(req);
        const records = taskViewsOf(await s.runner.list());
        let report;
        if (body.mode === 'static') {
          report = await replayValidateSkill({ skill: meta, content, allRecords: records, mode: 'static' });
          skillStore().setValidation(id, report);
        } else {
          // mode 'harness' 与兼容旧客户端的 'simulation' 统一走真实沙盒回放（不再用 LLM 脑内推演打分）
          report = await validationRunner.run({
            skill: meta,
            content,
            records,
            store: skillStore(),
            deps: {
              ...(typeof body.repeat === 'number' && Number.isFinite(body.repeat) ? { repeat: body.repeat } : {}),
              ...(body.refreshSuite === true ? { refreshSuite: true } : {}),
            },
          });
        }
        const updated = skillStore().get(id) ?? meta;
        runtime().audit.append({
          traceId: `skill:${id}`,
          actor: 'human',
          action: `手艺「${meta.name}」${report.mode === 'static' ? '静态结构检查' : '沙盒回放验证'}：${report.verdict === 'pass' ? '通过' : '未通过'}（通过率 ${report.scoreBaseline}→${report.scoreCandidate}）`,
          decision: report.verdict === 'pass' ? 'allow' : 'deny',
          detail: { skillId: id, mode: report.mode, delta: report.delta, verdict: report.verdict },
        });
        return json(res, 200, { ok: true, skill: updated, validation: report });
      },
    },
    {
      method: 'GET',
      pattern: '/skills/:id/eval-suite',
      handler: async (_req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        const meta = skillStore().get(id);
        if (!meta) return json(res, 404, { error: '手艺不存在' });
        const saved = loadSkillEvalSuite(skillStore().rootDir, id);
        const suite = saved ?? buildSkillEvalSuite({ skill: meta, records: taskViewsOf(await s.runner.list()) });
        return json(res, 200, { ok: true, suite, persisted: saved !== null });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/:id/eval-suite',
      handler: async (req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        if (!skillStore().get(id)) return json(res, 404, { error: '手艺不存在' });
        const body = await readBody(req);
        const v = validateSuiteCases(body.cases);
        if (!v.ok) return json(res, 400, { error: v.error });
        saveSkillEvalSuite({ version: 1, skillId: id, updatedAt: Date.now(), cases: v.cases }, skillStore().rootDir);
        return json(res, 200, { ok: true, saved: true, cases: v.cases });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/:id/canary',
      handler: async (req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        const body = await readBody(req);
        const version = typeof body.version === 'number' && Number.isInteger(body.version) ? body.version : undefined;
        const cur = skillStore().get(id);
        const targetV = version ?? cur?.latestVersion ?? 1;
        const targetContent = skillStore().readContent(id, { version: targetV });
        const sec = targetContent ? checkSkillSecurity(targetContent) : { pass: false, issues: ['版本快照不存在'] };
        if (!sec.pass) {
          return json(res, 409, { error: `安全红线检查未通过，禁止上线（force=true 也不能豁免注入/危险命令红线）：${sec.issues.join('；')}`, securityPass: false, securityIssues: sec.issues });
        }
        if (cur?.lastValidation && cur.lastValidation.version === targetV && cur.lastValidation.verdict === 'fail' && body.force !== true) {
          return json(res, 409, { error: '该版本回放验证未通过，灰度上线同样受门控保护；请审阅报告后确认是否强制灰度（force=true）。', requiresForce: true, validation: cur.lastValidation });
        }
        const meta = skillStore().approve(id, { ...(version !== undefined ? { version } : {}), canary: true, ...(typeof body.ratio === 'number' ? { ratio: body.ratio } : {}) });
        if (!meta) return json(res, 404, { error: '手艺或指定版本不存在' });
        await refreshAll();
        runtime().audit.append({
          traceId: `skill:${id}`,
          actor: 'human',
          action: `手艺「${meta.name}」开启灰度试用（比例 ${Math.round((meta.canaryRatio ?? 0.2) * 100)}%，按任务哈希稳定分桶）`,
          decision: 'allow',
          detail: { skillId: id, ratio: meta.canaryRatio, liveVersion: meta.liveVersion },
        });
        return json(res, 200, { ok: true, skill: meta });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/:id/pause',
      handler: async (_req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        const meta = skillStore().pause(id);
        if (!meta) return json(res, 404, { error: '手艺不存在' });
        await refreshAll();
        runtime().audit.append({
          traceId: `skill:${id}`,
          actor: 'human',
          action: `暂停专员手艺「${meta.name}」`,
          decision: 'record',
          detail: { skillId: id },
        });
        return json(res, 200, { ok: true, skill: meta });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/:id/rollback',
      handler: async (req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        const body = await readBody(req);
        const version = Number(body.version);
        if (!Number.isInteger(version) || version < 1) return json(res, 400, { error: '请提供要回滚到的有效版本号 version' });
        const meta = skillStore().rollback(id, version);
        if (!meta) return json(res, 404, { error: '手艺或目标版本快照不存在' });
        await refreshAll();
        runtime().audit.append({
          traceId: `skill:${id}`,
          actor: 'human',
          action: `回滚专员手艺「${meta.name}」到 v${version} 内容（生成新版本 v${meta.latestVersion}）`,
          decision: 'allow',
          detail: { skillId: id, targetVersion: version, newVersion: meta.latestVersion },
        });
        return json(res, 200, { ok: true, skill: meta });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/:id/archive',
      handler: async (_req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        const meta = skillStore().archive(id);
        if (!meta) return json(res, 404, { error: '手艺不存在' });
        await refreshAll();
        runtime().audit.append({
          traceId: `skill:${id}`,
          actor: 'human',
          action: `归档专员手艺「${meta.name}」（线上立即停用）`,
          decision: 'record',
          detail: { skillId: id },
        });
        return json(res, 200, { ok: true, skill: meta });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/:id/delete',
      handler: async (_req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        const ok = skillStore().remove(id);
        if (!ok) return json(res, 400, { error: '手艺不存在或仍处于线上启用/灰度状态（请先暂停后再删除）' });
        await refreshAll();
        return json(res, 200, { ok: true });
      },
    },
    {
      method: 'POST',
      pattern: '/skills/:id/edit',
      handler: async (req, res, ctx) => {
        const id = decodeURIComponent(ctx.params.id);
        const cur = skillStore().get(id);
        if (!cur) return json(res, 404, { error: '手艺不存在' });
        const body = await readBody(req);
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        if (content.length < 20) return json(res, 400, { error: '技能正文至少 20 字' });
        if (content.length > 30_000) return json(res, 400, { error: '技能正文请控制在 30000 字以内' });
        const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : cur.name;
        const description = typeof body.description === 'string' && body.description.trim() ? body.description.trim() : cur.description;
        const skill = skillStore().saveProposal({
          skillId: id,
          name,
          description,
          content: content.endsWith('\n') ? content : `${content}\n`,
          ownerBots: cur.ownerBots,
          triggers: cur.triggers,
          note: '人工编辑保存',
          distilledBy: 'manual',
        });
        if (body.approve === true) {
          const nextContent = skillStore().readContent(id, { version: skill.latestVersion }) ?? content;
          const sec = checkSkillSecurity(nextContent);
          if (!sec.pass) return json(res, 409, { error: `草稿已保存，但安全红线未通过，拒绝直接启用：${sec.issues.join('；')}`, securityPass: false, securityIssues: sec.issues });
          const approved = skillStore().approve(id, skill.latestVersion)!;
          await refreshAll();
          return json(res, 200, { ok: true, skill: approved });
        }
        return json(res, 200, { ok: true, skill });
      },
    },
    {
      // 基于真实任务 trace 的跨 run 归因报告（agentia mergeRunReports + costByCapability 口径）与 metricsSink 分位摘要
      method: 'GET',
      pattern: '/skills/rsi/insights',
      handler: async (_req, res, ctx) => {
        const limitRaw = Number(ctx.url.searchParams.get('limit') ?? 60);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 60;
        const records = taskViewsOf(await s.runner.list());
        const traces: Trace[] = [];
        for (const r of records.slice(-limit * 2)) {
          const t = (r.result as { trace?: Trace } | undefined)?.trace;
          if (t && Array.isArray(t.spans) && t.spans.length > 0) traces.push(t);
        }
        return json(res, 200, buildAggregateInsights(traces.slice(-limit)));
      },
    },
    {
      // Prometheus 文本指标（与 metricsSink 同源，ownerOnly 鉴权保护）
      method: 'GET',
      pattern: '/skills/rsi/metrics',
      handler: async (_req, res) => {
        const text = sharedMetricsSink().render();
        res.writeHead(200, { 'content-type': sharedMetricsSink().contentType ?? 'text/plain; version=0.0.4', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      },
    },
    {
      // 从失败（或指定）任务 trace 生成 defineEval 回归骨架——诚实标注「脚手架须人工核对」，不自动写进测试目录
      method: 'POST',
      pattern: '/skills/rsi/harvest-failed',
      handler: async (req, res) => {
        const body = await readBody(req);
        const limitRaw = Number(body.limit ?? 5);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(20, Math.floor(limitRaw))) : 5;
        const explicitIds = Array.isArray(body.taskIds) ? body.taskIds.filter((x): x is string => typeof x === 'string').slice(0, 20) : [];
        const records = taskViewsOf(await s.runner.list());
        const byId = new Map(records.map((r) => [String(r.taskId ?? ''), r]));
        const picked: Array<Record<string, unknown>> = [];
        if (explicitIds.length > 0) {
          for (const id of explicitIds) {
            const r = byId.get(id);
            if (r) picked.push(r);
          }
        } else {
          for (const r of [...records].reverse()) {
            if (r.status === 'failed' && picked.length < limit) picked.push(r);
          }
        }
        const items: Array<{ taskId: string; title: string; skeleton: string }> = [];
        for (const r of picked) {
          const trace = (r.result as { trace?: Trace } | undefined)?.trace;
          if (!trace || !Array.isArray(trace.spans)) continue;
          items.push({
            taskId: String(r.taskId ?? ''),
            title: titleOfRecord(r),
            skeleton: harvestTraceSkeleton(trace, { taskPrompt: titleOfRecord(r) }),
          });
        }
        const combinedSource = [
          `// 从 ${items.length} 个真实任务 trace 生成的回归用例骨架（生成时间 ${new Date().toISOString()}）`,
          `// 使用前：人工核对每条 input / client 脚本与 expect 断言，把用例放进 defineEval({ app: ..., cases: [...], expect: ... })`,
          `import { scriptedClient, defineEval } from '@migor/agentia';`,
          `// 用例字面量（参考）：`,
          ...items.map((it) => `\n// ---- 来源任务 ${it.taskId}：${it.title.replace(/\n/g, ' ').slice(0, 80)} ----\n${it.skeleton}`),
          '',
        ].join('\n');
        runtime().audit.append({
          traceId: `harvest:${Date.now().toString(36)}`,
          actor: 'human',
          action: `生成失败任务回归骨架 ${items.length} 条（供人工核对）`,
          decision: 'record',
          detail: { count: items.length },
        });
        return json(res, 200, { count: items.length, items, combinedSource });
      },
    },
  ];
}
