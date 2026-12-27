/**
 * DeepSeek Harness（dsh）第 5 编程引擎离线测试：
 * 假 dsh shell 脚本 + 临时 DSH_HOME 模拟本机登录 token 与无头 --patch 复用流程，零真实模型调用。
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'sb-dsh-coder-test-'));
const dshHomeDir = join(tmp, 'dsh-home');
mkdirSync(join(dshHomeDir, 'profiles', 'desktop'), { recursive: true });

process.env.AGENTIA_MOCK = '1';
process.env.SUPERDESK_TASKS = ':memory:';
process.env.SUPERDESK_DATA_DIR = join(tmp, 'data');
process.env.DSH_HOME = dshHomeDir;

const fakeDsh = join(tmp, 'fake-dsh');
const logFile = join(tmp, 'dsh-args.log');
writeFileSync(fakeDsh, `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "0.3.0-test"
  exit 0
fi
: > "${logFile}"
for a in "$@"; do
  printf 'arg=%s\\n' "$a" >> "${logFile}"
done
patch_path=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--patch" ]; then patch_path="$a"; fi
  prev="$a"
done
if [ -n "$patch_path" ]; then
  cp "$patch_path" "${logFile}.patch"
  echo "patch_path=$patch_path" >> "${logFile}"
  echo "DSH 账号模式完成：已修改 calc.js 并验证" 
  exit 0
fi
if [ -z "$DEEPSEEK_API_KEY" ]; then
  echo 'dsh: MISSING_CREDENTIAL: llm-deepseek: no API key for provider route "deepseek-official"' >&2
  exit 1
fi
case " $* " in
  *" --permission-mode read-only "*) echo "DSH 只读分析完成：方案已给出" ;;
  *) echo "DSH 已修改 calc.js 并跑通测试" ;;
esac
exit 0
`);
chmodSync(fakeDsh, 0o755);

process.env.SUPERDESK_DSH_BIN = fakeDsh;
process.env.SUPERDESK_CLAUDE_BIN = join(tmp, 'nonexistent-claude');
process.env.SUPERDESK_CODEX_BIN = join(tmp, 'nonexistent-codex');
delete process.env.DEEPSEEK_API_KEY;
delete process.env.KIMI_API_KEY;
delete process.env.MOONSHOT_API_KEY;

const { detectCoders, resetCoderCache, runCodingTask, runDshCli, dshBin, hasDshAccountSession } = await import('../src/coding/coders.js');
const { parseCodeOpts } = await import('../src/tasks/task-input.js');

let passed = 0;
function ok(name: string, cond: boolean, detail = ''): void {
  assert.ok(cond, `断言失败：${name}${detail ? ` — ${detail}` : ''}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

try {
  resetCoderCache();
  const list1 = await detectCoders(true);
  const dsh1 = list1.find((c) => c.id === 'dsh');
  ok('识别本机 DeepSeek Harness CLI 与版本号（kind=cli）', list1.length === 5 && dsh1?.kind === 'cli' && dsh1.available === true && dsh1.version === '0.3.0-test');
  ok('未登录且无 API Key 时不冒充就绪', dsh1?.ready === false);

  // 写入模拟本机 DSH 登录凭据（带后续相邻记录验证分块边界）
  writeFileSync(join(dshHomeDir, '.credentials.yaml'), [
    'version: 1',
    'records:',
    '  deepseek-account-platform/default:',
    '    kind: account',
    '    payload:',
    '      token: tok_test_local_123456',
    '      issuer: https://platform.deepseek.com',
    '  other/record:',
    '    kind: other',
    '    payload:',
    '      token: should-not-mix',
    '',
  ].join('\n'));
  ok('从 .credentials.yaml 识别出已有 deepseek-account 登录 token', hasDshAccountSession() === true);
  resetCoderCache();
  const dshLogged = (await detectCoders(true)).find((c) => c.id === 'dsh');
  ok('已有登录态时无需 API Key 即标记已就绪并带出模型名', dshLogged?.ready === true && typeof dshLogged.model === 'string' && dshLogged.model!.length > 0);

  const acctRes = await runCodingTask({ engine: 'dsh', cwd: tmp, task: '修复 calc', mode: 'edit' });
  const acctLog = readFileSync(logFile, 'utf8');
  const patchBody = readFileSync(`${logFile}.patch`, 'utf8');
  const patchPathLine = acctLog.split('\n').find((l) => l.startsWith('patch_path='))!.slice('patch_path='.length);
  ok('登录态下无 API Key 也能通过 --patch 跑通 dsh 任务', acctRes.text.includes('DSH 账号模式完成') && acctRes.transport === 'cli');
  ok('--patch 启用 credentials/deepseek-account 并设 desktopPlatform，临时补丁文件用完即删',
    patchBody.includes('desktopPlatform:') && patchBody.includes('provider: deepseek-account') && patchBody.includes('disabled: false') && !existsSync(patchPathLine));
  ok('edit 模式默认带 workspace-write 沙箱与 never 审批策略', acctLog.includes('arg=workspace-write') && acctLog.includes('arg=never'));

  await runCodingTask({ engine: 'dsh', cwd: tmp, task: '只分析', mode: 'plan' });
  ok('登录态 plan 模式同样只读沙箱', readFileSync(logFile, 'utf8').includes('arg=read-only'));

  // 删除登录态，回退验证 API Key 模式
  rmSync(join(dshHomeDir, '.credentials.yaml'));
  ok('清除凭据文件后 hasDshAccountSession=false', hasDshAccountSession() === false);
  process.env.DEEPSEEK_API_KEY = 'sk-fake-dsh-key-1234';
  resetCoderCache();
  const apiRes = await runCodingTask({ engine: 'dsh', cwd: tmp, task: '修复 calc', mode: 'plan' });
  const apiLog = readFileSync(logFile, 'utf8');
  ok('无登录态但有 DEEPSEEK_API_KEY 时回退标准 headless 路线', apiRes.text.includes('DSH 只读分析完成') && apiLog.includes('arg=--profile') === false);

  // auto 仍优先 kimi
  process.env.KIMI_API_KEY = 'sk-kimi-test';
  resetCoderCache();
  const { resolveCoderEngine } = await import('../src/coding/coders.js');
  ok('auto 仍优先原有 kimi 内置顺序不被 dsh 抢占', (await resolveCoderEngine('auto')).id === 'kimi');
  delete process.env.KIMI_API_KEY;

  // 两者皆无时报友好中文指引
  delete process.env.DEEPSEEK_API_KEY;
  let credMsg = '';
  try {
    await runDshCli({ cwd: tmp, task: 'x', mode: 'edit' });
  } catch (e) {
    credMsg = e instanceof Error ? e.message : String(e);
  }
  ok('两者皆无时报明确中文登录或配 Key 指引', credMsg.includes('DeepSeek') && credMsg.includes('登录'));

  delete process.env.SUPERDESK_DSH_BIN;
  process.env.SUPERDESK_DSH_EXTRA_BINS = fakeDsh;
  ok('未 link 到 PATH 时可通过 App 内嵌候选路径发现 dsh', dshBin() === fakeDsh);
  process.env.SUPERDESK_DSH_EXTRA_BINS = '';
  process.env.SUPERDESK_DSH_BIN = fakeDsh;


  // 跨机器兼容：带引号与点号的模型名解析 + 老版本不支持权限旗标时回退
  writeFileSync(join(dshHomeDir, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: agent-default-model\n  config:\n    provider: deepseek-account\n    model: "deepseek-v3.2-test"\n');
  writeFileSync(join(dshHomeDir, '.credentials.yaml'), 'records:\n  deepseek-account-platform/default:\n    payload:\n      token: tok_x\n');
  process.env.SUPERDESK_DSH_LEGACY = '1';
  writeFileSync(fakeDsh, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.2.0-old"; exit 0; fi
for a in "$@"; do
  if [ "$a" = "--permission-mode" ]; then
    echo "error: unknown option '--permission-mode'" >&2
    exit 1
  fi
done
prev=""
for a in "$@"; do
  if [ "$prev" = "--patch" ]; then grep -q "model: deepseek-v3.2-test" "$a" && echo "LEGACY_OK_WITH_DOT_MODEL"; fi
  prev="$a"
done
`);
  chmodSync(fakeDsh, 0o755);
  resetCoderCache();
  const legacyRes = await runCodingTask({ engine: 'dsh', cwd: tmp, task: '老版本兼容', mode: 'edit' });
  ok('模型名带点号与引号可解析，且老版 headless 拒绝权限旗标时自动回退成功', legacyRes.text.includes('LEGACY_OK_WITH_DOT_MODEL'), legacyRes.text);
  rmSync(join(dshHomeDir, '.credentials.yaml'));

  ok('codeOpts 接受 engine=dsh', parseCodeOpts({ engine: 'dsh' })?.engine === 'dsh');

  console.log(`\n${passed} 项 DeepSeek Harness 引擎离线用例全部通过`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
