/**
 * 专员能力菜单正交性（B1）与双路由器口径一致性（B2）回归测试。
 * 零模型调用：用 agentia collectSubAgents / collectTools 读取真实装饰器元数据与装配期引用解析。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectSubAgents, collectTools } from '@migor/agentia';

const tmp = mkdtempSync(join(tmpdir(), 'sb-worker-cap-'));
process.env.AGENTIA_MOCK = '1';
process.env.SUPERDESK_TASKS = join(tmp, 'tasks.jsonl');
process.env.SUPERDESK_DATA_DIR = tmp;

async function main(): Promise<void> {
  const { WORKER_TOOL_MENUS } = await import('../src/workers/tool-menus.js');
  const { ResearchTools } = await import('../src/tools/research-tools.js');
  const { SkillTools } = await import('../src/tools/skill-tools.js');
  const { Workers } = await import('../src/workers/index.js');
  const { planRoute } = await import('../src/router/routing.js');
  const { listBots, createBot } = await import('../src/bots/bots.js');
  const { ROUTER_SYSTEM } = await import('../src/router/router.js');

  const toolNamesByProvider: Record<string, Set<string>> = {
    'research-tools': new Set(collectTools(new ResearchTools()).map((t) => t.name)),
    'skill-tools': new Set(collectTools(new SkillTools()).map((t) => t.name)),
  };

  // 1. 四通道菜单签名两两不同（不是换皮不换工具）
  const sigs = new Set(Object.values(WORKER_TOOL_MENUS).map((m) => [...m].sort().join(',')));
  assert.equal(sigs.size, 4, `四个纯文本通道的能力菜单必须两两正交，实际去重后只有 ${sigs.size} 种`);

  // 2. 每个 'provider/name' 能力级引用都指向真实存在的 @Tool
  for (const [channel, menu] of Object.entries(WORKER_TOOL_MENUS)) {
    for (const ref of menu) {
      const slash = ref.indexOf('/');
      assert.ok(slash > 0, `${channel} 菜单项应为 'provider/name' 精确引用，实际 ${ref}`);
      const provider = ref.slice(0, slash);
      const name = ref.slice(slash + 1);
      assert.ok(toolNamesByProvider[provider]?.has(name), `${channel} 引用了不存在的工具 ${ref}`);
    }
  }

  // 3. 通道边界：写稿不联网不跑 bash；翻译 0 工具；自建助手不碰本机文件/bash/网页
  assert.ok(!WORKER_TOOL_MENUS.writer.some((r) => /web_search|fetch_webpage|bash/.test(r)), 'writer 不应挂网页检索或 bash');
  assert.ok(WORKER_TOOL_MENUS.writer.includes('research-tools/read_text_file'), 'writer 仍应能读本地素材文件');
  assert.equal(WORKER_TOOL_MENUS.translator.length, 0, 'translator 应为纯文本 0 工具');
  assert.ok(!WORKER_TOOL_MENUS.delegate.some((r) => r.startsWith('research-tools/')), 'delegate 不应挂本机文件/bash/网页工具');

  // 4. prompt 工具说明与挂载菜单严格一致（不允许向模型宣称未挂载的工具）
  const subs = collectSubAgents(new Workers());
  const byName = new Map(subs.map((s) => [s.name, s.spec]));
  const sysOf = (name: string, input: Record<string, unknown>): string => {
    const spec = byName.get(name);
    assert.ok(spec && typeof spec.system === 'function', `缺少 ${name} 的 system 函数`);
    return String(spec.system(input));
  };
  const rSys = sysOf('researcher', { question: '测试' });
  assert.ok(rSys.includes('bash（只读沙箱') && rSys.includes('web_search（关键词'), 'researcher prompt 应声明只读 bash 与网页搜索');
  const wSys = sysOf('writer', { brief: '写邮件' });
  assert.ok(wSys.includes('未挂载 web_search / fetch_webpage / bash') && !wSys.includes('bash（只读沙箱'), 'writer prompt 不应宣称 bash 可用');
  const tSys = sysOf('translator', { text: 'hello' });
  assert.ok(tSys.includes('未挂载任何工具') && !tSys.includes('read_text_file（读文本'), 'translator prompt 不应再提及 read_text_file');
  const custom = createBot({ name: '小测工', role: '资料整理', brief: '整理给定素材成清单' });
  const dSys = sysOf('delegate', { botId: custom.id, task: '测试' });
  assert.ok(dSys.includes('本通道为纯文本助手') && !dSys.includes('bash（只读沙箱') && !dSys.includes('fetch_webpage 抓网页'), 'delegate prompt 不应再宣称 bash/读文件/抓网页');

  // 5. 双路由器一致性：裸「邮件」写作预判给 writer 而非 ops；明确界面动作仍给 ops（与 verify.ts 契约一致）
  const bots = listBots();
  for (const text of ['写一封邮件给客户报价', '润色这封邮件的措辞', '把这段邮件摘要整理成周报']) {
    const p = planRoute(text, bots);
    assert.equal(p.intent, 'writer', `「${text}」应预判给主笔 writer，实际 ${p.intent} (${p.steps.map((s) => s.botId).join(',')})`);
  }
  const opsPlan = planRoute('帮我打开邮件写一封测试邮件', bots);
  assert.equal(opsPlan.intent, 'ops', `含「打开」的界面操作仍应预判给妙手 ops，实际 ${opsPlan.intent}`);

  // 5b. 明确「发/发送邮件」外发动作归妙手，不被裸「邮件」误伤成知微；写邮件仍归主笔
  for (const text of ['帮我发送邮件给客户', '发邮件给张三', '把这份邮件发出去']) {
    assert.equal(planRoute(text, bots).intent, 'ops', `「${text}」应预判给妙手 ops，实际 ${planRoute(text, bots).intent}`);
  }
  assert.equal(planRoute('写一封发送给客户的邮件报价', bots).intent, 'writer', '写一封发送给客户的邮件属于写稿，应归主笔');

  // 6. Router system 与菜单边界同步
  const { ROUTER_WORKER_SUMMARY_LINES } = await import('../src/workers/tool-menus.js');
  const routerSys = ROUTER_SYSTEM(false);
  for (const line of ROUTER_WORKER_SUMMARY_LINES) {
    assert.ok(routerSys.includes(line), `ROUTER_SYSTEM 必须引用单源能力边界行（禁止另写硬编码副本）：${line.slice(0, 30)}…`);
  }
  assert.ok(routerSys.includes('纯文本通道不挂工具'), 'ROUTER_SYSTEM 应说明 translator 不挂工具');
  assert.ok(routerSys.includes('不挂网页检索或 bash'), 'ROUTER_SYSTEM 应说明 writer 不挂网页检索或 bash');

  // 6b. Router 顶层真实装配出免审批 read_text_file（给 0 工具的 translator 读取文件原文备料）
  const { buildRouter } = await import('../src/router/router.js');
  const routerApp = await buildRouter();
  const rtf = routerApp.tools.find((t) => t.name === 'read_text_file');
  assert.ok(rtf && rtf.approval !== 'required', 'Router 顶层必须挂载免审批只读的 read_text_file');
  assert.ok(routerApp.tools.filter((t) => t.name === 'read_text_file').length === 1, 'read_text_file 不得在 Router 菜单重复');

  console.log('✓ 专员菜单正交（4 通道签名互异、能力级引用全部真实存在、prompt 与菜单一致）');
  console.log('✓ 双路由器口径一致（邮件成稿预判 writer，界面动作仍预判 ops）');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    rmSync(tmp, { recursive: true, force: true });
  });
