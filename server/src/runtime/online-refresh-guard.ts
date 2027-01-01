/**
 * 线上 Router 刷新补偿守卫：保证「磁盘状态（bots.json / SkillStore）」与「内存中已装配的 Router」最终一致。
 *
 * 解决的问题：此前进化引擎先落盘后调 `refreshOnline()`，失败仅 catch 吞掉并注释「下一轮补重建」，
 * 但下一轮 `guard` 没有状态变化时不会触发重建 —— 于是磁盘已转正/新增，线上菜单仍旧，
 * 新专员甚至因线上根本调不到而 0 调用，随后被静默观察窗误判暂停。
 *
 * 本类以 `pending` 脏标记记录「有未同步到线上 Router 的变更」，后续每次 `flush`（含周期 tick 兜底）
 * 都会重试；成功才清除脏标记，失败一律 `noteDegraded(area, err)` 登记到 `/healthz.degraded`。
 */
import { noteDegraded } from './degrade.js';

export class OnlineRefreshGuard {
  private pending = false;

  constructor(private readonly area: string) {}

  markDirty(): void {
    this.pending = true;
  }

  hasPending(): boolean {
    return this.pending;
  }

  /** 执行一次刷新；失败保持 pending 供后续 tick 重试，不抛异常阻断上层状态机 */
  async flush(refresh: () => Promise<void>): Promise<boolean> {
    if (!this.pending) return true;
    try {
      await refresh();
      this.pending = false;
      return true;
    } catch (e) {
      noteDegraded(this.area, e);
      return false;
    }
  }

  /** 有变更（或已有欠账）时执行刷新 */
  async markAndFlush(refresh: () => Promise<void>): Promise<boolean> {
    this.pending = true;
    return this.flush(refresh);
  }
}
