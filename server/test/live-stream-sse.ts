/**
 * 任务实时流 SSE 推送专项测试（离线、无外部依赖）：
 * - 快照订阅：思考/正文/工具步骤写入触发订阅通知，退订后不再通知，单个订阅者异常不拖垮写路径；
 * - SSE 协议协商：Accept: text/event-stream 走推送，无该头时保持全量 JSON 轮询兼容；
 * - 推送合并：同一次事件循环内的密集增量合并为一帧，避免逐 token 刷屏；
 * - 终态收口：任务离开运行态后补发 active=false 的最后一帧并结束响应，收口后不再写入；
 * - 长连接管理：closeLiveStreams() 可以在 server.close() 之前结束在途 SSE 连接。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { bindRunToken, peekLiveStream, pushLiveText, pushLiveThinking, subscribeLive } from '../src/tasks/live.js';
import { createLiveStreamHandler, closeLiveStreams } from '../src/http/routes/live-stream.js';
import { taskSpaceOfRecord } from '../src/tasks/task-space.js';

let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, `断言失败：${name}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class FakeSseResponse extends EventEmitter {
  status = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  writtenBody = '';
  writableEnded = false;
  writableLength = 0;
  sock = { setNoDelay: () => undefined };
  get socket() {
    return this.sock;
  }
  writeHead(status: number, headers?: Record<string, string>): this {
    this.status = status;
    if (headers) this.headers = headers;
    return this;
  }
  flushHeaders(): void {
    /* noop */
  }
  write(chunk: string): boolean {
    if (this.writableEnded) return false;
    this.chunks.push(String(chunk));
    return true;
  }
  end(payload?: string): this {
    if (typeof payload === 'string') this.writtenBody = payload;
    if (!this.writableEnded) {
      this.writableEnded = true;
      this.emit('close');
    }
    return this;
  }
}

function dataFrames(chunks: string[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const part of chunks.join('').split('\n\n')) {
    const line = part.trim();
    if (!line.startsWith('data:')) continue;
    out.push(JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
  }
  return out;
}

function recordOf(taskId: string): Record<string, unknown> {
  return { taskId, status: 'running', spec: { options: { blackboard: {} } } };
}

async function main(): Promise<void> {
  // 1) 订阅通知与异常隔离
  {
    const events: string[] = [];
    const offA = subscribeLive('task_sub_a', () => events.push('a'));
    const offBad = subscribeLive('task_sub_a', () => {
      throw new Error('订阅者自身异常');
    });
    const offB = subscribeLive('task_sub_a', () => events.push('b'));
    bindRunToken('task_sub_a', 'tok_sub_a');
    pushLiveThinking('tok_sub_a', '先拆解问题');
    ok('subscribeLive 收到写入事件且先注册的订阅者照常执行', events.length === 4 && events.includes('a') && events.includes('b'));
    offA();
    offB();
    offBad();
    const afterUnsub = events.length;
    bindRunToken('task_sub_b', 'tok_sub_b');
    pushLiveThinking('tok_sub_b', '另一个任务');
    ok('退订后不再收到通知', events.length === afterUnsub);
    ok('peekLiveStream 返回与 liveStreamFor 同口径的思考内容', String(peekLiveStream('task_sub_a').thinking[0]?.text ?? '').includes('先拆解问题'));
    ok('未绑定任务返回空快照', peekLiveStream('task_unknown').streamText === '' && peekLiveStream('task_unknown').active === false);
  }

  // 2) SSE 推送 / 合并 / 终态收口
  {
    const taskId = 'task_sse_unit';
    const token = 'tok_sse_unit';
    bindRunToken(taskId, token);
    pushLiveThinking(token, '第一步');
    const rec = recordOf(taskId);
    const state = { status: 'running' };
    const runner = {
      poll: async (id: string) => (id === taskId ? { ...rec, status: state.status } : undefined),
    };
    const handler = createLiveStreamHandler({ runner } as never);
    const res = new FakeSseResponse();
    const ctx = { params: { id: taskId }, spaceId: taskSpaceOfRecord(rec), url: new URL(`http://127.0.0.1/tasks/${taskId}/live-stream`) };
    await handler({ headers: { accept: 'text/event-stream' } } as never, res as never, ctx as never);
    ok('SSE 返回 200 且 content-type 为 text/event-stream', res.status === 200 && String(res.headers['content-type'] ?? '').includes('text/event-stream'));
    const first = dataFrames(res.chunks);
    ok('连接建立即推送首帧（含在途思考与 active=true）', first.length === 1 && first[0]!.active === true && String((first[0]!.thinking as Array<{ text: string }>)[0]?.text) === '第一步');

    const framesBeforeBurst = dataFrames(res.chunks).length;
    for (let i = 0; i < 20; i++) pushLiveThinking(token, `·${i}`);
    await sleep(120);
    const afterBurst = dataFrames(res.chunks);
    ok('同一轮密集增量合并为单帧（不一 token 一帧）', afterBurst.length - framesBeforeBurst === 1);
    ok('合并后的帧包含完整追加文本', String((afterBurst.at(-1)!.thinking as Array<{ text: string }>)[0]?.text).endsWith('·19'));

    pushLiveText(token, '## 结论');
    await sleep(100);
    const afterText = dataFrames(res.chunks).at(-1)!;
    ok('正文增量进入 streamText 且 phase=writing', afterText.streamText === '## 结论' && afterText.phase === 'writing');
    pushLiveThinking(token, '第二轮思考');
    await sleep(100);
    const afterMoreThinking = dataFrames(res.chunks).at(-1)!;
    ok('正文后的思考另起一段且 phase 切回 thinking', (afterMoreThinking.thinking as Array<{ id: string; text: string }>).length === 2
      && (afterMoreThinking.thinking as Array<{ text: string }>)[1]?.text === '第二轮思考' && afterMoreThinking.phase === 'thinking');

    state.status = 'succeeded';
    for (let i = 0; i < 30 && !res.writableEnded; i++) await sleep(100);
    ok('任务进入终态后 SSE 自动收口关闭', res.writableEnded === true);
    const last = dataFrames(res.chunks).at(-1)!;
    ok('最后一帧 active=false 且保留最终流式正文', last.active === false && last.streamText === '## 结论' && last.phase === 'writing');

    const chunkCountAtEnd = res.chunks.length;
    pushLiveText(token, '收口后的多余写入');
    await sleep(120);
    ok('收口后订阅已解除，不再写入任何帧', res.chunks.length === chunkCountAtEnd);
  }

  // 2b) 长文自适应合并窗口：40K 字符 → 窗口约 200ms，不按 60ms 高频推整篇快照，但仍在 240ms 上限内送达
  {
    const taskId = 'task_sse_large';
    const token = 'tok_sse_large';
    bindRunToken(taskId, token);
    pushLiveText(token, '长'.repeat(40_000));
    const rec = recordOf(taskId);
    const runner = { poll: async (id: string) => (id === taskId ? rec : undefined) };
    const handler = createLiveStreamHandler({ runner } as never);
    const res = new FakeSseResponse();
    const ctx = { params: { id: taskId }, spaceId: taskSpaceOfRecord(rec), url: new URL(`http://127.0.0.1/tasks/${taskId}/live-stream`) };
    await handler({ headers: { accept: 'text/event-stream' } } as never, res as never, ctx as never);
    const baseFrames = dataFrames(res.chunks).length;
    pushLiveText(token, '追加');
    await sleep(80);
    ok('大快照（40K 字符）不会按 60ms 窗口高频推帧', dataFrames(res.chunks).length === baseFrames);
    await sleep(220);
    const late = dataFrames(res.chunks);
    ok('大快照仍在 240ms 上限内送达最新内容', late.length === baseFrames + 1 && String(late.at(-1)!.streamText).endsWith('追加'));
    closeLiveStreams();
  }

  // 3) JSON 轮询兼容（不带 Accept: text/event-stream）
  {
    const taskId = 'task_sse_json';
    const token = 'tok_sse_json';
    bindRunToken(taskId, token);
    pushLiveText(token, '轮询正文');
    const rec = recordOf(taskId);
    const runner = { poll: async (id: string) => (id === taskId ? rec : undefined) };
    const handler = createLiveStreamHandler({ runner } as never);
    const res = new FakeSseResponse();
    const ctx = { params: { id: taskId }, spaceId: taskSpaceOfRecord(rec), url: new URL(`http://127.0.0.1/tasks/${taskId}/live-stream`) };
    await handler({ headers: { accept: 'application/json' } } as never, res as never, ctx as never);
    const body = JSON.parse(res.writtenBody) as Record<string, unknown>;
    ok('JSON 轮询路径保持原响应结构', res.status === 200 && body.active === true && body.streamText === '轮询正文' && Array.isArray(body.thinking));
    ok('JSON 轮询响应不设置 event-stream 头', !String(res.headers['content-type'] ?? '').includes('text/event-stream'));
  }

  // 4) closeLiveStreams 能主动结束在途长连接（避免阻塞 server.close）
  {
    const taskId = 'task_sse_close';
    const token = 'tok_sse_close';
    bindRunToken(taskId, token);
    const rec = recordOf(taskId);
    const runner = { poll: async (id: string) => (id === taskId ? rec : undefined) };
    const handler = createLiveStreamHandler({ runner } as never);
    const res = new FakeSseResponse();
    const ctx = { params: { id: taskId }, spaceId: taskSpaceOfRecord(rec), url: new URL(`http://127.0.0.1/tasks/${taskId}/live-stream`) };
    await handler({ headers: { accept: 'text/event-stream' } } as never, res as never, ctx as never);
    ok('运行中任务保持 SSE 连接不主动关闭', res.writableEnded === false && dataFrames(res.chunks).length === 1);
    closeLiveStreams();
    ok('closeLiveStreams 结束后在途 SSE 连接', res.writableEnded === true);
  }

  console.log(`\n任务实时流 SSE 专项测试全部通过（${passed} 项断言）✔`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
