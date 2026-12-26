/**
 * 圆桌探讨（deliberate）—— 多 Bot 互相看得到、会反驳、能改主意的探讨流程。
 *
 * 与 Router 普通派活的区别：
 * - 普通派活是星型星花：Router 分别把子任务塞给 @SubAgent，子 agent 互相看不到，
 *   最后由 Router 合并；子 agent 手里也没有呼叫别的 bot 的工具。
 * - 圆桌探讨由这里的确定性编排器统一传话：每位专员在**独立上下文**里发言，
 *   真实模型下可调用受限的只读查证工具（读文件 / 列目录 / git 只读状态 / 抓公开网页，
 *   绝不写文件、不点界面、无写副作用、永不挂起审批，天然绕开 @SubAgent 内部挂起不冒泡的限制），
 *   第 2 轮会把其他专员的发言**原样**放进它的输入里，让它点名挑错、回应质疑、修正立场。
 *
 * 流程（轮次与人数都有硬上限，防无限互聊烧钱）：
 *   第 1 轮 propose    独立提案：N 位专员并行各出一案，互不影响（保多样性）
 *   第 2..K 轮 critique 交叉质询：每位看到前面轮次全文，互相挑错/补充/回应，可公开改主意
 *   最后一轮 synthesize 中枢定稿：汇总「共识 / 分歧与取舍 / 建议行动」，分歧如实摆给用户
 *
 * 可观测与前端契约：
 * - 每次发言在 trace 里记一对 `tool.input` / `tool.output`（tool = `delegate`，
 *   input 带 `botId` / `task` / `round` / `phase`），并配一个 `llm.turn` span 记 token usage。
 *   于是 BotFloor 现有的「会话」模式无需改动就能自动把每次发言画成对应专员的会话卡，
 *   `usageTotal` 也由 AsyncRunner 从 `trace.totalUsage` 正常累计。
 * - 运行**进行中**的实时进度保存在进程内 `live` 表（key = 圆桌 id），由 `/board` 和
 *   `/tasks/:id` 附带返回，前端 1.5s 轮询即可看到逐人陆续发言；
 * - 完成后完整 `DeliberationView` 写进 run 根 span 的 `deliberation` 属性（JSON 字符串），
 *   进程重启或读取历史任务时仍能完整回放每一轮发言。
 */
import {
  resolveDefaultModel,
  TraceRecorder,
  type AgentRunResult,
  type SpanError,
  type Usage,
} from '@migor/agentia';
import { findBot, listBots, type BotDef } from '../bots/bots.js';
import { rulesOf } from '../bots/rules.js';
import { fetchWebpageSafe, findFilesSafe, gitChangesSafe, listDirectorySafe, readTextFileSafe, searchTextSafe } from '../tools/research-tools.js';
import { runBashSafe } from '../tools/shell-runner.js';
import { fallbackModelsFor } from './model-chain.js';

export type DeliberationPhase = 'propose' | 'critique' | 'synthesize';
export type SpeechState = 'queued' | 'running' | 'done' | 'failed';

export interface DeliberationSpeech {
  id: string;
  round: number;
  phase: DeliberationPhase;
  botId: string;
  name: string;
  role: string;
  hue: number;
  /** 这一轮交给他的任务说明（不是塞给模型的完整 prompt，而是给用户看的短说明） */
  ask: string;
  text: string | null;
  state: SpeechState;
  at: number;
  finishedAt: number | null;
  error?: string;
  /** 发言前用只读工具查证过的来源（文件路径 / 目录 / URL / git 目录），空数组表示纯凭模型知识发言 */
  sources?: string[];
  /** 本打算只读查证但工具循环失败、回退为纯模型推演时为 true（前端据此提示「未经联网/文件核实」） */
  factUnverified?: boolean;
}

export interface DeliberationRound {
  index: number;
  phase: DeliberationPhase;
  title: string;
  subtitle: string;
  speeches: DeliberationSpeech[];
}

export interface DeliberationParticipant {
  botId: string;
  name: string;
  role: string;
  hue: number;
}

export interface DeliberationView {
  id: string;
  topic: string;
  status: 'running' | 'succeeded' | 'failed';
  roundsPlanned: number;
  critiqueRounds: number;
  currentRound: number;
  participants: DeliberationParticipant[];
  rounds: DeliberationRound[];
  finalText: string | null;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

/** 放进 blackboard.deliberate 并随任务持久化的配置（重启续跑可读） */
export interface DeliberateSeed {
  id: string;
  botIds: string[];
  critiqueRounds: number;
}

export interface CallModelInput {
  system: string;
  prompt: string;
  maxTokens: number;
  signal?: AbortSignal;
}

export interface CallModelOutput {
  text: string;
  usage?: Usage;
}

export type RoundtableCallModel = (input: CallModelInput) => Promise<CallModelOutput>;

/** 强讨论意图词：普通句子里偶尔出现「讨论」二字不劫持，只有明确想找多人商量才自动走圆桌 */
const DELIBERATE_RE =
  /圆桌|头脑风暴|多方探讨|讨论一下这个|讨论一下这个|探讨一下这个|开个圆桌|叫.*一起讨论|让.*互相(挑刺|评审|反驳)|辩论一下|一起商量一下/i;

export function isDeliberateText(text: string): boolean {
  return DELIBERATE_RE.test(text);
}

/** 给每位专员一个互不重叠的圆桌视角：内置专员补讨论角色，自建专员直接用自己的职责 */
export function participantAngle(bot: BotDef): string {
  if (!bot.builtin) return `按你的职责（${bot.brief}）从专业角度给判断`;
  if (bot.id === 'research') return '事实与逻辑视角：追依据、查因果、指出论证链里最薄弱的一环';
  if (bot.id === 'writer') return '表达与落地视角：看结论能不能执行、有没有说人话、受众和读者买不买账';
  if (bot.id === 'translator') return '概念与歧义视角：挑定义含混、偷换概念、措辞歧义，看跨团队理解会不会跑偏';
  return `按你的职责（${bot.brief}）给判断`;
}

/**
 * 挑出 2–5 位纯文本专员上桌。只挑 kind === 'text' 的专员：
 * 圆桌发言全部是无工具纯文本调用，不让妙手 / 鲁班在讨论阶段动本机或调外部 CLI。
 */
export function pickDeliberateFromBots(bots: BotDef[], requested?: string[]): BotDef[] {
  const textBots = bots.filter((b) => b.kind === 'text');
  const picked: BotDef[] = [];
  const add = (b: BotDef | undefined) => {
    if (b && b.kind === 'text' && !picked.some((p) => p.id === b.id) && picked.length < 5) picked.push(b);
  };
  for (const id of requested ?? []) add(textBots.find((b) => b.id === id));

  if ((requested ?? []).length === 0 || picked.length < 2) {
    // 默认席位固定为三位职责视角互补的内置专员（知微事实 / 主笔落地表达 / 信雅概念歧义），
    // 不随机器上碰巧先装的垂直助手团漂移；用户显式传 botIds 时可请任意自建专员上桌。
    for (const id of ['research', 'writer', 'translator']) add(textBots.find((b) => b.id === id));
    for (const b of textBots) {
      if (picked.length >= 3) break;
      add(b);
    }
  }
  return picked.slice(0, Math.max(2, picked.length));
}

export function pickDeliberateParticipants(requested?: string[]): BotDef[] {
  return pickDeliberateFromBots(listBots(), requested);
}

export function buildDeliberateSeed(
  id: string,
  botIds?: string[],
  critiqueRoundsRaw?: unknown,
): DeliberateSeed {
  const participants = pickDeliberateParticipants(botIds);
  const rawCritique = typeof critiqueRoundsRaw === 'number' && Number.isFinite(critiqueRoundsRaw) ? Math.floor(critiqueRoundsRaw) : 1;
  const critiqueRounds = Math.min(2, Math.max(1, rawCritique));
  return { id, botIds: participants.map((b) => b.id), critiqueRounds };
}

/** 从 blackboard 里安全读出圆桌配置 */
export function readDeliberateSeed(raw: unknown): DeliberateSeed | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id) return undefined;
  if (!Array.isArray(o.botIds)) return undefined;
  const botIds = o.botIds.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 5);
  if (botIds.length < 2) return undefined;
  const critiqueRounds =
    typeof o.critiqueRounds === 'number' && Number.isFinite(o.critiqueRounds)
      ? Math.min(2, Math.max(1, Math.floor(o.critiqueRounds)))
      : 1;
  return { id: o.id, botIds, critiqueRounds };
}

// ---------------------------------------------------------------- 实时进度注册表

const live = new Map<string, DeliberationView>();

/** 清理 30 分钟未更新的实时进度缓存，最多保留 50 个圆桌，防 live Map 只进不出无限膨胀 */
function sweepDeliberationLive(): void {
  const cutoff = Date.now() - 30 * 60_000;
  for (const [id, v] of live) {
    if ((v.updatedAt ?? v.createdAt ?? 0) < cutoff && v.status !== 'running') live.delete(id);
  }
  if (live.size > 50) {
    const entries = [...live.entries()].sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0));
    for (const [id] of entries.slice(0, live.size - 50)) live.delete(id);
  }
}

function cloneView(v: DeliberationView): DeliberationView {
  return JSON.parse(JSON.stringify(v)) as DeliberationView;
}

/** 给 /board 与 /tasks/:id 附带返回的圆桌快照：优先进程内实时进度，其次 trace 里持久化的终稿 */
export function deliberationViewForRecord(rec: unknown): DeliberationView | undefined {
  if (!rec || typeof rec !== 'object') return undefined;
  const r = rec as Record<string, unknown>;
  const spec = r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined;
  const seed = readDeliberateSeed(spec?.options?.blackboard?.deliberate);
  if (seed) {
    const cur = live.get(seed.id);
    if (cur) return cloneView(cur);
  }
  const spans = (r.result as { trace?: { spans?: Array<{ attributes?: Record<string, unknown> }> } } | undefined)?.trace?.spans;
  if (Array.isArray(spans)) {
    for (const s of spans) {
      const raw = s.attributes?.deliberation;
      if (typeof raw !== 'string') continue;
      try {
        return JSON.parse(raw) as DeliberationView;
      } catch {
        // 属性损坏时忽略，回退普通任务视图
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- Prompt 组装

const NO_FLAIR =
  '直接说正事，不要寒暄、不要「大家好」、不要复述题目、不要夸别人观点好。说大白话但保持专业，不要喊口号、不要堆排比。';

function personaSystem(bot: BotDef, factTools = false): string {
  const lines = [
    `你是${bot.name}（${bot.role}），在用户的超级工作台里担任专员。职责：${bot.brief}`,
    '你现在被拉进一个多专员圆桌讨论，和其他几位专员一起帮用户把一个问题想透。',
    `在这场讨论里你的上桌视角是：${participantAngle(bot)}。不要被你的日常职责窄化话题，不要硬把话题拉成你的日常业务。`,
    NO_FLAIR,
    factTools
      ? '如果议题涉及本地文件/代码/资料（哪怕没给准确路径，也可用 find_files 按文件名找、search_text 搜内容、bash 执行只读 find/grep 命令，或给目录用 list_directory、给网址用 fetch_webpage），先用只读工具查证再发言（工具轮次最多 4 轮、单轮最多 3 个并行调用，查证够就停）；实在与本地材料无关才直接发言。只读工具之外没有任何写操作权限。'
      : '',
    '只输出你的发言正文（纯文本，不要用 markdown 代码块包裹整段）。信息不足时明说哪里不确定，不要编造数字或来源；查证过的来源在正文里用「（来源：…）」简短标注。',
  ].filter(Boolean);
  const rules = rulesOf(bot.id);
  if (rules.length > 0) {
    lines.push('用户给你定的长期规矩（必须遵守）：');
    for (const r of rules) lines.push(`- ${r.text}`);
  }
  return lines.join('\n');
}

function othersLine(selfId: string, participants: BotDef[]): string {
  const others = participants.filter((b) => b.id !== selfId).map((b) => `${b.name}（${b.role}：${participantAngle(b)}）`);
  return others.length > 0 ? `同桌其他专员：${others.join('；')}。` : '';
}

function transcriptText(rounds: DeliberationRound[], uptoRoundExclusive: number, botOrder: BotDef[]): string {
  const chunks: string[] = [];
  const sortedRounds = rounds
    .filter((r) => r.index < uptoRoundExclusive)
    .slice()
    .sort((a, b) => a.index - b.index);
  for (const r of sortedRounds) {
    const label = r.phase === 'propose' ? '第 1 轮 · 独立提案' : `第 ${r.index} 轮 · 交叉质询`;
    const byBot = new Map(r.speeches.map((s) => [s.botId, s]));
    // 按固定席位顺序排，可读性最好
    const ordered = [
      ...botOrder.map((b) => byBot.get(b.id)).filter((s): s is DeliberationSpeech => Boolean(s)),
      ...r.speeches.filter((s) => !botOrder.some((b) => b.id === s.botId)),
    ];
    for (const s of ordered) {
      if (s.state !== 'done' || !s.text) continue;
      chunks.push(`【${s.name}（${s.role}）· ${label}】\n${s.text}`);
    }
  }
  const full = chunks.join('\n\n');
  // 上下文护栏：只保留最近约 14000 字（前几轮极长时截开头，保住最近一轮交锋）
  return full.length > 14_000 ? `（早期发言略）\n\n${full.slice(full.length - 14_000)}` : full;
}

function buildSpeechPrompt(
  phase: DeliberationPhase,
  topic: string,
  self: BotDef,
  participants: BotDef[],
  rounds: DeliberationRound[],
  roundIndex: number,
  botOrder: BotDef[],
  contextText?: string,
): { prompt: string; ask: string } {
  const ctxBlock = contextText ? `【承接的上文与定稿（参考背景，本轮围绕议题继续交锋）】\n${contextText}` : '';
  if (phase === 'propose') {
    return {
      ask: `从你的视角独立给出方案与判断`,
      prompt: [
        `圆桌议题：\n${topic}`,
        ctxBlock,
        othersLine(self.id, participants),
        `你的圆桌视角：${participantAngle(self)}`,
        [
          '这是第 1 轮独立提案，你看不到别人的方案，也不用猜别人会说什么。请直接给出：',
          '1. 你的核心判断（一两句话说透，别骑墙）；',
          '2. 支撑这个判断的 2–3 个具体理由或设计要点；',
          '3. 你最担心、但别人容易忽视的一个风险或前提条件。',
          '控制在 260 字以内。',
        ].join('\n'),
      ].join('\n\n'),
    };
  }

  if (phase === 'critique') {
    const history = transcriptText(rounds, roundIndex, botOrder);
    const ownLast = rounds
      .filter((r) => r.index < roundIndex)
      .flatMap((r) => r.speeches)
      .filter((s) => s.botId === self.id && s.state === 'done' && s.text)
      .slice(-1)[0]?.text;
    return {
      ask: `回应其他专员的质疑，挑错、补充或修正立场`,
      prompt: [
        `圆桌议题：\n${topic}`,
        ctxBlock,
        `你的圆桌视角：${participantAngle(self)}`,
        `以下是此前各轮其他专员的原始发言（没有改写）：\n\n${history}`,
        ownLast ? `你上一轮的发言原文是：\n${ownLast}` : '',
        [
          '现在进入交叉质询轮。请认真读别人的话，再做三件事：',
          '1. 点名指出你不同意或认为有漏洞的具体观点：写明是谁说的、哪一点，以及为什么不对或不成立（说事实和逻辑，别扣帽子）；',
          '2. 回应别人上一轮对你的质疑：如果被说服了就明确说「这点我被说服了，修正为……」，如果坚持就给出新论据，不要装没看见；',
          '3. 补一个这轮大家还没谈到的关键点（没有就写「暂无补充」）。',
          '控制在 280 字以内。',
        ].join('\n'),
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  const history = transcriptText(rounds, roundIndex, botOrder);
  return {
    ask: '汇总大家的交锋，给出共识、分歧与建议行动',
    prompt: [
      `你是中枢，这场圆桌的主持人与定稿人。议题是：\n${topic}`,
      ctxBlock,
      `各位专员的全部发言记录如下：\n\n${history}`,
      [
        '现在所有人已经发言完毕，轮到你定稿。请严格按下面三个二级标题组织（标题原样写，别加别的标题）：',
        '## 共识',
        '写大家一致同意的核心判断，2–3 条短句。',
        '## 分歧与取舍',
        '如实写仍然没有达成一致的关键分歧（谁坚持什么、核心理由是什么），并给出你作为主持人的取舍建议；如果经过交锋大家已经收敛一致，就如实写「交锋后已无实质分歧」并说明谁被谁说服了。',
        '## 建议行动',
        '给用户 3 条以内立即可执行的具体下一步（写清楚做什么、注意什么）。',
        '全文控制在 420 字以内，不要复述每个人的发言流水账，只保留有信息量的结论。',
      ].join('\n\n'),
    ].join('\n\n'),
  };
}

// ---------------------------------------------------------------- 模型调用与计量

function usageOfMessage(u: MessageUsageLike | undefined): Usage | undefined {
  if (!u) return undefined;
  return {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
  };
}

interface MessageUsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** 发言轻清洗：原生 Text 不解析 markdown，去掉 ** 加粗与反引号，保留换行和列表 */
export function cleanSpeechText(raw: string): string {
  return raw.replace(/\*\*/g, '').replace(/`/g, '').trim();
}

/**
 * 默认圆桌模型调用：直接走 Anthropic Messages SSE（与 agentia 同一套 ANTHROPIC_* / AGENTIA_MODEL 环境变量）。
 * 为什么不用 createAnthropicClient：它不发送 temperature / thinking 参数，而部分兼容网关默认给模型开长思考，
 * 思考块会把 max_tokens 吃光导致正文为空（实测 kimi-k2.5 在 4096 max_tokens 下 70% 的发言在思考里耗尽额度）。
 * 这里显式 `temperature: 0.6` + `thinking: { type: 'disabled' }`（非思考模式原生要求 0.6）：
 * - 实测单次发言 ~6s 出正文（原来 ~50s）；
 * - 若上游（如官方 Anthropic 或自定义网关）不认这两个参数返回 400，自动去掉这两个字段回退一次（maxTokens 提到 8192 防思考吃额度）。
 */
function directAnthropicCall(model: string): RoundtableCallModel {
  const modelsToTry = [model, ...fallbackModelsFor(model)];
  return async ({ system, prompt, maxTokens, signal }) => {
    const baseURL = (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
    const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
    const temperature = Number(process.env.SUPERDESK_ROUNDTABLE_TEMPERATURE ?? '0.6');
    const baseBody: Record<string, unknown> = {
      max_tokens: maxTokens,
      stream: true,
      system,
      messages: [{ role: 'user', content: prompt }],
    };
    const withExtra: Record<string, unknown> = {
      ...baseBody,
      temperature: Number.isFinite(temperature) ? temperature : 0.6,
      thinking: { type: 'disabled' },
    };

    const post = async (m: string, body: Record<string, unknown>): Promise<Response> =>
      fetch(`${baseURL}/v1/messages`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          ...(apiKey ? { 'x-api-key': apiKey, authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ ...body, model: m }),
        ...(signal ? { signal } : {}),
      });

    let lastErr: unknown = null;
    for (let idx = 0; idx < modelsToTry.length; idx++) {
      if (signal?.aborted) break;
      const m = modelsToTry[idx]!;
      try {
        let res = await post(m, withExtra);
        if (res.status === 400) {
          // 上游可能不接受 temperature 或 thinking 参数：去掉扩展字段重试，并放宽 token 上限给思考留空间
          await res.arrayBuffer().catch(() => undefined);
          res = await post(m, { ...baseBody, max_tokens: Math.max(maxTokens, 8192) });
        }
        if (!res.ok) {
          const status = res.status;
          const detail = (await res.text().catch(() => '')).slice(0, 300);
          const httpErr = new Error(`模型请求失败（HTTP ${status}）：${detail || res.statusText}`);
          if (idx + 1 < modelsToTry.length && [401, 403, 429, 500, 502, 503, 529].includes(status) && !signal?.aborted) {
            lastErr = httpErr;
            console.warn(`[roundtable] 模型 ${m} 返回 HTTP ${status}，切换备用模型 ${modelsToTry[idx + 1]}`);
            continue;
          }
          throw httpErr;
        }

        if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
          return await readSseRoundtable(res);
        }
        // 少数网关忽略 stream=true 直接回 JSON
        const body = (await res.json()) as { content?: Array<{ type?: string; text?: string }>; usage?: MessageUsageLike; stop_reason?: string };
        const text = (body.content ?? [])
          .map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
          .filter(Boolean)
          .join('\n');
        return finishRoundtableText(text, body.usage, body.stop_reason);
      } catch (e) {
        lastErr = e;
        if (signal?.aborted || idx + 1 >= modelsToTry.length) throw e;
        if (e instanceof Error && /模型请求失败（HTTP (400|404)）/.test(e.message)) throw e;
        console.warn(`[roundtable] 模型 ${m} 调用异常，尝试备用模型 ${modelsToTry[idx + 1]}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    throw lastErr ?? new Error('圆桌模型调用失败');
  };
}

async function readSseRoundtable(res: Response): Promise<CallModelOutput> {
  if (!res.body) throw new Error('模型流式响应没有 body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  let stopReason = '';
  const usage: MessageUsageLike = {};

  const handleLine = (line: string) => {
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') return;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = ev.type;
    if (type === 'error') {
      throw new Error(`模型流内错误：${JSON.stringify(ev.error ?? ev).slice(0, 240)}`);
    } else if (type === 'message_start') {
      const msg = ev.message as { usage?: MessageUsageLike } | undefined;
      if (msg?.usage) Object.assign(usage, msg.usage);
    } else if (type === 'content_block_delta') {
      const d = ev.delta as { type?: string; text?: string } | undefined;
      if (d?.type === 'text_delta' && typeof d.text === 'string') text += d.text;
    } else if (type === 'message_delta') {
      const d = ev.delta as { stop_reason?: string } | undefined;
      if (d?.stop_reason) stopReason = d.stop_reason;
      if (ev.usage) Object.assign(usage, ev.usage as MessageUsageLike);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      handleLine(buf.slice(0, nl).replace(/\r$/, ''));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
    }
  }
  buf += decoder.decode();
  for (const line of buf.split('\n')) handleLine(line);
  return finishRoundtableText(text, usage, stopReason);
}

function finishRoundtableText(rawText: string, usage: MessageUsageLike | undefined, stopReason: string | undefined): CallModelOutput {
  const text = cleanSpeechText(rawText);
  // 即使 stop_reason=max_tokens，只要正文非空也收下这段有效发言（不要整段作废）
  if (!text) throw new Error(`模型没有返回正文（stop_reason=${stopReason || 'unknown'}）`);
  return { text, ...(usageOfMessage(usage) ? { usage: usageOfMessage(usage)! } : {}) };
}

// ---------------------------------------------------------------- 只读查证工具循环

interface AnthropicToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

const FACT_TOOLS: AnthropicToolDef[] = [
  {
    name: 'find_files',
    description: '按文件名子串或 glob 递归查找本机文件/目录位置（自动结合 Spotlight 与目录遍历），不知道准确路径时用它先定位',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '文件名子串或 glob，如 *.md、*方案*' },
        path: { type: 'string', description: '搜索根目录（绝对路径或 ~，默认家目录）' },
        max_results: { type: 'number', description: '最多返回条数，默认 40' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'search_text',
    description: '在文件内容里搜索关键词/正则，返回绝对路径:行号:内容（自动排除二进制与 .env/密钥）',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '要搜索的文本或正则' },
        path: { type: 'string', description: '搜索根目录或文件绝对路径' },
        include: { type: 'string', description: '只搜匹配该 glob 的文件，如 *.ts,*.md' },
        ignore_case: { type: 'boolean', description: '忽略大小写，默认 false' },
        regex: { type: 'boolean', description: '按正则匹配，默认 false' },
        max_results: { type: 'number', description: '最多返回条数，默认 60' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'bash',
    description: '在内核只读沙箱里执行一条 bash 命令（禁写文件、禁联网、禁读密钥/.env），可组合 find/grep/ls/git log/cat 等查证',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '只读 bash 命令' },
        cwd: { type: 'string', description: '工作目录（绝对路径或 ~，默认家目录）' },
      },
      required: ['command'],
    },
  },
  {
    name: 'read_text_file',
    description: '只读读取本地文本/代码/Markdown/日志文件内容（带行号，支持 offset 分页，拒绝 .env/密钥/二进制）',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件绝对路径或 ~ 开头路径' },
        offset: { type: 'number', description: '起始行号（1 起，默认 1）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_directory',
    description: '只读列出一个本地目录的直接子项（含隐藏项，报告真实总数）',
    input_schema: { type: 'object', properties: { path: { type: 'string', description: '目录路径' }, max_items: { type: 'number', description: '最多显示项数，默认 200' } }, required: ['path'] },
  },
  {
    name: 'git_changes',
    description: '只读查看一个 git 仓库近期的提交摘要与 git status（只读 git 命令，不执行任何写操作）',
    input_schema: {
      type: 'object',
      properties: { cwd: { type: 'string', description: '仓库目录' }, days: { type: 'number', description: '最近几天，默认 1' } },
      required: ['cwd'],
    },
  },
  {
    name: 'fetch_webpage',
    description: '只读抓取公开网页正文文本（自动拦截内网/本机地址防 SSRF，超长截断）',
    input_schema: { type: 'object', properties: { url: { type: 'string', description: 'http(s) 网址' } }, required: ['url'] },
  },
];

async function runFactTool(name: string, rawInput: unknown): Promise<{ content: string; isError: boolean; sourceLabel?: string }> {
  const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Record<string, unknown>;
  try {
    if (name === 'find_files') {
      const pattern = String(input.pattern ?? '').slice(0, 200);
      const p = typeof input.path === 'string' && input.path.trim() ? input.path.trim().slice(0, 512) : '~';
      const maxResults = typeof input.max_results === 'number' ? input.max_results : 40;
      return { content: await findFilesSafe({ pattern, path: p, max_results: maxResults }), isError: false, sourceLabel: `文件搜索 ${pattern}` };
    }
    if (name === 'search_text') {
      const pattern = String(input.pattern ?? '').slice(0, 300);
      const p = typeof input.path === 'string' && input.path.trim() ? input.path.trim().slice(0, 512) : '~';
      return {
        content: await searchTextSafe({
          pattern,
          path: p,
          ...(typeof input.include === 'string' && input.include ? { include: input.include } : {}),
          ignore_case: input.ignore_case === true,
          regex: input.regex === true,
          ...(typeof input.max_results === 'number' ? { max_results: input.max_results } : {}),
        }),
        isError: false,
        sourceLabel: `内容搜索 ${pattern}`,
      };
    }
    if (name === 'bash') {
      const command = String(input.command ?? '').slice(0, 4000);
      const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim().slice(0, 512) : undefined;
      return { content: await runBashSafe({ command, ...(cwd ? { cwd } : {}) }, { readOnly: true }), isError: false, sourceLabel: `bash ${command.slice(0, 60)}` };
    }
    if (name === 'read_text_file') {
      const p = String(input.path ?? '').slice(0, 512);
      const offset = typeof input.offset === 'number' ? input.offset : undefined;
      return { content: readTextFileSafe(p, 14_000, offset !== undefined ? { offset } : undefined), isError: false, sourceLabel: `文件 ${p}` };
    }
    if (name === 'list_directory') {
      const p = String(input.path ?? '').slice(0, 512);
      const maxItems = typeof input.max_items === 'number' ? input.max_items : 200;
      return { content: listDirectorySafe(p, { max_items: maxItems }), isError: false, sourceLabel: `目录 ${p}` };
    }
    if (name === 'git_changes') {
      const cwd = String(input.cwd ?? '').slice(0, 512);
      const days = typeof input.days === 'number' ? input.days : 1;
      return { content: await gitChangesSafe({ cwd, days }), isError: false, sourceLabel: `git ${cwd}` };
    }
    if (name === 'fetch_webpage') {
      const url = String(input.url ?? '').slice(0, 1024);
      const out = await fetchWebpageSafe(url);
      return { content: out, isError: /HTTP (4|5)\d\d/.test(out), sourceLabel: `网页 ${url}` };
    }
    return { content: `不支持的只读工具：${name}`, isError: true };
  } catch (e) {
    return { content: `读取失败：${e instanceof Error ? e.message : String(e)}`, isError: true };
  }
}

interface FactLoopResult {
  out: CallModelOutput;
  sources: string[];
  factToolCalls: number;
}

/**
 * 非流式 Anthropic Messages + tool_use 循环（最多 4 轮工具，最后一轮强制纯文本收尾）。
 * 任何 HTTP 错误或格式不符直接抛错，由调用方回退到纯文本 SSE 发言，保证圆桌绝不因查证挂掉。
 */
async function runFactToolLoop(
  model: string,
  system: string,
  prompt: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<FactLoopResult> {
  const baseURL = (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
  const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
  const temperature = Number(process.env.SUPERDESK_ROUNDTABLE_TEMPERATURE ?? '0.6');
  const usageAcc: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
  let sawUsage = false;
  const sources = new Set<string>();
  let factToolCalls = 0;

  const post = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120_000);
    const onAbort = (): void => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetch(`${baseURL}/v1/messages`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          ...(apiKey ? { 'x-api-key': apiKey, authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model, stream: false, temperature: Number.isFinite(temperature) ? temperature : 0.6, ...body }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        throw new Error(`fact-tool HTTP ${res.status}: ${detail}`);
      }
      return (await res.json()) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };

  const absorbUsage = (body: Record<string, unknown>): void => {
    const u = body.usage as MessageUsageLike | undefined;
    if (!u) return;
    sawUsage = true;
    usageAcc.inputTokens = (usageAcc.inputTokens ?? 0) + (u.input_tokens ?? 0);
    usageAcc.outputTokens = (usageAcc.outputTokens ?? 0) + (u.output_tokens ?? 0);
    usageAcc.cacheReadTokens = (usageAcc.cacheReadTokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    usageAcc.cacheCreationTokens = (usageAcc.cacheCreationTokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  };

  const messages: Array<Record<string, unknown>> = [{ role: 'user', content: prompt }];
  for (let turn = 0; turn < 4; turn++) {
    const lastChance = turn >= 3;
    const body = await post({
      max_tokens: maxTokens,
      thinking: { type: 'disabled' },
      system,
      ...(lastChance ? {} : { tools: FACT_TOOLS }),
      messages: lastChance
        ? [...messages, { role: 'user', content: '查证到此为止，请基于已读到的材料直接给出最终发言正文，不要再调用工具。' }]
        : messages,
    });
    absorbUsage(body);
    const content = Array.isArray(body.content) ? (body.content as Array<Record<string, unknown>>) : [];
    const text = content
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => String(b.text))
      .join('\n');
    const toolUses = content.filter((b) => b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string');

    if (body.stop_reason !== 'tool_use' || toolUses.length === 0 || lastChance) {
      if (!text.trim()) throw new Error(`fact-tool 空正文（stop_reason=${String(body.stop_reason ?? '')}）`);
      return {
        out: { text: cleanSpeechText(text), ...(sawUsage ? { usage: usageAcc } : {}) },
        sources: [...sources],
        factToolCalls,
      };
    }

    messages.push({ role: 'assistant', content });
    const results: Array<Record<string, unknown>> = [];
    for (const tu of toolUses.slice(0, 3)) {
      const r = await runFactTool(String(tu.name), tu.input);
      factToolCalls++;
      if (!r.isError && r.sourceLabel) sources.add(r.sourceLabel);
      results.push({ type: 'tool_result', tool_use_id: tu.id, content: r.content, is_error: r.isError });
    }
    messages.push({ role: 'user', content: results });
  }
  throw new Error('fact-tool 循环超出上限');
}

/** MOCK 模式（AGENTIA_MOCK=1）下不花 token 的确定性圆桌发言，供 verify 门禁与本地演示 */
export function mockRoundtableModel(input: CallModelInput): Promise<CallModelOutput> {
  const isSynthesize = input.prompt.includes('你是中枢');
  const isCritique = input.prompt.includes('交叉质询轮');
  const topicLine = input.prompt.split('\n')[0]?.replace(/^圆桌议题：/, '').slice(0, 40) || '当前议题';
  const text = isSynthesize
    ? `## 共识\n- 方向可行，先把边界最小的版本跑通再扩大范围。\n- 关键约束要先写清楚验收标准。\n\n## 分歧与取舍\n- 对推进节奏仍有分歧：一方主张先保质量，一方主张先验证；建议先做一周最小验证再定推广。\n\n## 建议行动\n1. 今天就列一版最小验证清单（3 条以内）。\n2. 跑通后再复盘是否扩大投入。`
    : isCritique
      ? `针对「${topicLine}」：我不完全同意把范围一次铺大，上一轮提到的执行风险确实存在；这点上我部分修正为「先小范围试」。补充一点：验收口径要先统一。`
      : `关于「${topicLine}」，我的独立判断是先把核心链路做扎实，理由有两点：一是可控、二是便于验证；最容易被忽视的前提是前置口径要先对齐。`;
  return Promise.resolve({
    text,
    usage: { inputTokens: 120, outputTokens: 80, cacheReadTokens: 0, cacheCreationTokens: 0 },
  });
}

// ---------------------------------------------------------------- 主流程

export interface RunRoundtableInput {
  seed: DeliberateSeed;
  topic: string;
  /** 追问/再辩一轮时承接的上文（只进 prompt，不污染面板上的议题标题） */
  contextText?: string;
  signal?: AbortSignal;
  callModel?: RoundtableCallModel;
  now?: () => number;
}

function errorSpan(e: unknown): SpanError {
  return {
    type: 'api',
    message: e instanceof Error ? e.message : String(e),
    retryable: false,
  };
}

export async function runRoundtable(input: RunRoundtableInput): Promise<AgentRunResult> {
  const now = input.now ?? (() => Date.now());
  const started = now();
  const seed = input.seed;
  const botOrder = seed.botIds
    .map((id) => findBot(id))
    .filter((b): b is BotDef => Boolean(b && b.kind === 'text'));

  if (botOrder.length < 2) {
    throw new Error('圆桌探讨至少需要两位可用的纯文本专员');
  }

  const model = resolveDefaultModel();
  const callModel = input.callModel ?? directAnthropicCall(model);
  // 只在真实默认模型路径（非注入 callModel、非 MOCK）开启只读查证，测试桩与离线验证完全走原路
  const enableFactTools = !input.callModel && process.env.AGENTIA_MOCK !== '1';

  const recorder = new TraceRecorder();
  const rootId = recorder.begin('run', 'superdesk-deliberate', null);
  recorder.setAttribute(rootId, 'model', model);
  recorder.setAttribute(rootId, 'deliberate.id', seed.id);
  recorder.setAttribute(rootId, 'deliberate.participants', seed.botIds.join(','));

  // 构造轮次骨架：先把所有席位摆出来（queued），界面从第一秒就能看到谁要上桌
  const mkRound = (index: number, phase: DeliberationPhase): DeliberationRound => {
    const meta =
      phase === 'propose'
        ? { title: '独立提案', subtitle: '各自独立判断，先不互相带偏' }
        : phase === 'critique'
          ? { title: '交叉质询', subtitle: '看到彼此发言后点名挑错、回应质疑、修正立场' }
          : { title: '中枢定稿', subtitle: '收敛共识，摆清未决分歧，给出下一步' };
    const speakers: Array<{ bot: BotDef; botId: string; name: string; role: string; hue: number }> =
      phase === 'synthesize'
        ? [{ bot: botOrder[0]!, botId: 'assistant', name: '中枢', role: '统筹定稿', hue: 5 }]
        : botOrder.map((b) => ({ bot: b, botId: b.id, name: b.name, role: b.role, hue: b.hue }));
    return {
      index,
      phase,
      title: meta.title,
      subtitle: meta.subtitle,
      speeches: speakers.map((s, i) => ({
        id: `tu_rt_${roundIndexSafe(index)}_${i + 1}`,
        round: index,
        phase,
        botId: s.botId,
        name: s.name,
        role: s.role,
        hue: s.hue,
        ask: '',
        text: null,
        state: 'queued' as const,
        at: started,
        finishedAt: null,
      })),
    };
  };

  const rounds: DeliberationRound[] = [mkRound(1, 'propose')];
  for (let i = 1; i <= seed.critiqueRounds; i++) rounds.push(mkRound(i + 1, 'critique'));
  rounds.push(mkRound(rounds.length + 1, 'synthesize'));

  const view: DeliberationView = {
    id: seed.id,
    topic: input.topic,
    status: 'running',
    roundsPlanned: rounds.length,
    critiqueRounds: seed.critiqueRounds,
    currentRound: 1,
    participants: botOrder.map((b) => ({ botId: b.id, name: b.name, role: b.role, hue: b.hue })),
    rounds,
    finalText: null,
    createdAt: started,
    updatedAt: started,
  };
  sweepDeliberationLive();
  live.set(seed.id, view);

  for (const r of view.rounds) {
    for (const s of r.speeches) {
      const bot = botOrder.find((b) => b.id === s.botId) ?? botOrder[0]!;
      s.ask = buildSpeechPrompt(r.phase, input.topic, bot, botOrder, view.rounds, r.index, botOrder, input.contextText).ask;
    }
  }

  const runOneSpeech = async (round: DeliberationRound, speech: DeliberationSpeech, speakerBot: BotDef | undefined): Promise<void> => {
    const effectiveBot = speakerBot ?? botOrder[0]!;
    const { prompt, ask } = buildSpeechPrompt(
      round.phase,
      input.topic,
      effectiveBot,
      botOrder,
      view.rounds,
      round.index,
      botOrder,
      input.contextText,
    );
    speech.ask = ask;
    speech.state = 'running';
    speech.at = now();
    view.updatedAt = now();

    const useFactLoop = enableFactTools && round.phase !== 'synthesize';
    const system =
      round.phase === 'synthesize'
        ? '你是中枢，用户超级工作台里的统一入口与圆桌主持人。请客观、简洁、负责任地定稿，不和稀泥。'
        : personaSystem(effectiveBot, useFactLoop);
    const maxTokens = round.phase === 'synthesize' ? 2400 : 1800;

    const capSpan = recorder.begin('capability', 'delegate', rootId);
    recorder.setAttribute(capSpan, 'deliberate.round', round.index);
    recorder.setAttribute(capSpan, 'deliberate.phase', round.phase);
    recorder.event(capSpan, 'tool.input', {
      tool: 'delegate',
      tool_use_id: speech.id,
      input: JSON.stringify({ botId: speech.botId, task: ask, round: round.index, phase: round.phase, deliberate: true }),
    });

    try {
      const llmSpan = recorder.begin('llm.turn', `deliberate.${round.phase}`, capSpan);
      recorder.setAttribute(llmSpan, 'model', model);
      let out: CallModelOutput;
      try {
        let factMeta: { sources: string[]; factToolCalls: number } | null = null;
        if (useFactLoop) {
          try {
            const fl = await runFactToolLoop(
              model,
              system,
              prompt,
              maxTokens,
              input.signal ? input.signal : undefined,
            );
            out = fl.out;
            factMeta = { sources: fl.sources, factToolCalls: fl.factToolCalls };
          } catch (factErr) {
            console.warn(`[deliberate] ${speech.name} 只读查证回退为纯文本：`, factErr instanceof Error ? factErr.message : factErr);
            out = await callModel({ system, prompt, maxTokens, ...(input.signal ? { signal: input.signal } : {}) });
            speech.factUnverified = true;
          }
        } else {
          out = await callModel({
            system,
            prompt,
            maxTokens,
            ...(input.signal ? { signal: input.signal } : {}),
          });
        }
        out = { ...out, text: cleanSpeechText(out.text) };
        if (factMeta) {
          recorder.setAttribute(llmSpan, 'factToolCalls', factMeta.factToolCalls);
          if (factMeta.sources.length > 0) speech.sources = factMeta.sources;
        }
      } catch (err) {
        const spanErr = errorSpan(err);
        recorder.end(llmSpan, { status: 'error', error: spanErr });
        throw err;
      }
      recorder.end(llmSpan, { status: 'ok', ...(out.usage ? { usage: out.usage } : {}) });
      recorder.event(capSpan, 'tool.output', {
        tool: 'delegate',
        tool_use_id: speech.id,
        ok: true,
        content: out.text,
      });
      recorder.end(capSpan, { status: 'ok' });

      speech.text = out.text;
      speech.state = 'done';
      speech.finishedAt = now();
      view.updatedAt = speech.finishedAt;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recorder.event(capSpan, 'tool.output', {
        tool: 'delegate',
        tool_use_id: speech.id,
        ok: false,
        content: msg,
      });
      recorder.end(capSpan, { status: 'error', error: errorSpan(err) });
      speech.state = 'failed';
      speech.error = msg;
      speech.finishedAt = now();
      view.updatedAt = speech.finishedAt;
    }
  };

  try {
    for (const round of view.rounds) {
      view.currentRound = round.index;
      view.updatedAt = now();
      if (round.phase === 'synthesize') {
        // 中枢定稿：单独一轮，串行在所有人之后
        const sp = round.speeches[0]!;
        await runOneSpeech(round, sp, undefined);
      } else {
        // 提案轮 / 质询轮：本轮席位并行思考（彼此看到的是上一轮已落定的文本）
        await Promise.all(
          round.speeches.map((sp) => runOneSpeech(round, sp, botOrder.find((b) => b.id === sp.botId))),
        );
      }

      // 如果一整轮提案全部失败，没必要继续往下烧 token
      if (round.phase === 'propose' && round.speeches.every((s) => s.state === 'failed')) {
        const firstErr = round.speeches[0]?.error ?? '模型调用失败';
        throw new Error(`圆桌首轮提案全部失败：${firstErr}`);
      }
    }

    const synth = view.rounds[view.rounds.length - 1]?.speeches[0];
    view.finalText = synth?.text ?? '';
    view.status = view.finalText ? 'succeeded' : 'failed';
    if (!view.finalText) view.error = '定稿没有产出内容';
    view.updatedAt = now();
    sweepDeliberationLive();

    recorder.setAttribute(rootId, 'deliberation', JSON.stringify(view));
    recorder.end(rootId, { status: view.status === 'succeeded' ? 'ok' : 'error' });
    const trace = recorder.snapshot(view.status === 'succeeded' ? 'ok' : 'error');

    return {
      trace,
      stopReason: view.status === 'succeeded' ? 'end_turn' : 'error',
      finalText: view.finalText ?? '',
      iterations: view.rounds.length,
      error: view.status === 'succeeded' ? undefined : { type: 'api', message: view.error ?? '圆桌失败', retryable: false },
      typed: undefined,
      suspendedMessages: undefined,
      pendingApprovals: undefined,
      suspendedReason: undefined,
      wakeAt: undefined,
      eventsDelivered: false,
    } as AgentRunResult;
  } catch (err) {
    view.status = 'failed';
    view.error = err instanceof Error ? err.message : String(err);
    view.updatedAt = now();
    const spanErr = errorSpan(err);
    recorder.setAttribute(rootId, 'deliberation', JSON.stringify(view));
    recorder.end(rootId, { status: 'error', error: spanErr });
    throw err;
  }
}

function roundIndexSafe(n: number): string {
  return String(n);
}
