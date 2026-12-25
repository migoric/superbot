/**
 * 单次派活的显式路由决策契约（持久化在 blackboard.routeDecision）。
 *
 * 收敛前：硬路由、圆桌、点名专员、code_agent 参数覆盖分散在 prompt 文本片段、
 * blackboard.codeOpts、blackboard.codeHardRoute 等多个通道里，排查「为什么这样派」要对多处。
 * 现在 DispatchService 统一产出本结构，工具层与验收层优先读 routeDecision，
 * 旧字段 codeOpts / codeHardRoute 仅保留作历史任务与外部测试兼容。
 */
import type { CodeOptsInput } from './task-input.js';

export type DispatchKind = 'deliberate' | 'code' | 'target' | 'router';

export interface DispatchRouteDecision {
  kind: DispatchKind;
  /** 是否命中代码确定性硬路由 */
  hardCode: boolean;
  /** 统一后的编程参数（硬路由参数与显式 codeOpts 合并后的最终生效值） */
  codeOpts?: CodeOptsInput;
  /** 显式点名或解析出的目标专员 id（未点名则缺省） */
  botId?: string;
  /** 承接链 contextId */
  contextId: string;
  /** 决策来源说明（如 hard_route:<reason> / explicit_target / deliberate / router_default） */
  reason: string;
  /** 依次执行过的流水线阶段名（用于可观测与排障回放） */
  stages: string[];
}
