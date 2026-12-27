/**
 * 有界事件去重器：超容量时淘汰最久未新增的 key，防止长轮询/长连接下内存无限增长。
 */
export class BoundedIdSet {
  private readonly ids = new Set<string>();

  constructor(private readonly maxSize = 2_000) {}

  /** 第一次见到返回 true 并记录；重复 id 返回 false；空 id 恒返回 true（不去重） */
  accept(id: string | undefined | null): boolean {
    if (!id) return true;
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    while (this.ids.size > this.maxSize) {
      const oldest = this.ids.values().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
    return true;
  }
}
