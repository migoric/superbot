/**
 * 对外通道装配（飞书 / Telegram 个人账号 / Telegram Bot 三套通道）：
 * - 一次构建三通道共享的 ChannelBridgeDeps（原 main.ts 里重复写了三份同样的桥接对象）；
 * - 统一 init + restart（默认关闭零外部网络行为，只有用户在设置里启用后才连）；
 * - 统一提供后台 tick 任务定义与停机清理入口，通道间互不 import。
 */
import type { AsyncRunner } from '@migor/agentia';
import type { DispatchService } from '../tasks/dispatch-service.js';
import type { BackgroundJobSpec } from '../runtime/lifecycle.js';
import { noteDegraded } from '../runtime/degrade.js';
import { taskViewsOf } from '../tasks/task-view.js';
import { abortChildrenForTask } from '../tasks/live.js';
import { getFeishuChannel, initFeishuChannel } from './feishu/index.js';
import {
  getTelegramBotChannel,
  getTelegramChannel,
  initTelegramBotChannel,
  initTelegramChannel,
} from './telegram/index.js';
import type { ChannelBridgeDeps } from './shared/types.js';

export interface ChannelWiringDeps {
  dispatch: Pick<DispatchService, 'submitTask'>;
  runner: AsyncRunner;
}

/** 通道与后端核心之间的唯一桥接对象：三套通道共用同一份，避免接线漂移 */
export function buildChannelBridge(deps: ChannelWiringDeps): ChannelBridgeDeps {
  const { dispatch, runner } = deps;
  return {
    submitTask: (task, opts) => dispatch.submitTask(task, opts),
    listTasks: async () => taskViewsOf(await runner.list()),
    pollTask: async (id) => runner.poll(id),
    approveTask: (id, decisions, opts) => runner.approve(id, decisions, opts),
    cancelTask: async (id) => {
      try {
        await runner.cancel(id);
      } catch (e) {
        // 409 = 任务已终态/不可取消，视为幂等成功
        if ((e as { status?: number })?.status !== 409) throw e;
      }
      abortChildrenForTask(id);
    },
  };
}

/** 初始化并重启三套通道（仅当设置里已启用且凭证就绪时才会真正建立连接） */
export function startChannels(deps: ChannelWiringDeps): void {
  const bridge = buildChannelBridge(deps);
  initFeishuChannel(bridge);
  void getFeishuChannel()
    .restart()
    .catch((e) => noteDegraded('channel:feishu-restart', e));
  initTelegramChannel(bridge);
  void getTelegramChannel()
    .restart()
    .catch((e) => noteDegraded('channel:telegram-account-restart', e));
  initTelegramBotChannel(bridge);
  void getTelegramBotChannel()
    .restart()
    .catch((e) => noteDegraded('channel:telegram-bot-restart', e));
}

function safeTick(name: string, tick: () => Promise<void>): () => Promise<void> {
  return async () => {
    try {
      await tick();
    } catch (e) {
      noteDegraded(name, e);
    }
  };
}

/** 三套通道的后台同步任务（连接状态巡检 / 重连 / 定时推送） */
export function channelBackgroundJobs(): BackgroundJobSpec[] {
  return [
    {
      name: 'feishu-channel-sync',
      intervalMs: 5_000,
      run: safeTick('channel:feishu-tick', () => getFeishuChannel().tick()),
    },
    {
      name: 'telegram-channel-sync',
      intervalMs: 5_000,
      run: safeTick('channel:telegram-account-tick', () => getTelegramChannel().tick()),
    },
    {
      name: 'telegram-bot-channel-sync',
      intervalMs: 4_000,
      run: safeTick('channel:telegram-bot-tick', () => getTelegramBotChannel().tick()),
    },
  ];
}

/** 优雅停机：立即中止长轮询/隧道并落盘配置 */
export function stopAllChannels(): Promise<PromiseSettledResult<unknown>[]> {
  return Promise.allSettled([
    getFeishuChannel().stop(),
    getTelegramChannel().stop(),
    getTelegramBotChannel().stop(),
  ]);
}
