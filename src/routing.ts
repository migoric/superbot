/**
 * 派活前的「预判」——给快捷派活和派活卡用的轻量路由预览，不调模型、不花钱。
 *
 * 真到执行时仍是 Router 看 system 自己决定；这里只把「这句话大概会走哪几位专员、
 * 要不要你批准」提前说出来，让用户敲下回车前心里有数。规则与 mock 的 pickFlow 对齐。
 */
import type { BotDef } from './bots.js';

export interface RouteStep {
  botId: string;
  name: string;
  role: string;
  /** 这位专员在这句话里负责什么（一句短语） */
  action: string;
  /** 会不会停下来等人批准（小操 / 小码） */
  needsApproval: boolean;
}

export interface RoutePlan {
  task: string;
  /** 预判的意图：本机操作 / coding / 调研 / 写稿 / 翻译 / 多步 / 并行 / 自建专员 / 点名 */
  intent: 'ops' | 'coding' | 'research' | 'writer' | 'translate' | 'multi' | 'swarm' | 'custom' | 'direct';
  steps: RouteStep[];
  /** 预计会停下来等你拍板的次数（小操 / 小码 各算 1） */
  approvals: number;
  /** 一句话给界面直接显示 */
  summary: string;
  /** 预判只是参考，实际由 Router 决定 */
  heuristic: true;
}

const ACTION: Record<string, string> = {
  ops: '读界面、点按钮、填表（写操作先等你批准）',
  coder: '在本机项目里改代码、跑测试（动手前先批准）',
  research: '在独立上下文里查清楚、给结论',
  writer: '在独立上下文里写成成品',
  translator: '在独立上下文里翻译',
};

function stepOf(bot: BotDef, action?: string): RouteStep {
  const needsApproval = bot.kind === 'ops' || bot.kind === 'code';
  return {
    botId: bot.id,
    name: bot.name,
    role: bot.role,
    action: action ?? ACTION[bot.id] ?? `按「${bot.role}」的职责在独立上下文里产出成品`,
    needsApproval,
  };
}

function plan(task: string, steps: RouteStep[], intent: RoutePlan['intent']): RoutePlan {
  const approvals = steps.filter((s) => s.needsApproval).length;
  const summary =
    steps.length === 1
      ? `${steps[0].name} · ${steps[0].role}${approvals > 0 ? ' · 需要你批准' : ''}`
      : `${steps.map((s) => s.name).join(' → ')} · ${steps.length} 段专员会话${approvals > 0 ? ` · ${approvals} 次批准` : ''}`;
  return { task, intent, steps, approvals, summary, heuristic: true };
}

/** 点名某位专员：直接按那位专员出计划（小助 / assistant 视为不点名） */
export function planForBot(task: string, bots: BotDef[], targetBotId: string): RoutePlan | null {
  if (!targetBotId || targetBotId === 'assistant') return null;
  const bot = bots.find((b) => b.id === targetBotId);
  if (!bot) return null;
  return plan(task, [stepOf(bot, targetBotId === 'ops' || targetBotId === 'coder' ? undefined : `按你的要求直接交给${bot.name}`)], 'direct');
}

/** 按任务文本预判分工（与 Router 的判断顺序、mock 的 pickFlow 一致） */
export function planRoute(task: string, bots: BotDef[], targetBotId?: string): RoutePlan {
  const text = task.trim();
  const forced = targetBotId ? planForBot(text, bots, targetBotId) : null;
  if (forced) return forced;

  const find = (id: string) => bots.find((b) => b.id === id);
  const research = find('research') ?? bots.find((b) => b.kind === 'text') ?? bots[0];
  if (!research) return plan(text, [], 'research');
  const writer = find('writer') ?? research;
  const translator = find('translator') ?? research;
  const ops = find('ops');
  const coder = find('coder');

  if (ops && /打开|点击|点开|填写|发送|邮件|窗口|截图/.test(text)) {
    return plan(text, [stepOf(ops)], 'ops');
  }
  if (coder && /代码|bug|修复|报错|重构|脚本|函数|接口|组件|编译|测试|仓库|repo|coding/i.test(text)) {
    return plan(text, [stepOf(coder)], 'coding');
  }
  // 用户新建的专员：文本里点到它的名字（或它独有的角色标签，不和内置角色重名），优先于内置规则
  const BUILTIN_ROLE = new Set(['调研分析', '写稿整理', '本机操作', '写代码', '翻译']);
  const named = bots.find(
    (b) => b.builtin === false && (text.includes(b.name) || (b.role !== '自定义' && !BUILTIN_ROLE.has(b.role) && text.includes(b.role))),
  );
  if (named) return plan(text, [stepOf(named)], 'custom');
  if (/翻译|译文|译成|译为|英译中|中译英|translate/i.test(text)) {
    return plan(text, [stepOf(translator)], 'translate');
  }

  const isResearch = /查|调研|分析|对比|研究|了解|搜/.test(text);
  const isWrite = /写|整理|润色|起草|周报|摘要|稿|文案|总结/.test(text);
  const parallel = /并行|同时|分别|两路|双线|一起/.test(text);

  // 自建专员：草稿里出现它的名字、角色或职责里的词，就预判交给它（放在并行/多步之前，点名优先）
  const custom = bots.find((b) => {
    if (b.builtin !== false) return false;
    if (text.includes(b.name) || (b.role !== '自定义' && !BUILTIN_ROLE.has(b.role) && text.includes(b.role))) return true;
    const tokens = b.brief.split(/[，。、;；,.\s]+/).filter((t) => t.length >= 2);
    return tokens.some((t) => text.includes(t));
  });
  if (custom && !isResearch && !isWrite) {
    return plan(text, [stepOf(custom)], 'custom');
  }

  if (isResearch && parallel && research) {
    const a = stepOf(research, '并行查一路：列事实、给结论');
    const b = stepOf(research, '并行查另一路：交叉验证、指出差异');
    return plan(text, [a, b], 'swarm');
  }
  if (isResearch && isWrite) {
    return plan(text, [stepOf(research), stepOf(writer, '带着调研结论在独立上下文里写成成品')], 'multi');
  }
  if (isResearch && research) return plan(text, [stepOf(research)], 'research');
  if (isWrite && writer) return plan(text, [stepOf(writer)], 'writer');
  if (custom) return plan(text, [stepOf(custom)], 'custom');
  if (research) return plan(text, [stepOf(research)], 'research');
  return plan(text, [], 'research');
}

export interface Template {
  id: string;
  /** 快捷入口上的短标签（2–4 字） */
  label: string;
  prompt: string;
  /** 这句话大概会调用谁（给界面上的小点用） */
  botIds: string[];
}

/** 快捷派活的起手式：几条覆盖不同专员组合的现成句子，点一下就能改成自己的 */
export const TEMPLATES: Template[] = [
  { id: 'research', label: '调研对比', prompt: '帮我对比一下 MCP 和 A2A 的差异，给出结论和三条建议', botIds: ['research'] },
  { id: 'multi', label: '调研成稿', prompt: '帮我调研 NSH 的动效写法，再整理成一份周报', botIds: ['research', 'writer'] },
  { id: 'swarm', label: '并行调研', prompt: '同时帮我查一下 MCP 和 A2A 两个方向，并行对比后给我结论', botIds: ['research'] },
  { id: 'translate', label: '翻译润色', prompt: '把“今天天气不错，适合出去走走。”翻译成地道的英文', botIds: ['translator'] },
  { id: 'bug', label: '修个 bug', prompt: '在 botfloor 里修一个示例 bug', botIds: ['coder'] },
  { id: 'ops', label: '本机操作', prompt: '帮我打开邮件写一封测试邮件', botIds: ['ops'] },
];
