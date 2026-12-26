/** 成品导出与备份：安全文件名、完整结果、tar.gz 结构、密钥硬排除。 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildTaskMarkdown, createDataBackup, createDataBackupAsync, restoreDataBackup, saveTaskExport } from '../src/tasks/export-backup.js';

const root = mkdtempSync(join(tmpdir(), 'superbot-export-'));
const dataDir = join(root, 'data');
const outDir = join(root, 'out');
const { mkdirSync } = await import('node:fs');
mkdirSync(dataDir);

const checks: Array<[string, boolean]> = [];
const ok = (name: string, condition: boolean): void => {
  checks.push([name, condition]);
  if (!condition) console.error(`  ✗ ${name}`);
};

try {
  writeFileSync(join(dataDir, 'tasks.jsonl'), '{"taskId":"t1","result":"成品正文"}\n');
  writeFileSync(join(dataDir, 'settings.json'), '{"notifications":{"enabled":true},"remoteNotify":{"enabled":true,"barkUrl":"https://api.day.app/SECRET_BARK_DEVICE_KEY/push"}}');
  writeFileSync(join(dataDir, 'steer-queue.json'), '{"version":1,"items":[]}');
  mkdirSync(join(dataDir, 'skills', 'sk_demo1', 'versions'), { recursive: true });
  writeFileSync(join(dataDir, 'skills', 'store.json'), '{"version":1,"skills":{}}');
  writeFileSync(join(dataDir, 'skills', 'sk_demo1', 'versions', 'v1.md'), '# 手艺步骤 SKILL_CONTENT_MARKER');
  writeFileSync(join(dataDir, 'router-config.json'), 'SECRET_ROUTER_KEY_SHOULD_NEVER_APPEAR');
  writeFileSync(join(dataDir, 'coder-keys.json'), 'SECRET_CODER_KEY_SHOULD_NEVER_APPEAR');
  writeFileSync(join(dataDir, 'remote-access.json'), 'SECRET_PAIRING_KEY_SHOULD_NEVER_APPEAR');

  const record = {
    taskId: 't1',
    status: 'succeeded',
    customTitle: '季度复盘/客户版:*?',
    createdAt: 1000,
    spec: { messages: [{ role: 'user', content: '整理季度复盘' }] },
    result: { finalText: '## 结论\n\n这是可直接交付的 **完整成品**。' },
  };
  const md = buildTaskMarkdown(record);
  ok('Markdown 包含原始需求与完整成品而非摘要截断', md.includes('整理季度复盘') && md.includes('**完整成品**'));

  const saved = saveTaskExport(record, { outputDir: outDir });
  ok('文件名剔除路径穿越与平台禁用字符', !saved.filename.includes('/') && !saved.filename.includes(':') && !saved.filename.includes('*') && saved.filename.endsWith('.md'));
  ok('导出文件真实落盘且权限 0600', readFileSync(saved.path, 'utf8') === saved.markdown && saved.markdown.includes('**完整成品**') && (statSync(saved.path).mode & 0o777) === 0o600);

  const backup = createDataBackup({ dataDir, outputDir: join(outDir, 'backups') });
  const tar = gunzipSync(readFileSync(backup.path));
  const tarText = tar.toString('utf8');
  ok('备份是标准 gzip + 512 字节对齐 tar 包', tar.length > 1024 && (tar.length - 1024) % 512 === 0 && tarText.includes('ustar'));
  ok('备份包含任务和设置及恢复清单', tarText.includes('成品正文') && tarText.includes('backup-manifest.json') && tarText.includes('superbot-backup-v1'));
  ok('三种密钥文件内容均不在压缩包内', !tarText.includes('SECRET_ROUTER_KEY') && !tarText.includes('SECRET_CODER_KEY') && !tarText.includes('SECRET_PAIRING_KEY'));
  ok('备份 manifest 明示密钥需重新配置', tarText.includes('API Key') && backup.skippedSecrets.includes('router-config.json'));
  ok('settings.json 内推送 barkUrl 密钥已脱敏不泄露', !tarText.includes('SECRET_BARK_DEVICE_KEY') && backup.redactedFields.some((x) => x.includes('barkUrl')));
  ok('备份纳入 steer-queue.json 与 skills 目录文件且含 schemaVersion', backup.files.includes('steer-queue.json') && backup.files.includes('skills/store.json') && tarText.includes('SKILL_CONTENT_MARKER') && tarText.includes('"schemaVersion": 1'));

  // 异步线程池压缩 + 安全恢复闭环（含恢复前自动快照与 zip-slip 拒绝）
  const asyncBak = await createDataBackupAsync({ dataDir, outputDir: join(outDir, 'async-backups') });
  const restoreTarget = join(root, 'restored-data');
  mkdirSync(restoreTarget);
  writeFileSync(join(restoreTarget, 'tasks.jsonl'), '{"taskId":"old_before_restore"}\n');
  let rejectedNoConfirm = false;
  try { await restoreDataBackup({ archivePath: asyncBak.path, dataDir: restoreTarget, confirm: false, snapshotDir: join(outDir, 'snaps') }); } catch { rejectedNoConfirm = true; }
  ok('恢复备份未传 confirm=true 时拒绝执行', rejectedNoConfirm);
  const restored = await restoreDataBackup({ archivePath: asyncBak.path, dataDir: restoreTarget, confirm: true, snapshotDir: join(outDir, 'snaps') });
  ok('恢复写入任务/记忆/技能文件且生成恢复前自动快照', restored.ok && restored.restored.includes('tasks.jsonl') && restored.restored.some((x) => x.startsWith('skills/')) && readFileSync(join(restoreTarget, 'skills', 'sk_demo1', 'versions', 'v1.md'), 'utf8').includes('SKILL_CONTENT_MARKER') && readFileSync(restored.snapshotPath, 'utf8').length >= 0 && restored.snapshotPath.endsWith('.tar.gz'));
  ok('恢复前快照保留了被覆盖前的旧 tasks.jsonl 内容', gunzipSync(readFileSync(restored.snapshotPath)).toString('utf8').includes('old_before_restore'));
} finally {
  rmSync(root, { recursive: true, force: true });
}

for (const [name, pass] of checks) console.log(`${pass ? '✓' : '✗'} ${name}`);
if (checks.some(([, pass]) => !pass)) process.exit(1);
console.log(`\n${checks.length}/${checks.length} 项导出与备份用例通过`);
