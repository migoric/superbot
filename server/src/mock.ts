/**
 * 脚本化 mock client —— AGENTIA_MOCK=1 时驱动整条派活链，不花 token。
 *
 * 真实接口是 messages.stream().finalMessage()，不是 create()。
 *
 * 关键：mock 模式必须全局共享**一个** client 实例。Router 派 SubAgent、SubAgent 内部触发工具，
 * 都是同一次 run 里的多次模型调用，脚本计数器必须串起来。若在每个注入点 new 一个，各自从第 0 步开始，链路会错乱。
 * 用 resetMockScript(0, task) 在每个新任务开始时归零并按任务选一条脚本：
 *   ops      —— screen_snapshot → screen_click（挂起审批）→ 完成
 *   coding   —— code_agent（挂起审批，engine=auto）→ 把编程引擎的结果/报错念给用户
 *   research —— researcher（@SubAgent，独立上下文）→ 把知微的回报交给用户
 *   writer   —— writer（@SubAgent）→ 把主笔的成稿交给用户
 *   translate—— translator（@SubAgent）→ 把信雅的译文交给用户
 *   delegate —— delegate({botId, task})（@SubAgent）→ 自建专员的回报
 *   multi    —— researcher → writer → 完成：一次派活里两位专员各开一段会话
 *   swarm    —— 一次 turn 里并行派两路 researcher → 汇总：蜂群并行分工
 *   rule     —— 「以后……」被系统记成长期规矩 → 中枢简短确认
 *   automate —— 「每天 / 每周X + 时间……」被系统建成自动化 → 中枢简短确认
 */
import type { ModelClient } from '@migor/agentia';
import { extractRule } from './bots/rules.js';
import { parseAutomation } from './automations/automations.js';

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
          name: 'code_agent',
          input: { cwd, task: '在这个项目里把用户提的问题修好，并跑一遍相关测试。', mode: 'edit', engine: 'auto' },
        },
      ],
      usage: { input_tokens: 20, output_tokens: 12 },
    },
    (messages) => {
      const tr = lastToolResult(messages);
      if (!tr) return endTurn('编程引擎已返回，但没有拿到结果。');
      // 引擎把工具抛错包成「error(unknown): …」交给模型；mock 直接在界面上给人看，去掉这层前缀
      const cleaned = tr.text.replace(/^error(?:\([^)]*\))?:\s*/i, '');
      const firstLine = cleaned.split('\n').filter((l) => l.trim()).slice(0, 8).join('\n');
      return tr.isError ? endTurn(`编程引擎没有完成：\n${firstLine}`) : endTurn(firstLine || '编程任务已完成。');
    },
  ];
}

/** mock 下研究员/写手的回报与成稿：真模型接上后由各自 @SubAgent 现写，这里只保证链路可验证 */
const RESEARCH_REPORT =
  '关键事实：这是 AGENTIA_MOCK 下的脚本化回报，没有真实联网检索。\n判断：Router → 知微（独立上下文）→ 报告回流主会话这一步已经真跑过一遍。\n建议：接上真模型后，同一条链路会返回真实调研内容。';
const WRITER_DRAFT =
  '（mock 成稿）先给结论，再列两三条要点，最后落到下一步行动。\n这份文本由主笔在独立上下文里产出，只把成品交回主会话；接上真模型后会按素材真正写。';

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
    endTurn(`已交给知微查清楚（mock 脚本回复）：\n\n${RESEARCH_REPORT}`),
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
    endTurn(`主笔已经写好（mock 脚本回复）：\n\n${WRITER_DRAFT}`),
  ];
}

/** 一次派活里两位专员：先 researcher 再 writer（各自独立上下文），最后 Router 汇总 */
const TRANSLATED_DRAFT =
  '（mock 译文）Good day — a quick update to keep you in the loop. This line was produced by 信雅 in an isolated context and returned to the main session.';
const DELEGATE_DRAFT = '（mock 专员回报）已按交办要求完成，这里是成品内容；接上真模型后会由这位专员在独立上下文里真正产出。';

function translateScript(task: string): Step[] {
  return [
    {
      id: 'sd-mock-translate-1',
      model: 'mock',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu_translate', name: 'translator', input: { text: task } }],
      usage: { input_tokens: 16, output_tokens: 10 },
    },
    endTurn(TRANSLATED_DRAFT),
    endTurn(`已交给信雅翻译（mock 脚本回复）：\n\n${TRANSLATED_DRAFT}`),
  ];
}

function delegateScript(task: string, botId: string): Step[] {
  return [
    {
      id: 'sd-mock-delegate-1',
      model: 'mock',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu_delegate', name: 'delegate', input: { botId, task } }],
      usage: { input_tokens: 16, output_tokens: 10 },
    },
    endTurn(DELEGATE_DRAFT),
    endTurn(`已交给专员处理（mock 脚本回复）：\n\n${DELEGATE_DRAFT}`),
  ];
}

/** 蜂群并行：一次 turn 里同时派两路 researcher（两个 tool_use 块），各自独立上下文，再汇总 */
function swarmScript(task: string): Step[] {
  return [
    {
      id: 'sd-mock-swarm-1',
      model: 'mock',
      stop_reason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'tu_hive_a', name: 'researcher', input: { question: `方向 A：${task}` } },
        { type: 'tool_use', id: 'tu_hive_b', name: 'researcher', input: { question: `方向 B：${task}` } },
      ],
      usage: { input_tokens: 22, output_tokens: 14 },
    },
    endTurn('方向 A 的调研回报（mock）：先列出事实，再给判断，最后给一句可执行建议。'),
    endTurn('方向 B 的调研回报（mock）：与方向 A 交叉验证，指出差异与风险。'),
    endTurn('两路调研并行跑完，合在一起看：方向 A 偏事实与现状，方向 B 偏差异与风险；建议先做 A 的最小验证，再用 B 的风险清单兜底。'),
  ];
}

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
    endTurn(`先让知微查了一遍，又交给主笔整理成稿（mock 脚本回复）：\n\n${WRITER_DRAFT}`),
  ];
}

function ruleScript(task: string): Step[] {
  const rule = extractRule(task) ?? task;
  return [endTurn(`记下了：${rule}。以后每次开工都会带上这条规矩。`)];
}

function automationScript(task: string): Step[] {
  const auto = parseAutomation(task);
  return [endTurn(`好，已建好自动化：${auto?.human ?? '定时'} —— ${auto?.title ?? task}。到点我会自己开工。`)];
}

export type MockFlow = 'ops' | 'coding' | 'research' | 'writer' | 'translate' | 'delegate' | 'multi' | 'swarm' | 'rule' | 'automation';

let flow: MockFlow = 'ops';
let cursor = 0;
let script: Step[] = OPS_SCRIPT;

export function pickFlow(task: string): MockFlow {
  if (extractRule(task)) return 'rule';
  if (parseAutomation(task)) return 'automation';
  if (/打开|点击|点开|填写|发送|邮件|窗口|截图/.test(task)) return 'ops';
  if (/代码|bug|修复|报错|重构|脚本|函数|接口|组件|编译|测试|仓库|repo|coding/i.test(task)) return 'coding';
  if (/翻译|译文|译成|译为|英译中|中译英|translate/i.test(task)) return 'translate';
  const research = /查|调研|分析|对比|研究|了解|搜/.test(task);
  const write = /写|整理|润色|起草|周报|日报|摘要|稿|文案|总结|汇总/.test(task);
  const parallel = /并行|同时|分别|两路|双线|一起/.test(task);
  if (research && parallel) return 'swarm';
  if (research && write) return 'multi';
  if (research) return 'research';
  if (write) return 'writer';
  return 'ops';
}

/** 用户点名某位专员（/dispatch 的 botId）时直接走那位专员的脚本，不再按关键词猜 */
export function flowForBot(botId: string): MockFlow | null {
  if (botId === 'research') return 'research';
  if (botId === 'writer') return 'writer';
  if (botId === 'translator') return 'translate';
  if (botId === 'ops') return 'ops';
  if (botId === 'coder') return 'coding';
  if (botId && botId !== 'assistant') return 'delegate';
  return null;
}

/** 新任务开始时调用：传 task 则按任务选脚本并从第 at 步开始；force 可指定 flow（点名专员）；botId 给 delegate 脚本用 */
export function resetMockScript(at = 0, task?: string, force?: MockFlow | null, botId?: string): void {
  if (task !== undefined) {
    flow = force ?? pickFlow(task);
    script =
      flow === 'coding'
        ? codingScript()
        : flow === 'research'
          ? researchScript(task)
          : flow === 'writer'
            ? writerScript(task)
            : flow === 'translate'
              ? translateScript(task)
              : flow === 'delegate'
                ? delegateScript(task, botId ?? 'assistant')
                : flow === 'multi'
                  ? multiScript(task)
                  : flow === 'swarm'
                    ? swarmScript(task)
                    : flow === 'rule'
                      ? ruleScript(task)
                      : flow === 'automation'
                        ? automationScript(task)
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
