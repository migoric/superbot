/** 圆桌与上下文压缩摘要的 OpenAI 协议支持：主模型覆盖、备用模型切换、token usage 映射，不触碰真实配置。 */
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearRouterConfig, saveRouterConfig } from '../src/settings/router-config.js';
import { defaultRoundtableCallModel } from '../src/router/roundtable-call.js';
import { makeSummarizer } from '../src/runtime/budget.js';

const checks: Array<[string, boolean]> = [];
const ok = (name: string, condition: boolean): void => {
  checks.push([name, condition]);
  if (!condition) console.error(`  ✗ ${name}`);
};

const tmp = mkdtempSync(join(tmpdir(), 'superbot-roundtable-openai-'));
process.env.SUPERDESK_ROUTER_CONFIG = join(tmp, 'router-config.json');
process.env.SUPERDESK_OPENAI_STREAM = '0';

interface SeenReq { url: string; auth: string; model: string; hasMessages: boolean; maxTokens: number }
const seen: SeenReq[] = [];
let failFirstModel = false;

const server = createServer((req: IncomingMessage, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}') as { model?: string; messages?: unknown[]; max_tokens?: number };
    seen.push({
      url: req.url ?? '',
      auth: String(req.headers.authorization ?? ''),
      model: String(body.model ?? ''),
      hasMessages: Array.isArray(body.messages) && body.messages.length >= 2,
      maxTokens: Number(body.max_tokens ?? 0),
    });
    if (failFirstModel && seen.length === 1) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream busy' } }));
      return;
    }
    const content = body.max_tokens === 1600 ? '压缩后的备忘正文' : '**结论**：选方案 A';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 1700000000,
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
    }));
  });
});

try {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  await saveRouterConfig({
    protocol: 'openai',
    baseUrl,
    model: 'deepseek-flash',
    apiKey: 'sk-test-deepseek-key',
    fallbackModels: ['deepseek-v4-pro'],
    test: false,
  });

  // 1. 圆桌主模型覆盖：传入默认 claude 模型名时改用配置的 deepseek-flash
  const call1 = defaultRoundtableCallModel('claude-sonnet-4-5');
  const r1 = await call1({ system: '你是评审', prompt: '给个结论', maxTokens: 1200 });
  ok('OpenAI 协议请求打到 /chat/completions 且携带 Bearer Key', seen[0]?.url.endsWith('/chat/completions') === true && seen[0]?.auth === 'Bearer sk-test-deepseek-key');
  ok('OpenAI 协议用配置主模型覆盖 Claude 默认模型名', seen[0]?.model === 'deepseek-flash');
  ok('OpenAI 协议请求体为 chat messages 格式', seen[0]?.hasMessages === true);
  ok('发言正文清洗 markdown 加粗并映射 token usage', r1.text === '结论：选方案 A' && r1.usage?.inputTokens === 120 && r1.usage?.outputTokens === 30);

  // 2. 备用模型切换：主模型 503 后自动切到 fallbackModels
  seen.length = 0;
  failFirstModel = true;
  const r2 = await defaultRoundtableCallModel('deepseek-flash')({ system: 's', prompt: 'p', maxTokens: 800 });
  ok('主模型 503 时自动切换备用模型 deepseek-v4-pro', seen.length === 2 && seen[0]?.model === 'deepseek-flash' && seen[1]?.model === 'deepseek-v4-pro' && r2.text.includes('结论'));
  failFirstModel = false;

  // 3. 压缩摘要走 OpenAI 协议且使用主模型
  seen.length = 0;
  const summary = await makeSummarizer()('user: 帮我查一下资料\nassistant: 查到了');
  ok('压缩摘要走 OpenAI 协议并使用主模型', seen.length === 1 && seen[0]?.model === 'deepseek-flash' && seen[0]?.url.endsWith('/chat/completions') && summary === '压缩后的备忘正文');

  clearRouterConfig();
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
}

const failed = checks.filter(([, condition]) => !condition);
for (const [name, condition] of checks) if (condition) console.log(`✓ ${name}`);
if (failed.length) {
  console.error(`\n${failed.length}/${checks.length} 项失败`);
  process.exit(1);
}
console.log(`\n${checks.length}/${checks.length} 项 OpenAI 协议圆桌/摘要用例通过`);
