/**
 * 降级登记表：可恢复失败不再静默吞掉。
 *
 * 设计原则：
 * - 后台旁路（落盘、通知、自动学习、计量、GC、外部通道 tick）失败不应阻断主流程，但必须可见；
 * - 每处 catch 用 noteDegraded(area, err) 登记：首次出现打印一条告警，之后只累计次数，
 *   由 /healthz 的 degraded 字段对外暴露，避免「某条能力悄悄停摆只能靠翻日志」；
 * - 只保存在内存（进程重启清零），不写盘——它衡量的是当前进程的健康态，不是审计流水。
 */
export interface DegradedEntry {
  area: string;
  count: number;
  lastAt: number;
  lastMessage: string;
}

const MAX_AREAS = 40;

interface InternalEntry extends DegradedEntry {
  /** 单调递增的触碰序号：同一毫秒内多次登记时用于稳定排序 */
  seq: number;
}

const entries = new Map<string, InternalEntry>();
let touchSeq = 0;

function describe(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (err === undefined || err === null) return '';
  return String(err);
}

export function noteDegraded(area: string, err: unknown): void {
  const message = describe(err).slice(0, 240);
  const prev = entries.get(area);
  if (prev) {
    prev.count += 1;
    prev.lastAt = Date.now();
    prev.lastMessage = message;
    prev.seq = ++touchSeq;
    return;
  }
  entries.set(area, { area, count: 1, lastAt: Date.now(), lastMessage: message, seq: ++touchSeq });
  // 防无界：超出上限时淘汰最久未更新的条目
  if (entries.size > MAX_AREAS) {
    let oldestKey: string | null = null;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [key, entry] of entries) {
      if (entry.lastAt < oldestAt) {
        oldestAt = entry.lastAt;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) entries.delete(oldestKey);
  }
  console.warn(`[degraded] ${area}：${message}`);
}

export interface DegradedSnapshot {
  /** 已登记的降级域数量 */
  areas: number;
  /** 本次进程启动以来登记的降级总次数 */
  total: number;
  entries: DegradedEntry[];
}

export function degradedSnapshot(): DegradedSnapshot {
  const list = [...entries.values()]
    .sort((a, b) => b.lastAt - a.lastAt || b.seq - a.seq)
    .map(({ area, count, lastAt, lastMessage }) => ({ area, count, lastAt, lastMessage }));
  return {
    areas: list.length,
    total: list.reduce((sum, e) => sum + e.count, 0),
    entries: list,
  };
}

export function resetDegradedForTest(): void {
  entries.clear();
  touchSeq = 0;
}
