/**
 * 外部 Claude Code 会话只读聚合（Alma P1 后置项）：
 * - 只读扫描 `~/.claude/projects/<项目编码目录>/*.jsonl`（可用 SUPERDESK_CLAUDE_PROJECTS_DIR 覆盖测试路径）；
 * - 绝不写入、绝不修改、绝不上传该目录任何内容；
 * - 大文件安全读取：先按 mtime 排序只取最近 30 个文件，每个文件只读「头部 12KB + 尾部 48KB」（不全量读几十 MB 的 jsonl）；
 * - 提取：sessionId、cwd、gitBranch、起止时间、用户首条真实提问摘要、最近一条助手结论摘要、消息条数；
 * - 30 秒内存缓存，避免看板轮询反复读盘。
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

export interface ExternalClaudeSession {
  id: string;
  sessionId: string;
  cwd: string;
  projectDirLabel: string;
  gitBranch?: string;
  startedAt?: number;
  lastActiveAt: number;
  messageCount: number;
  summary: string;
  lastReply?: string;
}

export interface ExternalSessionsPayload {
  sessions: ExternalClaudeSession[];
  rootDir: string;
  scannedAt: number;
}

function defaultRoot(): string {
  return process.env.SUPERDESK_CLAUDE_PROJECTS_DIR?.trim() || join(homedir(), '.claude', 'projects');
}

function readHeadTail(file: string, headBytes = 12_288, tailBytes = 49_152): string {
  const size = statSync(file).size;
  if (size <= headBytes + tailBytes) return readFileSync(file, 'utf8');
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(headBytes);
    readSync(fd, head, 0, headBytes, 0);
    const tail = Buffer.alloc(tailBytes);
    readSync(fd, tail, 0, tailBytes, Math.max(0, size - tailBytes));
    // 丢弃尾部第一段可能不完整的半截 JSON 行
    const tailStr = tail.toString('utf8');
    const nl = tailStr.indexOf('\n');
    return `${head.toString('utf8')}\n${nl > 0 ? tailStr.slice(nl + 1) : ''}`;
  } finally {
    closeSync(fd);
  }
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === 'object' && (b as { type?: string }).type === 'text' && typeof (b as { text?: unknown }).text === 'string') {
      parts.push((b as { text: string }).text);
    }
  }
  return parts.join('\n').trim();
}

export function parseClaudeSessionJsonl(text: string, fallbackSessionId: string, mtimeMs: number): Omit<ExternalClaudeSession, 'projectDirLabel'> | null {
  let cwd = '';
  let branch: string | undefined;
  let sessionId = fallbackSessionId;
  let firstTs = Infinity;
  let lastTs = mtimeMs;
  let messageCount = 0;
  let firstUser = '';
  let lastAssistant = '';

  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s || s.length < 12) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(s) as Record<string, unknown>; } catch { continue; }
    if (typeof row.cwd === 'string' && !cwd) cwd = row.cwd;
    if (typeof row.gitBranch === 'string' && !branch) branch = row.gitBranch;
    if (typeof row.sessionId === 'string' && sessionId === fallbackSessionId) sessionId = row.sessionId;
    if (typeof row.timestamp === 'string') {
      const t = Date.parse(row.timestamp);
      if (Number.isFinite(t)) {
        firstTs = Math.min(firstTs, t);
        lastTs = Math.max(lastTs === mtimeMs ? 0 : lastTs, t);
      }
    }
    const msg = (row.message ?? {}) as { role?: string; content?: unknown };
    if (row.type === 'user') {
      const txt = textOfContent(msg.content);
      // 过滤命令标签、系统提示性用户块与空内容
      if (txt && !txt.startsWith('<') && !txt.startsWith('Caveat:') && !txt.includes('tool_use_id')) {
        messageCount += 1;
        if (!firstUser) firstUser = txt.replace(/\s+/g, ' ').slice(0, 160);
      }
    } else if (row.type === 'assistant') {
      const txt = textOfContent(msg.content);
      if (txt) {
        messageCount += 1;
        lastAssistant = txt.replace(/\s+/g, ' ').slice(-220);
      }
    }
  }

  if (!firstUser && messageCount === 0) return null;
  return {
    id: sessionId,
    sessionId,
    cwd,
    startedAt: Number.isFinite(firstTs) ? firstTs : undefined,
    lastActiveAt: lastTs,
    messageCount,
    summary: firstUser || '（未提取到首条用户提问，可查看最近回复摘要）',
    ...(lastAssistant ? { lastReply: lastAssistant } : {}),
    ...(branch ? { gitBranch: branch } : {}),
  };
}

let cache: { key: string; at: number; data: ExternalSessionsPayload } | null = null;

export function scanExternalClaudeSessions(opts: { rootDir?: string; limit?: number; maxFiles?: number; force?: boolean; now?: number } = {}): ExternalSessionsPayload {
  const rootDir = opts.rootDir ?? defaultRoot();
  const limit = Math.max(1, Math.min(50, opts.limit ?? 15));
  const maxFiles = Math.max(limit, Math.min(100, opts.maxFiles ?? 30));
  const now = opts.now ?? Date.now();
  const cacheKey = `${rootDir}:${limit}:${maxFiles}`;
  if (!opts.force && cache && cache.key === cacheKey && now - cache.at < 30_000) return cache.data;

  const files: Array<{ path: string; mtime: number }> = [];
  if (rootDir && existsSync(rootDir)) {
    try {
      for (const projDir of readdirSync(rootDir)) {
        const pPath = join(rootDir, projDir);
        try {
          if (!statSync(pPath).isDirectory()) continue;
          for (const f of readdirSync(pPath)) {
            if (!f.endsWith('.jsonl')) continue;
            const fp = join(pPath, f);
            try {
              const st = statSync(fp);
              if (st.isFile()) files.push({ path: fp, mtime: st.mtimeMs });
            } catch { /* 单个文件不可读跳过 */ }
          }
        } catch { /* 目录不可读跳过 */ }
      }
    } catch { /* 根目录不可读 */ }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const picked = files.slice(0, maxFiles);
  const sessions: ExternalClaudeSession[] = [];
  for (const f of picked) {
    try {
      const s = parseClaudeSessionJsonl(readHeadTail(f.path), basename(f.path, '.jsonl'), f.mtime);
      if (s) sessions.push({ ...s, projectDirLabel: s.cwd ? basename(s.cwd) || s.cwd : '未知目录' });
    } catch { /* 单文件解析异常跳过 */ }
  }
  sessions.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  const data: ExternalSessionsPayload = { sessions: sessions.slice(0, limit), rootDir, scannedAt: now };
  cache = { key: cacheKey, at: now, data };
  return data;
}
