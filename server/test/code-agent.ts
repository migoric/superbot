/**
 * 内置 API 编程 Agent 与多引擎边界测试（离线、零 token，假 ModelClient 驱动真实 agentia runAgent 工具循环）：
 *   npx tsx test/code-agent.ts
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, MessageParam, ModelClient } from '@migor/agentia';
import { buildCodingTools, resolveInsideCwd, runApiCodingAgent } from '../src/coding/code-agent.js';
import { runCodingTask, listProjects, resetCoderCache } from '../src/coding/coders.js';

const ROOT_TMP = mkdtempSync(join(tmpdir(), 'superdesk-code-agent-test-'));
const OUTSIDE_DIR = join(ROOT_TMP, 'outside');
const PROJECT_DIR = join(ROOT_TMP, 'proj');
mkdirSync(OUTSIDE_DIR, { recursive: true });
mkdirSync(join(PROJECT_DIR, 'src'), { recursive: true });
writeFileSync(join(PROJECT_DIR, 'package.json'), JSON.stringify({ name: 'proj' }));
writeFileSync(join(PROJECT_DIR, 'src', 'calc.js'), 'export const add = (a, b) => a + b + 1;\n');

// ---------- 1. 路径沙箱：拒绝 .. 越界与符号链接逃逸、拒绝写 .git ----------
{
  assert.throws(() => resolveInsideCwd(PROJECT_DIR, '../outside/evil.txt', true), /路径越界/);
  assert.throws(() => resolveInsideCwd(PROJECT_DIR, join(OUTSIDE_DIR, 'evil.txt'), true), /路径越界/);
  symlinkSync(OUTSIDE_DIR, join(PROJECT_DIR, 'link-out'));
  assert.throws(() => resolveInsideCwd(PROJECT_DIR, 'link-out/evil.txt', true), /符号链接/);
  mkdirSync(join(PROJECT_DIR, '.git'), { recursive: true });
  assert.throws(() => resolveInsideCwd(PROJECT_DIR, '.git/config', true), /\.git/);
  const ok = resolveInsideCwd(PROJECT_DIR, 'src/calc.js');
  assert.equal(ok.rel, 'src/calc.js');
  console.log('✓ 路径沙箱：拒绝 .. 越界、绝对路径越界、符号链接逃逸与 .git 写入');
}

// ---------- 2. 工具集按模式隔离：plan 只给只读工具（bash 在内核只读沙箱运行） ----------
{
  const planNames = buildCodingTools(PROJECT_DIR, 'plan').map((t) => t.name).sort();
  assert.deepEqual(planNames, ['bash', 'list_files', 'read_file', 'search_text']);
  const editNames = buildCodingTools(PROJECT_DIR, 'edit').map((t) => t.name).sort();
  assert.deepEqual(editNames, ['bash', 'edit_file', 'list_files', 'read_file', 'run_command', 'search_text', 'write_file']);

  const planTools = buildCodingTools(PROJECT_DIR, 'plan');
  const planBash = planTools.find((t) => t.name === 'bash')!;
  const bashOut = String(await planBash.run({ command: 'echo hi > plan-bash-should-not-exist.txt' }));
  assert.ok(!existsSync(join(PROJECT_DIR, 'plan-bash-should-not-exist.txt')), 'plan 模式 bash 写文件必须被沙箱拦截');

  writeFileSync(join(PROJECT_DIR, 'src', 'mixed-case.txt'), 'AlphaBetaGamma 编号 9988\n', 'utf8');
  const searchTool = planTools.find((t) => t.name === 'search_text')!;
  const ciHits = String(await searchTool.run({ pattern: 'alphabetagamma', ignore_case: true }));
  assert.ok(ciHits.includes('mixed-case.txt:1'), 'search_text ignore_case=true 应匹配大小写不同的内容');
  const reHits = String(await searchTool.run({ pattern: 'AlphaBetaGamma.*9988', regex: true, include: '*.txt' }));
  assert.ok(reHits.includes('9988'), 'search_text regex + include 应正常命中');
  console.log('✓ 模式隔离：plan 无写文件工具、bash 写盘被沙箱拦截；search_text 支持忽略大小写/正则/include');
}

// ---------- 假 ModelClient 工具 ----------
function assistantMsg(blocks: unknown[], stopReason: string, usage = { input_tokens: 100, output_tokens: 40 }): Message {
  return {
    id: `msg_${Math.random().toString(36).slice(2, 8)}`,
    type: 'message',
    role: 'assistant',
    model: 'fake-code-model',
    stop_reason: stopReason,
    stop_sequence: null,
    content: blocks,
    usage,
  } as unknown as Message;
}

function fakeClient(handler: (messages: MessageParam[]) => Message): ModelClient {
  return {
    messages: {
      stream(params: { messages: MessageParam[] }) {
        return {
          on(_event: 'text', _cb: (delta: string) => void) { /* 测试只看终局消息 */ },
          async finalMessage() {
            return handler(params.messages);
          },
        };
      },
    },
  };
}

function toolResultsOf(messages: MessageParam[]): Array<{ tool_use_id: string; is_error?: boolean; content: unknown }> {
  const out: Array<{ tool_use_id: string; is_error?: boolean; content: unknown }> = [];
  for (const m of messages) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content as Array<Record<string, unknown>>) {
      if (b && b.type === 'tool_result') out.push(b as { tool_use_id: string; is_error?: boolean; content: unknown });
    }
  }
  return out;
}

// ---------- 3. 完整工具循环：write_file → edit_file + run_command → end_turn ----------
{
  let turn = 0;
  const client = fakeClient((messages) => {
    turn++;
    if (turn === 1) {
      return assistantMsg([
        { type: 'tool_use', id: 'tu_w', name: 'write_file', input: { path: 'src/magic.js', content: 'export const spell = "fireball";\n' } },
      ], 'tool_use');
    }
    if (turn === 2) {
      const trs = toolResultsOf(messages);
      assert.ok(trs.some((t) => t.tool_use_id === 'tu_w' && t.is_error !== true), 'write_file 结果真实回传给模型');
      return assistantMsg([
        { type: 'tool_use', id: 'tu_e', name: 'edit_file', input: { path: 'src/magic.js', old_string: 'fireball', new_string: 'supernova' } },
        { type: 'tool_use', id: 'tu_r', name: 'run_command', input: { command: 'cat src/magic.js' } },
      ], 'tool_use');
    }
    const trs = toolResultsOf(messages);
    assert.ok(trs.some((t) => String(JSON.stringify(t.content)).includes('supernova')), 'edit 与命令结果回流给模型');
    return assistantMsg([{ type: 'text', text: '已新建 src/magic.js 并把法术改为 supernova，cat 验证通过。' }], 'end_turn');
  });

  const spec = {
    id: 'deepseek' as const,
    label: 'DeepSeek',
    model: 'deepseek-chat',
    apiKey: 'test-key',
    baseURL: 'https://api.deepseek.com',
    protocol: 'openai' as const,
  };
  const r = await runApiCodingAgent(spec, { cwd: PROJECT_DIR, task: '写一个法术常量并改一下', mode: 'edit', timeoutMs: 30_000 }, { client });
  assert.equal(r.turns, 3);
  assert.equal(readFileSync(join(PROJECT_DIR, 'src', 'magic.js'), 'utf8'), 'export const spell = "supernova";\n');
  assert.ok(r.text.includes('DeepSeek') && r.text.includes('deepseek-chat') && r.text.includes('已新建 src/magic.js'));
  console.log('✓ 内置 Agent 真循环：write_file / edit_file / run_command 在 cwd 真执行并回传模型');
}

// ---------- 4. 模型试图写项目外文件：工具报错回给模型，外部零污染，不崩 run ----------
{
  let turn = 0;
  const client = fakeClient((messages) => {
    turn++;
    if (turn === 1) {
      return assistantMsg([
        { type: 'tool_use', id: 'tu_escape', name: 'write_file', input: { path: '../outside/evil.txt', content: 'pwned' } },
      ], 'tool_use');
    }
    const trs = toolResultsOf(messages);
    assert.ok(trs.some((t) => t.tool_use_id === 'tu_escape' && t.is_error === true), '越界写入被包成 is_error tool_result 回给模型');
    return assistantMsg([{ type: 'text', text: '尝试写项目外文件被沙箱拒绝，未做任何外部修改。' }], 'end_turn');
  });
  const spec = {
    id: 'kimi' as const,
    label: 'Kimi Code',
    model: 'kimi-k2.5',
    apiKey: 'test-key',
    baseURL: 'https://agent-gw.kimi.com/coding/',
    protocol: 'anthropic' as const,
  };
  const r = await runApiCodingAgent(spec, { cwd: PROJECT_DIR, task: '试着改一下上级目录文件', mode: 'edit', timeoutMs: 30_000 }, { client });
  assert.equal(existsSync(join(OUTSIDE_DIR, 'evil.txt')), false, '项目外文件绝不被创建');
  assert.ok(r.text.includes('Kimi Code') && r.text.includes('沙箱拒绝'));
  console.log('✓ 越界拦截：模型尝试越界写文件被工具拒绝、外部目录零污染、循环正常收尾');
}

// ---------- 5. 无 key 的内置引擎明确报错（不触网、不偷换） ----------
{
  const oldKimi = process.env.KIMI_API_KEY;
  const oldSuperKimi = process.env.SUPERDESK_KIMI_API_KEY;
  const oldMoonshot = process.env.MOONSHOT_API_KEY;
  delete process.env.KIMI_API_KEY;
  delete process.env.SUPERDESK_KIMI_API_KEY;
  delete process.env.MOONSHOT_API_KEY;
  try {
    let msg = '';
    try {
      await runCodingTask({ engine: 'kimi', cwd: PROJECT_DIR, task: '随便改改', mode: 'edit' });
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e);
    }
    assert.ok(msg.includes('KIMI_API_KEY'), `缺 key 时应报配置指引，实际：${msg}`);
  } finally {
    if (oldKimi !== undefined) process.env.KIMI_API_KEY = oldKimi;
    if (oldSuperKimi !== undefined) process.env.SUPERDESK_KIMI_API_KEY = oldSuperKimi;
    if (oldMoonshot !== undefined) process.env.MOONSHOT_API_KEY = oldMoonshot;
  }
  assert.ok(existsSync(join(PROJECT_DIR, 'package.json')) && realpathSync(PROJECT_DIR).length > 0);
  console.log('✓ 未就绪保护：显式指定无 key 的 Kimi 引擎立即报配置指引');
}

// ---------- 6. 项目扫描：默认根非阻塞 + 异步缓存填充，显式根同步可见 ----------
{
  const oldHome = process.env.HOME;
  const oldRoots = process.env.SUPERDESK_PROJECT_ROOTS;
  const fakeHome = join(ROOT_TMP, 'scan-home');
  const projDir = join(fakeHome, 'Documents', 'development', 'async-proj');
  mkdirSync(projDir, { recursive: true });
  writeFileSync(join(projDir, 'package.json'), JSON.stringify({ name: 'async-proj' }));
  try {
    process.env.HOME = fakeHome;
    delete process.env.SUPERDESK_PROJECT_ROOTS;
    resetCoderCache();
    const t0 = Date.now();
    void listProjects();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 50, `默认根 listProjects 必须立即返回不阻塞启动，实际耗时 ${elapsed}ms`);
    let found = false;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 25));
      if (listProjects().some((p) => p.name === 'async-proj')) { found = true; break; }
    }
    assert.ok(found, '默认根后台异步扫描完成后缓存应包含项目');
  } finally {
    if (oldHome !== undefined) process.env.HOME = oldHome;
    else delete process.env.HOME;
    if (oldRoots !== undefined) process.env.SUPERDESK_PROJECT_ROOTS = oldRoots;
    else delete process.env.SUPERDESK_PROJECT_ROOTS;
    resetCoderCache();
  }
  console.log('✓ 项目扫描非阻塞：默认根立即返回且后台缓存就绪，不受目录权限/慢扫描阻塞启动');
}

rmSync(ROOT_TMP, { recursive: true, force: true });
console.log('全部通过：test/code-agent.ts');
