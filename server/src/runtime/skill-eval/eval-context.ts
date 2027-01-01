/**
 * 技能沙盒评测的异步调用链上下文（AsyncLocalStorage）：
 *
 * 线上服务在评测进行期间仍会正常承接用户的真实派活。若像离线脚本那样全局替换 skillCatalog() 单例，
 * 真实任务会在评测窗口内读到临时评测目录。这里把「本次 run 使用的技能目录 + 内存世界」绑定到
 * 单次 app.run 的异步调用链上：评测链内读到隔离目录与隔离内存世界，并发真实任务完全不受影响。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { SkillCatalog } from '../../tools/skill-catalog.js';
import { WorldState } from './world.js';

export interface SkillEvalRunContext {
  readonly catalog: SkillCatalog;
  readonly world: WorldState;
}

const storage = new AsyncLocalStorage<SkillEvalRunContext>();

export function runWithSkillEvalContext<T>(ctx: SkillEvalRunContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

export function currentSkillEvalCatalog(): SkillCatalog | undefined {
  return storage.getStore()?.catalog;
}

/** 当前调用链的沙盒世界；非评测上下文兜底新建临时实例（不会泄漏到其它 run） */
export function currentEvalWorld(): WorldState {
  return storage.getStore()?.world ?? new WorldState();
}
