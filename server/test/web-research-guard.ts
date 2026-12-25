/**
 * 网页调研防烧 token 专项测试（离线 mock fetch + 脚本模型，不访问真实外网/模型）：
 *   npx tsx test/web-research-guard.ts
 *
 * 覆盖：
 * 1. parseFeedItems：RSS CDATA HTML / 实体解码 / Atom href 链接提取，干净无标签残留；
 * 2. fetchWebpageSafe：RSS 清洗为紧凑条目而非原样 XML、5 分钟缓存副本与并发请求合并、域名连续失败熔断拦截重试；
 * 3. webSearchSafe：请求可用的必应 RSS 端点并输出紧凑候选列表；
 * 4. createLoopGuardMiddleware 抓取预算：换 URL 参数刷同一域名 / 全任务累计抓取超上限时被拦且不执行底层工具，模型收到错误后正常收口。
 */
import assert from 'node:assert/strict';
import { createApp, scriptedClient } from '@migor/agentia';
import {
  __resetWebGuardsForTest,
  fetchWebpageSafe,
  parseFeedItems,
  webSearchSafe,
} from '../src/tools/research-tools.js';
import { createLoopGuardMiddleware } from '../src/runtime/loop-guard.js';
import { buildHandoffMarkdown } from '../src/tasks/handoff.js';
import { isQuickNewsTask } from '../src/router/router-callable.js';
import { providers } from '../src/router/registry.js';

const realFetch = globalThis.fetch;

function mockResponse(body: string, status = 200, contentType = 'text/html') {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ 'content-type': contentType }),
    text: async () => body,
  } as unknown as Response;
}

function anthMsg(content: Array<Record<string, unknown>>, stopReason: 'tool_use' | 'end_turn'): Record<string, unknown> {
  return {
    id: `msg_${Math.random().toString(36).slice(2, 8)}`,
    type: 'message',
    role: 'assistant',
    model: 'scripted',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 40, output_tokens: 12 },
  };
}

// ---------- 1. RSS / Atom 解析清洗 ----------
{
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item>
      <title><![CDATA[OpenAI 发布新模型 &amp; 工具链]]></title>
      <link>https://example.com/a1?x=1&amp;y=2</link>
      <pubDate>Fri, 25 Dec 2026 10:00:00 GMT</pubDate>
      <description><![CDATA[<p>核心<b>事实</b>摘要</p><script>alert(1)</script>]]></description>
    </item>
    <item><title>第二条</title><link>https://example.com/a2</link></item>
  </channel></rss>`;
  const items = parseFeedItems(xml);
  assert.equal(items.length, 2);
  assert.equal(items[0]!.title, 'OpenAI 发布新模型 & 工具链');
  assert.equal(items[0]!.link, 'https://example.com/a1?x=1&y=2');
  assert.ok(!items[0]!.summary.includes('<') && !items[0]!.summary.includes('alert(1)'), `摘要必须去 HTML/脚本：${items[0]!.summary}`);
  assert.ok(items[0]!.summary.includes('核心') && items[0]!.summary.includes('事实'), 'CDATA 内正文保留');

  const atom = `<feed><entry><title>Atom 条目</title><link rel="alternate" href="https://example.com/atom1"/><summary>简介</summary></entry></feed>`;
  const aItems = parseFeedItems(atom);
  assert.equal(aItems[0]?.link, 'https://example.com/atom1');
  console.log('✓ parseFeedItems：RSS CDATA/实体/脚本剥离与 Atom 链接解析正确');
}

try {
  // ---------- 2. 缓存、并发合并、RSS 紧凑化、域名熔断 ----------
  {
    __resetWebGuardsForTest();
    let netCalls = 0;
    globalThis.fetch = (async () => {
      netCalls++;
      const xml = `<?xml version="1.0"?><rss><channel>${Array.from({ length: 30 }, (_, i) => `<item><title>新闻 ${i + 1}</title><link>https://example.com/n${i}</link><description>${'详细内容描述 '.repeat(20)}</description></item>`).join('')}</channel></rss>`;
      return mockResponse(xml, 200, 'application/rss+xml; charset=utf-8');
    }) as typeof fetch;

    const digest = await fetchWebpageSafe('https://example.com/rss.xml');
    assert.ok(digest.includes('RSS/订阅源已整理为条目') && digest.includes('1. 新闻 1'), digest.slice(0, 120));
    assert.ok(!digest.includes('<item>') && digest.length < 5_500, `RSS 必须清洗且紧凑（实际 ${digest.length} 字）`);
    const cached = await fetchWebpageSafe('https://example.com/rss.xml');
    assert.ok(cached.includes('缓存副本'), '第二次抓同一 URL 返回缓存提示');
    assert.equal(netCalls, 1, '5 分钟缓存内不得重复发 HTTP 请求');
    console.log('✓ fetchWebpageSafe：RSS 清洗为紧凑条目，缓存命中不再重复联网');
  }

  {
    __resetWebGuardsForTest();
    let netCalls = 0;
    globalThis.fetch = (async () => {
      netCalls++;
      await new Promise((r) => setTimeout(r, 40));
      return mockResponse('<html><body><p>慢页面正文内容</p></body></html>');
    }) as typeof fetch;
    const [a, b, c] = await Promise.all([
      fetchWebpageSafe('https://www.microsoft.com/slow-page'),
      fetchWebpageSafe('https://www.microsoft.com/slow-page'),
      fetchWebpageSafe('https://www.microsoft.com/slow-page'),
    ]);
    assert.equal(netCalls, 1, '并发抓同一 URL 必须合并为一次在飞请求');
    assert.ok(a.includes('慢页面正文内容') && a === b && b === c);
    console.log('✓ fetchWebpageSafe：并发相同 URL 在飞请求合并去重');
  }

  {
    __resetWebGuardsForTest();
    let netCalls = 0;
    globalThis.fetch = (async () => {
      netCalls++;
      throw new Error('fetch failed');
    }) as typeof fetch;
    let circuitMsg = '';
    for (let i = 0; i < 4; i++) {
      try {
        await fetchWebpageSafe(`https://www.bing.com/failing-${i}`);
      } catch (e) {
        circuitMsg = e instanceof Error ? e.message : String(e);
      }
    }
    assert.ok(circuitMsg.includes('域名冷却中') && circuitMsg.includes('web_search'), `第 4 次应触发域名冷却并引导换工具：${circuitMsg}`);
    assert.equal(netCalls, 3, '域名冷却期第 4 次请求不得再发出真实网络请求');
    console.log('✓ 域名熔断：连续 3 次连接失败进入冷却，第 4 次直接拦截并提示用 web_search');
  }

  // ---------- 3. webSearchSafe 关键词搜索 ----------
  {
    __resetWebGuardsForTest();
    let calledUrl = '';
    globalThis.fetch = (async (u: unknown) => {
      calledUrl = String(u);
      return mockResponse(
        `<?xml version="1.0"?><rss><channel>
          <item><title>OpenAI 新进展</title><link>https://example.com/news1</link><description>第一条摘要</description><pubDate>Fri, 25 Dec 2026</pubDate></item>
          <item><title>第二条候选</title><link>https://example.com/news2</link><description>第二条摘要</description></item>
        </channel></rss>`,
        200,
        'application/rss+xml',
      );
    }) as typeof fetch;
    const res = await webSearchSafe('OpenAI 最新 发布', 5);
    assert.ok(calledUrl.startsWith('https://cn.bing.com/search?') && calledUrl.includes('format=rss'), `搜索端点错误：${calledUrl}`);
    assert.ok(res.includes('网页搜索「OpenAI 最新 发布」') && res.includes('https://example.com/news1') && res.includes('第一条摘要'));
    console.log('✓ webSearchSafe：请求可用必应 RSS 端点并输出标题/链接/摘要候选');
  }
} finally {
  globalThis.fetch = realFetch;
}

// ---------- 4. 防打转中间件的域名与总量抓取预算 ----------
{
  let ran = 0;
  const app = createApp({
    name: 'fetch-budget-guard-test',
    system: '测试',
    tools: [
      {
        name: 'fetch_webpage',
        description: '抓网页',
        inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
        run: (input) => {
          ran++;
          return `正文 ${JSON.stringify(input)}`;
        },
      },
    ],
    middleware: [createLoopGuardMiddleware({ maxFetchesPerDomain: 2, maxTotalFetches: 5 })],
  });
  const tu = (id: string, url: string) => ({ type: 'tool_use', id, name: 'fetch_webpage', input: { url } });
  const client = scriptedClient([
    anthMsg([tu('a', 'https://news.example.org/1'), tu('b', 'https://news.example.org/2')], 'tool_use'),
    // 第 3 次抓 news.example.org → 域名上限拦截；other.example.net 第 1 次正常放行
    anthMsg([tu('c', 'https://news.example.org/3'), tu('d', 'https://other.example.net/1')], 'tool_use'),
    // 3 个新域名：前两个凑满总上限 5，第三个被总量拦截
    anthMsg([
      tu('e', 'https://c.example.com/1'),
      tu('f', 'https://d.example.com/1'),
      tu('g', 'https://e.example.com/1'),
    ], 'tool_use'),
    anthMsg([{ type: 'text', text: '已拿到 5 份网页材料，基于已有信息总结收口。' }], 'end_turn'),
  ]);
  const out = await app.run([{ role: 'user', content: '调研资料' }], { client: client as never });
  assert.equal(out.result.stopReason, 'end_turn', `触发抓取预算后应正常收口交付而非失败：${out.result.stopReason}`);
  assert.equal(ran, 5, `域名预算(2)与总预算(5)外不得再执行底层抓取（实际执行 ${ran} 次）`);
  const outputs = out.result.trace.spans.flatMap((s) => s.events || []).filter((e) => e.name === 'tool.output');
  const allText = outputs.map((e) => JSON.stringify(e.body)).join('\n');
  assert.ok(allText.includes('对站点 news.example.org') && allText.includes('总调用已达 5 次'), '预算拦截原因需回给模型指引止损');

  // research-tools 菜单包含 web_search 且免审批
  const researchApp = createApp({ providers, toolSources: ['research-tools'], system: 'test' });
  const ws = researchApp.tools.find((t) => t.name === 'web_search');
  assert.ok(ws && ws.approval !== 'required', 'research-tools 必须挂载免审批的 web_search');
  console.log('✓ 防打转抓取预算：换参数刷同一域名与全任务总抓取超上限均被拦截，模型正常收口交付');
}

// ---------- 5. researcher 派生硬顶 + 子代理超轮材料回收 + 用户取消不被吞 + 取消交接不误导 ----------
{
  const mw = createLoopGuardMiddleware({ maxResearcherCalls: 2, maxWebSearches: 3 });
  const okSignal = new AbortController().signal;
  const callMw = (tool: string, input: Record<string, unknown>, next: () => Promise<unknown>, signal: AbortSignal = okSignal) =>
    (mw as unknown as (c: unknown, n: () => Promise<unknown>) => Promise<unknown>)(
      { capability: { name: tool }, input, ctx: { signal } },
      next,
    );

  await callMw('web_search', { query: 'AI 新闻 OpenAI' }, async () => '网页搜索候选：1. OpenAI 发布新一代模型 链接 https://example.com/oai 摘要：多模态能力提升');
  let researcherRuns = 0;
  const r1 = await callMw('researcher', { question: '今天 AI 新闻' }, async () => { researcherRuns++; return '第一次调研简报'; });
  assert.equal(r1, '第一次调研简报', '预算内 researcher 正常透传结果');

  const r2 = await callMw('researcher', { question: '再查芯片新闻' }, async () => {
    researcherRuns++;
    throw new Error('subagent(researcher) max_iterations: 达到循环上限（maxIterations=16）仍未收尾');
  });
  assert.equal(typeof r2, 'string');
  assert.ok(String(r2).includes('自动回收检索材料') && String(r2).includes('OpenAI 发布新一代模型'), `超轮子代理应回收共享检索材料而非只报错：${r2}`);

  const r3 = await callMw('researcher', { question: '第三次派调研员' }, async () => { researcherRuns++; return '不应执行到'; });
  assert.equal(researcherRuns, 2, '超过 maxResearcherCalls 后不得再真正启动子代理');
  assert.ok(String(r3).includes('调研员派生预算已达上限') && String(r3).includes('禁止') === false && String(r3).includes('OpenAI 发布'), '第三次派生被硬顶拦下并给出已有材料兜底');

  const freshMw = createLoopGuardMiddleware({ maxResearcherCalls: 3 });
  await assert.rejects(
    (freshMw as unknown as (c: unknown, n: () => Promise<unknown>) => Promise<unknown>)(
      { capability: { name: 'researcher' }, input: { question: '用户取消场景' }, ctx: { signal: AbortSignal.abort() } },
      async () => { throw new Error('run 已被取消'); },
    ),
    /已被取消/,
    '用户主动取消必须继续向上抛出终止，不得被回收逻辑吞掉',
  );

  await callMw('web_search', { query: 'q2' }, async () => 's2');
  await callMw('web_search', { query: 'q3' }, async () => 's3');
  let extraSearchRan = false;
  const overSearch = await callMw('web_search', { query: 'q4' }, async () => { extraSearchRan = true; return 's4'; });
  assert.equal(extraSearchRan, false, '超搜索预算后底层搜索不再执行');
  assert.ok(String(overSearch).includes('检索预算已到上限') && String(overSearch).includes('强制要求'), '搜索预算耗尽返回正常收口指令与材料摘要');

  const handoff = buildHandoffMarkdown({
    taskId: 'task_cancel_demo',
    status: 'cancelled',
    spec: { options: { blackboard: { contextId: 'chain_cancel_demo', taskText: '看看今天 AI 新闻' } } },
    result: { finalText: '刚才那位调研员搜索轮次用超了，我再收紧预算派一次。' },
  });
  assert.ok(handoff && handoff.includes('未完成最终交付') && handoff.includes('被中途取消'), 'cancelled 任务交接必须标明未完成');
  assert.ok(!handoff!.includes('上次交付自检通过'), 'cancelled 任务绝不能在交接里写自检通过误导续派');

  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { handoffFilePath } = await import('../src/tasks/handoff.js');
  const tdir = mkdtempSync(join(tmpdir(), 'sb-legacy-ho-'));
  const legacyFile = handoffFilePath('chain_legacy_bad', join(tdir, 'tasks.jsonl'))!;
  mkdirSync(join(legacyFile, '..'), { recursive: true });
  writeFileSync(legacyFile, '- 最近任务：t（cancelled）\n## 下一步\n- 上次交付自检通过，可在已有成果上直接推进');
  const { readHandoffMarkdown } = await import('../src/tasks/handoff.js');
  assert.equal(readHandoffMarkdown('chain_legacy_bad', join(tdir, 'tasks.jsonl')), null, '磁盘遗留的旧版错误交接快照在读取侧被自动过滤');
  console.log('✓ researcher 派生硬顶、子代理超轮材料回收、取消保护与不误导交接测试通过');
}

// ---------- 6. 模型 client 原生 timeout：对静默挂起的流式请求按时中止并抛 TimeoutError ----------
{
  const { createServer } = await import('node:http');
  const { createAnthropicClient } = await import('@migor/agentia');
  const srv = createServer((_req, res) => {
    // 故意只写响应头或干脆不写任何数据，模拟网关假死挂住流
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as { port: number }).port;
  try {
    const client = createAnthropicClient({ apiKey: 'test-dummy', baseURL: `http://127.0.0.1:${port}`, timeout: 400, maxRetries: 0 });
    const t0 = Date.now();
    let err: unknown = null;
    try {
      const s = client.messages.stream({ model: 'hang-model', max_tokens: 32, system: 'x', messages: [{ role: 'user', content: 'hi' }] } as never);
      await s.finalMessage();
    } catch (e) { err = e; }
    const elapsed = Date.now() - t0;
    const name = err instanceof Error ? err.name : '';
    assert.ok(err !== null && (name === 'TimeoutError' || /timeout|timed out/i.test(String(err))), `挂起流应抛超时错误（实际 name=${name} msg=${String(err)}）`);
    assert.ok(elapsed >= 300 && elapsed < 3_000, `超时应在 ~400ms 触发而非无限挂起（实际 ${elapsed}ms）`);
    console.log(`✓ 模型流式请求静默挂起在 ${elapsed}ms 被超时中止（name=${name}），不再干挂 15 分钟`);
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

assert.equal(isQuickNewsTask('看看今天的ai的主流的一些新闻，帮我拉一下总结一下'), true);
assert.equal(isQuickNewsTask('总结一下今天最新科技资讯'), true);
assert.equal(isQuickNewsTask('分析一下 git 工作区今天的改动'), false);
assert.equal(isQuickNewsTask('今天新闻仓库的代码测试怎么修'), false);
console.log('✓ 快讯意图识别单测通过（命中轻量新闻、排除 git/代码任务）');

console.log('\n全部网页调研与防烧 token 护栏测试通过 ✔');
