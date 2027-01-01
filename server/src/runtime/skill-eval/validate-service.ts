/**
 * 手艺沙盒验证进程内协调器（非全局单例，由路由闭包实例化）：
 * - 同一 skillId 防重入：并发重复点击直接复用同一次在跑的 Promise，不重复消耗模型 token；
 * - 全进程并发手艺验证数上限（默认 2），超出返回带 status=409 的业务错误供 HTTP 层转译；
 * - 验证完成后把报告写回传入的 SkillStore（不写全局 runtime()，满足依赖注入与测试隔离要求）。
 */
import type { SkillStore, SkillValidationReport, EvolvingSkill } from '../skill-store.js';
import { validateSkillWithHarness, type HarnessVerifyDeps } from './harness-verify.js';

export class SkillValidationBusyError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'SkillValidationBusyError';
  }
}

export class SkillValidationRunner {
  private readonly inFlight = new Map<string, Promise<SkillValidationReport>>();
  private readonly maxConcurrent: number;

  constructor(opts: { maxConcurrent?: number } = {}) {
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 2);
  }

  isRunning(skillId: string): boolean {
    return this.inFlight.has(skillId);
  }

  run(input: {
    skill: EvolvingSkill;
    content: string;
    records: Array<Record<string, unknown>>;
    store: SkillStore;
    deps?: HarnessVerifyDeps;
  }): Promise<SkillValidationReport> {
    const existing = this.inFlight.get(input.skill.id);
    if (existing) return existing;
    if (this.inFlight.size >= this.maxConcurrent) {
      return Promise.reject(new SkillValidationBusyError('已有其它手艺正在进行沙盒回放验证，请等当前验证完成后再试'));
    }
    const task = validateSkillWithHarness(
      { skill: input.skill, content: input.content, records: input.records, store: input.store },
      input.deps ?? {},
    )
      .then((report) => {
        input.store.setValidation(input.skill.id, report);
        return report;
      })
      .finally(() => {
        this.inFlight.delete(input.skill.id);
      });
    this.inFlight.set(input.skill.id, task);
    return task;
  }
}
