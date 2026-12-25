/**
 * HANDOFF 状态文件（跨轮次 / 跨重试 / 跨进程重启的结构化交接快照）。
 *
 * 设计取舍：
 * - 零模型写入：在 taskSinks.onFinished 里用确定性代码从任务记录（taskText / finalText / trace / verification / struggle）提取，
 *   不额外花一次模型调用，任务失败/被取消时同样能落交接快照；
 * - 每条承接链（contextId）一个固定文件 `<dataDir>/handoffs/<chain>.md`（0600，tmp+rename 原子替换，单文件控制在 8KB 内），
 *   表达「当前最新交接状态」而非无限追加的日志；
 * - 续派（带 contextId 且非 automation）时把 HANDOFF 摘要注入上下文块，并给出完整文件绝对路径供 read_text_file 按需读取，
 *   让模型接着干而不是重复已完成的工作。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TASKS_FILE } from '../paths.js';

export function handoffDir(tasksFile?: string): string {
  // 默认必须与 paths.TASKS_FILE（含 DATA_DIR 回退）一致，不能直接只读 SUPERDESK_TASKS 环境变量：
  // 未显式设置该环境变量的桌面端部署里，TASKS_FILE 走 DATA_DIR 回退，若这里回退到 tmpdir 会导致
  // blackboard.handoffFile 指向 data/handoffs、而 sink 落盘写进系统临时目录。
  const tf = tasksFile ?? TASKS_FILE;
  if (!tf || tf === ':memory:') return join(tmpdir(), `superdesk-handoffs-${process.pid}`);
  return join(dirname(tf), 'handoffs');
}

export function safeChainFileName(contextId: string): string | null {
  const raw = contextId.trim();
  if (!raw) return null;
  const base = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 72);
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `${base || 'chain'}-${hash}.md`;
}

export function handoffFilePath(contextId: string, tasksFile?: string): string | null {
  const name = safeChainFileName(contextId);
  return name ? join(handoffDir(tasksFile), name) : null;
}

function bbOf(rec: Record<string, unknown>): Record<string, unknown> {
  const spec = rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined;
  return spec?.options?.blackboard ?? {};
}

function taskAsk(rec: Record<string, unknown>, bb: Record<string, unknown>): string {
  if (typeof bb.taskText === 'string' && bb.taskText.trim()) return bb.taskText.trim();
  const msgs = (rec.spec as { messages?: Array<{ content?: unknown }> } | undefined)?.messages ?? [];
  const first = msgs.map((m) => (typeof m.content === 'string' ? m.content : '')).find((s) => s.trim()) ?? '';
  return (first.split(/\n*\s*【/)[0] ?? first).replace(/^@\S+\s+/, '').trim().slice(0, 800);
}

function extractTraceFacts(rec: Record<string, unknown>): { files: string[]; cwds: string[]; tools: string[] } {
  const files = new Set<string>();
  const cwds = new Set<string>();
  const tools: string[] = [];
  const result = rec.result as { trace?: { spans?: Array<{ events?: Array<{ name?: string; body?: unknown }> }> } } | undefined;
  for (const span of result?.trace?.spans ?? []) {
    for (const ev of span.events ?? []) {
      if (ev.name !== 'tool.input') continue;
      const body = (ev.body ?? {}) as Record<string, unknown>;
      const tool = String(body.tool ?? '');
      if (tool && !tools.includes(tool)) tools.push(tool);
      let input: Record<string, unknown> = {};
      try {
        input = typeof body.input === 'string' ? (JSON.parse(body.input) as Record<string, unknown>) : ((body.input as Record<string, unknown>) ?? {});
      } catch {
        // trace input 可能被 2000 字截断成非法 JSON，跳过该条
      }
      for (const key of ['path', 'file', 'filePath']) {
        if (typeof input[key] === 'string' && input[key].startsWith('/')) files.add(input[key]);
      }
      if (typeof input.cwd === 'string' && input.cwd.startsWith('/')) cwds.add(input.cwd);
    }
  }
  return { files: [...files].slice(0, 15), cwds: [...cwds].slice(0, 5), tools: tools.slice(0, 15) };
}

export function buildHandoffMarkdown(rec: Record<string, unknown>, now = Date.now()): string | null {
  const bb = bbOf(rec);
  const cid = typeof bb.contextId === 'string' && bb.contextId.trim() ? bb.contextId.trim() : null;
  if (!cid) return null;
  const status = String(rec.status ?? 'unknown');
  const result = (rec.result ?? {}) as Record<string, unknown>;
  const ver = (result.verification ?? {}) as { status?: string; issues?: unknown; notes?: string };
  const struggle = result.struggle as { notable?: boolean; repeatedInputs?: number; toolErrors?: number } | undefined;
  const facts = extractTraceFacts(rec);
  const opts = (bb.codeOpts ?? {}) as { cwd?: string };
  const cwd = opts.cwd ?? facts.cwds[0] ?? '';
  const finalText = typeof result.finalText === 'string' ? result.finalText.trim() : '';
  const errRaw = result.error ?? rec.error;
  const errText = typeof errRaw === 'string' ? errRaw : errRaw ? JSON.stringify(errRaw) : '';
  // 被取消/失败的任务没有「已交付结论」：不能把模型中途自言自语「我再派一次调研员」当成结果摘要误导下一轮照做
  const summary = (
    status === 'cancelled'
      ? `本次任务在执行途中被取消，未完成最终交付（无已确认结论）。取消前最后一段过程性发言（仅为过程线索，非已验证交付物）：${finalText || '（无）'}`
      : (finalText || errText || '（无文本产出）')
  ).slice(0, 2200);

  const issues = Array.isArray(ver.issues) ? ver.issues.filter((x): x is string => typeof x === 'string') : [];
  const nextSteps: string[] = [];
  if (status === 'cancelled') {
    nextSteps.push('上次任务被中途取消、未交付也未验收。不要照抄取消前的中间打算（如「再派一次调研员」），也不要从零重做大范围扩搜；若用户仍要原目标，请基于已知材料简明作答，最多补 1–2 次关键核验后直接给结论。');
  }
  if (status === 'failed') nextSteps.push(`上次执行失败，先排查原因再决定重试或换方案：${errText.replace(/\s+/g, ' ').slice(0, 240) || '见交付摘要'}`);
  if (status === 'suspended') nextSteps.push('任务仍挂在审批等待上，续派前注意是否已有待批动作。');
  if (issues.length > 0) nextSteps.push(...issues.slice(0, 4).map((i) => `验收疑点待处理：${i}`));
  if (struggle?.notable) nextSteps.push(`上次存在工具打转迹象（重复检索 ${struggle.repeatedInputs ?? 0} 次、工具报错 ${struggle.toolErrors ?? 0} 次），本轮换关键词或缩小目录范围，勿重复同参调用。`);
  if (nextSteps.length === 0) {
    nextSteps.push(status === 'succeeded' ? '上次交付自检通过，可在已有成果上直接推进下一步或回应用户追问。' : `上次任务状态为 ${status}（非成功交付），不要视为已完成结论。`);
  }

  return [
    '# 交接状态（HANDOFF）',
    '',
    `- 承接链 contextId：${cid}`,
    `- 更新时间：${new Date(now).toISOString()}`,
    `- 最近任务：${String(rec.taskId ?? '')}（${status}）`,
    ...(cwd ? [`- 工作目录：${cwd}`] : []),
    '',
    '## 当前目标',
    taskAsk(rec, bb).slice(0, 800) || '（未记录）',
    '',
    '## 最近一次交付 / 结果摘要',
    summary,
    '',
    '## 已触达的工具与文件（trace 实测）',
    facts.tools.length > 0 ? `- 调用过的工具：${facts.tools.join('、')}` : '- 本轮未调用工具（纯文本交付）',
    ...(facts.cwds.length > 0 ? [`- 涉及工作目录：${facts.cwds.join('、')}`] : []),
    ...(facts.files.length > 0 ? facts.files.map((f) => `- 涉及文件：${f}`) : []),
    '',
    '## 验收状态',
    ver.status ? `- ${ver.status}${ver.notes ? `（${ver.notes}）` : ''}` : '- 未生成验收记录',
    '',
    '## 下一步与避坑提示',
    ...nextSteps.map((s) => `- ${s}`),
    '',
  ].join('\n').slice(0, 7800);
}

export function writeTaskHandoff(rec: Record<string, unknown>, tasksFile?: string, now = Date.now()): string | null {
  const bb = bbOf(rec);
  const cid = typeof bb.contextId === 'string' ? bb.contextId : '';
  if (!cid) return null;
  const md = buildHandoffMarkdown(rec, now);
  const file = handoffFilePath(cid, tasksFile);
  if (!md || !file) return null;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  writeFileSync(tmp, md, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
  return file;
}

export function readHandoffMarkdown(contextId: string, tasksFile?: string): string | null {
  const file = handoffFilePath(contextId, tasksFile);
  if (!file || !existsSync(file)) return null;
  try {
    const raw = readFileSync(file, 'utf8');
    // 旧版模板缺陷曾把 cancelled 任务误写成「自检通过」并混入中间独白；读侧过滤掉这类误导快照（不删用户文件）
    if (raw.includes('（cancelled）') && raw.includes('上次交付自检通过')) return null;
    return raw;
  } catch {
    return null;
  }
}

/** 续派 prompt 里的 HANDOFF 块（精炼版 ≤3000 字 + 完整文件路径指引） */
export function buildHandoffBlock(contextId: string, tasksFile?: string): string | undefined {
  const file = handoffFilePath(contextId, tasksFile);
  const md = readHandoffMarkdown(contextId, tasksFile);
  if (!file || !md) return undefined;
  const body = md.length > 3000 ? `${md.slice(0, 3000)}\n…（HANDOFF 摘录到此，全文见下方文件）` : md;
  return `【HANDOFF 交接状态（本话题最近一次进展快照，避免重复已完成工作）】\n${body}\n完整交接状态文件：${file}（需要更多上下文时可用 read_text_file 读取；本轮只执行上面用户的新要求）`;
}


/** 清理超过 maxAgeMs 未更新的承接链 HANDOFF 文件，防止长期运行 handoffs/ 目录无界增长（默认 30 天） */
export function pruneOldHandoffFiles(maxAgeMs = 30 * 24 * 60 * 60 * 1000, tasksFile?: string): number {
  const dir = handoffDir(tasksFile);
  if (!dir || !existsSync(dir)) return 0;
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  try {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.md')) continue;
      try {
        const p = join(dir, f);
        if (statSync(p).mtimeMs < cutoff) {
          unlinkSync(p);
          removed++;
        }
      } catch { /* 单个文件清理失败忽略 */ }
    }
  } catch { /* 目录扫描失败忽略 */ }
  return removed;
}
