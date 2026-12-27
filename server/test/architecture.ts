/**
 * 架构收敛专项测试（由 scripts/run-tests.mjs 自动发现并作为独立子进程运行）：
 * 1. 前后端 DTO 单一事实源与版本号同步门禁 --check；
 * 2. DispatchService 显式流水线：routeDecision 写入、硬路由合并 codeOpts、零模型合批短路；
 * 3. BackgroundJobs 防重入、异常隔离、runNow 与 stop 停止定时器；
 * 4. 声明式路由器参数解析、方法隔离、readBody 拒绝非对象 JSON；
 * 5. task-meta 运行时路径切换不冻结 + 孤儿元数据 GC；
 * 6. TriggerRouter 过期 seen/leases 定期修剪；
 * 7. 服务端 DTO 编译期符合性样例（与 canonical dto.ts 对齐）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AsyncRunner } from '@migor/agentia';
import type { Board } from '../src/protocol/dto.js';

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = join(SERVER_ROOT, '..');
let passed = 0;
function ok(cond: unknown, msg: string): asserts cond {
  assert.ok(cond, msg);
  passed++;
}

async function main(): Promise<void> {
  // 1. 门禁脚本 --check
  for (const script of ['scripts/sync-protocol.mjs', 'scripts/sync-version.mjs', 'scripts/check-architecture.mjs']) {
    const r = spawnSync(process.execPath, [join(REPO_ROOT, script), '--check'], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, `${script} --check 失败: ${r.stdout}\n${r.stderr}`);
    ok(true, `${script} --check 通过`);
  }
  const clientGen = readFileSync(join(REPO_ROOT, 'client/features/core/protocol/protocol-types.ts'), 'utf8');
  assert.ok(clientGen.includes('export interface TaskRecord'), '客户端 protocol-types.ts 含 TaskRecord');
  ok(true, '客户端 protocol-types.ts 由唯一真值生成');

  // 2. DispatchService（注入 stub runner，无需起网络/端口）
  const { DispatchService } = await import('../src/tasks/dispatch-service.js');
  const submitted: Array<{ messages: Array<{ content?: unknown }>; opts: Record<string, unknown> }> = [];
  let fakeList: Array<Record<string, unknown>> = [];
  const stubRunner = {
    async list() { return fakeList; },
    submit(messages: Array<{ content?: unknown }>, opts: Record<string, unknown>) {
      submitted.push({ messages, opts });
      const id = `task_stub_${submitted.length}`;
      fakeList.push({ taskId: id, status: 'queued', createdAt: Date.now(), ...opts });
      return { taskId: id, status: 'queued' };
    },
  } as unknown as AsyncRunner;

  const tmpDir = mkdtempSync(join(tmpdir(), 'sb-arch-test-'));
  process.env.SUPERDESK_TASKS = join(tmpDir, 'tasks.jsonl');
  process.env.AGENTIA_MOCK = '1'; // 确保 runRuntime 审计不污染默认路径（runtime 单例按内存或临时目录隔离）
  const { resetRuntime } = await import('../src/runtime/index.js');
  resetRuntime({ auditFile: ':memory:', memoryFile: ':memory:', trustFile: ':memory:' });

  try {
    const ds = new DispatchService({
      runner: stubRunner,
      tasksFile: join(tmpDir, 'tasks.jsonl'),
      mock: true,
      projectRefs: () => [],
    });
    const r1 = await ds.submitTask('看看目录结构', {
      source: 'test',
      botId: 'coder',
      codeOpts: { engine: 'kimi', mode: 'plan', cwd: tmpDir },
      spaceId: 'default',
    });
    ok(r1.coalesced === false, '普通派活未走合批');
    const bb1 = (submitted[0]!.opts.options as { blackboard: Record<string, unknown> }).blackboard;
    const rd1 = bb1.routeDecision as { kind: string; codeOpts?: { engine?: string; mode?: string }; contextId: string; stages: string[] };
    ok(rd1 && typeof rd1.contextId === 'string' && rd1.stages.length === 5, 'blackboard.routeDecision 已写入且含完整流水线阶段');
    ok(rd1.codeOpts?.engine === 'kimi' && rd1.codeOpts.mode === 'plan', 'routeDecision.codeOpts 承载合并后的编程参数');
    ok(bb1.codeOpts === rd1.codeOpts, '兼容字段 codeOpts 与 routeDecision.codeOpts 同源一致');

    // 合批短路：同 coalesceKey 有在跑（未挂起）任务时不新起 run
    fakeList = [{ taskId: 'task_running_1', status: 'running', createdAt: Date.now(), spec: { options: { blackboard: { coalesceKey: 'k1', spaceId: 'default' } } } }];
    const beforeCount = submitted.length;
    const r2 = await ds.submitTask('重复定时触发', { source: 'automation', spaceId: 'default', coalesce: true, coalesceKey: 'k1' });
    ok(r2.coalesced === true && r2.taskId === 'task_running_1', '零模型合批复用在跑任务');
    ok(submitted.length === beforeCount, '合批命中时未调用 runner.submit');
    fakeList = [];

    // 3. BackgroundJobs 防重入与异常隔离与 runNow/stop
    const { BackgroundJobs } = await import('../src/runtime/lifecycle.js');
    let slowRuns = 0;
    const jobs = new BackgroundJobs([
      {
        name: 'slow',
        intervalMs: 20,
        run: async () => {
          slowRuns++;
          await new Promise((r) => setTimeout(r, 90));
        },
      },
      {
        name: 'flaky',
        intervalMs: 50,
        run: () => {
          throw new Error('故意失败验证异常隔离');
        },
      },
    ]);
    assert.equal(await jobs.runNow('missing'), false);
    ok(true, 'runNow 未知任务返回 false');
    const pA = jobs.runNow('slow');
    const pB = await jobs.runNow('slow'); // 重入应直接返回 false
    ok(pB === false, '重入触发被 busy 防重入拦截');
    await pA;
    ok(slowRuns === 1, '慢任务首轮执行完成');
    jobs.start();
    await new Promise((r) => setTimeout(r, 180));
    jobs.stop();
    const afterStop = slowRuns;
    await new Promise((r) => setTimeout(r, 60));
    ok(slowRuns === afterStop, 'stop() 后定时器不再触发');
    ok(await jobs.runNow('slow') === false, 'stop() 后 runNow 也不再执行');

    // 4. createRouter 参数与方法隔离 + readBody 非对象拒绝
    const { createRouter, readBody } = await import('../src/http/router.js');
    const seenIds: string[] = [];
    const router = createRouter([
      { method: 'GET', pattern: '/items', handler: (_req, res) => { (res as unknown as { _code?: number })._code = 200; } },
      { method: 'POST', pattern: '/items/:id/tags', handler: (_req, res, ctx) => { seenIds.push(ctx.params.id); void res; } },
    ]);
    const mkReq = (method: string, url: string, body?: unknown): IncomingMessage => {
      const s = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as unknown as IncomingMessage;
      s.method = method;
      s.url = url;
      return s;
    };
    const fakeRes = () => {
      const r = { writeHead() {}, end() {}, writableEnded: false } as unknown as ServerResponse;
      return r;
    };
    const baseCtx = { url: new URL('http://localhost/items'), pathname: '/items', params: {} };
    ok(await router.dispatch(mkReq('GET', '/items'), fakeRes(), baseCtx), 'GET /items 命中路由');
    ok(!(await router.dispatch(mkReq('DELETE', '/items'), fakeRes(), baseCtx)), 'DELETE /items 方法不匹配返回未命中');
    ok(await router.dispatch(mkReq('POST', '/items/a%2Fb/tags'), fakeRes(), { ...baseCtx, url: new URL('http://localhost/items/a%2Fb/tags'), pathname: '/items/a%2Fb/tags' }), '参数段路由命中');
    ok(seenIds[0] === 'a/b', 'URL 编码路径参数正确 decodeURIComponent');

    let arrayErr: { status?: number } | null = null;
    try { await readBody(mkReq('POST', '/x', [1, 2, 3])); } catch (e) { arrayErr = e as { status?: number }; }
    ok(arrayErr?.status === 400, 'readBody 拒绝 JSON 数组请求体并返回 400');
    let nullErr: { status?: number } | null = null;
    try { await readBody(mkReq('POST', '/x', null)); } catch (e) { nullErr = e as { status?: number }; }
    ok(nullErr?.status === 400, 'readBody 拒绝 JSON null 请求体并返回 400');
    const validObj = await readBody(mkReq('POST', '/x', { a: 1 }));
    ok(validObj.a === 1, '合法 JSON 对象正常返回');

    // 5. task-meta 运行时路径切换不冻结 + 孤儿 GC
    const tm = await import('../src/tasks/task-meta.js');
    const dirA = mkdtempSync(join(tmpdir(), 'sb-meta-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'sb-meta-b-'));
    try {
      tm.resetTaskMetaCache();
      process.env.SUPERDESK_TASKS = join(dirA, 'tasks.jsonl');
      tm.updateTaskMeta('tA', { title: 'A 目录任务', pinned: true });
      // import 完成后切换环境变量，应立即解析到新目录而不是继续写旧文件
      process.env.SUPERDESK_TASKS = join(dirB, 'tasks.jsonl');
      tm.updateTaskMeta('tB', { title: 'B 目录任务' });
      ok(existsSync(join(dirA, 'task-meta.json')) && existsSync(join(dirB, 'task-meta.json')), '路径切换后两个目录各自写入 task-meta.json');
      ok(JSON.parse(readFileSync(join(dirA, 'task-meta.json'), 'utf8')).tB === undefined, '目录 B 的写入未串入目录 A');
      tm.updateTaskMeta('orphan', { title: '孤儿' });
      const pruned = tm.pruneOrphanTaskMeta(new Set(['tB']));
      ok(pruned === 1 && tm.taskMetaView('orphan').customTitle === undefined && tm.taskMetaView('tB').customTitle === 'B 目录任务', 'pruneOrphanTaskMeta 只清理孤儿记录并保留有效任务');
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }

    // 6. TriggerRouter 定期修剪 seen/leases
    const { TriggerRouter } = await import('../src/runtime/proactive.js');
    const { AuditLog } = await import('../src/runtime/audit.js');
    let nowMs = 1_000_000;
    const tr = new TriggerRouter(new AuditLog(), { now: () => nowMs, dedupeWindowMs: 100, leaseTtlMs: 200 });
    for (let i = 0; i < 50; i++) tr.route({ id: `ev_${i}`, kind: 'timer', at: nowMs, signal: { importance: 0.5, urgency: 0.5, quietHours: false }, prompt: 'x' }, 't');
    const maps = tr as unknown as { seen: Map<string, number>; leases: Map<string, number> };
    ok(maps.seen.size === 50, '窗口内去重表记录 50 条事件');
    nowMs += 10 * 60_000; // 超过去重窗口与租约 TTL，触发 prune
    tr.route({ id: 'ev_new', kind: 'timer', at: nowMs, signal: { importance: 0.5, urgency: 0.5, quietHours: false }, prompt: 'x' }, 't');
    ok(maps.seen.size === 1 && maps.leases.size === 1, '过期去重标记与过期租约已被修剪，Map 不再无界增长');

    // 7. 编译期 DTO 符合性（若 dto.ts 字段与 Board 结构漂移，tsc 会直接报错）
    const boardSample: Board = {
      summary: { total: 0, filteredTotal: 0, inFlight: 0, needsAction: 0 },
      needsAction: [],
      recent: [],
      hasMore: false,
    };
    ok(boardSample.hasMore === false, '服务端代码直接消费 canonical Board DTO 编译通过');
  } finally {
    delete process.env.SUPERDESK_TASKS;
    delete process.env.AGENTIA_MOCK;
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\narchitecture 测试全部通过（${passed} 项断言）`);
}

main().catch((e) => {
  console.error('architecture 测试失败：', e);
  process.exit(1);
});
