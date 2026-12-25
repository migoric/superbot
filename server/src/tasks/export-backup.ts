/**
 * 任务成品导出与数据备份。
 * - 导出为易读 Markdown，文件名做跨平台安全清洗。
 * - 备份采用明确允许清单的 tar.gz：绝不把 API Key、Router 密钥或配对密钥文件打进包。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { TASKS_FILE } from '../paths.js';

export const BACKUP_ALLOWLIST = [
  'tasks.jsonl',
  'task-meta.json',
  'memory.json',
  'settings.json',
  'rules.json',
  'bots.json',
  'bot-overrides.json',
  'automations.json',
  'trust-policy.json',
  'coding-runs.json',
  'coding-sessions.json',
  'mock-tasks.json',
  'audit.jsonl',
  'web-source-stats.json',
  'feedback-ledger.jsonl',
] as const;

export const EXCLUDED_SECRET_FILES = [
  'router-config.json',
  'coder-keys.json',
  'remote-access.json',
  '.env',
  'env.sh',
  'webhooks.json',
  'collab.json',
] as const;

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function safeExportStem(title: string, taskId: string): string {
  const clean = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 48);
  return clean || `task-${taskId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'export'}`;
}

export function taskExportFilename(record: Record<string, unknown>, now = new Date()): string {
  const title = cleanText(record.customTitle) || cleanText((record.spec as { messages?: Array<{ content?: unknown }> })?.messages?.[0]?.content) || 'SuperBot 任务';
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `${safeExportStem(title, String(record.taskId ?? ''))}-${stamp}.md`;
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => {
    if (!block || typeof block !== 'object') return '';
    const b = block as Record<string, unknown>;
    if (b.type === 'text') return cleanText(b.text);
    if (b.type === 'tool_use') return `工具调用：${cleanText(b.name)}`;
    return '';
  }).filter(Boolean).join('\n');
}

export function buildTaskMarkdown(record: Record<string, unknown>): string {
  const taskId = cleanText(record.taskId) || 'unknown';
  const spec = record.spec as { messages?: Array<{ role?: string; content?: unknown }> } | undefined;
  const firstUser = spec?.messages?.find((m) => m.role === 'user');
  const result = record.result as { finalText?: string; error?: unknown } | undefined;
  const delib = record.deliberation as { finalText?: string | null; topic?: string } | undefined;
  const status = cleanText(record.status) || 'unknown';
  const created = typeof record.createdAt === 'number' ? new Date(record.createdAt).toISOString() : '';
  const lines = [
    `# ${cleanText(record.customTitle) || contentToText(firstUser?.content).split('\n')[0] || 'SuperBot 任务'}`,
    '',
    `- 任务 ID：\`${taskId}\``,
    `- 状态：${status}`,
    `- 导出时间：${new Date().toISOString()}`,
    ...(created ? [`- 创建时间：${created}`] : []),
    '',
    '## 原始需求',
    '',
    contentToText(firstUser?.content) || '（无文本需求）',
    '',
    '## 最终产物',
    '',
  ];
  const finalText = delib?.finalText || cleanText(result?.finalText);
  if (finalText) lines.push(finalText);
  else if (status === 'succeeded') lines.push('任务已完成，但没有可提取的文本成品。');
  else lines.push('任务尚未完成，当前记录如下。');

  if (result?.error) {
    lines.push('', '## 错误信息', '', typeof result.error === 'string' ? result.error : JSON.stringify(result.error, null, 2));
  }
  if (delib?.finalText && cleanText(result?.finalText) && cleanText(result?.finalText) !== delib.finalText) {
    lines.push('', '## 摘要', '', cleanText(result?.finalText));
  }
  const bb = (record.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard;
  const criteria = Array.isArray(bb?.acceptanceCriteria)
    ? bb.acceptanceCriteria.filter((x): x is string => typeof x === 'string')
    : [];
  const verification = (result as { verification?: { status?: string; issues?: string[]; notes?: string; revised?: boolean } } | undefined)?.verification;
  if (criteria.length > 0 || verification) {
    lines.push('', '## 验收判据与交付自检', '');
    const ok = verification?.status === 'passed';
    for (const c of criteria) lines.push(`- [${ok ? 'x' : ' '}] ${c}`);
    if (verification) {
      const label = verification.status === 'passed' ? (verification.revised ? '通过（经自动修订）' : '通过') : verification.status === 'issues_found' ? '有疑点待确认' : '已跳过';
      lines.push('', `- 自检结论：${label}`);
      if (verification.notes) lines.push(`- 说明：${verification.notes}`);
      for (const issue of verification.issues ?? []) lines.push(`- ⚠️ 疑点：${issue}`);
    }
  }
  lines.push('', '---', '由 SuperBot 导出。', '');
  return lines.join('\n');
}

function defaultDataDir(): string | null {
  return TASKS_FILE === ':memory:' ? null : dirname(TASKS_FILE);
}

function defaultOutputRoot(): string {
  return process.env.SUPERDESK_EXPORT_DIR?.trim() || join(homedir(), 'Downloads', 'SuperBot');
}

export function saveTaskExport(record: Record<string, unknown>, opts?: { outputDir?: string }): { path: string; filename: string; markdown: string } {
  const dir = opts?.outputDir ?? join(defaultOutputRoot(), 'exports');
  mkdirSync(dir, { recursive: true });
  const filename = taskExportFilename(record);
  const path = join(dir, filename);
  const markdown = buildTaskMarkdown(record);
  writeFileSync(path, markdown, { encoding: 'utf8', mode: 0o600 });
  chmodSync(path, 0o600);
  return { path, filename, markdown };
}

function octal(header: Buffer, offset: number, width: number, value: number): void {
  header.write(value.toString(8).padStart(width - 1, '0') + '\0', offset, width, 'ascii');
}

function tarEntry(name: string, data: Buffer): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name.slice(0, 100), 0, 'utf8');
  octal(header, 100, 8, 0o600);
  octal(header, 108, 8, 0);
  octal(header, 116, 8, 0);
  octal(header, 124, 12, data.length);
  octal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header[156] = '0'.charCodeAt(0);
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

export function createDataBackup(opts?: { dataDir?: string | null; outputDir?: string }): { path: string; filename: string; files: string[]; skippedSecrets: string[] } {
  const dataDir = opts?.dataDir === undefined ? defaultDataDir() : opts.dataDir;
  const dir = opts?.outputDir ?? join(defaultOutputRoot(), 'backups');
  mkdirSync(dir, { recursive: true });
  const files: string[] = [];
  const chunks: Buffer[] = [];
  if (dataDir && existsSync(dataDir)) {
    for (const name of BACKUP_ALLOWLIST) {
      const from = join(dataDir, name);
      if (!existsSync(from) || !lstatSync(from).isFile()) continue;
      chunks.push(tarEntry(name, readFileSync(from)));
      files.push(name);
    }
  }
  const manifest = {
    format: 'superbot-backup-v1',
    createdAt: new Date().toISOString(),
    files,
    excludedSecrets: EXCLUDED_SECRET_FILES,
    restoreNote: '关闭服务后将需要的非密钥数据文件解压到 ~/.superdesk/data，再重启服务；API Key 需重新配置。',
  };
  chunks.push(tarEntry('backup-manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')));
  chunks.push(Buffer.alloc(1024, 0));
  const filename = `SuperBot-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.tar.gz`;
  const path = join(dir, basename(filename));
  writeFileSync(path, gzipSync(Buffer.concat(chunks)), { mode: 0o600 });
  chmodSync(path, 0o600);
  return { path, filename, files, skippedSecrets: [...EXCLUDED_SECRET_FILES] };
}
