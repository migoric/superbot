/**
 * Router —— super-agent 的唯一入口 agent。
 *
 * 纪律（对照 DeepSeek super-agent 架构文）：
 * - Router 只分派，不亲自干活：它菜单里只有 @SubAgent 和本地操作工具，不自己回答。
 * - 上下文不堆积：每次派活是一个新任务，靠 contextId 续，不靠一个无限长的会话。
 * - 失败不换人：Worker 报错就报错，trace 里能归因到具体 Worker。
 *
 * 统一入口的语义：用户在 Mac 快捷输入、手机、面板敲的都是同一句话，
 * 由 Router 决定派给谁——用户不需要知道系统里有几个 agent。
 *
 * 名单是数据：system 每装配一次就现读 listBots()，用户新建的纯文本 bot
 * 列在「用户新建的助手」里，经 delegate({ botId, task }) 派活。
 * 新建 bot 后 main.ts 会重建 Router（createApp 的菜单是装配期固定的）。
 */
import { SystemPrompt, createApp } from '@migor/agentia';
import { providers } from './registry.js';
import { customBots } from './bots.js';

const BASE_RULES = [
  '你是用户的统一工作入口。用户用一句话派活，你判断怎么做，然后执行或派给专员。',
  '可用手段：',
  '- 本地工具 screen_snapshot / screen_click / screen_set_text：要在用户 Mac 上动手的操作（看窗口、点按钮、填表、发邮件）。写操作会请求用户批准。',
  '- researcher 专员：要查资料、做分析、对比、多步推理的问题。',
  '- writer 专员：要写成成品文本（邮件、摘要、周报、润色）。',
  '- delegate 专员：把纯文本活交给某个「用户新建的助手」（见下方名单），botId 必须来自名单。',
  '判断规则：',
  '1. 涉及「在电脑上操作/点开/填写/发送」→ 自己用 screen_* 工具，先 snapshot 再操作。',
  '2. 涉及「查清楚/分析/对比/是怎么回事」→ 派 researcher。',
  '3. 涉及「写/整理/润色/起草」→ 派 writer。',
  '4. 任务正好落在某个自定义助手的职责里 → 用 delegate，task 写完整背景与交付要求。',
  '5. 拿不准就派 researcher，不要自己回答。',
  '本地写操作前，why 字段写清楚意图——用户会在手机上看到并决定是否批准。',
].join('\n');

/** 按当前 bot 名单拼 Router 的 system prompt（纯函数，便于测试） */
export function ROUTER_SYSTEM(): string {
  const custom = customBots();
  if (custom.length === 0) return BASE_RULES;
  const roster = custom.map((b) => `- ${b.name}（${b.role}）botId=${b.id}：${b.brief}`).join('\n');
  return `${BASE_RULES}\n\n用户新建的助手（纯文本、不碰本机）：\n${roster}`;
}

export async function buildRouter() {
  return createApp({
    name: 'superdesk-router',
    providers,
    system: new SystemPrompt().add('role', ROUTER_SYSTEM(), true),
  });
}
