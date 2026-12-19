/**
 * 脚本化 mock client —— AGENTIA_MOCK=1 时驱动整条派活链，不花 token。
 *
 * 真实接口是 messages.stream().finalMessage()，不是 create()。
 *
 * 关键：mock 模式必须全局共享**一个** client 实例。
 * Router 派 SubAgent、SubAgent 内部触发工具，都是同一次 run 里的多次模型调用，
 * 脚本计数器必须串起来。若在每个注入点 new 一个，各自从第 0 步开始，链路会错乱。
 * 用 resetMockScript() 在每个新任务开始时归零。
 */
import type { ModelClient } from '@migor/agentia';

const endTurn = {
  id: 'sd-mock-end',
  model: 'mock',
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: '已在 Mac 上完成操作。' }],
  usage: { input_tokens: 12, output_tokens: 8 },
};

const SCRIPT: Array<Record<string, unknown>> = [
  {
    id: 'sd-mock-1',
    model: 'mock',
    stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'tu_snap', name: 'screen_snapshot', input: {} }],
    usage: { input_tokens: 12, output_tokens: 8 },
  },
  {
    id: 'sd-mock-2',
    model: 'mock',
    stop_reason: 'tool_use',
    content: [
      { type: 'tool_use', id: 'tu_click', name: 'screen_click', input: { id: 'e02', why: '打开写邮件按钮（需用户批准）' } },
    ],
    usage: { input_tokens: 12, output_tokens: 8 },
  },
  endTurn,
];

let cursor = 0;

/** 新任务开始时归零脚本（同一时刻只应有一个 mock 任务在跑；验证脚本串行即可） */
export function resetMockScript(at = 0): void {
  cursor = at;
}

/** 全局共享的 mock client。所有注入点都用它，保证计数器一致。 */
export const mockClient: ModelClient = {
  messages: {
    stream: () => ({
      on() {},
      finalMessage: async () => {
        const step = SCRIPT[Math.min(cursor++, SCRIPT.length - 1)];
        return step as never;
      },
    }),
  },
} as ModelClient;

/** mock 模式的假 bridge：不碰真实 Mac，返回固定元素清单。 */
export const mockBridge = {
  async snapshot() {
    return {
      app: '邮件（模拟）',
      items: [
        { id: 'e01', role: 'AXWindow', title: '新邮件' },
        { id: 'e02', role: 'AXButton', title: '写邮件' },
        { id: 'e03', role: 'AXTextField', title: '收件人' },
      ],
    };
  },
  async click(_id: string) {
    return { ok: true, rev: 1 };
  },
  async setText(_id: string, _value: string) {
    return { ok: true, rev: 2 };
  },
};
