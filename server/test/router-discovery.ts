/** 本机模型配置自动发现专项：静态解析安全、多来源发现、脱敏、自动生效、真实 HTTP 应用与模型列表拉取。 */
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectSyncModelCandidates,
  discoverLocalModelCandidates,
  invalidateModelDiscoveryCache,
  parseShellRcExports,
  toPublicCandidate,
} from '../src/settings/local-model-discovery.js';
import {
  applyDiscoveredModel,
  clearRouterConfig,
  fetchModelsForRouter,
  getRouterConfigStatus,
  initRouterConfig,
  listDiscoveredModelCandidates,
} from '../src/settings/router-config.js';

const checks: Array<[string, boolean]> = [];
const ok = (name: string, condition: boolean): void => {
  checks.push([name, condition]);
  if (!condition) console.error(`  ✗ ${name}`);
};

const rc = [
  '# comment export ANTHROPIC_API_KEY=bad',
  'export ANTHROPIC_BASE_URL="https://shell.example.com/anthropic"',
  "export ANTHROPIC_AUTH_TOKEN='tok-shell-secret-8888'",
  'export ANTHROPIC_MODEL=kimi-k2-turbo # trailing comment',
  'export KIMI_API_KEY=$(cat ~/.secret)',
  'export ANTHROPIC_MODEL_BAD=`whoami`',
  'PATH=$PATH:/foo',
  'export PATH="$HOME/bin"',
].join('\n');
const parsedRc = parseShellRcExports(rc);
ok('静态解析带引号/无引号/尾注释的 export', parsedRc.ANTHROPIC_BASE_URL === 'https://shell.example.com/anthropic'
  && parsedRc.ANTHROPIC_AUTH_TOKEN === 'tok-shell-secret-8888'
  && parsedRc.ANTHROPIC_MODEL === 'kimi-k2-turbo');
ok('拒绝命令替换与非白名单变量且不执行 rc', !('KIMI_API_KEY' in parsedRc) && !('PATH' in parsedRc) && Object.keys(parsedRc).length === 3);

const tmp = mkdtempSync(join(tmpdir(), 'superbot-router-discover-'));
const home = join(tmp, 'home');
mkdirSync(join(home, '.claude'), { recursive: true });
mkdirSync(join(home, '.codex'), { recursive: true });
writeFileSync(join(home, '.zshrc'), 'export ANTHROPIC_BASE_URL=https://shell.example.com/anthropic\nexport ANTHROPIC_API_KEY=sk-shell-secret-7777\n');
writeFileSync(join(home, '.codex', 'config.toml'), [
  'model_provider = "custom"',
  'model = "gpt-5-codex"',
  '[model_providers.custom]',
  'base_url = "https://api.openai.example.com/v1"',
  'env_key = "CUSTOM_OPENAI_KEY"',
].join('\n'));
writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-codex-secret-5555' }));

let seenMessagesKey = '';
let seenMessagesModel = '';
const mockServer = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += String(chunk); });
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/v1/models' || req.url === '/models') {
      res.end(JSON.stringify({ data: [{ id: 'discovered-m1' }, { id: 'discovered-m2' }] }));
      return;
    }
    if (req.url === '/v1/messages') {
      seenMessagesKey = String(req.headers['x-api-key'] ?? '');
      seenMessagesModel = String((JSON.parse(raw || '{}') as { model?: string }).model ?? '');
      res.end(JSON.stringify({ id: 'msg_ok', content: [{ type: 'text', text: 'OK' }] }));
      return;
    }
    res.end('{}');
  });
});

const ENV_KEYS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'AGENTIA_MODEL',
  'SUPERDESK_FALLBACK_MODELS', 'KIMI_API_KEY', 'KIMI_BASE_URL', 'CUSTOM_OPENAI_KEY',
  'SUPERDESK_ROUTER_CONFIG', 'SUPERDESK_DISCOVERY_HOME', 'SUPERDESK_DISABLE_LOCAL_PROBE',
] as const;
const savedEnv = new Map<string, string | undefined>(ENV_KEYS.map((k) => [k, process.env[k]]));

await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
const address = mockServer.address();
const port = typeof address === 'object' && address ? address.port : 0;
const baseUrl = `http://127.0.0.1:${port}`;
const claudeToken = 'tok-claude-secret-9999';
writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({
  model: 'claude-discovered-1',
  env: { ANTHROPIC_BASE_URL: `${baseUrl}/`, ANTHROPIC_AUTH_TOKEN: claudeToken },
}));

try {
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'KIMI_API_KEY', 'KIMI_BASE_URL', 'AGENTIA_MODEL', 'CUSTOM_OPENAI_KEY']) {
    delete process.env[k];
  }
  process.env.SUPERDESK_ROUTER_CONFIG = join(tmp, 'router-config.json');
  process.env.SUPERDESK_DISCOVERY_HOME = home;
  process.env.SUPERDESK_DISABLE_LOCAL_PROBE = '1';
  invalidateModelDiscoveryCache();

  const syncList = collectSyncModelCandidates({ homeDir: home, launchctlGetenv: null });
  const claude = syncList.find((c) => c.id === 'claude-settings:anthropic');
  const shell = syncList.find((c) => c.id === 'shell-rc:anthropic');
  const codex = syncList.find((c) => c.id === 'codex:custom');
  ok('发现 Claude Code settings.json 的 env 与 model', Boolean(claude) && claude!.baseUrl === baseUrl
    && claude!.apiKey === claudeToken && claude!.model === 'claude-discovered-1' && claude!.usableForRouter);
  ok('发现 shell rc 中的 Anthropic 配置', Boolean(shell) && shell!.baseUrl === 'https://shell.example.com/anthropic');
  ok('Codex OpenAI 接口如实标出协议且支持一键应用为主模型', Boolean(codex) && codex!.protocol === 'openai'
    && codex!.usableForRouter && codex!.apiKey === 'sk-codex-secret-5555' && Boolean(codex!.note));
  ok('序列化候选不携带明文密钥', syncList.every((c) => !JSON.stringify(toPublicCandidate(c)).includes(c.apiKey) || !c.apiKey));

  // 启动时进程环境无 key → 自动发现生效（不写 saved 文件）
  initRouterConfig();
  const autoStatus = getRouterConfigStatus();
  ok('无环境 key 时启动自动采用本机 Claude 配置', autoStatus.configured && autoStatus.source === 'discovered'
    && process.env.ANTHROPIC_API_KEY === claudeToken && process.env.ANTHROPIC_BASE_URL === baseUrl);

  // 模拟本机 Ollama / LM Studio 端口探测（注入 fetchImpl 不触网）
  const fakeFetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes(':11434/api/tags')) {
      return new Response(JSON.stringify({ models: [{ name: 'qwen3:8b' }, { name: 'llama3.2' }] }), { status: 200 });
    }
    if (url.includes(':1234/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'local-llm' }] }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  delete process.env.SUPERDESK_DISABLE_LOCAL_PROBE;
  const withLocal = await discoverLocalModelCandidates({ homeDir: home, refresh: true, fetchImpl: fakeFetch, launchctlGetenv: null });
  const ollama = withLocal.find((c) => c.id === 'local:ollama');
  const lm = withLocal.find((c) => c.id === 'local:lmstudio');
  ok('Ollama 探测为免密钥且可用', Boolean(ollama) && !ollama!.hasKey && ollama!.keyPreview === '本机免密钥'
    && ollama!.usableForRouter && ollama!.model === 'qwen3:8b');
  ok('LM Studio 探测标出 OpenAI 协议且免密钥可直接应用', Boolean(lm) && lm!.protocol === 'openai' && lm!.usableForRouter && !lm!.hasKey && lm!.keyPreview === '本机免密钥' && lm!.model === 'local-llm');

  // 重新走 HTTP 层同款 list/apply/fetchModels（真实 mock HTTP 测 /v1/messages 与 /v1/models）
  process.env.SUPERDESK_DISABLE_LOCAL_PROBE = '1';
  invalidateModelDiscoveryCache();
  const pubList = await listDiscoveredModelCandidates(true);
  ok('HTTP 候选列表不含真实密钥字段', pubList.length >= 3 && !JSON.stringify(pubList).includes(claudeToken));

  const applied = await applyDiscoveredModel('claude-settings:anthropic');
  ok('一键应用本机候选成功并真实验证密钥与模型', applied.source === 'saved' && applied.baseUrl === baseUrl
    && seenMessagesKey === claudeToken && seenMessagesModel === 'claude-discovered-1');
  ok('一键应用落盘文件权限为 0600', (statSync(process.env.SUPERDESK_ROUTER_CONFIG).mode & 0o777) === 0o600);
  const fetched = await fetchModelsForRouter({ candidateId: 'claude-settings:anthropic' });
  ok('按候选代查可用模型列表', fetched.models.join(',') === 'discovered-m1,discovered-m2');

  clearRouterConfig();
  ok('清除保存配置后回退到本机自动发现来源', getRouterConfigStatus().source === 'discovered' && process.env.ANTHROPIC_API_KEY === claudeToken);
} finally {
  for (const k of ENV_KEYS) {
    const v = savedEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
}

const failed = checks.filter(([, condition]) => !condition);
for (const [name, condition] of checks) if (condition) console.log(`✓ ${name}`);
if (failed.length) {
  console.error(`\n${failed.length}/${checks.length} 项失败`);
  process.exit(1);
}
console.log(`\n${checks.length}/${checks.length} 项本机模型自动发现用例通过`);
