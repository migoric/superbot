/**
 * 运行中实时可见性与取消传导。
 *
 * 任务运行中 result 尚未生成，框架的 trace 也只在一段 run 结束才落库；这里在应用层
 * 用 runToken（随 blackboard 传入，贯穿主循环、子代理与内部编程循环）实时收集步骤：
 * - 顶层工具（code_agent / screen_*）经 capability 中间件自动记录；
 * - code_agent 内部工具循环（read_file / write_file / run_command…）用 onStep 回调记录；
 * - 只读研究工具（read_text_file / git_changes…）执行时自行上报。
 *
 * 取消时框架 AsyncRunner.cancel 会 abort 本次 run 的 signal；main.ts 监听该 signal 并调用
 * abortChildrenForToken，把内部编程 Agent 的 AbortController 与子进程一并掐掉。
 */
import type { CapabilityMiddleware, ModelClient } from '@migor/agentia';
import { RunContext } from '@migor/agentia';

export interface LiveStep {
  id: string;
  tool: string;
  title: string;
  detail?: string;
  status: 'running' | 'done' | 'failed';
  startedAt: number;
  endedAt?: number;
}

export interface LiveThinkingChunk {
  id: string;
  source: string;
  text: string;
  at: number;
}

export interface LiveStreamSnapshot {
  /** 是否绑定到在途 run 且近期有活动（路由层再结合任务 status 判定是否继续轮询） */
  active: boolean;
  phase: 'thinking' | 'writing' | 'tool';
  /** 主循环当前轮正文增量（工具开始时清空上一轮中间旁白，避免混进最终回答） */
  streamText: string;
  /** 已落定的模型思考块（thinking_delta 在 agentia 适配器中只在 finalMessage 汇总，按回合落定） */
  thinking: LiveThinkingChunk[];
  updatedAt: number;
}

interface RunEntry {
  token: string;
  taskId: string;
  steps: LiveStep[];
  childControllers: Set<AbortController>;
  touchedAt: number;
  streamText: string;
  phase: 'thinking' | 'writing' | 'tool';
  thinking: LiveThinkingChunk[];
  thinkingSeq: number;
}

const byToken = new Map<string, RunEntry>();
const tokenByTask = new Map<string, string>();
let seq = 0;

function touch(e: RunEntry): void {
  e.touchedAt = Date.now();
}

export function currentRunToken(): string | undefined {
  const v = RunContext.current()?.get('runToken');
  return typeof v === 'string' && v ? v : undefined;
}

/** submit 后绑定一次（每次审批续跑复用同一 token，步骤连续累加） */
export function bindRunToken(taskId: string, token: string): RunEntry {
  let e = byToken.get(token);
  if (!e) {
    e = {
      token, taskId, steps: [], childControllers: new Set(), touchedAt: Date.now(),
      streamText: '', phase: 'thinking', thinking: [], thinkingSeq: 0,
    };
    byToken.set(token, e);
  }
  tokenByTask.set(taskId, token);
  sweepLive();
  return e;
}

export function liveStepsFor(taskId: string, limit = 60): LiveStep[] {
  const token = tokenByTask.get(taskId);
  if (!token) return [];
  const e = byToken.get(token);
  if (!e) return [];
  touch(e);
  return e.steps.slice(-limit).map((s) => ({ ...s }));
}

export function taskIdForToken(token: string): string | undefined {
  return byToken.get(token)?.taskId;
}

export function clearLiveSteps(taskId: string): void {
  tokenByTask.delete(taskId);
}

/** 主循环文本增量（经 agentia onText 只接主循环，避免子代理中间稿混入正文） */
export function pushLiveText(token: string | undefined, delta: string): void {
  if (!token || !delta) return;
  const e = byToken.get(token);
  if (!e) return;
  touch(e);
  e.streamText = (e.streamText + delta).slice(-120_000);
  e.phase = 'writing';
}

function beginLiveModelTurn(token: string | undefined): void {
  if (!token) return;
  const e = byToken.get(token);
  if (!e) return;
  touch(e);
  // 新一轮模型请求开始：清掉上一轮/上次尝试残留的正文增量，防止降级重试把两段拼一起
  e.streamText = '';
  if (e.phase !== 'tool') e.phase = 'thinking';
}

function thinkingBlocksOf(msg: unknown): string[] {
  if (!msg || typeof msg !== 'object') return [];
  const content = (msg as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: unknown; thinking?: unknown };
    if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) out.push(b.thinking.trim());
  }
  return out;
}

function pushThinkingChunk(token: string, chunk: LiveThinkingChunk): void {
  const e = byToken.get(token);
  if (!e) return;
  touch(e);
  e.thinking.push(chunk);
  if (e.thinking.length > 16) e.thinking.splice(0, e.thinking.length - 16);
}

function appendThinkingToChunk(token: string, chunkId: string, delta: string): void {
  const e = byToken.get(token);
  if (!e || !delta) return;
  touch(e);
  e.phase = 'thinking';
  const c = e.thinking.find((x) => x.id === chunkId);
  if (c) c.text = (c.text + delta).slice(-8000);
}

function collectThinkingFallback(token: string | undefined, msg: unknown, source: string): void {
  if (!token) return;
  for (const text of thinkingBlocksOf(msg)) {
    pushThinkingChunk(token, { id: `th_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`, source, text: text.slice(0, 8000), at: Date.now() });
  }
}

/** 旁路解析 SSE 字节流中的 thinking_delta（原字节原样透传给 agentia，旁路异常绝不反噬主流） */
function tapAnthropicThinkingSse(body: ReadableStream<Uint8Array>, onThinking: (delta: string) => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(value);
      try {
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          const clean = line.replace(/\r$/, '');
          if (!clean.startsWith('data:')) continue;
          const payload = clean.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          const ev = JSON.parse(payload) as { type?: string; delta?: { type?: string; thinking?: unknown } };
          if (ev?.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta' && typeof ev.delta.thinking === 'string' && ev.delta.thinking) {
            onThinking(ev.delta.thinking);
          }
        }
      } catch {
        // 畸形半截 JSON 跳过即可，与 agentia sse.js 同口径
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/**
 * 包装 ModelClient（不改动 node_modules 包源码）：
 * 1) 思考实时流：agentia 原生 anthropic.js 只在 finalMessage 汇总 thinking、流式过程零回调（实测模型思考 7~8s 界面全黑盒）。
 *    由于 anthropic.js 在 stream() 内**同步**调用 globalThis.fetch 发起首次请求，这里在 try/finally 内做一次同步窗口的 fetch 旁路：
 *    原字节流原封不动透传给 agentia，同时自己切 SSE 实时抽取 thinking_delta 推给 live 面板；finalMessage 落定后再做一次全量校准。
 * 2) 兜底：非 SSE 回落（部分兼容网关忽略 stream:true）或重试（退避后走原 fetch）时，finalMessage 仍会补收思考块。
 * 3) 正文增量由 router 主循环 onText 单独喂入（只含主循环正文，不混入子代理中间稿）。
 */
export function wrapLiveModelClient<T extends ModelClient>(client: T, source = '主专员'): T {
  return {
    messages: {
      stream(params) {
        const token = currentRunToken();
        beginLiveModelTurn(token);
        const origFetch = globalThis.fetch;
        let liveChunkId: string | null = null;
        let liveThinkingChars = 0;
        const onLiveThinking = (delta: string) => {
          if (!token) return;
          if (!liveChunkId) {
            liveChunkId = `th_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
            pushThinkingChunk(token, { id: liveChunkId, source, text: delta.slice(-8000), at: Date.now() });
          } else {
            appendThinkingToChunk(token, liveChunkId, delta);
          }
          liveThinkingChars += delta.length;
        };
        const scopedFetch: typeof fetch = async (input, init) => {
          const res = await origFetch(input, init);
          const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const ct = res.headers.get('content-type') ?? '';
          if (res.ok && urlStr.includes('/v1/messages') && ct.includes('event-stream') && res.body) {
            return new Response(tapAnthropicThinkingSse(res.body, onLiveThinking), {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers,
            });
          }
          return res;
        };
        let inner: ReturnType<ModelClient['messages']['stream']>;
        try {
          globalThis.fetch = scopedFetch;
          inner = client.messages.stream(params);
        } finally {
          globalThis.fetch = origFetch;
        }
        let collected = false;
        return {
          on(event, cb) {
            inner.on(event, cb);
          },
          finalMessage() {
            return inner.finalMessage().then((msg) => {
              if (!collected) {
                collected = true;
                if (liveThinkingChars === 0) {
                  collectThinkingFallback(token, msg, source);
                } else if (liveChunkId) {
                  // 用 finalMessage 完整思考文本校准（覆盖多 thinking 块拼接与 8000 字滚动截断边界）
                  const full = thinkingBlocksOf(msg).join('\n\n').slice(-8000);
                  const e = token ? byToken.get(token) : undefined;
                  const c = e?.thinking.find((x) => x.id === liveChunkId);
                  if (c && e && full && c.text !== full) {
                    c.text = full;
                    touch(e);
                  }
                }
              }
              return msg;
            });
          },
        };
      },
    },
  } as T;
}

export function liveStreamFor(taskId: string): LiveStreamSnapshot {
  const token = tokenByTask.get(taskId);
  if (!token) return { active: false, phase: 'thinking', streamText: '', thinking: [], updatedAt: 0 };
  const e = byToken.get(token);
  if (!e) return { active: false, phase: 'thinking', streamText: '', thinking: [], updatedAt: 0 };
  touch(e);
  const anyToolRunning = e.steps.some((s) => s.status === 'running');
  const phase = anyToolRunning ? 'tool' : e.phase;
  return {
    active: Date.now() - e.touchedAt < 10 * 60_000,
    phase,
    streamText: e.streamText,
    thinking: e.thinking.map((c) => ({ ...c })),
    updatedAt: e.touchedAt,
  };
}

export function startLiveStep(token: string | undefined, tool: string, title: string, detail?: string): string | undefined {
  if (!token) return undefined;
  const e = byToken.get(token);
  if (!e) return undefined;
  touch(e);
  // 进入工具阶段：此前的正文增量多为「我先查一下…」旁白，清掉让 streamText 专注最终成稿
  e.streamText = '';
  e.phase = 'tool';
  const id = `ls_${Date.now().toString(36)}_${++seq}`;
  e.steps.push({ id, tool, title, ...(detail ? { detail: detail.slice(0, 240) } : {}), status: 'running', startedAt: Date.now() });
  if (e.steps.length > 120) e.steps.splice(0, e.steps.length - 120);
  return id;
}

export function finishLiveStep(token: string | undefined, id: string | undefined, ok: boolean, detail?: string): void {
  if (!token || !id) return;
  const e = byToken.get(token);
  if (!e) return;
  touch(e);
  const s = e.steps.find((x) => x.id === id);
  if (!s || s.status !== 'running') return;
  s.status = ok ? 'done' : 'failed';
  s.endedAt = Date.now();
  if (detail && s.tool !== 'code_agent') s.detail = detail.slice(0, 240);
  if (!e.steps.some((x) => x.status === 'running')) e.phase = 'thinking';
}

export function childSignalForRun(token: string | undefined): AbortSignal | undefined {
  if (!token) return undefined;
  const e = byToken.get(token);
  if (!e) return undefined;
  touch(e);
  const ac = new AbortController();
  e.childControllers.add(ac);
  ac.signal.addEventListener('abort', () => e.childControllers.delete(ac), { once: true });
  return ac.signal;
}

export function abortChildrenForToken(token: string | undefined): void {
  if (!token) return;
  const e = byToken.get(token);
  if (!e) return;
  for (const ac of e.childControllers) {
    try {
      ac.abort();
    } catch {
      /* ignore */
    }
  }
}

export function abortChildrenForTask(taskId: string): void {
  abortChildrenForToken(tokenByTask.get(taskId));
}

function sweepLive(): void {
  const cutoff = Date.now() - 30 * 60_000;
  for (const [t, e] of byToken) {
    if (e.touchedAt < cutoff && e.childControllers.size === 0) {
      byToken.delete(t);
      if (tokenByTask.get(e.taskId) === t) tokenByTask.delete(e.taskId);
    }
  }
}

function summaryInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  if (typeof o.cwd === 'string' && typeof o.task === 'string') return `${o.cwd} · ${o.task}`;
  if (typeof o.task === 'string') return o.task;
  if (typeof o.why === 'string') return o.why;
  if (typeof o.question === 'string') return o.question;
  if (typeof o.brief === 'string') return o.brief;
  if (typeof o.text === 'string') return o.text;
  if (typeof o.path === 'string') return o.path;
  return '';
}

const TRACKED_TOP_TOOLS: Record<string, string> = {
  code_agent: '编程任务执行',
  screen_snapshot: '读取 Mac 屏幕界面',
  screen_click: '点击界面元素',
  screen_set_text: '在输入框写入文本',
  researcher: '调研专员正在分析与推理',
  writer: '写作专员正在组织正文',
  translator: '翻译专员正在翻译润色',
  delegate: '专员正在处理交付',
};

/** 追踪顶层重工具与子代理整体阶段（思考间隙也有明确进度）；子代理内部只读工具步骤由 research-tools 自报 */
export function liveStepMiddleware(): CapabilityMiddleware {
  return async (call, next) => {
    const title = TRACKED_TOP_TOOLS[call.capability.name];
    if (!title) return next();
    const token = currentRunToken();
    const detail = summaryInput(call.input);
    const id = startLiveStep(token, call.capability.name, title, detail);
    try {
      const out = await next();
      finishLiveStep(token, id, true);
      return out;
    } catch (e) {
      finishLiveStep(token, id, false, e instanceof Error ? e.message : String(e));
      throw e;
    }
  };
}
