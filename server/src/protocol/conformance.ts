/**
 * 服务端响应 DTO 编译期对齐适配器：让服务端产出的载荷直接按 canonical dto.ts 类型检查。
 */
import type { Board } from './dto.js';

export function toBoardSummary(input: { total: number; filteredTotal: number; inFlight: number; needsAction: number }): NonNullable<Board['summary']> {
  return {
    total: input.total,
    filteredTotal: input.filteredTotal,
    inFlight: input.inFlight,
    needsAction: input.needsAction,
  };
}
