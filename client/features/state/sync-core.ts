/**
 * 同步代次（epoch）与在途互斥的纯状态机（零依赖，任何 store 可引用而不会形成循环依赖）。
 *
 * - 切换后端地址 / 切换协作空间时调用 bumpSyncEpoch()：代次递增，旧代次的慢响应回来后一律丢弃，
 *   绝不把 A 空间的数据写进 B 空间；
 * - 同代次刷新共用一条在途互斥：进行中再次触发只登记 rerun，结束后补跑一次；
 *   旧代次请求挂起时不阻塞新代次立即发起刷新。
 */

let epoch = 0;
const activeEpochs = new Set<number>();
let rerun = false;

export function currentSyncEpoch(): number {
  return epoch;
}

export function isSyncEpochCurrent(value: number): boolean {
  return value === epoch;
}

/** 递增代次并作废旧代次的待补跑标记 */
export function bumpSyncEpoch(): number {
  epoch += 1;
  rerun = false;
  return epoch;
}

export interface SyncFlight {
  epoch: number;
  /** true 表示同代次已有请求在途，本次调用不发起新请求（已登记结束后补跑一次） */
  joined: boolean;
}

export function beginSyncFlight(): SyncFlight {
  const current = epoch;
  if (activeEpochs.has(current)) {
    rerun = true;
    return { epoch: current, joined: true };
  }
  activeEpochs.add(current);
  return { epoch: current, joined: false };
}

/** 结束一次在途请求；返回 true 表示期间有被合并的同代次触发，调用方应补跑一次 */
export function endSyncFlight(value: number): boolean {
  activeEpochs.delete(value);
  if (rerun) {
    rerun = false;
    return true;
  }
  return false;
}

/** 测试用：清空代次与在途状态 */
export function resetSyncCoreForTest(): void {
  epoch = 0;
  activeEpochs.clear();
  rerun = false;
}
