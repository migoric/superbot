/**
 * 脚本化 mock client —— AGENTIA_MOCK=1 时驱动整条派活链，不花 token。
 *
 * 真实接口是 messages.stream().finalMessage()，不是 create()。
 *
 * 关键：mock 模式必须全局共享**一个** client 实例。Router 派 SubAgent、SubAgent 内部触发工具，
 * 都是同一次 run 里的多次模型调用，脚本计数器必须串起来。若在每个注入点 new 一个，各自从第 0 步开始，链路会错乱。
 * 用 resetMockScript(0, task) 在每个新任务开始时归零并按任务选一条脚本：
 *   ops      —— screen_snapshot → screen_click（挂起审批）→ 完成
 *   coding   —— claude_code（挂起审批）→ 把 Claude Code 的结果/报错念给用户
 *   research —— researcher（@SubAgent，独立上下文）→ 把小研的回报交给用户
 *   writer   —— writer（@SubAgent）→ 把小墨的成稿交给用户
 *   multi    —— researcher → writer → 完成：一次派活里两位专员各开一段会话
 */
import type { ModelClient } from '@migor/agentia';

type Msg = { role?: string; content?: unknown };
type StepObj = Record<string, unknown>;
type Step = StepObj | ((messages: Msg[] | undefined) => StepObj);

const endTurn = (text: string): StepObj => ({
  id: 'sd-mock-end',
  model: 'mock',
  stop_reason: 'end_turn',
  content: [{ type: 'text', text }],
  usage: { input_tokens: 12, output_tokens: 8 },
});

const OPS_SCRIPT: Step[] = [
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
  endTurn('已在 Mac 上完成操作。'),
];

/** 从消息里找最近一条 tool_result：mock 的终局回复要把工具的真实结果（或报错）念出来 */
function lastToolResult(messages: Msg[] | undefined): { text: string; isError: boolean } | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user' || !Array.isArray(m.content)) continue;
    const blocks = m.content as Array<Record<string, unknown>>;
    for (let j = blocks.length - 1; j >= 0; j--) {
      const tr = blocks[j];
      if (!tr || tr.type !== 'tool_result') continue;
      let text = '';
      const c = tr.content;
      if (typeof c === 'string') text = c;
      else if (Array.isArray(c)) {
        for (const part of c as Array<Record<string, unknown>>) {
          if (part?.type === 'text' && typeof part.text === 'string') text += part.text;
        }
      }
      return { text: text.trim(), isError: tr.is_error === true };
    }
  }
  return null;
}

function codingScript(): Step[] {
  const cwd = process.env.SUPERDESK_MOCK_CWD || process.cwd();
  return [
    {
      id: 'sd-mock-code-1',
      model: 'mock',
      stop_reason: 'tool_use',
      content: [
        {
          type: 'tool_use',
          id: 'tu_code',
          name: 'claude_code',
          input: { cwd, task: '在这个项目里把用户提的问题修好，并跑一遍相关测试。', mode: 'edit' },
        },
      ],
      usage: { input_tokens: 20, output_tokens: 12 },
    },
    (messages) => {
      const tr = lastToolResult(messages);
      if (!tr) return endTurn('Claude Code 已返回，但没有拿到结果。');
      // 引擎把工具抛错包成「error(unknown): …」交给模型；mock 直接在界面上给人看，去掉这层前缀
      const cleaned = tr.text.replace(/^error(?:\([^)]*\))?:\s*/i, '');
      const firstLine = cleaned.split('\n').filter((l) => l.trim()).slice(0, 8).join('\n');
      return tr.isError ? endTurn(`Claude Code 没有完成：\n${firstLine}`) : endTurn(firstLine || 'Claude Code 已完成。');
    },
  ];
}

/** mock 下研究员/写手的回报与成稿：真模型接上后由各自 @SubAgent 现写，这里只保证链路可验证 */
const RESEARCH_REPORT =
  '关键事实：这是 AGENTIA_MOCK 下的脚本化回报，没有真实联网检索。\n判断：Router → 小研（独立上下文）→ 报告回流主会话这一步已经真跑过一遍。\n建议：接上真模型后，同一条链路会返回真实调研内容。';
const WRITER_DRAFT =
  '（mock 成稿）先给结论，再列两三条要点，最后落到下一步行动。\n这份文本由小墨在独立上下文里产出，只把成品交回主会话；接上真模型后会按素材真正写。';

function researchScript(task: string): Step[] {
  return [
    {
      id: 'sd-mock-research-1',
      model: 'mock',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu_research', name: 'researcher', input: { question: task } }],
      usage: { input_tokens: 16, output_tokens: 10 },
    },
    endTurn(RESEARCH_REPORT),
    endTurn(`已交给小研查清楚（mock 脚本回复）：\n\n${RESEARCH_REPORT}`),
  ];
}

function writerScript(task: string): Step[] {
  return [
    {
      id: 'sd-mock-writer-1',
      model: 'mock',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu_writer', name: 'writer', input: { brief: task } }],
      usage: { input_tokens: 16, output_tokens: 10 },
    },
    endTurn(WRITER_DRAFT),
    endTurn(`小墨已经写好（mock 脚本回复）：\n\n${WRITER_DRAFT}`),
  ];
}

/** 一次派活里两位专员：先 researcher 再 writer（各自独立上下文），最后 Router 汇总 */
function multiScript(task: string): Step[] {
  return [
    {
      id: 'sd-mock-multi-1',
      model: 'mock',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu_research', name: 'researcher', input: { question: task } }],
      usage: { input_tokens: 18, output_tokens: 10 },
    },
    endTurn(RESEARCH_REPORT),
    {
      id: 'sd-mock-multi-2',
      model: 'mock',
      stop_reason: 'tool_use',
      content: [
        {
          type: 'tool_use',
          id: 'tu_writer',
          name: 'writer',
          input: { brief: `把下面的调研整理成一份成品：\n\n${RESEARCH_REPORT}` },
        },
      ],
      usage: { input_tokens: 22, output_tokens: 10 },
    },
    endTurn(WRITER_DRAFT),
    endTurn(`先让小研查了一遍，又交给小墨整理成稿（mock 脚本回复）：\n\n${WRITER_DRAFT}`),
  ];
}

export type MockFlow = 'ops' | 'coding' | 'research' | 'writer' | 'multi';

let flow: MockFlow = 'ops';
let cursor = 0;
let script: Step[] = OPS_SCRIPT;

function pickFlow(task: string): MockFlow {
  if (/打开|点击|点开|填写|发送|邮件|窗口|截图/.test(task)) return 'ops';
  if (/代码|bug|修复|报错|重构|脚本|函数|接口|组件|编译|测试|仓库|repo|coding/i.test(task)) return 'coding';
  const research = /查|调研|分析|对比|研究|了解|搜/.test(task);
  const write = /写|整理|润色|起草|周报|摘要|稿|文案|总结/.test(task);
  if (research && write) return 'multi';
  if (research) return 'research';
  if (write) return 'writer';
  return 'ops';
}

/** 新任务开始时调用：传 task 则按任务选脚本并从第 at 步开始；不传只挪游标（保留当前脚本） */
export function resetMockScript(at = 0, task?: string): void {
  if (task !== undefined) {
    flow = pickFlow(task);
    script =
      flow === 'coding'
        ? codingScript()
        : flow === 'research'
          ? researchScript(task)
          : flow === 'writer'
            ? writerScript(task)
            : flow === 'multi'
              ? multiScript(task)
              : OPS_SCRIPT;
  }
  cursor = at;
}

/** 批准后续跑：跳到「工具已经执行完」之后的那一步（coding: 终局回复；ops: 终局回复） */
export function mockContinue(): void {
  cursor = script.length - 1;
}

/** 在飞的那次流式调用拿到的最新 messages（终局回复需要看 tool_result） */
let latestMessages: Msg[] | undefined;

/** 全局共享的 mock client。所有注入点都用它，保证计数器一致。 */
export const mockClient: ModelClient = {
  messages: {
    stream: (params: { messages?: Msg[] }) => {
      latestMessages = params?.messages;
      return {
        on() {},
        finalMessage: async () => {
          const idx = Math.min(cursor++, script.length - 1);
          const entry = script[idx];
          const step = typeof entry === 'function' ? entry(latestMessages) : entry;
          return step as never;
        },
      };
    },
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
