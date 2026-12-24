/** 主模型配置专项：真实 HTTP 测试请求、0600 落盘、脱敏、失败不写坏配置、清除恢复环境变量。 */
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearRouterConfig,
  getRouterConfigStatus,
  saveRouterConfig,
} from '../src/settings/router-config.js';

const checks: Array<[string, boolean]> = [];
const ok = (name: string, condition: boolean): void => {
  checks.push([name, condition]);
  if (!condition) console.error(`  ✗ ${name}`);
};

const tmp = mkdtempSync(join(tmpdir(), 'superbot-router-config-'));
const configFile = join(tmp, 'router-config.json');
process.env.SUPERDESK_ROUTER_CONFIG = configFile;
process.env.ANTHROPIC_API_KEY = 'env-original-key';
process.env.AGENTIA_MODEL = 'env-original-model';
delete process.env.ANTHROPIC_BASE_URL;
delete process.env.SUPERDESK_FALLBACK_MODELS;

let respondStatus = 200;
let seenKey = '';
let seenPath = '';
let seenModel = '';
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += String(chunk); });
  req.on('end', () => {
    seenKey = String(req.headers['x-api-key'] ?? '');
    seenPath = String(req.url ?? '');
    seenModel = String((JSON.parse(raw || '{}') as { model?: string }).model ?? '');
    res.writeHead(respondStatus, { 'content-type': 'application/json' });
    res.end(respondStatus === 200
      ? JSON.stringify({ id: 'msg_test', content: [{ type: 'text', text: 'OK' }] })
      : JSON.stringify({ error: { message: 'blocked test model' } }));
  });
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const port = typeof address === 'object' && address ? address.port : 0;
const baseUrl = `http://127.0.0.1:${port}`;

try {
  const saved = await saveRouterConfig({
    apiKey: 'sk-super-secret-123456',
    baseUrl,
    model: 'test-main',
    fallbackModels: ['test-backup', 'test-main', 'test-backup'],
    test: true,
  });
  ok('保存前真实请求 Anthropic 兼容 /v1/messages', seenPath === '/v1/messages');
  ok('测试请求使用填写的密钥与模型', seenKey === 'sk-super-secret-123456' && seenModel === 'test-main');
  ok('保存后进程模型与备用链立即生效', process.env.AGENTIA_MODEL === 'test-main' && process.env.SUPERDESK_FALLBACK_MODELS === 'test-backup');
  ok('状态只回脱敏尾号', saved.preview === '••••3456' && !JSON.stringify(saved).includes('sk-super-secret'));
  ok('配置文件权限为 0600', (statSync(configFile).mode & 0o777) === 0o600);
  ok('落盘保留可用配置', JSON.parse(readFileSync(configFile, 'utf8')).model === 'test-main');

  respondStatus = 403;
  let failed = false;
  try {
    await saveRouterConfig({ baseUrl, model: 'bad-model', test: true });
  } catch {
    failed = true;
  }
  ok('连接测试失败会明确拒绝', failed);
  ok('失败不会覆盖上一份可用配置', getRouterConfigStatus().model === 'test-main');

  respondStatus = 200;
  const updated = await saveRouterConfig({ model: 'test-main-2', test: true });
  ok('密钥框留空可沿用已存密钥只改模型', updated.model === 'test-main-2' && seenKey === 'sk-super-secret-123456');

  const cleared = clearRouterConfig();
  ok('清除界面配置后精确恢复环境变量', process.env.ANTHROPIC_API_KEY === 'env-original-key' && process.env.AGENTIA_MODEL === 'env-original-model');
  ok('清除后状态回退环境变量来源', cleared.source === 'env' && cleared.model === 'env-original-model');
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
console.log(`\n${checks.length}/${checks.length} 项主模型配置用例通过`);
