/**
 * 派活前的「预判」——给快捷派活和派活卡用的轻量路由预览，不调模型、不花钱。
 *
 * 真到执行时仍是 Router 看 system 自己决定；这里只把「这句话大概会走哪几位专员、
 * 要不要你批准」提前说出来，让用户敲下回车前心里有数。规则与 mock 的 pickFlow 对齐。
 *
 * 除了普通分工，还认三种特殊句子（对照 Mira 的 bot）：
 * - 「以后……」→ 记成某位专员的长期规矩（intent=rule）；
 * - 「每天 / 每周X + 时间……」→ 建一条定时自动化（intent=automate）；
 * - 「@某位专员 ……」→ 直接点名交给那位（intent=direct，和传 botId 一样）。
 * 另外带上「开工查重」：和正在跑的任务很像时给 duplicateOf，提醒可能重复开工。
 */
import type { BotDef } from '../bots/bots.js';
import { extractRule, resolveMention, stripMention } from '../bots/rules.js';
import { parseAutomation, type AutomationSchedule } from '../automations/automations.js';
import { isDeliberateText, participantAngle, pickDeliberateFromBots } from './deliberate.js';

export interface RouteStep {
  botId: string;
  name: string;
  role: string;
  /** 这位专员在这句话里负责什么（一句短语） */
  action: string;
  /** 会不会停下来等人批准（妙手 / 鲁班） */
  needsApproval: boolean;
}

export interface RouteRule {
  botId: string;
  name: string;
  text: string;
}

export interface RouteAutomation {
  human: string;
  task: string;
  schedule: AutomationSchedule;
}

export interface RouteDuplicate {
  taskId: string;
  title: string;
  status: string;
}

export interface RoutePlan {
  task: string;
  /** 预判的意图：本机操作 / coding / 调研 / 写稿 / 翻译 / 多步 / 并行 / 自建专员 / 点名 / 长期规矩 / 自动化 / 圆桌探讨 */
  intent: 'ops' | 'coding' | 'research' | 'writer' | 'translate' | 'multi' | 'swarm' | 'custom' | 'direct' | 'rule' | 'automate' | 'deliberate';
  steps: RouteStep[];
  /** 预计会停下来等你拍板的次数（妙手 / 鲁班 各算 1） */
  approvals: number;
  /** 一句话给界面直接显示 */
  summary: string;
  /** 预判只是参考，实际由 Router 决定 */
  heuristic: true;
  /** intent=rule：「以后……」会记成谁的规矩 */
  rule?: RouteRule;
  /** intent=automate：「每天 / 每周X + 时间」会建的自动化 */
  automation?: RouteAutomation;
  /** 开工查重：和正在跑 / 等批准的哪条任务很像 */
  duplicateOf?: RouteDuplicate;
  /** 建议先开圆桌权衡：不擅自开（避免多烧 token），给界面一键采纳 */
  deliberateSuggestion?: { botIds: string[]; names: string[]; reason: string };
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

/** 点名某位专员：直接按那位专员出计划（中枢 / assistant 视为不点名） */
export function planForBot(task: string, bots: BotDef[], targetBotId: string): RoutePlan | null {
  if (!targetBotId || targetBotId === 'assistant') return null;
  const bot = bots.find((b) => b.id === targetBotId);
  if (!bot) return null;
  return plan(task, [stepOf(bot, targetBotId === 'ops' || targetBotId === 'coder' ? undefined : `按你的要求直接交给${bot.name}`)], 'direct');
}

// ---------------------------------------------------------------- 开工查重

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s，,。.;；:：!！?？"'“”‘’()（）[\]【】]/g, '');
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** 两句中文的相似度（字符二元组 Dice 系数，0–1） */
export function similarity(a: string, b: string): number {
  const x = normalize(a);
  const y = normalize(b);
  if (x.length < 2 || y.length < 2) return 0;
  const gx = bigrams(x);
  const gy = bigrams(y);
  let overlap = 0;
  for (const [g, n] of gx) overlap += Math.min(n, gy.get(g) ?? 0);
  return (2 * overlap) / (x.length - 1 + (y.length - 1));
}

/** 开工查重：在飞 / 等批准的任务里，找和这句话最像的一条（Dice ≥ 0.62 或一方包含另一方且够长） */
export function findDuplicate(
  text: string,
  active: Array<{ taskId: string; title: string; status: string }>,
): RouteDuplicate | null {
  const q = normalize(text);
  if (q.length < 4) return null;
  for (const t of active) {
    if (t.status !== 'queued' && t.status !== 'running' && t.status !== 'suspended') continue;
    const n = normalize(t.title);
    if (n.length < 4) continue;
    const dice = similarity(text, t.title);
    const contain = (q.includes(n) || n.includes(q)) && Math.min(q.length, n.length) >= 6;
    if (dice >= 0.62 || contain) return { taskId: t.taskId, title: t.title, status: t.status };
  }
  return null;
}

// ---------------------------------------------------------------- 普通分工

function planCore(text: string, bots: BotDef[]): RoutePlan {
  const find = (id: string) => bots.find((b) => b.id === id);
  const research = find('research') ?? bots.find((b) => b.kind === 'text') ?? bots[0];
  if (!research) return plan(text, [], 'research');
  const writer = find('writer') ?? research;
  const translator = find('translator') ?? research;
  const ops = find('ops');
  const coder = find('coder');

  // 与 router.ts 判断规则 1 对齐：界面动作动词或明确的「发/发送邮件」外发动作归妙手；
  // 裸「邮件」词不进 ops（写邮件/润色邮件落 writer）；「写一封发送给客户的邮件」因含写稿意图仍落 writer。
  const wantsEmailSend = /发邮件|发送邮件|发出邮件|发送.{0,4}邮件|把.{0,4}邮件发|邮件.{0,4}发出去/.test(text);
  const isEmailDrafting = /写邮件|写一封[^，。；\n]{0,10}邮件|起草[^，。；\n]{0,6}邮件|润色|改写|修改措辞/.test(text);
  if (ops && (/打开|点击|点开|填写|窗口|截图/.test(text) || (wantsEmailSend && !isEmailDrafting))) {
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
  const isWrite = /写|整理|润色|起草|周报|日报|摘要|稿|文案|总结|汇总/.test(text);
  const parallel = /并行|同时|分别|两路|双线|一起/.test(text);

  // 自建专员：草稿里出现它的名字、角色或职责里的词，就预判交给它（放在并行/多步之前，点名优先）
  const custom = bots.find((b) => {
    if (b.builtin !== false) return false;
    if (text.includes(b.name) || (b.role !== '自定义' && !BUILTIN_ROLE.has(b.role) && text.includes(b.role))) return true;
    const tokens = [
      ...b.brief.split(/[，。、;；,.\s]+/).filter((t) => t.length >= 2),
      ...(b.skills ?? []).filter((t) => t.length >= 2),
    ];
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

const TRADEOFF_RE =
  /靠不靠谱|值不值|要不要|该不该|怎么选|选哪个|哪个更|纠结|利弊|权衡|方案对比|评审一下|挑.{0,4}毛病|帮我看看.{0,8}风险|该不该做/i;

/** 按任务文本预判分工（与 Router 的判断顺序、mock 的 pickFlow 一致） */
export function planRoute(
  task: string,
  bots: BotDef[],
  targetBotId?: string,
  activeTasks?: Array<{ taskId: string; title: string; status: string }>,
  deliberateForce = false,
  deliberateBotIds?: string[],
): RoutePlan {
  const result = planRouteCore(task, bots, targetBotId, activeTasks, deliberateForce, deliberateBotIds);
  const text = task.trim();
  const hasExplicitTarget = Boolean((targetBotId && targetBotId !== 'assistant') || resolveMention(text, bots));
  if (
    !hasExplicitTarget &&
    result.intent !== 'rule' &&
    result.intent !== 'automate' &&
    result.intent !== 'deliberate' &&
    result.intent !== 'ops' &&
    TRADEOFF_RE.test(text)
  ) {
    const parts = pickDeliberateFromBots(bots).slice(0, 3);
    if (parts.length >= 2) {
      result.deliberateSuggestion = {
        botIds: parts.map((b) => b.id),
        names: parts.map((b) => b.name),
        reason: '这题涉及取舍和权衡，直接给答案容易偏一边；适合先让几位从不同视角交锋再定稿。',
      };
    }
  }
  return result;
}

function planRouteCore(
  task: string,
  bots: BotDef[],
  targetBotId?: string,
  activeTasks?: Array<{ taskId: string; title: string; status: string }>,
  deliberateForce = false,
  deliberateBotIds?: string[],
): RoutePlan {
  const text = task.trim();
  const mention = resolveMention(text, bots);
  const explicit = targetBotId && targetBotId !== 'assistant' ? targetBotId : mention?.id;

  // 「以后……」：记成长期规矩（owner：点名 > @ > 按普通预判落到唯一一位专员 > 中枢）
  const ruleText = extractRule(text);
  if (ruleText) {
    let owner = explicit ? bots.find((b) => b.id === explicit) : undefined;
    if (!owner) {
      // 没点名时按普通预判落到唯一一位专员；但兜底到知微的泛泛之谈（没命中任何关键词）算中枢自己的规矩
      const core = planCore(stripMention(text, mention), bots);
      const kw = /查|调研|分析|对比|研究|了解|搜|翻译|译文|译成|译为|英译中|中译英|translate|写|整理|润色|起草|周报|日报|摘要|稿|文案|总结|汇总|打开|点击|填写|邮件|代码|bug|修复|报错|重构|脚本|函数|接口|组件|测试/i.test(text);
      if (core.steps.length === 1 && core.steps[0].botId !== 'assistant' && (core.steps[0].botId !== 'research' || kw)) {
        owner = bots.find((b) => b.id === core.steps[0].botId);
      }
    }
    const rule: RouteRule = owner
      ? { botId: owner.id, name: owner.name, text: ruleText }
      : { botId: 'assistant', name: '中枢', text: ruleText };
    return {
      task: text,
      intent: 'rule',
      steps: [
        {
          botId: rule.botId,
          name: rule.name,
          role: owner?.role ?? '统一入口',
          action: '记成长期规矩，以后每次开工都带上',
          needsApproval: false,
        },
      ],
      approvals: 0,
      summary: `记成 ${rule.name} 的长期规矩`,
      heuristic: true,
      rule,
    };
  }

  // 「每天 / 每周X + 时间……」：建一条定时自动化
  const auto = parseAutomation(text);
  if (auto) {
    return {
      task: text,
      intent: 'automate',
      steps: [
        {
          botId: 'assistant',
          name: '中枢',
          role: '自动化',
          action: `${auto.human} 到点自动开工`,
          needsApproval: false,
        },
      ],
      approvals: 0,
      summary: `${auto.human} 自动开工 · ${auto.title}`,
      heuristic: true,
      automation: { human: auto.human, task: auto.title, schedule: auto.schedule },
    };
  }

  // 圆桌探讨：显式开关（deliberateForce）或明确讨论措辞触发；自选席位 > 点名专员 > 默认三席
  if (deliberateForce || isDeliberateText(text)) {
    const seats =
      deliberateBotIds && deliberateBotIds.length > 0 ? deliberateBotIds : explicit ? [explicit] : undefined;
    const parts = pickDeliberateFromBots(bots, seats);
    const steps: RouteStep[] = parts.map((b) => ({
      botId: b.id,
      name: b.name,
      role: b.role,
      action: `第 1 轮独立提案 → 第 2 轮交叉质询（${participantAngle(b)}）`,
      needsApproval: false,
    }));
    const result: RoutePlan = {
      task: text,
      intent: 'deliberate',
      steps,
      approvals: 0,
      summary: `圆桌探讨 · ${parts.length} 位专员交锋 · 最后中枢定稿`,
      heuristic: true,
    };
    if (activeTasks) {
      const dup = findDuplicate(stripMention(text, mention), activeTasks);
      if (dup) result.duplicateOf = dup;
    }
    return result;
  }

  const forced = explicit ? planForBot(text, bots, explicit) : null;
  const result = forced ?? planCore(text, bots);
  if (activeTasks) {
    const dup = findDuplicate(stripMention(text, mention), activeTasks);
    if (dup) result.duplicateOf = dup;
  }
  return result;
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
  { id: 'deliberate', label: '圆桌探讨', prompt: '圆桌探讨一下：团队做新产品，该先做精一个核心场景还是快速铺全功能？请各位给出不同立场并交锋', botIds: ['research', 'writer', 'translator'] },
  { id: 'translate', label: '翻译润色', prompt: '把“今天天气不错，适合出去走走。”翻译成地道的英文', botIds: ['translator'] },
  { id: 'bug', label: '修个 bug', prompt: '在 SuperBot 项目里修一个示例 bug', botIds: ['coder'] },
  { id: 'ops', label: '本机操作', prompt: '帮我打开邮件写一封测试邮件', botIds: ['ops'] },
  { id: 'rule', label: '记一条规矩', prompt: '以后翻译都保留术语，不要意译', botIds: ['translator'] },
  { id: 'automate', label: '定时自动化', prompt: '每天早上 9 点，把昨天的工作区改动汇总成几句话发给我', botIds: ['assistant'] },
];
