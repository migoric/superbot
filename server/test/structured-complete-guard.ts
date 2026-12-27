/**
 * structured-complete 的「禁 thinking 参数透传 + 上游 400 兼容回退 + 收紧重试」离线测试（零网络）。
 */
import assert from 'node:assert/strict';
import { completeStructured } from '../src/runtime/structured-complete.js';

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

function streamOf(msg: Record<string, unknown>) {
  return {
    on(ev: string, cb: (d: string) => void) {
      if (ev === 'text') {
        for (const b of (msg.content as Array<{ type?: string; text?: string }>)) {
          if (b.type === 'text' && b.text) queueMicrotask(() => cb(b.text!));
        }
      }
    },
    async finalMessage() { return msg; },
  };
}

const schema = {
  type: 'object',
  properties: { verdict: { type: 'string', enum: ['pass', 'fail'] } },
  required: ['verdict'],
  additionalProperties: false,
};

let passed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`✓ ${name}`);
}

await check('Anthropic submit_result 主路径带 thinking:disabled 与 temperature:0.6，且参数被拒后单次回退成功', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const client = {
    messages: {
      stream(params: Record<string, unknown>) {
        seen.push(params);
        // 模拟不支持 thinking 参数的网关：首包在 finalMessage 时返回 400
        if (params.thinking) {
          const err = Object.assign(new Error('invalid parameter: thinking is not supported'), { status: 400 });
          return {
            on() {},
            async finalMessage() { throw err; },
          };
        }
        return streamOf(anthMsg([{ type: 'tool_use', id: 'sub1', name: 'submit_result', input: { verdict: 'pass' } }], 'tool_use'));
      },
    },
  };
  const out = await completeStructured<{ verdict: string }>({
    system: '裁判', prompt: '判定', model: 'scripted', schema,
    client: client as never, protocol: 'anthropic', maxTokens: 700, timeoutMs: 8_000,
  });
  assert.deepEqual(out, { verdict: 'pass' });
  assert.equal(seen.length, 2, `应只发 2 次请求（首次带 thinking 被拒 + 去参重发 1 次），实际 ${seen.length}`);
  assert.deepEqual(seen[0]!.thinking, { type: 'disabled' });
  assert.equal(seen[0]!.temperature, 0.6);
  assert.equal(seen[1]!.thinking, undefined, '回退请求不应再带 thinking');
  assert.ok(Number(seen[1]!.max_tokens) >= 4_096, `回退请求应放宽 max_tokens 防思考吃预算，实际 ${seen[1]!.max_tokens}`);
});

await check('文本兜底路径同样带 thinking:disabled；非参数类 401 错误不被 thinking 包装器重试放大', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const textOnly = {
    messages: {
      stream(params: Record<string, unknown>) {
        seen.push(params);
        return streamOf(anthMsg([{ type: 'text', text: '{"verdict":"pass"}' }], 'end_turn'));
      },
    },
  };
  const out = await completeStructured<{ verdict: string }>({
    system: '裁判', prompt: '判定', model: 'scripted', schema,
    client: textOnly as never, protocol: 'anthropic', maxTokens: 900, timeoutMs: 8_000,
  });
  assert.deepEqual(out, { verdict: 'pass' });
  assert.ok(seen.length >= 2 && seen.every((p) => (p.thinking as { type?: string } | undefined)?.type === 'disabled'), '所有 Anthropic 流式调用都应禁 thinking');

  // 401 鉴权错误：包装器不自行重试，引擎 maxAttempts:1 也不重试；只剩 submit_result 失败后的一次文本兜底
  const authSeen: Array<Record<string, unknown>> = [];
  const authFail = {
    messages: {
      stream(params: Record<string, unknown>) {
        authSeen.push(params);
        const err = Object.assign(new Error('invalid x-api-key'), { status: 401 });
        return {
          on() {},
          async finalMessage() { throw err; },
        };
      },
    },
  };
  const bad = await completeStructured({
    system: '裁判', prompt: '判定', model: 'scripted', schema,
    client: authFail as never, protocol: 'anthropic', timeoutMs: 8_000,
  });
  assert.equal(bad, undefined);
  assert.equal(authSeen.length, 2, `401 时只允许 submit_result 1 次 + 文本兜底 1 次，不应叠加重试，实际 ${authSeen.length} 次`);
});

await check('OpenAI 协议客户端不注入 Anthropic thinking 字段', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const client = {
    messages: {
      stream(params: Record<string, unknown>) {
        seen.push(params);
        return streamOf(anthMsg([{ type: 'text', text: '{"verdict":"fail"}' }], 'end_turn'));
      },
    },
  };
  const out = await completeStructured<{ verdict: string }>({
    system: '裁判', prompt: '判定', model: 'local', schema,
    client: client as never, protocol: 'openai', maxTokens: 300, timeoutMs: 8_000,
  });
  assert.deepEqual(out, { verdict: 'fail' });
  assert.ok(seen.every((p) => p.thinking === undefined), 'OpenAI 协议不应注入 thinking 字段');
});

console.log(`\n${passed}/${passed} 项 structured-complete 禁思考与重试护栏测试通过`);
