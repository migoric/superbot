/**
 * 韧性与数据归位专项测试：
 * - 备用模型候选计算、副作用护栏判据；
 * - 旧仓库 .superdesk 数据目录迁移（复制缺失项、不覆盖新目录、显式 SUPERDESK_TASKS 不搬运）；
 * - 真实隔离服务进程 + 假 Anthropic 网关：主模型 403 → 自动降级备用模型跑通、看板载荷瘦身；
 * - 圆桌 directAnthropicCall 主模型 403 自动切备用模型定稿。
 *
 * 运行：npm run verify:resilience
 */
import { createServer, type Server } from 'node:http';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fallbackModelsFor, isSideEffectFreeFailure, nativeFallbackLinks } from '../src/router/model-chain.js';
import { runRoundtable, buildDeliberateSeed } from '../src/router/deliberate.js';
import { stripTraceForView, withTaskMeta } from '../src/tasks/board-view.js';

const TSX_LOADER = fileURLToPath(import.meta.resolve('tsx'));
let passed = 0;
function ok(name: string, cond: boolean): void {
  if (!cond) {
    console.error(`✗ ${name}`);
    process.exitCode = 1;
    throw new Error(`断言失败：${name}`);
  }
  passed++;
  console.log(`✓ ${name}`);
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  return typeof addr === 'object' && addr ? addr.port : 0;
}

function sseText(text: string): string {
  return [
    `event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"fake","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}\n\n`,
    `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`,
    `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
    `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":8}}\n\n`,
    `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
  ].join('');
}

function verifyBoardViewProjection(): void {
  const longText = 'x'.repeat(4500);
  const rec = {
    taskId: 'task_bv1',
    status: 'suspended',
    spec: {
      messages: [
        { role: 'user', content: longText },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'y'.repeat(4200) },
            { type: 'tool_result', content: 'z'.repeat(1500) },
          ],
        },
      ],
      options: { blackboard: { contextId: 'ctx_bv' } },
    },
    source: 'app',
    result: { trace: { spans: [1, 2] }, suspendedMessages: ['m'], finalText: 'ok' },
  };
  const board = stripTraceForView(rec, true);
  const result = board.result as Record<string, unknown>;
  const msgs = (board.spec as { messages: Array<{ content: unknown }> }).messages;
  ok('看板投影剔除 result.trace 与 suspendedMessages', result.trace === undefined && result.suspendedMessages === undefined);
  ok('看板投影超长字符串与块文本截断到 4000、tool_result 截断到 1200',
    (msgs[0].content as string).length === 4001
    && ((msgs[1].content as Array<Record<string, unknown>>)[0].text as string).length === 4001
    && ((msgs[1].content as Array<Record<string, unknown>>)[1].content as string).length === 1201);
  ok('看板投影补齐 contextId 与 source', board.contextId === 'ctx_bv' && board.source === 'app');
  const full = withTaskMeta(rec);
  ok('详情投影保留完整 trace 与未截断原文', Boolean(full.result && (full.result as Record<string, unknown>).trace) && ((full.spec as { messages: Array<{ content: unknown }> }).messages[0].content as string).length === 4500);
  ok('原始记录对象未被投影原地篡改', (rec.result as Record<string, unknown>).suspendedMessages !== undefined);
}

function verifyMigrationTopology(): void {
  const serviceScript = readFileSync(join(process.cwd(), 'scripts/service.sh'), 'utf8');
  ok('run-service.sh 不再导出 SUPERDESK_DATA_DIR（避免抑制首次自动迁移）', !serviceScript.includes('export SUPERDESK_DATA_DIR='));

  const tRoot = mkdtempSync(join(tmpdir(), 'sb-mig-topo-'));
  try {
    const fakeRepo = join(tRoot, 'repo');
    const legacyDir = join(fakeRepo, '.superdesk');
    const distDir = join(fakeRepo, 'dist');
    const outsideCwd = join(tRoot, 'home-svc');
    const fakeHome = join(tRoot, 'fakehome');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });
    mkdirSync(outsideCwd, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(join(distDir, 'paths.js'), readFileSync(join(process.cwd(), 'dist/paths.js')));
    writeFileSync(join(legacyDir, 'tasks.jsonl'), '{"taskId":"task_topo_1"}\n');
    writeFileSync(join(legacyDir, 'settings.json'), '{"notificationPrefs":{"enabled":true}}\n');
    const modUrl = 'file://' + join(distDir, 'paths.js');
    const code = `import { migrateLegacyDataDir } from ${JSON.stringify(modUrl)}; console.log(JSON.stringify(migrateLegacyDataDir()));`;
    const env = { ...process.env, HOME: fakeHome };
    delete env.SUPERDESK_DATA_DIR;
    delete env.SUPERDESK_TASKS;
    const r1 = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: outsideCwd, env, encoding: 'utf8' });
    if (r1.status !== 0) throw new Error(`迁移子进程失败：${r1.stderr}`);
    const res1 = JSON.parse(r1.stdout.trim()) as { targetDir: string; copied: string[] };
    const expectTarget = join(fakeHome, '.superdesk', 'data');
    ok('cwd 在仓库外且用默认 HOME 目录时，迁移目标落在 ~/.superdesk/data', res1.targetDir === expectTarget);
    ok('cwd 在仓库外仍能通过模块位置找到旧仓库 .superdesk 并搬运数据',
      res1.copied.includes('tasks.jsonl') && res1.copied.includes('settings.json') && existsSync(join(expectTarget, 'tasks.jsonl')));

    writeFileSync(join(expectTarget, 'settings.json'), '{"keep":1}');
    const r2 = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: outsideCwd, env, encoding: 'utf8' });
    if (r2.status !== 0) throw new Error(`二次迁移子进程失败：${r2.stderr}`);
    ok('迁移重复执行不覆盖新目录已有配置', readFileSync(join(expectTarget, 'settings.json'), 'utf8') === '{"keep":1}');
  } finally {
    rmSync(tRoot, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  verifyBoardViewProjection();
  verifyMigrationTopology();
  // 1) 纯函数：候选模型与副作用护栏
  const savedFallback = process.env.SUPERDESK_FALLBACK_MODELS;
  process.env.SUPERDESK_FALLBACK_MODELS = 'model-b, model-a, model-b';
  ok('备用模型列表去重且保持顺序', fallbackModelsFor('model-a').join(',') === 'model-b');
  ok('原生 fallback links 不含主模型', nativeFallbackLinks('model-a').every((l) => l.model !== 'model-a' && l.model === 'model-b'));
  if (savedFallback === undefined) delete process.env.SUPERDESK_FALLBACK_MODELS;
  else process.env.SUPERDESK_FALLBACK_MODELS = savedFallback;

  const err403 = { result: { stopReason: 'error', error: { message: 'Anthropic 请求失败（HTTP 403）: Request not allowed' }, trace: { spans: [] } } };
  ok('首发 403 判定为可整轮安全降级', isSideEffectFreeFailure(err403));
  ok(
    '只跑过只读子代理后失败仍可安全降级',
    isSideEffectFreeFailure({
      result: { stopReason: 'error', error: { message: '403 Request not allowed' }, trace: { spans: [{ kind: 'capability', name: 'researcher', attributes: { subagent: 'researcher' } }] } },
    }),
  );
  ok(
    '执行过编程工具 code_agent 后绝不整轮重跑',
    !isSideEffectFreeFailure({
      result: { stopReason: 'error', error: { message: '403 Request not allowed' }, trace: { spans: [{ kind: 'capability', name: 'code_agent', attributes: {} }] } },
    }),
  );
  ok(
    '执行过本机点击 screen_click 后绝不整轮重跑',
    !isSideEffectFreeFailure({
      result: { stopReason: 'error', error: { message: '429 rate_limit' }, trace: { spans: [{ kind: 'capability', name: 'screen_click', attributes: {} }] } },
    }),
  );
  ok('正常完成（非模型错误）不触发降级重跑', !isSideEffectFreeFailure({ result: { stopReason: 'end_turn', trace: { spans: [] } } }));

  // 2) 数据目录迁移（子进程隔离 HOME 与 cwd）
  const tmp = mkdtempSync(join(tmpdir(), 'sb-resilience-'));
  try {
    const fakeHome = join(tmp, 'home');
    const legacyDir = join(tmp, 'cwd', '.superdesk');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'tasks.jsonl'), '{"taskId":"task_migrated_1"}\n');
    writeFileSync(join(legacyDir, 'rules.json'), '{"research":[{"id":"r1","text":"旧规矩"}]}');

    const code = `import { migrateLegacyDataDir, TASKS_FILE } from './src/paths.ts'; const r = migrateLegacyDataDir(); console.log(JSON.stringify({ ...r, TASKS_FILE }));`;
    const runChild = (extraEnv: Record<string, string>) =>
      spawnSync(process.execPath, ['--import', TSX_LOADER, '-e', code], {
        cwd: process.cwd(),
        env: { ...process.env, HOME: fakeHome, SUPERDESK_TASKS: '', SUPERDESK_DATA_DIR: '', ...extraEnv },
        encoding: 'utf8',
      });
    // cwd 设为带 .superdesk 的临时目录，但 paths.ts 相对 import 用绝对路径
    const absCode = `import { migrateLegacyDataDir, TASKS_FILE } from '${join(process.cwd(), 'src/paths.ts')}'; const r = migrateLegacyDataDir(); console.log(JSON.stringify({ ...r, TASKS_FILE }));`;
    const r1 = spawnSync(process.execPath, ['--import', TSX_LOADER, '-e', absCode], {
      cwd: join(tmp, 'cwd'),
      env: { ...process.env, HOME: fakeHome, SUPERDESK_TASKS: '', SUPERDESK_DATA_DIR: '' },
      encoding: 'utf8',
    });
    ok(`迁移子进程正常退出（${r1.stderr?.slice(0, 200) ?? ''}）`, r1.status === 0);
    const mig1 = JSON.parse(r1.stdout.trim().split('\n').pop() ?? '{}') as { copied: string[]; targetDir: string };
    ok('旧目录 tasks.jsonl 被复制到新数据目录', mig1.copied.includes('tasks.jsonl') && existsSync(join(fakeHome, '.superdesk', 'data', 'tasks.jsonl')));
    // 第二次在新目录预写 rules.json，旧目录也有 rules.json：不得覆盖新目录已有文件
    writeFileSync(join(fakeHome, '.superdesk', 'data', 'rules.json'), '{"research":[{"id":"r_new","text":"新规矩"}]}');
    const r2 = spawnSync(process.execPath, ['--import', TSX_LOADER, '-e', absCode], {
      cwd: join(tmp, 'cwd'),
      env: { ...process.env, HOME: fakeHome, SUPERDESK_TASKS: '', SUPERDESK_DATA_DIR: '' },
      encoding: 'utf8',
    });
    const mig2 = JSON.parse(r2.stdout.trim().split('\n').pop() ?? '{}') as { copied: string[] };
    ok('迁移只补缺失文件，绝不覆盖新目录已有配置', !mig2.copied.includes('rules.json') && readFileSync(join(fakeHome, '.superdesk', 'data', 'rules.json'), 'utf8').includes('新规矩'));
    ok('旧目录原文件保留作备份', existsSync(join(legacyDir, 'tasks.jsonl')));
    const r3 = runChild({ SUPERDESK_TASKS: join(tmp, 'explicit', 'tasks.jsonl'), SUPERDESK_DATA_DIR: '' });
    // runChild 的 cwd 是仓库根目录；这里只断言显式 SUPERDESK_TASKS 时 copied 为空
    const mig3 = JSON.parse(r3.stdout.trim().split('\n').pop() ?? '{}') as { copied: string[] };
    ok('显式指定 SUPERDESK_TASKS 时跳过自动搬运', mig3.copied.length === 0);

    // 3) 隔离服务 + 假网关：主模型 403 → 备用模型完成 + 看板瘦身
    const requestedModels: string[] = [];
    const fakeGw: Server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw || '{}') as { model?: string; stream?: boolean };
      requestedModels.push(String(body.model ?? ''));
      if (body.model === 'blocked-model') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'Request not allowed' } }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.end(sseText('备用模型已接管完成，交付结论。'));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_ok',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [{ type: 'text', text: '## 共识\n- 备用模型稳定。\n\n## 分歧与取舍\n- 无。\n\n## 建议行动\n1. 保持自动降级。' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 20, output_tokens: 12 },
        }),
      );
    });
    const gwPort = await listen(fakeGw);
    const fakeBase = `http://127.0.0.1:${gwPort}`;

    // 4) 圆桌直连降级（进程内，跑完恢复 env）
    const savedRtEnv = {
      base: process.env.ANTHROPIC_BASE_URL,
      key: process.env.ANTHROPIC_API_KEY,
      model: process.env.AGENTIA_MODEL,
      fb: process.env.SUPERDESK_FALLBACK_MODELS,
      mock: process.env.AGENTIA_MOCK,
    };
    try {
      process.env.AGENTIA_MOCK = '0';
      process.env.ANTHROPIC_BASE_URL = fakeBase;
      process.env.ANTHROPIC_API_KEY = 'fake-key';
      process.env.AGENTIA_MODEL = 'blocked-model';
      process.env.SUPERDESK_FALLBACK_MODELS = 'k3d2-flash';
      const rt = await runRoundtable({ seed: buildDeliberateSeed('rt_fallback_check', ['research', 'writer'], 1), topic: '测试圆桌降级' });
      ok('圆桌主模型 403 时自动用备用模型完成定稿', rt.stopReason === 'end_turn' && (rt.finalText ?? '').includes('备用模型已接管完成'));
      ok('圆桌请求确实先打主模型再打备用模型', requestedModels.includes('blocked-model') && requestedModels.includes('k3d2-flash'));
    } finally {
      if (savedRtEnv.base === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = savedRtEnv.base;
      if (savedRtEnv.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedRtEnv.key;
      if (savedRtEnv.model === undefined) delete process.env.AGENTIA_MODEL; else process.env.AGENTIA_MODEL = savedRtEnv.model;
      if (savedRtEnv.fb === undefined) delete process.env.SUPERDESK_FALLBACK_MODELS; else process.env.SUPERDESK_FALLBACK_MODELS = savedRtEnv.fb;
      if (savedRtEnv.mock === undefined) delete process.env.AGENTIA_MOCK; else process.env.AGENTIA_MOCK = savedRtEnv.mock;
    }

    requestedModels.length = 0;
    const srvProbe = createServer();
    const srvPort = await listen(srvProbe);
    await new Promise<void>((r) => srvProbe.close(() => r()));

    const tasksFile = join(tmp, 'srv', 'data', 'tasks.jsonl');
    mkdirSync(join(tmp, 'srv', 'data'), { recursive: true });
    const child: ChildProcess = spawn(process.execPath, ['--import', TSX_LOADER, join(process.cwd(), 'src/main.ts')], {
      env: {
        ...process.env,
        AGENTIA_MOCK: '0',
        AGENTIA_MODEL: 'blocked-model',
        SUPERDESK_FALLBACK_MODELS: 'k3d2-flash',
        ANTHROPIC_BASE_URL: fakeBase,
        ANTHROPIC_API_KEY: 'fake-server-key',
        SUPERDESK_AX_BRIDGE: '0',
        PORT: String(srvPort),
        SUPERDESK_HOST: '127.0.0.1',
        SUPERDESK_DATA_DIR: join(tmp, 'srv', 'data'),
        SUPERDESK_TASKS: tasksFile,
        API_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let srvLog = '';
    child.stdout?.on('data', (d) => (srvLog += String(d)));
    child.stderr?.on('data', (d) => (srvLog += String(d)));

    try {
      const base = `http://127.0.0.1:${srvPort}`;
      let healthy = false;
      for (let i = 0; i < 80; i++) {
        try {
          const r = await fetch(`${base}/healthz`);
          if (r.ok) { healthy = true; break; }
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 250));
      }
      ok('隔离服务进程健康启动', healthy);

      const bigText = '长附件正文用于测试看板截断瘦身。'.repeat(600);
      const disp = await fetch(`${base}/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task: '验证主备切换', attachments: [{ name: 'big.txt', text: bigText }], source: 'verify' }),
      });
      const dispBody = (await disp.json()) as { taskId?: string };
      ok('派活受理成功', disp.ok && Boolean(dispBody.taskId));
      const taskId = dispBody.taskId!;

      let detail: Record<string, unknown> | null = null;
      for (let i = 0; i < 120; i++) {
        const r = await fetch(`${base}/tasks/${taskId}`);
        detail = (await r.json()) as Record<string, unknown>;
        if (detail.status === 'succeeded' || detail.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 250));
      }
      ok(
        `整轮任务经备用模型执行成功（日志尾部：${srvLog.slice(-200)}）`,
        detail?.status === 'succeeded' && String((detail.result as { finalText?: string })?.finalText ?? '').includes('备用模型已接管完成'),
      );
      ok('结果记录降级来源标记 modelFallbackFrom', (detail?.result as { modelFallbackFrom?: string })?.modelFallbackFrom === 'blocked-model');
      ok('服务端模型调用顺序先 blocked-model 后 k3d2-flash', requestedModels.indexOf('blocked-model') >= 0 && requestedModels.indexOf('k3d2-flash') > requestedModels.indexOf('blocked-model'));

      const board = (await (await fetch(`${base}/board`)).json()) as { recent: Array<Record<string, unknown>> };
      const row = board.recent.find((r) => r.taskId === taskId);
      ok('看板行存在且已剥离 result.trace', Boolean(row) && !(row!.result as Record<string, unknown>).trace);
      ok('看板行不携带 result.suspendedMessages', (row!.result as Record<string, unknown>).suspendedMessages === undefined);
      const boardRowBytes = JSON.stringify(row).length;
      const detailBytes = JSON.stringify(detail).length;
      ok(`看板行载荷（${boardRowBytes}B）显著轻于含完整 trace 的详情（${detailBytes}B）`, boardRowBytes < detailBytes - 3000);
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 800));
      if (child.exitCode === null) child.kill('SIGKILL');
      await new Promise<void>((resolve) => fakeGw.close(() => resolve()));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n全部通过：${passed} 项韧性与数据归位用例`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
