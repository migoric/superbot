/**
 * 同步代次状态机（features/state/sync-core.ts）纯单测：
 * - 代次递增后旧代次响应判定为过期；
 * - 同代次在途互斥：重复触发只登记补跑，结束后返回 true 且只补跑一次；
 * - 代次切换会作废旧代次的补跑标记（旧请求结束不补跑）；
 * - 旧代次未结束时新代次可立即发起（不被旧代次阻塞）。
 */
import { expect, test } from "nsh/test";
import {
  beginSyncFlight,
  bumpSyncEpoch,
  currentSyncEpoch,
  endSyncFlight,
  isSyncEpochCurrent,
  resetSyncCoreForTest,
} from "../features/state/sync-core";

test("sync-core：同代次在途合并与补跑一次", () => {
  resetSyncCoreForTest();
  const first = beginSyncFlight();
  expect(first.joined).toBe(false);
  const second = beginSyncFlight();
  expect(second.joined).toBe(true);
  expect(second.epoch).toBe(first.epoch);
  expect(endSyncFlight(first.epoch)).toBe(true);
  // 补跑已消费，不再继续补
  expect(endSyncFlight(first.epoch)).toBe(false);
});

test("sync-core：代次递增丢弃旧代次并作废旧补跑标记", () => {
  resetSyncCoreForTest();
  const old = beginSyncFlight();
  expect(isSyncEpochCurrent(old.epoch)).toBe(true);
  // 旧代次在途时又被触发一次（登记补跑）
  expect(beginSyncFlight().joined).toBe(true);
  const nextEpoch = bumpSyncEpoch();
  expect(nextEpoch).toBe(old.epoch + 1);
  expect(isSyncEpochCurrent(old.epoch)).toBe(false);
  expect(currentSyncEpoch()).toBe(nextEpoch);
  // 新代次不被旧代次阻塞，可立即发起
  const next = beginSyncFlight();
  expect(next.joined).toBe(false);
  expect(next.epoch).toBe(nextEpoch);
  // 旧代次结束时不应触发补跑
  expect(endSyncFlight(old.epoch)).toBe(false);
  expect(endSyncFlight(next.epoch)).toBe(false);
});

test("sync-core：代次切换后新代次同样受在途互斥保护", () => {
  resetSyncCoreForTest();
  bumpSyncEpoch();
  const a = beginSyncFlight();
  expect(a.joined).toBe(false);
  expect(beginSyncFlight().joined).toBe(true);
  expect(endSyncFlight(a.epoch)).toBe(true);
});
