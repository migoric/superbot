import { taskMetaView } from './task-meta.js';
import { liveStepsFor } from './live.js';
import { getRemoteNotify } from '../settings/settings.js';
import { decideDelivery } from '../runtime/output-gate.js';

/**
 * 看板/列表视图投影：附加任务元信息（置顶、归档、自定义标题、contextId、实时步骤），
 * 并在 /board 列表模式下剥离重型 trace、suspendedMessages 与超长内联内容。
 * 纯函数、不触碰 store 或网络；/tasks/:id 全量详情由 stripResultTrace=false 保持原契约。
 */
export function withTaskMeta(record: Record<string, unknown>): Record<string, unknown> {
  const out = { ...record };
  const id = String(record.taskId ?? '');
  Object.assign(out, taskMetaView(id));
  const spec = record.spec as { options?: { blackboard?: Record<string, unknown> }; source?: string } | undefined;
  const cid = spec?.options?.blackboard?.contextId;
  if (typeof cid === 'string' && cid) out.contextId = cid;
  const bb = spec?.options?.blackboard;
  if (!out.contextId && cid === undefined && id) out.contextId = id;
  if (Array.isArray(bb?.acceptanceCriteria)) {
    out.acceptanceCriteria = bb.acceptanceCriteria.filter((x): x is string => typeof x === 'string').slice(0, 4);
  }
  if (typeof bb?.taskText === 'string' && bb.taskText) out.taskText = bb.taskText;
  if (bb?.quiet === true) out.quiet = true;
  if (typeof bb?.taskSource === 'string' && bb.taskSource) out.taskSource = bb.taskSource;
  if (bb?.codeOpts && typeof bb.codeOpts === 'object') out.codeOpts = bb.codeOpts;
  const status = String(record.status ?? '');
  const kind =
    status === 'suspended' && record.suspendedReason !== 'timer'
      ? 'approval'
      : status === 'failed'
        ? 'failed'
        : status === 'cancelled'
          ? 'cancelled'
          : status === 'succeeded'
            ? 'done'
            : null;
  if (kind) {
    const decision = decideDelivery({
      kind,
      events: getRemoteNotify().events,
      quiet: bb?.quiet === true,
    });
    out.deliveryLevel = decision.level;
  }
  if (typeof spec?.source === 'string') out.source = spec.source;
  if (record.status === 'queued' || record.status === 'running' || record.status === 'suspended') {
    out.liveSteps = liveStepsFor(id);
  }
  return out;
}

export function stripTraceForView(record: Record<string, unknown>, stripResultTrace = false): Record<string, unknown> {
  const out = withTaskMeta(record);
  if (Array.isArray(out.trace)) out.trace = `[${(out.trace as unknown[]).length} spans]`;
  if (stripResultTrace) {
    const result = out.result as Record<string, unknown> | undefined;
    if (result && typeof result === 'object') {
      const rest = { ...result };
      delete rest.trace;
      delete rest.suspendedMessages;
      out.result = rest;
    }
    const spec = out.spec as { messages?: Array<{ role?: string; content?: unknown }>; options?: { blackboard?: Record<string, unknown> } } | undefined;
    let nextSpec = spec ? { ...spec } : undefined;
    if (nextSpec?.options?.blackboard && 'attachmentInputs' in nextSpec.options.blackboard) {
      const restBb = { ...nextSpec.options.blackboard };
      delete restBb.attachmentInputs;
      nextSpec = { ...nextSpec, options: { ...nextSpec.options, blackboard: restBb } };
    }
    if (nextSpec && Array.isArray(nextSpec.messages)) {
      nextSpec = {
        ...nextSpec,
        messages: nextSpec.messages.map((m) => {
          if (typeof m.content === 'string' && m.content.length > 4000) {
            return { ...m, content: `${m.content.slice(0, 4000)}…` };
          }
          if (Array.isArray(m.content)) {
            return {
              ...m,
              content: m.content.map((b) => {
                if (b && typeof b === 'object') {
                  const blk = b as Record<string, unknown>;
                  if (blk.type === 'text' && typeof blk.text === 'string' && blk.text.length > 4000) {
                    return { ...blk, text: `${blk.text.slice(0, 4000)}…` };
                  }
                  if (blk.type === 'tool_result' && typeof blk.content === 'string' && blk.content.length > 1200) {
                    return { ...blk, content: `${blk.content.slice(0, 1200)}…` };
                  }
                }
                return b;
              }),
            };
          }
          return m;
        }),
      };
    }
    if (nextSpec) out.spec = nextSpec;
  }
  return out;
}
