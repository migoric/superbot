/**
 * 状态层跨模块惰性端口（解循环依赖专用，自身零运行时依赖）。
 *
 * 设计原则：
 * - 只有 board-store（聚合层）静态 import 各业务 store；业务 store / collab 不再反向 import board-store 或桶文件 store.ts，
 *   而是通过本端口的惰性代理在事件回调 / effect / computed 执行期取用 board-store 方法或 signal（类型由 `typeof import` 完整保留、运行时零 import 边）。
 * - task-actions 的 redispatch 由 settings-store 按需调用，同样经本端口转发，避免 settings → actions → dispatch → settings 循环。
 */
export type BoardExports = typeof import("./board/board-store");
export type TaskActionsExports = Pick<typeof import("./board/task-actions"), "redispatch">;

let boardExports: Partial<BoardExports> | null = null;
let actionsExports: Partial<TaskActionsExports> | null = null;

export function registerBoardExports(mod: BoardExports): void {
  boardExports = mod;
}

export function registerTaskActionsExports(mod: TaskActionsExports): void {
  actionsExports = mod;
}

export function boardExportsOrThrow(): BoardExports {
  if (!boardExports) throw new Error("board-store 尚未初始化完成（store-bus 惰性端口不可提前同步读取）");
  return boardExports as BoardExports;
}

/** 生成与目标导出同类型的惰性代理：支持函数调用、signal 调用、signal.set/.update 属性访问 */
export function lazyBoard<K extends keyof BoardExports>(key: K): BoardExports[K] {
  const stub = (...args: unknown[]): unknown => {
    const target = boardExportsOrThrow()[key];
    if (typeof target !== "function") throw new Error(`store-bus.${String(key)} 不是可调用函数`);
    return (target as (...a: unknown[]) => unknown).apply(boardExportsOrThrow(), args);
  };
  return new Proxy(stub, {
    apply(_t, _thisArg, argArray: unknown[]) {
      const target = boardExportsOrThrow()[key];
      return (target as (...a: unknown[]) => unknown).apply(boardExportsOrThrow(), argArray);
    },
    get(_t, prop: PropertyKey) {
      const target = boardExportsOrThrow()[key] as unknown;
      if (target === null || target === undefined) return undefined;
      const value = (target as Record<PropertyKey, unknown>)[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(_t, prop: PropertyKey, value: unknown) {
      const target = boardExportsOrThrow()[key] as unknown;
      if (target === null || target === undefined) return false;
      (target as Record<PropertyKey, unknown>)[prop] = value;
      return true;
    },
  }) as unknown as BoardExports[K];
}

export function lazyRedispatch(...args: Parameters<TaskActionsExports["redispatch"]>): ReturnType<TaskActionsExports["redispatch"]> {
  if (!actionsExports?.redispatch) throw new Error("task-actions 尚未初始化完成（redispatch 惰性端口不可提前同步调用）");
  return (actionsExports.redispatch as TaskActionsExports["redispatch"])(...args);
}
