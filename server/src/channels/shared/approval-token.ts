import { randomBytes } from 'node:crypto';

/**
 * 审批按钮回调 token → taskId 映射：
 * 避免把完整 taskId 塞进 callback_data（部分平台有字节长度上限），同时自动清理过期与超量项。
 */
export class ApprovalTokenStore {
  private readonly tokens = new Map<string, { taskId: string; at: number }>();

  constructor(
    private readonly ttlMs = 24 * 3600_000,
    private readonly maxSize = 800,
  ) {}

  private prune(): void {
    const now = Date.now();
    for (const [k, v] of this.tokens) {
      if (now - v.at > this.ttlMs) this.tokens.delete(k);
    }
    while (this.tokens.size > this.maxSize) {
      const k = this.tokens.keys().next().value;
      if (k === undefined) break;
      this.tokens.delete(k);
    }
  }

  register(taskId: string): string {
    this.prune();
    const token = randomBytes(5).toString('hex');
    this.tokens.set(token, { taskId, at: Date.now() });
    return token;
  }

  get(token: string): string | undefined {
    const v = this.tokens.get(token);
    if (!v) return undefined;
    if (Date.now() - v.at > this.ttlMs) {
      this.tokens.delete(token);
      return undefined;
    }
    return v.taskId;
  }

  delete(token: string): void {
    this.tokens.delete(token);
  }
}
