/**
 * 故障注入测试（真实子进程 / 真实本地 HTTP 故障代理，不 mock 掉被测机制）：
 *  1. Bash 孙进程脱离直子并持有 stdout 管道 + 长睡 45s：超时/中止后必须靠进程组 SIGKILL + 管道硬收尾在几秒内返回，绝不假死 45s；
 *  2. 终止后孙进程 PID 确实被杀净（process.kill(pid, 0) 报 ESRCH）；
 *  3. 模型网关返回 HTTP 401（鉴权失败）→ anthropicTextModel 快速抛错，utilityComplete 干净回落 null 不炸不挂；
 *  4. 模型网关响应头收到后正文静默挂死 → 超时裁判在限定时间内中止 fetch（AbortError），不无限干等。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { runBashSafeDetailed } from '../src/tools/shell-runner.js';
import { anthropicTextModel } from '../src/runtime/acceptance.js';
import { utilityComplete } from '../src/settings/utility-model.js';

const tmp = mkdtempSync(join(tmpdir(), 'sb-fault-inj-'));
let passed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`✓ ${name}`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  if (process.platform !== 'win32') {
    await check('Bash 超时时孙进程持有管道 + 长睡 45s：5 秒内返回且孙进程被进程组杀净', async () => {
      const pidFile = join(tmp, 'grandchild-timeout.pid');
      const start = Date.now();
      const r = await runBashSafeDetailed(
        { command: `sleep 45 & echo $! > "${pidFile}"; echo pipe-holder-started; sleep 45`, timeout_seconds: 1 },
        { readOnly: false, defaultCwd: tmp },
      );
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 7_000, `超时不应被孙进程管道拖成 45s 假死，实际耗时 ${elapsed}ms`);
      assert.equal(r.timedOut, true, '1s 超时任务应标记 timedOut=true');
      assert.ok(existsSync(pidFile), '孙进程 PID 文件应已写入');
      const gpid = Number(readFileSync(pidFile, 'utf8').trim());
      // 给 1.5s 后的 SIGKILL 兜底窗口留时间，最多等 2.5s
      let alive = true;
      for (let i = 0; i < 10; i++) {
        if (!pidAlive(gpid)) { alive = false; break; }
        await sleep(250);
      }
      assert.equal(alive, false, `孙进程 ${gpid} 应在进程组信号下终止，而不是变成孤儿继续跑 45s`);
    });

    await check('外部 AbortSignal 中止时孙进程同样被杀净且 5 秒内 resolve', async () => {
      const pidFile = join(tmp, 'grandchild-abort.pid');
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 350).unref();
      const start = Date.now();
      await runBashSafeDetailed(
        { command: `sleep 45 & echo $! > "${pidFile}"; sleep 45`, timeout_seconds: 60 },
        { readOnly: false, defaultCwd: tmp, signal: ac.signal },
      );
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 6_000, `abort 后不应假死，实际耗时 ${elapsed}ms`);
      const gpid = Number(readFileSync(pidFile, 'utf8').trim());
      let alive = true;
      for (let i = 0; i < 10; i++) {
        if (!pidAlive(gpid)) { alive = false; break; }
        await sleep(250);
      }
      assert.equal(alive, false, `abort 后孙进程 ${gpid} 应终止`);
    });
  }

  await check('模型网关 HTTP 401 鉴权故障：直连快速报错，utilityComplete 返回 null 不抛异常不超时', async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'invalid api key (fault injection)' } }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const savedBase = process.env.ANTHROPIC_BASE_URL;
    const savedKey = process.env.ANTHROPIC_API_KEY;
    try {
      process.env.ANTHROPIC_BASE_URL = base;
      process.env.ANTHROPIC_API_KEY = 'fault-invalid-key';
      const call = anthropicTextModel();
      const t0 = Date.now();
      await assert.rejects(() => call({ model: 'fault-test', timeoutMs: 5_000, maxTokens: 100, prompt: 'hi' }), /401|invalid api key/i);
      assert.ok(Date.now() - t0 < 3_000, '401 属于不可重试业务错误应快速失败');

      process.env.SUPERDESK_UTILITY_MODEL = 'fault-test';
      const ut = await utilityComplete('提炼这条偏好：汇报用中文', { timeoutMs: 3_000 });
      assert.equal(ut, null, 'utilityComplete 遇到 401 必须返回 null 交给上层降级，而不是向上抛异常');
    } finally {
      srv.close();
      if (savedBase === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = savedBase;
      if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedKey;
      delete process.env.SUPERDESK_UTILITY_MODEL;
    }
  });

  await check('模型网关响应正文静默挂死（只发半个 JSON 不回完）→ 超时裁判在预算内中止', async () => {
    const sockets = new Set<import('node:net').Socket>();
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"content":[{"type":"text","text":"半截'); // 永远不 end，模拟网关流中途挂死
    });
    srv.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const savedBase = process.env.ANTHROPIC_BASE_URL;
    const savedKey = process.env.ANTHROPIC_API_KEY;
    try {
      process.env.ANTHROPIC_BASE_URL = base;
      process.env.ANTHROPIC_API_KEY = 'fault-stall-key';
      const call = anthropicTextModel();
      const t0 = Date.now();
      await assert.rejects(() => call({ model: 'fault-test', timeoutMs: 900, maxTokens: 100, prompt: 'stall' }), /abort|timeout|network|fetch/i);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 4_000, `静默挂死应在 ~900ms 被中止，实际 ${elapsed}ms`);
    } finally {
      srv.close();
      for (const s of sockets) s.destroy();
      if (savedBase === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = savedBase;
      if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedKey;
    }
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n故障注入测试全部通过（${passed} 组故障场景）`);
