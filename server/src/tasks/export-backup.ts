/**
 * 任务成品导出与数据备份。
 * - 导出为易读 Markdown，文件名做跨平台安全清洗。
 * - 备份采用明确允许清单的 tar.gz：绝不把 API Key、Router 密钥或配对密钥文件打进包。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { gzipSync, gunzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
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
  'steer-queue.json',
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
      const label = verification.status === 'passed' ? (verification.revised ? '通过（经自动修订）' : '通过') : verification.status === 'issues_found' ? '有疑点待确认' : verification.status === 'unverified' ? '未完整复核' : '已跳过';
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

function defaultBackupDir(): string {
  return join(defaultOutputRoot(), 'backups');
}

/** 备份脱敏：推送 webhook 里的个人设备密钥与可能混入的 apiKey/token 字段一律清空，绝不在备份包里裸奔 */
export function sanitizeSettingsForBackup(raw: string): { text: string; redacted: string[] } {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { text: raw, redacted: [] };
    const redacted: string[] = [];
    const rn = parsed.remoteNotify;
    if (rn && typeof rn === 'object' && !Array.isArray(rn)) {
      const obj = rn as Record<string, unknown>;
      for (const k of ['barkUrl', 'wechatWebhook', 'webhookUrl']) {
        if (typeof obj[k] === 'string' && (obj[k] as string).length > 0) {
          obj[k] = '';
          redacted.push(`settings.json:remoteNotify.${k}`);
        }
      }
    }
    for (const k of Object.keys(parsed)) {
      if (/api[_-]?key|secret|password|private[_-]?key/i.test(k) && typeof parsed[k] === 'string' && parsed[k]) {
        parsed[k] = '';
        redacted.push(`settings.json:${k}`);
      }
    }
    return { text: JSON.stringify(parsed, null, 2) + '\n', redacted };
  } catch {
    return { text: raw, redacted: [] };
  }
}

/** 递归收集技能库目录（skills/store.json 与各版本 SKILL.md 快照），限制深度/单文件 2MB/总数 500 个 */
function collectSkillFiles(dataDir: string): Array<{ rel: string; abs: string }> {
  const out: Array<{ rel: string; abs: string }> = [];
  const skillsRoot = join(dataDir, 'skills');
  if (!existsSync(skillsRoot)) return out;
  const walk = (dir: string, depth: number): void => {
    if (depth > 5 || out.length >= 500) return;
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (out.length >= 500) break;
      if (!name || name.includes('\0') || name.endsWith('.tmp')) continue;
      const abs = join(dir, name);
      try {
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) continue; // 防软链接越界读别的目录
        if (st.isDirectory()) walk(abs, depth + 1);
        else if (st.isFile() && st.size <= 2 * 1024 * 1024) {
          const rel = relative(dataDir, abs).split('\\').join('/');
          out.push({ rel, abs });
        }
      } catch { /* 单文件不可读跳过 */ }
    }
  };
  walk(skillsRoot, 1);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

interface BackupPayload {
  entries: Array<{ name: string; data: Buffer }>;
  files: string[];
  redactedFields: string[];
}

function collectBackupPayloadSync(dataDir: string | null): BackupPayload {
  const entries: Array<{ name: string; data: Buffer }> = [];
  const files: string[] = [];
  let redactedFields: string[] = [];
  if (dataDir && existsSync(dataDir)) {
    for (const name of BACKUP_ALLOWLIST) {
      const from = join(dataDir, name);
      if (!existsSync(from) || !lstatSync(from).isFile()) continue;
      const rawBuf = readFileSync(from);
      if (name === 'settings.json') {
        const s = sanitizeSettingsForBackup(rawBuf.toString('utf8'));
        redactedFields = s.redacted;
        entries.push({ name, data: Buffer.from(s.text, 'utf8') });
      } else {
        entries.push({ name, data: rawBuf });
      }
      files.push(name);
    }
    for (const sk of collectSkillFiles(dataDir)) {
      entries.push({ name: sk.rel, data: readFileSync(sk.abs) });
      files.push(sk.rel);
    }
  }
  return { entries, files, redactedFields };
}

async function collectBackupPayloadAsync(dataDir: string | null): Promise<BackupPayload> {
  const { readFile } = await import('node:fs/promises');
  const entries: Array<{ name: string; data: Buffer }> = [];
  const files: string[] = [];
  let redactedFields: string[] = [];
  if (dataDir && existsSync(dataDir)) {
    for (const name of BACKUP_ALLOWLIST) {
      const from = join(dataDir, name);
      if (!existsSync(from) || !lstatSync(from).isFile()) continue;
      const rawBuf = await readFile(from);
      if (name === 'settings.json') {
        const s = sanitizeSettingsForBackup(rawBuf.toString('utf8'));
        redactedFields = s.redacted;
        entries.push({ name, data: Buffer.from(s.text, 'utf8') });
      } else {
        entries.push({ name, data: rawBuf });
      }
      files.push(name);
    }
    for (const sk of collectSkillFiles(dataDir)) {
      entries.push({ name: sk.rel, data: await readFile(sk.abs) });
      files.push(sk.rel);
    }
  }
  return { entries, files, redactedFields };
}

function buildBackupTar(payload: BackupPayload): Buffer {
  const chunks: Buffer[] = [];
  for (const e of payload.entries) chunks.push(tarEntry(e.name, e.data));
  const manifest = {
    format: 'superbot-backup-v1',
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    files: payload.files,
    redactedFields: payload.redactedFields,
    excludedSecrets: EXCLUDED_SECRET_FILES,
    restoreNote: '推送 webhook 地址与 API Key 等敏感配置已在包内脱敏，恢复后需在设置页重填推送地址与 API Key；可通过 POST /backup/restore（confirm=true，自动做恢复前快照）恢复。',
  };
  chunks.push(tarEntry('backup-manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')));
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function backupFilename(now = new Date()): string {
  return `SuperBot-backup-${now.toISOString().replace(/[:.]/g, '-')}.tar.gz`;
}

/** 同步备份（供 CLI / 单测使用）；HTTP 路由请用 createDataBackupAsync（libuv 线程池压缩 + 异步读盘不阻塞事件循环） */
export function createDataBackup(opts?: { dataDir?: string | null; outputDir?: string }): { path: string; filename: string; files: string[]; skippedSecrets: string[]; redactedFields: string[] } {
  const dataDir = opts?.dataDir === undefined ? defaultDataDir() : opts.dataDir;
  const dir = opts?.outputDir ?? defaultBackupDir();
  mkdirSync(dir, { recursive: true });
  const payload = collectBackupPayloadSync(dataDir);
  const filename = backupFilename();
  const path = join(dir, filename);
  writeFileSync(path, gzipSync(buildBackupTar(payload)), { mode: 0o600 });
  chmodSync(path, 0o600);
  return { path, filename, files: payload.files, skippedSecrets: [...EXCLUDED_SECRET_FILES], redactedFields: payload.redactedFields };
}

/** 异步备份：异步读文件 + 线程池异步 gzip（事件循环不被大块压缩卡死），并自动清理同名旧时间戳避免碰撞 */
export async function createDataBackupAsync(opts?: { dataDir?: string | null; outputDir?: string }): Promise<{ path: string; filename: string; files: string[]; skippedSecrets: string[]; redactedFields: string[] }> {
  const dataDir = opts?.dataDir === undefined ? defaultDataDir() : opts.dataDir;
  const dir = opts?.outputDir ?? defaultBackupDir();
  mkdirSync(dir, { recursive: true });
  const payload = await collectBackupPayloadAsync(dataDir);
  const filename = backupFilename(new Date(Date.now() + Math.floor(Math.random() * 900)));
  const path = join(dir, filename);
  const compressed = await gzipAsync(buildBackupTar(payload));
  writeFileSync(path, compressed, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { path, filename, files: payload.files, skippedSecrets: [...EXCLUDED_SECRET_FILES], redactedFields: payload.redactedFields };
}

export function listDataBackups(opts?: { outputDir?: string }): Array<{ filename: string; size: number; updatedAt: number }> {
  const dir = opts?.outputDir ?? defaultBackupDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => /^SuperBot-backup-[0-9T.Z-]+\.tar\.gz$/.test(n))
    .map((filename) => {
      const st = lstatSync(join(dir, filename));
      return { filename, size: st.size, updatedAt: Math.round(st.mtimeMs) };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 50);
}

export interface ParsedTarEntry { name: string; data: Buffer }

/** 解析 tar 归档（防超大截断/非法长度头/路径穿越由调用方过滤） */
export function parseTarArchive(tar: Buffer, maxTotalBytes = 200 * 1024 * 1024): ParsedTarEntry[] {
  const out: ParsedTarEntry[] = [];
  let offset = 0;
  let totalBytes = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
    const fullName = prefix ? `${prefix}/${nameRaw}` : nameRaw;
    const typeFlag = String.fromCharCode(header[156]!);
    const sizeOct = header.subarray(124, 136).toString('ascii').replace(/[\0\s]+$/g, '').trim();
    const size = sizeOct ? parseInt(sizeOct, 8) : 0;
    if (!Number.isFinite(size) || size < 0 || size > 50 * 1024 * 1024) throw new Error(`tar 条目大小非法：${fullName}`);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error(`tar 条目截断：${fullName}`);
    if (typeFlag === '0' || typeFlag === '\0') {
      totalBytes += size;
      if (totalBytes > maxTotalBytes) throw new Error('tar 解压后总大小超过安全上限');
      out.push({ name: fullName, data: Buffer.from(tar.subarray(dataStart, dataEnd)) });
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return out;
}

function isSafeRestorePath(name: string): boolean {
  if (!name || name.length > 200) return false;
  if (name.startsWith('/') || name.includes('\\') || name.includes('\0')) return false;
  const segs = name.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) return false;
  if ((BACKUP_ALLOWLIST as readonly string[]).includes(name)) return true;
  // 技能库内部文件：只允许 skills/ 下的常规文件，拒绝软链接配置或脚本目录外路径
  return name.startsWith('skills/') && segs.length >= 2 && segs.length <= 6;
}

/** 安全恢复：严格允许清单 + 拒绝路径穿越/密钥文件 + 恢复前自动快照现有数据 + tmp/rename 原子落盘 */
export async function restoreDataBackup(opts: { archivePath: string; dataDir?: string | null; confirm?: boolean; snapshotDir?: string }): Promise<{
  ok: true;
  restored: string[];
  skipped: string[];
  snapshotPath: string;
  requiresRestart: true;
  note: string;
}> {
  if (opts.confirm !== true) throw Object.assign(new Error('恢复备份会覆盖本机对应数据文件，请显式传 confirm=true 二次确认'), { status: 400 });
  const dataDir = opts?.dataDir === undefined ? defaultDataDir() : opts.dataDir;
  if (!dataDir) throw Object.assign(new Error('当前内存存储模式不支持落盘恢复'), { status: 400 });
  if (!existsSync(opts.archivePath) || !lstatSync(opts.archivePath).isFile()) {
    throw Object.assign(new Error('指定的备份文件不存在'), { status: 404 });
  }
  const tar = await gunzipAsync(readFileSync(opts.archivePath));
  const entries = parseTarArchive(tar);
  // 先创建恢复前自动快照（即使后续写入中断也有可回滚点）
  const snap = await createDataBackupAsync({
    dataDir,
    outputDir: opts.snapshotDir ?? join(defaultOutputRoot(), 'restore-snapshots'),
  });

  mkdirSync(dataDir, { recursive: true });
  const restored: string[] = [];
  const skipped: string[] = [];
  for (const e of entries) {
    if (e.name === 'backup-manifest.json') continue;
    if (!isSafeRestorePath(e.name) || (EXCLUDED_SECRET_FILES as readonly string[]).includes(e.name)) {
      skipped.push(e.name);
      continue;
    }
    const target = join(dataDir, e.name);
    const relCheck = relative(dataDir, target);
    if (relCheck.startsWith('..') || relCheck.includes('\\')) {
      skipped.push(e.name);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.restore-tmp-${process.pid}`;
    writeFileSync(tmp, e.data, { mode: 0o600 });
    renameSync(tmp, target);
    try { chmodSync(target, 0o600); } catch { /* ignore */ }
    restored.push(e.name);
  }
  return {
    ok: true,
    restored,
    skipped,
    snapshotPath: snap.path,
    requiresRestart: true,
    note: `已恢复 ${restored.length} 个数据文件（恢复前快照已保存到 ${snap.path}）。推送密钥与 API Key 不在备份内，请在设置页重配；重启后端服务后全部缓存生效。`,
  };
}
