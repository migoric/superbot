/** 手机局域网配对：持久化、0600、密钥只回尾号、关闭恢复原环境。 */
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getRemoteAccessStatus,
  initRemoteAccess,
  updateRemoteAccess,
} from '../src/settings/remote-access.js';

const tmp = mkdtempSync(join(tmpdir(), 'superbot-remote-access-'));
const file = join(tmp, 'remote-access.json');
process.env.SUPERDESK_REMOTE_CONFIG = file;
process.env.SUPERDESK_HOST = '127.0.0.1';
delete process.env.API_KEY;

const checks: Array<[string, boolean]> = [];
const ok = (name: string, condition: boolean): void => {
  checks.push([name, condition]);
  if (!condition) console.error(`  ✗ ${name}`);
};

try {
  const off = getRemoteAccessStatus();
  ok('默认只监听回环且关闭配对', !off.enabled && off.listeningHost === '127.0.0.1');
  const enabled = updateRemoteAccess({ enabled: true });
  ok('开启后自动生成长随机配对密钥', enabled.apiKey.startsWith('sbp_') && enabled.apiKey.length >= 30);
  ok('开启后监听通配地址并立即更新鉴权环境', process.env.SUPERDESK_HOST === '0.0.0.0' && process.env.API_KEY === enabled.apiKey);
  ok('文件权限 0600 且 GET 状态不包含完整密钥', existsSync(file) && (statSync(file).mode & 0o777) === 0o600 && !JSON.stringify(enabled.status).includes(enabled.apiKey));

  updateRemoteAccess({ enabled: false });
  const statusBeforeReboot = getRemoteAccessStatus('127.0.0.1');
  ok('关闭后恢复原监听和免密钥回环策略', process.env.SUPERDESK_HOST === '127.0.0.1' && process.env.API_KEY === undefined && !statusBeforeReboot.enabled);

  const reenabled = updateRemoteAccess({ enabled: true });
  ok('重新开启沿用同一份已配对密钥', reenabled.apiKey === enabled.apiKey);
  updateRemoteAccess({ enabled: false });
  initRemoteAccess();
  ok('进程重启后关闭状态保持关闭', process.env.SUPERDESK_HOST === '127.0.0.1' && process.env.API_KEY === undefined);
  const rotated = updateRemoteAccess({ enabled: true, rotateKey: true });
  ok('支持主动轮换已泄露配对密钥', rotated.apiKey !== enabled.apiKey && process.env.API_KEY === rotated.apiKey);
  updateRemoteAccess({ enabled: false });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

for (const [name] of checks) console.log(`✓ ${name}`);
const failed = checks.filter(([, pass]) => !pass);
if (failed.length > 0) process.exit(1);
console.log(`\n${checks.length}/${checks.length} 项局域网配对用例通过`);
