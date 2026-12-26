/**
 * `wait_until`：基于 agentia durable timer（ctx.deferUntil）的时间挂起工具。
 *
 * 解决的问题与防自循环设计：
 * - 挂起醒来后引擎会**重跑**这一批工具。若 `afterSeconds` 每次重跑都重新算 `Date.now() + N`，会永远往后推、永远睡不醒。
 * - 这里把首次计算的绝对目标时刻按「任务 runToken + 参数」哈希键落盘持久化（timer-waits.json）：
 *   - 首次执行：记录目标时刻并调用 `ctx.deferUntil(targetMs)`；
 *   - 重跑且已到点：清除记录，正常返回文本（工具结果闭合后引擎继续调模型）；
 *   - 重跑但未到点：说明是被 `signalTask` 外部事件**提前叫醒**（正常到期扫描不会提前捞它）——同样清除记录并正常返回，
 *     引擎接着把暂存在 pendingEvents 里的外部事件注入消息流，模型立刻处理事件。
 * - 要求模型单独调用本工具（不与其他写操作工具同回合），避免整批重跑导致副作用重复。
 */
import { Tool, RunContext, type ToolRunContext } from '@migor/agentia';
import { createHash } from 'node:crypto';
import { readJsonFileSafe, writeJsonAtomic } from '../runtime/safe-json.js';
import { siblingDataPath } from '../paths.js';

interface TimerWaitEntry { targetMs: number; createdAt: number }

const MAX_WAIT_MS = 7 * 24 * 60 * 60 * 1_000; // 最长 7 天
let memMap: Record<string, TimerWaitEntry> = {};

function file(): string {
  return siblingDataPath('SUPERDESK_TIMER_WAITS_FILE', 'timer-waits.json');
}

function readMap(): Record<string, TimerWaitEntry> {
  const f = file();
  if (f === ':memory:') return { ...memMap };
  const res = readJsonFileSafe(f);
  const raw = res.ok && res.raw && typeof res.raw === 'object' ? (res.raw as { waits?: Record<string, TimerWaitEntry> }).waits : undefined;
  return raw && typeof raw === 'object' ? { ...raw } : {};
}

function writeMap(map: Record<string, TimerWaitEntry>): void {
  memMap = { ...map };
  const f = file();
  if (f === ':memory:') return;
  writeJsonAtomic(f, { version: 1, waits: map });
}

function pruneExpired(map: Record<string, TimerWaitEntry>, now: number): Record<string, TimerWaitEntry> {
  const out: Record<string, TimerWaitEntry> = {};
  const entries = Object.entries(map).filter(([, v]) => now - v.createdAt < MAX_WAIT_MS);
  // 最多保留 300 条，防异常刷爆小文件
  entries.sort((a, b) => b[1].createdAt - a[1].createdAt);
  for (const [k, v] of entries.slice(0, 300)) out[k] = v;
  return out;
}

function waitKey(reason: string, afterSeconds: number | undefined, wakeAtIso: string | undefined): string {
  const rc = RunContext.current();
  const runToken = rc?.get('runToken');
  const contextId = rc?.get('contextId');
  const seed = JSON.stringify({ runToken: String(runToken ?? ''), contextId: String(contextId ?? ''), reason, afterSeconds: afterSeconds ?? null, wakeAtIso: wakeAtIso ?? '' });
  return createHash('sha256').update(seed).digest('hex').slice(0, 32);
}

export class TimerTools {
  @Tool({
    name: 'wait_until',
    description:
      '让当前任务原地「睡到某个时刻再接着干」（durable timer）：睡眠期间不占并发槽、不消耗模型 token，进程重启后也不会丢。适合「半小时后再看一眼状态」「明早 9 点提醒我/检查报表」或「等外部系统回调再继续」。若期间收到外部事件（如 webhook 回调）可被提前叫醒。用法纪律：① 时刻必须在将来（afterSeconds 建议 10–86400，或给未来的 wakeAtIso）；② 本回合请【单独】调用本工具，不要与其他写文件/发消息等副作用工具放在同一回合（睡醒后同批工具会重跑）。',
    schema: {
      type: 'object',
      properties: {
        afterSeconds: { type: 'number', description: '从现在起等待多少秒后醒来（5–604800 秒，即最长 7 天）' },
        wakeAtIso: { type: 'string', description: '可选：直接指定醒来的绝对时刻 ISO 字符串（如 2026-12-27T09:00:00+08:00），优先于 afterSeconds' },
        reason: { type: 'string', description: '为什么需要等到这个时刻（简短说明，用户可见）' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async wait_until(
    input: { afterSeconds?: number; wakeAtIso?: string; reason: string },
    ctx?: ToolRunContext,
  ): Promise<string> {
    if (!ctx?.deferUntil) throw new Error('当前运行宿主不支持时间挂起（缺少 deferUntil 上下文）');
    const reason = String(input.reason ?? '').trim().slice(0, 200);
    if (!reason) throw new Error('reason 不能为空：说明在等什么');
    const now = Date.now();
    const key = waitKey(reason, input.afterSeconds, input.wakeAtIso);
    const map = pruneExpired(readMap(), now);
    const existing = map[key];

    if (existing) {
      delete map[key];
      writeMap(map);
      const nowIso = new Date(now).toISOString();
      if (now >= existing.targetMs - 1_000) {
        return `等待时间已到（原定 ${new Date(existing.targetMs).toISOString()}，实际唤醒 ${nowIso}）。请继续执行你原本等待后要做的事（如需查询外部状态就调用相应工具检查），然后给用户一个简短交代。`;
      }
      return `任务在 ${nowIso} 被外部事件提前叫醒（原定睡到 ${new Date(existing.targetMs).toISOString()}）。请查看紧随本条之后注入的外部事件内容，结合事件结果继续处理；若条件尚未满足，可以重新单独调用 wait_until 睡到下一次目标时刻。`;
    }

    let targetMs: number;
    if (input.wakeAtIso && input.wakeAtIso.trim()) {
      targetMs = Date.parse(input.wakeAtIso.trim());
      if (!Number.isFinite(targetMs)) throw new Error(`wakeAtIso 不是合法的 ISO 时间：${input.wakeAtIso}`);
    } else {
      const sec = Number(input.afterSeconds);
      if (!Number.isFinite(sec) || sec < 5 || sec > MAX_WAIT_MS / 1_000) {
        throw new Error(`afterSeconds 必须在 5 到 ${MAX_WAIT_MS / 1_000}（7 天）之间`);
      }
      targetMs = now + Math.floor(sec * 1_000);
    }
    if (targetMs <= now + 1_000) throw new Error('指定时刻必须比当前时间晚至少 1 秒（目标时刻已过期，请重新估算时间）');
    if (targetMs - now > MAX_WAIT_MS) targetMs = now + MAX_WAIT_MS;

    map[key] = { targetMs, createdAt: now };
    writeMap(map);
    ctx.deferUntil(targetMs);
    return `已请求挂起到 ${new Date(targetMs).toISOString()}`;
  }
}
