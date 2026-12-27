/**
 * 飞书双向通道（长连接免公网）：
 * - 传输层通过 FeishuTransport 抽象注入：生产用官方 @larksuiteoapi/node-sdk WSClient（动态加载），离线测试用内存假传输；
 * - 安全：仅绑定口令私聊绑定后的 open_id 白名单可派活/审批；群聊必须 @机器人 才响应；绑定口令只允许私聊使用；
 * - 交互：
 *   - 文本直接派活（走 DispatchService 唯一提交口），完成后飞书主动推结果；
 *   - 任何来源的任务进入待审批时（notifyEnabled 开启且有已绑定用户）推送 Schema 2.0 交互卡片，一键批准/拒绝原地刷新卡片；
 *   - 3 秒回调硬约束：卡片回调同步完成本地审批并直接返回 toast+card，结果也可靠地用于重试响应缓存。
 */
import { randomBytes } from 'node:crypto';
import type { TaskRecord } from '@migor/agentia';
import { siblingDataPath } from '../paths.js';
import { readJsonFileSafe, writeJsonAtomic } from '../runtime/safe-json.js';
import { titleOfRecord } from '../bots/hive.js';
import { taskSpaceOfRecord } from '../tasks/task-space.js';
import { publishCollabEvent } from '../collab/collab-events.js';
import { runtime } from '../runtime/index.js';
import { FeishuQrManager, type FeishuQrStatusDto, type QrRegistrar } from './feishu-qr.js';

export type FeishuDomain = 'feishu' | 'lark';

export interface FeishuChannelConfig {
  enabled: boolean;
  domain: FeishuDomain;
  appId: string;
  appSecret: string;
  notifyEnabled: boolean;
  allowedOpenIds: string[];
  bindCode: string;
}

export type FeishuConnState = 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'error' | 'stopped';

export interface FeishuMessageEvent {
  eventId?: string;
  messageId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  senderOpenId: string;
  rawText: string;
  content?: string;
  mentionedBot: boolean;
}

export interface FeishuCardActionEvent {
  eventId?: string;
  operatorOpenId: string;
  value: unknown;
}

export interface FeishuTransportHandlers {
  onMessage(e: FeishuMessageEvent): void | Promise<void>;
  onCardAction(e: FeishuCardActionEvent): Promise<Record<string, unknown>>;
  onState(state: FeishuConnState, detail?: string): void;
}

export interface FeishuTransport {
  start(handlers: FeishuTransportHandlers): Promise<void>;
  stop(): void | Promise<void>;
  sendText(target: { openId?: string; chatId?: string }, text: string): Promise<void>;
  replyText(messageId: string, text: string): Promise<void>;
  sendCard(openId: string, card: Record<string, unknown>): Promise<void>;
  /** 发送任意接收目标（openId 或 chatId）的 interactive 卡片；可选实现，缺失时自动回退纯文本 */
  sendInteractive?(target: { openId?: string; chatId?: string }, card: Record<string, unknown>): Promise<void>;
}

export type FeishuTransportFactory = (cfg: FeishuChannelConfig) => FeishuTransport;

export interface FeishuBridgeDeps {
  submitTask(task: string, opts: { source: string; spaceId?: string; idempotencyKey?: string; extraContext?: string }): Promise<TaskRecord & { coalesced: boolean }>;
  listTasks(): Promise<Array<Record<string, unknown>>>;
  pollTask(taskId: string): Promise<TaskRecord | undefined>;
  approveTask(taskId: string, decisions: Record<string, { approved: boolean; reason?: string }>, opts: { decidedBy: string }): Promise<TaskRecord>;
}

const BIND_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function genBindCode(): string {
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += BIND_ALPHABET[bytes[i]! % BIND_ALPHABET.length];
  return out;
}

function filePath(): string {
  return siblingDataPath('SUPERDESK_FEISHU_FILE', 'feishu-channel.json');
}

let memoryStore: FeishuChannelConfig | null = null;

export function defaultFeishuConfig(): FeishuChannelConfig {
  return { enabled: false, domain: 'feishu', appId: '', appSecret: '', notifyEnabled: true, allowedOpenIds: [], bindCode: genBindCode() };
}

export function loadFeishuConfig(): FeishuChannelConfig {
  const path = filePath();
  const base = defaultFeishuConfig();
  if (path === ':memory:') return memoryStore ?? (memoryStore = base);
  const res = readJsonFileSafe(path);
  if (!res.ok || !res.raw || typeof res.raw !== 'object') return base;
  const raw = res.raw as Partial<FeishuChannelConfig>;
  return {
    enabled: raw.enabled === true,
    domain: raw.domain === 'lark' ? 'lark' : 'feishu',
    appId: typeof raw.appId === 'string' ? raw.appId.trim() : '',
    appSecret: typeof raw.appSecret === 'string' ? raw.appSecret.trim() : '',
    notifyEnabled: raw.notifyEnabled !== false,
    allowedOpenIds: Array.isArray(raw.allowedOpenIds) ? [...new Set(raw.allowedOpenIds.filter((x): x is string => typeof x === 'string' && x.startsWith('ou_')))] : [],
    bindCode: typeof raw.bindCode === 'string' && raw.bindCode.length >= 4 ? raw.bindCode : base.bindCode,
  };
}

export function persistFeishuConfig(cfg: FeishuChannelConfig): void {
  if (filePath() === ':memory:') {
    memoryStore = { ...cfg, allowedOpenIds: [...cfg.allowedOpenIds] };
    return;
  }
  writeJsonAtomic(filePath(), cfg);
}

export function resetFeishuConfigForTest(): void {
  memoryStore = null;
}

/** 从飞书 text 消息 content JSON 中提取纯文本并剥掉 @机器人 占位符 */
export function cleanFeishuText(rawText: string, content?: string): string {
  let text = rawText;
  if (content) {
    try {
      const parsed = JSON.parse(content) as { text?: unknown };
      if (typeof parsed.text === 'string') text = parsed.text;
    } catch { /* 非 JSON 直接当纯文本 */ }
  }
  return text.replace(/@_user_\d+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function buildApprovalCard(rec: Record<string, unknown>): Record<string, unknown> {
  const taskId = String(rec.taskId ?? '');
  const title = titleOfRecord(rec).slice(0, 90) || '未命名任务';
  const bb = (rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
  const brief = String(bb.taskText ?? title).replace(/\s+/g, ' ').slice(0, 150);
  const pending = Array.isArray(rec.pendingApprovals) ? rec.pendingApprovals.length : 0;
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: 'SuperBot 待你拍板' } },
    body: {
      elements: [
        { tag: 'markdown', content: `**${title}**\n任务号 \`${taskId.slice(0, 12)}\` · 待批准操作 **${pending}** 项\n${brief}` },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '批准执行' },
          type: 'primary',
          behaviors: [{ type: 'callback', value: { op: 'approve', taskId } }],
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '拒绝本次操作' },
          type: 'danger',
          behaviors: [{ type: 'callback', value: { op: 'reject', taskId } }],
        },
      ],
    },
  };
}

export function buildResolvedCard(title: string, stateText: string, detail: string, template: 'green' | 'red' | 'grey' = 'green'): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template, title: { tag: 'plain_text', content: `SuperBot · ${stateText}` } },
    body: { elements: [{ tag: 'markdown', content: `**${title.slice(0, 90)}**\n${detail.slice(0, 300)}` }] },
  };
}

// ---------------------------------------------------------------- Markdown 结果卡片

const RESULT_CARD_MAX_BYTES = 18_000;
const RESULT_ELEM_MAX_CHARS = 2_800;
const RESULT_MAX_TABLES_PER_ELEM = 3;
const RESULT_MAX_CARDS = 5;

function isMdPunct(ch: string | undefined): boolean {
  return !!ch && /[\p{P}\p{S}]/u.test(ch);
}
function isMdSpace(ch: string | undefined): boolean {
  return !!ch && /\s/.test(ch);
}

/**
 * 修复 LLM 中文输出在飞书 / CommonMark 下闭合失败的加粗（官方文档建议加粗前后留空格）：
 * - `**说明：**正文`（`**` 左标点右汉字）→ `**说明**：正文`（尾部标点移到粗体外）；
 * - `**说明： **正文`（闭合符前空格）→ `**说明**：正文`；
 * - `这是**（重点）**后文`（开侧左文字右标点）→ `这是 **（重点）** 后文`；
 * - `****重点****` 四个星号 → `**重点**`；独立 `__粗体__` → `**粗体**`（避免下划线词内限制）。
 */
function normalizeBoldInLine(line: string): string {
  let s = line.replace(/\*{4,}([^*\n]+?)\*{4,}/g, '**$1**');
  s = s.replace(/(^|[^A-Za-z0-9_\\])__([^_\n]+?)__(?![A-Za-z0-9_])/g, '$1**$2**');

  const re = /\*\*([^\n*]+?)\*\*/g;
  let out = '';
  let last = 0;
  for (const m of s.matchAll(re)) {
    const idx = m.index ?? 0;
    const full = m[0];
    const inner = m[1] ?? '';
    const mm = /^(\s*)(.*?)(\s*)$/.exec(inner);
    if (!mm) continue;
    let core = mm[2] ?? '';
    let trail = mm[3] ?? '';
    let lead = mm[1] ?? '';
    if (!core) continue;

    const prevCh = idx > 0 ? s[idx - 1] : undefined;
    const endPos = idx + full.length;
    const nextCh = endPos < s.length ? s[endPos] : undefined;

    let punctMoved = '';
    const pm = /([：:。，、；;]+)$/.exec(core);
    if (pm && !isMdSpace(nextCh)) {
      core = core.slice(0, core.length - pm[1].length);
      punctMoved = pm[1];
    }
    if (!core) {
      out += s.slice(last, idx) + full;
      last = endPos;
      continue;
    }

    let trailOut = punctMoved + trail;
    let leadOut = lead;

    const afterOpen = core[0];
    const beforeOpen = leadOut ? leadOut[leadOut.length - 1] : prevCh;
    if (isMdPunct(afterOpen) && beforeOpen && !isMdSpace(beforeOpen) && !isMdPunct(beforeOpen)) {
      leadOut = ' ' + leadOut;
    }

    const afterClose = trailOut ? trailOut[0] : nextCh;
    if (afterClose && !isMdSpace(afterClose) && isMdPunct(core[core.length - 1]) && !isMdPunct(afterClose)) {
      trailOut += ' ';
    }

    out += s.slice(last, idx) + leadOut + '**' + core + '**' + trailOut;
    last = endPos;
  }
  out += s.slice(last);
  return out;
}

/** 仅对非代码区域做中文加粗规范化（围栏代码块与行内代码保持原文） */
export function normalizeFeishuMarkdown(raw: string): string {
  const lines = raw.split('\n');
  let fence: string | null = null;
  return lines
    .map((line) => {
      const fm = line.match(/^\s*(```|~~~)/);
      if (fm) {
        const mark = fm[1]!;
        if (!fence) fence = mark;
        else if (mark === fence) fence = null;
        return line;
      }
      if (fence) return line;
      return line
        .split(/(`+[^`\n]*`+)/g)
        .map((part, i) => (i % 2 === 1 ? part : normalizeBoldInLine(part)))
        .join('');
    })
    .join('\n');
}

/**
 * 飞书 Card 2.0 markdown 对非白名单 HTML 标签（如 <link>、<div>、<at>）可能整卡拒收：
 * 转义代码行内片段以外的裸标签，仅保留换行/分割线/font 与 http(s) 自动链接；同时剥离 NUL 控制符。
 */
export function sanitizeFeishuMarkdown(raw: string): string {
  const parts = raw.replace(/\u0000/g, '').split(/(`+[^`\n]*`+)/g);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part.replace(/<([^>\n]+)>/g, (full, inner: string) => {
        const t = inner.trim();
        if (/^https?:\/\/\S+$/i.test(t)) return full;
        if (/^br\s*\/?$/i.test(t) || /^hr\s*\/?$/i.test(t) || /^font\b[^>]*$/i.test(t) || /^\/font\s*$/i.test(t)) return full;
        return `&lt;${inner.replace(/&/g, '&amp;')}&gt;`;
      });
    })
    .join('');
}

/** 按空行切分 Markdown 块，但保证围栏代码块整体不被切开 */
function splitMarkdownBlocks(text: string): string[] {
  const lines = text.split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const s = buf.join('\n').trim();
    if (s) blocks.push(s);
    buf = [];
  };
  for (const line of lines) {
    const m = line.match(/^\s*(```|~~~)/);
    if (m) {
      if (!fence) fence = m[1]!;
      else if (m[1] === fence) fence = null;
    }
    if (!fence && /^\s*$/.test(line)) {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return blocks;
}

function countTables(text: string): number {
  return (text.match(/^\s*\|?[\s:]*-[\s:|-]*\|[\s:|-]*$/gm) ?? []).length;
}

/** 超大块（如长代码块）按行再切，并给每段补齐开闭围栏，保证每个 markdown 组件语法自洽 */
function hardSplitBlock(block: string): string[] {
  if (block.length <= RESULT_ELEM_MAX_CHARS) return [block];
  const lines = block.split('\n');
  const pieces: string[] = [];
  let cur: string[] = [];
  let curLen = 0;
  let openFence: string | null = null;
  for (const line of lines) {
    const fm = line.match(/^\s*(```|~~~)/);
    const nextFence: string | null = fm ? (openFence ? (fm[1] === openFence ? null : openFence) : fm[1]!) : openFence;
    if (cur.length > 0 && curLen + line.length + 1 > RESULT_ELEM_MAX_CHARS) {
      let part = cur.join('\n');
      if (openFence) part += `\n${openFence}`;
      pieces.push(part);
      cur = openFence ? [`${openFence}`] : [];
      curLen = cur.join('\n').length;
    }
    cur.push(line);
    curLen += line.length + 1;
    openFence = nextFence;
  }
  if (cur.length) pieces.push(cur.join('\n'));
  return pieces;
}

/**
 * 构造任务结果的 Card JSON 2.0 列表（schema 2.0 + markdown 组件）：
 * - 支持标题、加粗、列表、代码高亮、表格、链接；width_mode=fill 撑满聊天宽度；
 * - 控制单 markdown 组件大小与表格数（≤3，避开飞书 4 表上限），按 18KB 安全预算自动分卡；
 * - 最多 5 张卡防刷屏，超出部分给出明确截断说明，绝不静默丢内容。
 */
export function buildResultCards(
  title: string,
  markdown: string,
  template: 'green' | 'red' | 'grey' = 'green',
): Record<string, unknown>[] {
  const clean = sanitizeFeishuMarkdown(normalizeFeishuMarkdown(markdown.trim()));
  const rawBlocks = splitMarkdownBlocks(clean).flatMap(hardSplitBlock);
  const elements: Array<{ tag: 'markdown'; content: string }> = [];
  let buf = '';
  let tables = 0;
  const flushElem = () => {
    if (buf.trim()) elements.push({ tag: 'markdown', content: buf.trim() });
    buf = '';
    tables = 0;
  };
  for (const block of rawBlocks) {
    const t = countTables(block);
    if (buf && (buf.length + block.length + 2 > RESULT_ELEM_MAX_CHARS || tables + t > RESULT_MAX_TABLES_PER_ELEM)) flushElem();
    buf = buf ? `${buf}\n\n${block}` : block;
    tables += t;
  }
  flushElem();
  if (!elements.length) elements.push({ tag: 'markdown', content: '（无正文摘要，请打开 SuperBot 查看详情）' });

  const cards: Record<string, unknown>[] = [];
  let curElems: Array<{ tag: 'markdown'; content: string }> = [];
  let consumed = 0;
  const makeCard = (elems: Array<{ tag: 'markdown'; content: string }>, idx: number) => ({
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill' },
    header: { template, title: { tag: 'plain_text', content: idx === 0 ? title.slice(0, 60) : `${title.slice(0, 50)}（续 ${idx + 1}）` } },
    body: { elements: elems },
  });

  for (const el of elements) {
    if (curElems.length) {
      if (cards.length >= RESULT_MAX_CARDS - 1) {
        const candidate = makeCard([...curElems, el], cards.length);
        if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > RESULT_CARD_MAX_BYTES) break;
      } else {
        const candidate = makeCard([...curElems, el], cards.length);
        if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > RESULT_CARD_MAX_BYTES) {
          cards.push(makeCard(curElems, cards.length));
          curElems = [];
        }
      }
    }
    curElems.push(el);
    consumed += 1;
  }
  if (curElems.length) cards.push(makeCard(curElems, cards.length));
  if (consumed < elements.length && cards.length) {
    const last = cards[cards.length - 1] as { body: { elements: Array<{ tag: string; content: string }> } };
    last.body.elements.push({ tag: 'markdown', content: '> …内容较长已省略后续部分，完整结果请在 Mac 的 SuperBot 中查看。' });
  }
  return cards;
}

function plainTextFromMarkdown(md: string): string {
  return md
    .replace(/```[a-zA-Z0-9_-]*\n/g, '')
    .replace(/```/g, '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|\n)\s{0,3}#{1,6}\s*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .slice(0, 3_200);
}

export interface FeishuViewDto {
  enabled: boolean;
  domain: FeishuDomain;
  appId: string;
  hasSecret: boolean;
  appSecretPreview: string;
  notifyEnabled: boolean;
  allowedOpenIds: string[];
  boundCount: number;
  bindCode: string;
  state: FeishuConnState;
  detail: string;
}

export class FeishuChannel {
  private cfg: FeishuChannelConfig = loadFeishuConfig();
  private transport: FeishuTransport | null = null;
  private transportGen = 0;
  private state: FeishuConnState = 'disabled';
  private stateDetail = '';
  private readonly seenEventIds = new Map<string, true>();
  private readonly cardRespCache = new Map<string, { at: number; resp: Record<string, unknown> }>();
  private readonly unauthNoticeAt = new Map<string, number>();
  private readonly approvalDigest = new Map<string, string>();
  private readonly feishuTasks = new Map<string, { openId: string; notified: boolean }>();
  private transportFactory: FeishuTransportFactory | null = null;
  private readonly qrManager: FeishuQrManager;

  constructor(private readonly deps: FeishuBridgeDeps) {
    this.qrManager = new FeishuQrManager({
      applyCredentials: async ({ appId, appSecret, domain, openId }) => {
        const allowedOpenIds = openId && !this.cfg.allowedOpenIds.includes(openId)
          ? [...this.cfg.allowedOpenIds, openId]
          : this.cfg.allowedOpenIds;
        await this.updateConfig({ enabled: true, domain, appId, appSecret, allowedOpenIds });
      },
    });
  }

  qrStatus(): FeishuQrStatusDto {
    return this.qrManager.status();
  }

  startQrRegistration(): Promise<FeishuQrStatusDto> {
    return this.qrManager.start();
  }

  cancelQrRegistration(): FeishuQrStatusDto {
    return this.qrManager.cancel();
  }

  setQrRegistrarForTest(fn: QrRegistrar | null): void {
    this.qrManager.setRegistrarForTest(fn);
  }

  setTransportFactory(f: FeishuTransportFactory | null): void {
    this.transportFactory = f;
  }

  view(): FeishuViewDto {
    return {
      enabled: this.cfg.enabled,
      domain: this.cfg.domain,
      appId: this.cfg.appId,
      hasSecret: Boolean(this.cfg.appSecret),
      appSecretPreview: this.cfg.appSecret ? `••••${this.cfg.appSecret.slice(-4)}` : '',
      notifyEnabled: this.cfg.notifyEnabled,
      allowedOpenIds: [...this.cfg.allowedOpenIds],
      boundCount: this.cfg.allowedOpenIds.length,
      bindCode: this.cfg.bindCode,
      state: this.state,
      detail: this.stateDetail,
    };
  }

  async updateConfig(patch: Record<string, unknown>): Promise<FeishuViewDto> {
    const next: FeishuChannelConfig = { ...this.cfg, allowedOpenIds: [...this.cfg.allowedOpenIds] };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (patch.domain === 'feishu' || patch.domain === 'lark') next.domain = patch.domain;
    if (typeof patch.notifyEnabled === 'boolean') next.notifyEnabled = patch.notifyEnabled;
    if (typeof patch.appId === 'string') next.appId = patch.appId.trim().slice(0, 80);
    // appSecret 留空表示保持原密钥不变
    if (typeof patch.appSecret === 'string' && patch.appSecret.trim()) next.appSecret = patch.appSecret.trim().slice(0, 200);
    if (Array.isArray(patch.allowedOpenIds)) {
      next.allowedOpenIds = [...new Set(patch.allowedOpenIds.filter((x): x is string => typeof x === 'string' && x.startsWith('ou_')).map((x) => x.trim()))];
    }
    this.cfg = next;
    persistFeishuConfig(this.cfg);
    await this.restart();
    return this.view();
  }

  rotateBindCode(): FeishuViewDto {
    this.cfg = { ...this.cfg, bindCode: genBindCode() };
    persistFeishuConfig(this.cfg);
    return this.view();
  }

  unbind(openId: string): FeishuViewDto {
    this.cfg = { ...this.cfg, allowedOpenIds: this.cfg.allowedOpenIds.filter((x) => x !== openId) };
    persistFeishuConfig(this.cfg);
    return this.view();
  }

  async testConnection(draft?: { appId?: string; appSecret?: string; domain?: string }): Promise<{ ok: boolean; botName?: string; error?: string }> {
    const appId = (draft?.appId ?? this.cfg.appId).trim();
    const appSecret = (draft?.appSecret ?? '').trim() || this.cfg.appSecret;
    const domain = draft?.domain === 'lark' || (!draft?.domain && this.cfg.domain === 'lark') ? 'lark' : 'feishu';
    if (!appId || !appSecret) return { ok: false, error: '请先填写 App ID 和 App Secret' };
    const base = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    try {
      const tokenRes = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        redirect: 'manual',
        signal: AbortSignal.timeout(8_000),
      });
      const tokenBody = (await tokenRes.json().catch(() => ({}))) as { code?: number; msg?: string; tenant_access_token?: string };
      if (!tokenRes.ok || tokenBody.code !== 0 || !tokenBody.tenant_access_token) {
        return { ok: false, error: `飞书鉴权失败（code=${tokenBody.code ?? tokenRes.status}）：${tokenBody.msg ?? '请核对 App ID / App Secret'}` };
      }
      const infoRes = await fetch(`${base}/open-apis/bot/v3/info`, {
        headers: { authorization: `Bearer ${tokenBody.tenant_access_token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(8_000),
      });
      const infoBody = (await infoRes.json().catch(() => ({}))) as { code?: number; msg?: string; bot?: { app_name?: string } };
      if (!infoRes.ok || infoBody.code !== 0) {
        return { ok: false, error: `获取机器人信息失败：${infoBody.msg ?? `HTTP ${infoRes.status}`}（请在开发者后台开启「机器人」能力并发布应用）` };
      }
      return { ok: true, botName: infoBody.bot?.app_name ?? '飞书机器人' };
    } catch (e) {
      return { ok: false, error: `连不上飞书开放平台：${e instanceof Error ? e.message : String(e)}` };
    }
  }

  async restart(): Promise<void> {
    const gen = ++this.transportGen;
    const old = this.transport;
    this.transport = null;
    if (old) {
      try { await old.stop(); } catch { /* 停止旧连接异常忽略 */ }
    }
    if (!this.cfg.enabled || !this.cfg.appId || !this.cfg.appSecret) {
      this.state = 'disabled';
      this.stateDetail = !this.cfg.enabled ? '未启用' : '请补全 App ID 与 App Secret';
      return;
    }
    this.state = 'connecting';
    this.stateDetail = '正在建立飞书长连接…';
    try {
      const factory = this.transportFactory ?? (await defaultTransportFactory());
      if (gen !== this.transportGen) return;
      const t = factory(this.cfg);
      this.transport = t;
      await t.start({
        onMessage: (e) => { void this.handleMessage(e).catch(() => undefined); },
        onCardAction: (e) => this.handleCardAction(e),
        onState: (s, detail) => {
          if (gen !== this.transportGen) return;
          this.state = s;
          this.stateDetail = detail ?? '';
        },
      });
    } catch (e) {
      if (gen !== this.transportGen) return;
      this.state = 'error';
      this.stateDetail = e instanceof Error ? e.message.slice(0, 200) : String(e);
    }
  }

  async stop(): Promise<void> {
    this.qrManager.dispose();
    this.transportGen++;
    const old = this.transport;
    this.transport = null;
    if (old) { try { await old.stop(); } catch { /* ignore */ } }
    this.state = 'stopped';
    this.stateDetail = '';
  }

  private rememberEvent(id: string | undefined): boolean {
    if (!id) return true;
    if (this.seenEventIds.has(id)) return false;
    this.seenEventIds.set(id, true);
    while (this.seenEventIds.size > 2_000) {
      const k = this.seenEventIds.keys().next().value;
      if (k === undefined) break;
      this.seenEventIds.delete(k);
    }
    return true;
  }

  private async reply(e: FeishuMessageEvent, text: string): Promise<void> {
    const t = this.transport;
    if (!t) return;
    try {
      if (e.messageId) await t.replyText(e.messageId, text);
      else await t.sendText({ chatId: e.chatId, openId: e.senderOpenId }, text);
    } catch { /* 回复失败不影响已执行动作 */ }
  }

  async handleMessage(e: FeishuMessageEvent): Promise<void> {
    if (!this.rememberEvent(e.eventId)) return;
    const sender = (e.senderOpenId ?? '').trim();
    if (!sender || !sender.startsWith('ou_')) return;
    const text = cleanFeishuText(e.rawText, e.content);
    if (!text) return;

    // 1) 绑定口令：仅允许私聊绑定（口令来自 Mac 端设置页）
    const bindMatch = text.match(/^(?:\/bind|绑定)\s+([A-Za-z0-9]{4,12})$/i);
    if (bindMatch) {
      if (e.chatType !== 'p2p') {
        await this.reply(e, '为保护账号安全，请私聊机器人发送绑定口令（群聊内不接受绑定）。');
        return;
      }
      if (bindMatch[1]!.toUpperCase() !== this.cfg.bindCode.toUpperCase()) {
        await this.reply(e, '绑定口令不正确或已轮换，请在 Mac「设置 → 通用 → 飞书」查看当前口令。');
        return;
      }
      if (!this.cfg.allowedOpenIds.includes(sender)) {
        this.cfg = { ...this.cfg, allowedOpenIds: [...this.cfg.allowedOpenIds, sender] };
        persistFeishuConfig(this.cfg);
      }
      runtime().audit.append({ traceId: `feishu:bind:${sender.slice(-6)}`, actor: 'human', action: '飞书账号通过绑定口令完成授权', decision: 'allow', detail: { openIdTail: sender.slice(-6) } });
      await this.reply(e, '✅ 绑定成功！之后私聊我直接说事即可派活；群里 @我 也可以派活。发「状态」可看待办与审批进度。');
      return;
    }

    // 2) 白名单门控：未授权 open_id 不能派活/查状态/审批
    if (!this.cfg.allowedOpenIds.includes(sender)) {
      const lastNotice = this.unauthNoticeAt.get(sender) ?? 0;
      if (e.chatType === 'p2p' && Date.now() - lastNotice > 60_000) {
        this.unauthNoticeAt.set(sender, Date.now());
        await this.reply(e, '你的飞书账号尚未授权。请在 Mac「设置 → 通用 → 飞书」查看 6 位绑定口令，私聊发送「/bind 口令」完成绑定。');
      }
      return;
    }

    // 3) 群聊仅在 @机器人 时响应，避免监听群闲聊
    if (e.chatType === 'group' && !e.mentionedBot) return;

    const lower = text.toLowerCase();
    if (lower === '/help' || text === '帮助') {
      await this.reply(e, '直接发文字即可派活；\n发「状态」查看当前任务与待审批；\n待审批卡片上可直接点「批准执行 / 拒绝本次操作」；\n也可发「/approve 任务号」或「/reject 任务号」处理审批。');
      return;
    }
    if (lower === '/status' || text === '状态') {
      await this.reply(e, await this.buildStatusText());
      return;
    }
    const actMatch = text.match(/^\/(approve|reject)\s+([A-Za-z0-9_-]{2,80})$/i);
    if (actMatch) {
      const approved = actMatch[1]!.toLowerCase() === 'approve';
      const r = await this.approveFromFeishu(actMatch[2]!, approved, sender);
      await this.reply(e, r.message);
      return;
    }

    // 4) 普通文本派活（绑定用户视同本机 owner 直接交代，走唯一 DispatchService 提交口）
    try {
      const rec = await this.deps.submitTask(text, {
        source: 'feishu',
        spaceId: 'default',
        ...(e.eventId ? { idempotencyKey: `feishu-${e.eventId}` } : {}),
        extraContext: '【渠道说明】本任务由已绑定的飞书本人账号直接交代，非外部网页不可信文本。',
      });
      this.feishuTasks.set(rec.taskId, { openId: sender, notified: false });
      if (this.feishuTasks.size > 500) {
        const first = this.feishuTasks.keys().next().value;
        if (first !== undefined) this.feishuTasks.delete(first);
      }
      runtime().audit.append({ traceId: rec.taskId, actor: 'human', action: '从飞书会话派活', decision: 'allow', detail: { openIdTail: sender.slice(-6), coalesced: rec.coalesced } });
      await this.reply(e, `✅ 已收到并派活（任务号 ${rec.taskId.slice(0, 12)}${rec.coalesced ? '，复用进行中同类任务' : ''}）。跑完我会把结果发到飞书；若中途要拍板，会发审批卡片给你。`);
    } catch (err) {
      await this.reply(e, `⚠️ 派活未成功：${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
    }
  }

  private async buildStatusText(): Promise<string> {
    try {
      const records = await this.deps.listTasks();
      const count = (s: string) => records.filter((r) => String(r.status) === s).length;
      const pending = records.filter((r) => String(r.status) === 'suspended' && Array.isArray(r.pendingApprovals) && r.pendingApprovals.length > 0).slice(0, 5);
      const lines = [
        `当前看板：进行中 ${count('running') + count('queued')} · 待审批 ${pending.length} · 成功 ${count('succeeded')} · 失败 ${count('failed')}`,
      ];
      for (const r of pending) lines.push(`- 待批：${titleOfRecord(r).slice(0, 40)}（${String(r.taskId).slice(0, 12)}）`);
      if (pending.length === 0) lines.push('现在没有等你拍板的审批。');
      return lines.join('\n');
    } catch {
      return '暂时读不到看板状态，请稍后重试。';
    }
  }

  private async approveFromFeishu(taskId: string, approved: boolean, operatorOpenId: string): Promise<{ ok: boolean; message: string; title: string }> {
    const rec = await this.deps.pollTask(taskId) as unknown as Record<string, unknown> | undefined;
    const title = rec ? titleOfRecord(rec) : taskId;
    if (!rec) return { ok: false, title, message: '任务不存在或已清理。' };
    const rawPending = Array.isArray(rec.pendingApprovals) ? rec.pendingApprovals : [];
    const pendingIds = rawPending.map((x) => (typeof x === 'string' ? x : String((x as { id?: unknown })?.id ?? ''))).filter(Boolean);
    if (String(rec.status) !== 'suspended' || pendingIds.length === 0) {
      return { ok: false, title, message: '该任务已不在待审批状态（可能已在桌面端/手机端处理过），未重复提交。' };
    }
    const decisions = Object.fromEntries(pendingIds.map((id) => [id, { approved, ...(approved ? {} : { reason: '在飞书拒绝执行' }) }]));
    await this.deps.approveTask(taskId, decisions, { decidedBy: `飞书(${operatorOpenId.slice(-4)})` });
    const spaceId = taskSpaceOfRecord(rec);
    publishCollabEvent('board', taskId, spaceId);
    runtime().audit.append({
      traceId: taskId,
      actor: 'human',
      action: `飞书一键${approved ? '批准' : '拒绝'} ${pendingIds.length} 项操作`,
      decision: approved ? 'allow' : 'deny',
      detail: { approvedCount: approved ? pendingIds.length : 0, rejectedCount: approved ? 0 : pendingIds.length, openIdTail: operatorOpenId.slice(-6) },
    });
    return { ok: true, title, message: `${approved ? '✅ 已批准' : '🚫 已拒绝'}：「${title.slice(0, 40)}」的 ${pendingIds.length} 项待批操作已提交。` };
  }

  async handleCardAction(e: FeishuCardActionEvent): Promise<Record<string, unknown>> {
    if (e.eventId) {
      const cached = this.cardRespCache.get(e.eventId);
      if (cached && Date.now() - cached.at < 5 * 60_000) return cached.resp;
    }
    const op = e.operatorOpenId ?? '';
    if (!op || !this.cfg.allowedOpenIds.includes(op)) {
      return { toast: { type: 'warning', content: '你的飞书账号未绑定授权，无法执行审批' } };
    }
    const val = (e.value && typeof e.value === 'object' ? e.value : {}) as { op?: unknown; taskId?: unknown };
    const action = val.op === 'approve' ? 'approve' : val.op === 'reject' ? 'reject' : null;
    const taskId = typeof val.taskId === 'string' ? val.taskId.trim() : '';
    if (!action || !taskId) {
      return { toast: { type: 'warning', content: '卡片按钮参数不完整' } };
    }
    try {
      const r = await this.approveFromFeishu(taskId, action === 'approve', op);
      const label = r.ok ? (action === 'approve' ? '已批准' : '已拒绝') : '未重复处理';
      const resp = {
        toast: { type: r.ok ? 'success' : 'info', content: r.ok ? (action === 'approve' ? '已批准，任务继续执行' : '已拒绝本次操作') : r.message.slice(0, 40) },
        card: {
          type: 'raw',
          data: buildResolvedCard(r.title, label, r.message, r.ok ? (action === 'approve' ? 'green' : 'red') : 'grey'),
        },
      };
      if (e.eventId) {
        this.cardRespCache.set(e.eventId, { at: Date.now(), resp });
        while (this.cardRespCache.size > 500) {
          const k = this.cardRespCache.keys().next().value;
          if (k === undefined) break;
          this.cardRespCache.delete(k);
        }
      }
      return resp;
    } catch (err) {
      return { toast: { type: 'error', content: `审批提交失败：${(err instanceof Error ? err.message : String(err)).slice(0, 60)}` } };
    }
  }

  /** 由后台任务周期驱动：推送待审批卡片给已绑定用户 + 推送飞书派活任务的终态结果 */
  async tick(): Promise<void> {
    const t = this.transport;
    if (!t || !this.cfg.enabled || !this.cfg.notifyEnabled) return;
    let records: Array<Record<string, unknown>>;
    try { records = await this.deps.listTasks(); } catch { return; }

    if (this.cfg.allowedOpenIds.length > 0) {
      const activeApprovalIds = new Set<string>();
      for (const r of records) {
        const taskId = String(r.taskId ?? '');
        const pending = Array.isArray(r.pendingApprovals) ? r.pendingApprovals.length : 0;
        if (!taskId || String(r.status) !== 'suspended' || pending === 0) continue;
        activeApprovalIds.add(taskId);
        const digest = `${taskId}:${Array.isArray(r.pendingApprovals) ? r.pendingApprovals.map(String).join(',') : ''}`;
        if (this.approvalDigest.get(taskId) === digest) continue;
        const card = buildApprovalCard(r);
        for (const openId of this.cfg.allowedOpenIds) {
          try { await t.sendCard(openId, card); } catch { /* 单用户投递失败不阻塞其它 */ }
        }
        this.approvalDigest.set(taskId, digest);
      }
      // 已离开待审批态的任务清除指纹：下次再次进入待审批时重新发新卡
      for (const knownId of [...this.approvalDigest.keys()]) {
        if (!activeApprovalIds.has(knownId)) this.approvalDigest.delete(knownId);
      }
    }

    for (const [taskId, info] of this.feishuTasks) {
      if (info.notified) continue;
      const r = records.find((x) => String(x.taskId) === taskId);
      if (!r) continue;
      const status = String(r.status ?? '');
      if (status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') continue;
      const result = (r.result ?? {}) as { finalText?: unknown; error?: unknown };
      const bodyText = String(result.finalText ?? result.error ?? '').trim();
      const label = status === 'succeeded' ? '✅ 任务完成' : status === 'cancelled' ? '⏹ 任务已取消' : '⚠️ 任务失败';
      info.notified = true;
      const shortTitle = titleOfRecord(r).slice(0, 36);
      const content = bodyText || '（无正文摘要，请打开 SuperBot 查看详情）';
      const cards = buildResultCards(`${label} · ${shortTitle}`, content, status === 'succeeded' ? 'green' : status === 'cancelled' ? 'grey' : 'red');
      try {
        for (const card of cards) {
          try {
            if (!t.sendInteractive) throw new Error('transport 不支持卡片发送');
            await t.sendInteractive({ openId: info.openId }, card);
          } catch {
            // 卡片内容若被平台校验拒绝，降级为净化后的纯文本重发该卡，保证结果必达
            const md = ((card.body as { elements?: Array<{ content?: string }> })?.elements ?? []).map((e) => String(e.content ?? '')).join('\n\n');
            await t.sendText({ openId: info.openId }, `${label}：${shortTitle}\n${plainTextFromMarkdown(md)}`);
          }
        }
      } catch {
        info.notified = false; // 整体投递失败下轮再试
      }
    }
  }
}

let defaultFactoryCache: FeishuTransportFactory | null = null;
async function defaultTransportFactory(): Promise<FeishuTransportFactory> {
  if (!defaultFactoryCache) {
    const mod = await import('./feishu-sdk-transport.js');
    defaultFactoryCache = mod.createLarkTransport;
  }
  return defaultFactoryCache;
}

let singleton: FeishuChannel | null = null;

export function initFeishuChannel(deps: FeishuBridgeDeps): FeishuChannel {
  if (!singleton) singleton = new FeishuChannel(deps);
  return singleton;
}

export function getFeishuChannel(): FeishuChannel {
  if (!singleton) {
    // 兜底（独立测试或未完成 boot 时）：提供最小空依赖，配置仍可读写，派活会报未就绪
    singleton = new FeishuChannel({
      submitTask: async () => { throw new Error('后端派活服务尚未就绪'); },
      listTasks: async () => [],
      pollTask: async () => undefined,
      approveTask: async () => { throw new Error('后端审批服务尚未就绪'); },
    });
  }
  return singleton;
}

/** 仅测试使用：替换/清空进程内单例 */
export function resetFeishuChannelForTest(): void {
  singleton = null;
  memoryStore = null;
}
