/**
 * 把 `code_agent` 工具执行时的 ToolRunContext（含父 run 共享 recorder / maxTotalTokens）
 * 暂存到 RunContext 黑板，供内置编程循环在结束后清理——让内层 llm.turn 记进同一任务 trace 与账单。
 */
import { RunContext, type CapabilityMiddleware } from '@migor/agentia';

export const CODE_AGENT_TOOL_CTX_KEY = 'codeAgentToolCtx';

export function createCodeAgentContextMiddleware(): CapabilityMiddleware {
  return async (call, next) => {
    if (call.capability.name !== 'code_agent' || !call.ctx) return next();
    const rc = RunContext.current();
    if (!rc) return next();
    rc.set(CODE_AGENT_TOOL_CTX_KEY, call.ctx);
    try {
      return await next();
    } finally {
      rc.delete(CODE_AGENT_TOOL_CTX_KEY);
    }
  };
}
