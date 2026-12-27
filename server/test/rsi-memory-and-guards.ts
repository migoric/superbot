/**
 * Personal Agent RSI + 护栏增强单元测试（零网络、纯确定性）：
 * 覆盖记忆三槽/作用域隔离/待确认闭环/防谄媚标注/supersede 链、反馈账本持久化与聚合、
 * 来源可达性滚动统计、近似查询拦截与连续拦截升级、思考正文重复熔断策略、技能库双指针版本/回滚/蒸馏降级与 SkillCatalog、queue 串行与重启恢复。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemorySystem, formatMemoryInjectionLine } from '../src/runtime/memory.js';
import { LlmExtractStrategy } from '../src/runtime/memory-llm-extractor.js';
import { FeedbackLedger } from '../src/runtime/feedback-ledger.js';
import { SourceStatsStore } from '../src/tools/source-stats.js';
import { createLoopGuardMiddleware, normalizeQuerySignature } from '../src/runtime/loop-guard.js';
import { withRepetitionGuard } from '../src/runtime/repetition-guard.js';
import { SkillStore } from '../src/runtime/skill-store.js';
import { SkillCatalog, parseSkillFrontmatter } from '../src/tools/skill-catalog.js';
import { distillSkillProposal } from '../src/runtime/skill-distill.js';
import { SteerQueueStore } from '../src/tasks/steer-queue.js';
import { extractSteerMaterial, buildSteerExtraContext } from '../src/tasks/steer-context.js';
import { buildRouter } from '../src/router/router.js';

const tmp = mkdtempSync(join(tmpdir(), 'sb-rsi-unit-'));
let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, `断言失败：${name}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

async function main(): Promise<void> {
  // ---------- 1. 记忆三槽 / scope / 确认闭环 / 防谄媚 / supersede ----------
  {
    let clock = 1_000_000;
    const mem = new MemorySystem({ file: ':memory:', now: () => clock });
    mem.writeFact('guard.deploy', '部署前必须先跑单元测试', 'user', 'ui', { kind: 'guardrail', scope: { kind: 'bot', id: 'coder' } });
    const crossBot = mem.recallPath('部署 测试', { scope: { botId: 'research' } });
    ok('bot 作用域记忆不会跨专员泄漏', crossBot.injected.length === 0);
    const sameBot = mem.recallPath('部署 测试', { scope: { botId: 'coder' } });
    ok('bot 作用域记忆对匹配专员召回', sameBot.injected.length === 1 && sameBot.injected[0]!.kind === 'guardrail');
    const noScope = mem.recallPath('部署 测试');
    ok('未提供 scope 时非 global 记忆 fail-closed 不召回', noScope.injected.length === 0);

    // workspace scope
    mem.writeFact('pref.report', '汇报偏好三段式', 'user', 'ui', { kind: 'preference', scope: { kind: 'workspace', id: 'sp_a' } });
    ok('workspace 作用域只在同空间召回', mem.recallPath('汇报', { scope: { spaceId: 'sp_b' } }).injected.length === 0 && mem.recallPath('汇报', { scope: { spaceId: 'sp_a' } }).injected.length === 1);

    // 低置信待确认持久化 + confirm/reject
    const ext = {
      extract: () => [{ key: 'guard.tool.ua', value: '抓取 X 站必须带自定义 UA', tier: 'semantic' as const, origin: 'tool' as const, source: 't1', at: clock, confidence: 0.6 }],
    };
    const wp = mem.writePath('x', 'tool', 't1', { persistPending: true });
    // RuleExtractor 不会抽 'x'，改用自定义 extractor 的实例验证：
    void wp;
    const mem2 = new MemorySystem({ file: ':memory:', extractor: ext, now: () => clock });
    const r1 = mem2.writePath('x', 'tool', 't1', { persistPending: true });
    ok('persistPending 将低置信候选持久化到待确认', r1.needConfirm.length === 1 && mem2.pendingCount() === 1);
    ok('未确认的待确认记忆绝不召回', mem2.recallPath('抓取 UA').injected.length === 0);
    const pendId = mem2.list({ onlyPending: true })[0]!.id!;
    ok('confirm 后记忆生效并参与召回', Boolean(mem2.confirm(pendId)) && mem2.recallPath('抓取 UA').injected.length === 1);
    ok('已确认记忆 pendingCount 归零', mem2.pendingCount() === 0);

    // 防谄媚：isClaim 自动 gate 到 needConfirm，确认后带「非客观定论」标注
    const mem3 = new MemorySystem({ file: ':memory:', now: () => clock });
    mem3.writeFact('fact.claim.mars', '火星殖民地今天已经通车', 'user', 'chat', { isClaim: true, gateClaims: true, persistPending: true });
    ok('writeFact isClaim 也受 gateClaims 门控', mem3.pendingCount() === 1 && mem3.recallPath('火星殖民地').injected.length === 0);
    const mem4 = new MemorySystem({
      file: ':memory:',
      now: () => clock,
      extractor: { extract: () => [{ key: 'fact.claim.x', value: '用户坚称某药包治百病', tier: 'semantic', origin: 'user', source: 'chat', at: clock, confidence: 0.9, isClaim: true }] },
    });
    const cr = mem4.writePath('用户坚称某药包治百病', 'user', 'chat', { persistPending: true, gateClaims: true });
    ok('高置信但 isClaim 的用户主张被 gateClaims 拦进待确认', cr.written.length === 0 && mem4.pendingCount() === 1);
    mem4.confirm(mem4.list({ onlyPending: true })[0]!.id!);
    const got = mem4.recallPath('包治百病');
    ok('确认后的主观主张召回仍带非客观定论防谄媚前缀', got.injected.length === 1 && formatMemoryInjectionLine(got.injected[0]!).includes('非客观定论'));

    // supersede 只在同 key 同 scope 内发生
    mem3.writeFact('pref.style', '汇报要详细长文', 'user', 'ui', { kind: 'preference', scope: { kind: 'workspace', id: 'A' } });
    mem3.writeFact('pref.style', '汇报要简洁短句', 'user', 'ui', { kind: 'preference', scope: { kind: 'workspace', id: 'B' } });
    const allPref = mem3.list({ q: '汇报' });
    ok('同 key 不同 scope 的记忆互不覆盖', allPref.filter((e) => e.key === 'pref.style' && !e.revoked).length === 2);
    mem3.writeFact('pref.style', '汇报要一句话结论先行', 'user', 'ui', { kind: 'preference', scope: { kind: 'workspace', id: 'A' } });
    const listA = mem3.list({ q: '一句话' })[0]!;
    const oldA = mem3.list({ includeRevoked: true }).find((e) => e.value === '汇报要详细长文')!;
    ok('同 scope 更新走 supersede 链（旧值 revoked + supersededBy 指向新 id）', Boolean(oldA.revoked && oldA.supersededBy === listA.id));

    // writePathAsync：extractAsync 抛错时回退规则提炼
    const memAsync = new MemorySystem({
      file: ':memory:',
      extractor: { extract: (t, o, s, at) => [{ key: 'pref.fb', value: `偏好:${t.slice(0, 8)}`, tier: 'semantic', origin: o, source: s, at, confidence: 0.9 }], extractAsync: async () => { throw new Error('model down'); } },
    });
    const ar = await memAsync.writePathAsync('汇报用中文', 'user', 'm1');
    ok('LLM 提炼异常时自动降级同步规则提炼', ar.written.length === 1);

    // LlmExtractStrategy 无 utility model 时降级 RuleExtractor（不发起网络）
    delete process.env.SUPERDESK_UTILITY_MODEL;
    const llm = new LlmExtractStrategy({ allowMainFallback: false });
    const llmOut = await llm.extractAsync('我偏好简洁的汇报，预算 3000 元', 'user', 'u1', Date.now());
    ok('LlmExtractStrategy 未配轻量模型时零 token 规则降级', llmOut.length >= 1 && llmOut.some((e) => e.kind === 'preference'));
  }

  // ---------- 2. 反馈账本持久化与聚合 ----------
  {
    const fbFile = join(tmp, 'fb.jsonl');
    const fb = new FeedbackLedger({ file: fbFile });
    fb.record({ signal: 'outcome_succeeded', taskId: 't1', botId: 'research', tokens: 1200 });
    fb.record({ signal: 'outcome_failed', taskId: 't2', botId: 'research', tokens: 800 });
    fb.record({ signal: 'task_praised', taskId: 't1', botId: 'research' });
    fb.record({ signal: 'task_steered', taskId: 't2', botId: 'research', text: '换个方向' });
    const fb2 = new FeedbackLedger({ file: fbFile });
    const s = fb2.summary();
    const rs = s.byBot.find((b) => b.botId === 'research')!;
    ok('反馈账本重启回放不丢且聚合正确', rs && rs.succeeded === 1 && rs.failed === 1 && rs.praised === 1 && rs.steered === 1 && rs.tokens === 2000 && rs.successRate === 0.5);
  }

  // ---------- 3. 来源可达性滚动窗口与避坑名单 ----------
  {
    let now = 1_700_000_000_000;
    const f = join(tmp, 'src-stats.json');
    const st = new SourceStatsStore({ file: f, now: () => now });
    for (let i = 0; i < 4; i++) st.record('https://bad.example.com/a?x=1', false);
    ok('7 天失败 4 次且成功率 ≤25% 进入长期避坑名单', st.avoidList().some((d) => d.host === 'bad.example.com') && st.promptHint().includes('bad.example.com'));
    st.record('https://bad.example.com/b', true);
    st.record('https://bad.example.com/c', true);
    ok('后续连续成功拉回成功率后退出避坑名单', !st.avoidList().some((d) => d.host === 'bad.example.com'));
    ok('搜索候选低可达标签在成功率 <50% 时出现', st.badgeForUrl('https://bad.example.com/d') !== '' || st.reachability('bad.example.com')!.successRate7d >= 0.5);
    st.flush();
    const st2 = new SourceStatsStore({ file: f, now: () => now });
    ok('来源统计持久化重启可读', st2.reachability('bad.example.com')!.samples7d === 6);
    // 8 天前旧失败滚出 7 天窗口
    now += 8 * 24 * 3600 * 1000;
    st2.record('bad.example.com', true);
    ok('超过 7 天的旧样本不再计入 7 天窗口', st2.reachability('bad.example.com')!.fail7d === 0);
    st2.resetDomain('bad.example.com');
    ok('手动重置域名清除历史样本', st2.reachability('bad.example.com') === null);
  }

  // ---------- 4. loop-guard 近似重复与连续拦截升级 + onTrip ----------
  {
    const trips: string[] = [];
    const mw = createLoopGuardMiddleware({ onTrip: (i) => trips.push(`${i.kind}:${i.tool}`) });
    const next = async () => 'ok';
    const call = (query: string) => ({ capability: { name: 'web_search' }, input: { query } }) as never;
    let blocked = 0;
    let lastErr = '';
    for (let i = 0; i < 8; i++) {
      try {
        await mw(call(i % 2 === 0 ? 'OpenAI 新模型' : 'openai，新模型！'), next);
      } catch (e) {
        blocked += 1;
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }
    ok('同参/近似同参换标点重搜被拦截且触发 onTrip', blocked >= 4 && trips.some((t) => t.startsWith('repeat:')));
    ok('连续多次被拦截后错误消息升级为强制收敛指令', lastErr.includes('防循环强制收敛'));
    ok('归一化签名忽略中英文标点与大小写差异', normalizeQuerySignature('OpenAI  新模型！') === normalizeQuerySignature('openai，新模型'));
  }

  // ---------- 5. 思考/正文重复熔断 ContextPolicy ----------
  {
    let tripCount = 0;
    const inner = { beforeTurn: async (msgs: never) => msgs } as never;
    const policy = withRepetitionGuard(inner, { onTrip: () => { tripCount += 1; } });
    const runPol = policy.forRun ? policy.forRun() : policy;
    const dup = '我们接下来需要详细分析这个问题背后的核心原因与所有可能的变量因素，并且逐个排查每一个假设是否成立以便得出最稳妥的结论。'.repeat(2);
    const msgs: Array<Record<string, unknown>> = [
      { role: 'user', content: '研究一下这个题目' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: dup }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'r1' }] },
      { role: 'assistant', content: [{ type: 'text', text: dup }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: 'r2' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: dup }] },
    ];
    const out = (await runPol.beforeTurn(msgs as never, { iteration: 3, model: 'm' })) as Array<{ role: string; content: unknown }>;
    const last = [...out].reverse().find((m) => m.role === 'user')!;
    ok('重复思考/正文达到阈值时合并收敛提醒到最后一条 user 消息', JSON.stringify(last.content).includes('系统防循环提醒'));
    let adjacentUsers = false;
    for (let i = 1; i < out.length; i++) if (out[i]!.role === 'user' && out[i - 1]!.role === 'user') adjacentUsers = true;
    ok('注入提醒后不产生连续 user 角色消息（严格 API 兼容）', !adjacentUsers && tripCount === 1);
  }

  // ---------- 6. 技能库双指针版本 / 人审门控 / 回滚 + SkillCatalog ----------
  {
    const sDir = join(tmp, 'skills-store');
    const cDir = join(tmp, 'claude-skills');
    mkdirSync(join(cDir, 'demo-skill'), { recursive: true });
    writeFileSync(join(cDir, 'demo-skill', 'SKILL.md'), '---\nname: demo-review\ndescription: "示例代码审查技能"\n---\n\n# 审查步骤\n1. 看 diff\n');
    const st = new SkillStore({ dir: sDir });
    const draft = st.saveProposal({ name: '周报高手', description: '写周报用', content: '---\nname: 周报高手\ndescription: "写周报"\n---\n\n## 步骤\n先列数据\n', triggers: ['周报'] });
    const cat = new SkillCatalog({ claudeDir: cDir, store: st });
    ok('draft 技能不进线上 SkillCatalog（未人审不生效）', cat.list(true).every((x) => x.id !== `superbot:${draft.id}`));
    ok('本机 Claude Code 技能被收录且只列 frontmatter 摘要', cat.list().some((x) => x.id === 'claude:demo-skill' && x.name === 'demo-review'));

    const v1Content = st.readContent(draft.id)!;
    st.approve(draft.id);
    ok('approve 后 draft 变为 active 并进入线上目录', cat.list(true).some((x) => x.id === `superbot:${draft.id}`));
    const loaded = cat.readSkill(`superbot:${draft.id}`);
    ok('load_skill 能读到 SuperBot 已启用技能全文并计数使用次数', Boolean(loaded && loaded.content.includes('先列数据')) && st.get(draft.id)!.stats.uses === 1);

    st.saveProposal({ skillId: draft.id, name: '周报高手', description: '写周报用新版', content: '---\nname: 周报高手\ndescription: "写周报"\n---\n\n## 新版步骤\n先拉 git 记录\n' });
    ok('已上线技能的新提案不会未经人审覆盖线上版本（双指针隔离）', st.get(draft.id)!.liveVersion === 1 && st.get(draft.id)!.latestVersion === 2 && st.readContent(draft.id) === v1Content);
    st.approve(draft.id);
    ok('approve 新版本后 liveVersion 切到 v2', st.get(draft.id)!.liveVersion === 2 && st.readContent(draft.id)!.includes('先拉 git 记录'));
    const rb = st.rollback(draft.id, 1)!;
    ok('一键回滚到 v1 生成新版本 v3 且内容回到 v1', rb.latestVersion === 3 && rb.liveVersion === 3 && st.readContent(draft.id)!.includes('先列数据') && existsSync(join(sDir, draft.id, 'versions', 'v1.md')));
    ok('跨目录/伪造 id 读取技能返回 null', cat.readSkill('claude:..%2f..%2fetc') === null);

    // 蒸馏模板降级（无 utility model 时从成功任务生成 draft）
    const fakeRecords = [
      {
        taskId: 'task_ok_1',
        status: 'succeeded',
        createdAt: Date.now(),
        spec: { options: { blackboard: { taskText: '帮我整理本周 AI 新闻周报', botId: 'research', taskSource: 'dispatch' } } },
        result: { finalText: '本周 AI 行业主要有三件大事：一、模型发布；二、融资动态；三、开源生态进展。来源摘要与原文已交叉核对。'.repeat(3), trace: { spans: [{ events: [{ name: 'tool.input', body: { tool: 'web_search', input: '{"query":"AI 新闻"}' } }, { name: 'tool.input', body: { tool: 'fetch_webpage', input: '{"url":"https://example.com"}' } }] }] } },
      },
    ];
    const beforeCount = st.list({ includeArchived: true }).length;
    const failDeps = { structured: (async () => undefined) as never, text: (async () => null) as never };
    const prop = await distillSkillProposal({ records: fakeRecords, skillIds: ['task_ok_1'], nameHint: '新闻周报手艺' }, st, failDeps);
    ok('技能蒸馏在 LLM 不可用时明确报错且绝不写入含原任务题名的模板占位草稿', 'error' in prop && st.list({ includeArchived: true }).length === beforeCount);
    const mdProp = await distillSkillProposal({ records: fakeRecords, skillIds: ['task_ok_1'], nameHint: '新闻周报手艺' }, st, {
      structured: (async () => undefined) as never,
      text: (async () => '# 新闻周报手艺\n适用：整理每周行业动态\n\n## 标准步骤\n1. 先用 web_search 检索本周权威来源，再用 fetch_webpage 核对原文发布时间。\n2. 按主题聚类去重，每条附来源链接与日期。\n\n## 自检\n核对三条要点齐全。') as never,
    });
    ok('结构化失败后可走纯 Markdown 文本兜底生成 draft（仍 draft 待人审）', !('error' in mdProp) && mdProp.skill.status === 'draft' && mdProp.skill.name === '新闻周报手艺' && mdProp.content.includes('web_search') && !mdProp.content.includes('帮我整理本周 AI 新闻周报'));

    // nameHint 显式指定名优先于模型自拟名（结构化与 Markdown 两路一致）
    const namedStructured = await distillSkillProposal({ records: fakeRecords, skillIds: ['task_ok_1'], nameHint: '指定周报手艺' }, st, {
      structured: (async () => ({ name: '模型自拟名', description: '测试', triggers: ['周报'], bodyMarkdown: '## 标准步骤\n1. 先核对数据来源与截止时间。\n2. 按主题归类并逐条标注出处。\n3. 最后检查字数与结构完整性。'.repeat(2) })) as never,
      text: (async () => null) as never,
    });
    ok('结构化路径 nameHint 优先于模型返回的 name', !('error' in namedStructured) && namedStructured.skill.name === '指定周报手艺');

    const namedMd = await distillSkillProposal({ records: fakeRecords, skillIds: ['task_ok_1'], nameHint: '指定Markdown手艺' }, st, {
      structured: (async () => undefined) as never,
      text: (async () => '# 模型Markdown标题\n适用：整理周报\n\n' + '## 标准步骤\n1. 先核对来源链接与发布时间是否真实可查。\n2. 按主题聚类去重并标注引用出处。\n3. 最后核对结构与字数是否满足交付要求。'.repeat(2)) as never,
    });
    ok('Markdown 兜底路径 nameHint 优先于 # 标题', !('error' in namedMd) && namedMd.skill.name === '指定Markdown手艺');
  }

  // ---------- 7. queue 串行与重启恢复 + steer 材料提取 ----------
  {
    const qFile = join(tmp, 'queue.json');
    const qs = new SteerQueueStore({ file: qFile });
    const it1 = qs.enqueue({ chainId: 'chain_1', originTaskId: 't1', spaceId: 'default', text: '先补第一段' });
    qs.enqueue({ chainId: 'chain_1', originTaskId: 't1', spaceId: 'default', text: '再补第二段' });
    const r0 = await qs.drain({ records: [{ taskId: 't1', status: 'running', spec: { options: { blackboard: { contextId: 'chain_1' } } } }], submit: async () => { throw new Error('不该触发'); } });
    ok('链上有在跑任务时 queue 不自动并发派发', r0.length === 0);

    const submitted: string[] = [];
    const r1 = await qs.drain({
      records: [{ taskId: 't1', status: 'succeeded', spec: { options: { blackboard: { contextId: 'chain_1' } } } }],
      submit: async (text) => { submitted.push(text); return { taskId: `new_${submitted.length}`, coalesced: false } as never; },
    });
    ok('链空闲时一轮 drain 只串行派出最早 1 条排队项', r1.length === 1 && submitted[0] === '先补第一段' && qs.pendingForChain('chain_1').length === 1);

    const qs2 = new SteerQueueStore({ file: qFile });
    ok('进程重启后剩余排队项从磁盘恢复不丢', qs2.pendingForChain('chain_1').length === 1 && qs2.pendingForChain('chain_1')[0]!.text === '再补第二段');
    const cancelled = qs2.cancel(it1.id) === false; // it1 已 dispatched，不可再取消
    ok('已派出的排队项不可重复取消', cancelled);

    const recWithTrace = {
      taskId: 't1',
      spec: { options: { blackboard: { taskText: '调研 AI 芯片公司' } } },
      result: {
        finalText: '目前已有初步结论',
        trace: { spans: [{ events: [
          { name: 'tool.input', body: { tool: 'web_search', input: '{"query":"AI"}' } },
          { name: 'tool.output', body: { tool: 'web_search', ok: true, content: '链接：https://bing.com/search?q=x 与 https://nvidia.com/news/1' } },
          { name: 'tool.input', body: { tool: 'fetch_webpage', input: '{"url":"https://nvidia.com/news/1"}' } },
          { name: 'tool.output', body: { tool: 'fetch_webpage', ok: true, content: '网页：https://nvidia.com/news/1（HTTP 200）\n英伟达发布了新一代推理芯片，能效比提升明显，适用于数据中心大规模部署场景。' } },
        ] }] },
      },
    };
    const mat = extractSteerMaterial(recWithTrace);
    ok('steer 材料提取排除搜索引擎页且保留正文摘录与 URL', !mat.urls.some((u) => u.includes('bing.com/search')) && mat.urls.includes('https://nvidia.com/news/1') && mat.excerpts.length === 1);
    ok('steer 交接块明确写入禁止重复抓取纪律', buildSteerExtraContext(mat, 't1').includes('禁止把已读过的 URL 重新抓一遍'));
  }

  // ---------- 8. 主 Router 菜单挂载 list_skills / load_skill ----------
  {
    process.env.AGENTIA_MOCK = '1';
    const app = (await buildRouter()) as unknown as { tools: Array<{ name: string }> };
    const names = app.tools.map((t) => t.name);
    ok('主 Router 工具菜单包含免审批 list_skills / load_skill', names.includes('list_skills') && names.includes('load_skill'));
  }

  rmSync(tmp, { recursive: true, force: true });
  console.log(`\nRSI 与护栏单元测试全部通过（${passed} 项断言）✔`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
