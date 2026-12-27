/**
 * 对外双向通道（IM/消息平台）共用契约。
 * 每个平台分两层：
 * - Transport：只负责协议连接、收发消息、回调事件（飞书 WSS / Telegram MTProto / Telegram Bot HTTP）；
 * - Channel：只负责绑定白名单、指令解析、派活与审批桥接、结果推送，不感知底层网络协议细节。
 */
import type { TaskRecord } from '@migor/agentia';

export type ChannelConnState = 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'error' | 'stopped';

/** Channel 与后端核心（DispatchService / Runner）之间的唯一依赖接口 */
export interface ChannelBridgeDeps {
  submitTask(
    task: string,
    opts: { source: string; spaceId?: string; idempotencyKey?: string; extraContext?: string },
  ): Promise<TaskRecord & { coalesced: boolean }>;
  listTasks(): Promise<Array<Record<string, unknown>>>;
  pollTask(taskId: string): Promise<TaskRecord | undefined>;
  approveTask(
    taskId: string,
    decisions: Record<string, { approved: boolean; reason?: string }>,
    opts: { decidedBy: string },
  ): Promise<TaskRecord>;
  cancelTask?(taskId: string): Promise<void>;
}

/** 测试或未初始化时的空桥接依赖（可读写配置，派活/审批提示未就绪） */
export function createUnavailableBridgeDeps(): ChannelBridgeDeps {
  return {
    submitTask: async () => { throw new Error('后端派活服务尚未就绪'); },
    listTasks: async () => [],
    pollTask: async () => undefined,
    approveTask: async () => { throw new Error('后端审批服务尚未就绪'); },
  };
}
