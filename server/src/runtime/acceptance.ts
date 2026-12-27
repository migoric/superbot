/**
 * 交付验收：派发时提炼可核对判据（写进首条 prompt + 落盘到 blackboard），交付前做「规则自检 + 轻量模型复核」。
 *
 * 安全与成本纪律：
 * 1. 绝不重跑带工具的 Router 来「返工」——那会重复点击屏幕、重复改代码。需要修订时只跑一次**纯文本修订**（无工具）。
 * 2. 本机/编程类交付即使复核发现疑点，也不自动改写正文，只把疑点标进 `verification.issues` 交给人判断。
 * 3. 复核/修订任何一步超时或网关报错都降级为规则自检或未完整复核结果，绝不让「验收」把原本能交付的任务拖挂；
 * 4. 纯文本自动修订稿必须同时通过确定性规则与模型复查才替换正文并标 passed，复查未通过/不可用保留原稿如实降级。
 * 5. MOCK 模式只跑确定性规则自检（不调外部模型、不改写 finalText），保证门禁测试确定性。
 */
import type { JsonSchema } from '@migor/agentia';
import { currentPrimaryModel, fallbackModelsFor } from '../router/model-chain.js';
import { createConfiguredModelClient, localModelPriceOverride, textModelFromClient } from '../router/model-client-factory.js';
import { currentRouterApiKey, getRouterConfigStatus } from '../settings/router-config.js';
import { completeStructured } from './structured-complete.js';
import { researchGroundingIssues, type GroundingSignals } from './evidence.js';

export type VerificationStatus = 'passed' | 'issues_found' | 'skipped' | 'unverified';

export interface DeliveryVerification {
  status: VerificationStatus;
  mode: 'rules' | 'model+rules' | 'none';
  criteria: string[];
  issues: string[];
  notes?: string;
  /** 是否经过纯文本自动修订（修订后通过了自检） */
  revised?: boolean;
  checkedAt: number;
  model?: string;
}

export type TaskDomain = 'confirm' | 'code' | 'translate' | 'write' | 'research' | 'general';

export function classifyTaskDomain(taskText: string, source = ''): TaskDomain {
  const t = taskText.trim();
  const bare = t.replace(/^@[^\s，,：:]+[\s，,：:]*/, '');
  const ruleMatch = bare.match(/^(?:以后|今后|从今往后|往后|记住|请记住|记一下)[，,：:\s]*(.+)$/);
  if (source === 'automation-setup' || (ruleMatch && ruleMatch[1]!.trim().length >= 3)) return 'confirm';
  if (/(翻译|译成|译成英文|中英互译|translate)/i.test(t)) return 'translate';
  if (/(写代码|改代码|修\s*bug|修复.{0,12}(bug|问题|报错)|实现功能|重构|写个脚本|开发|code_agent)/i.test(t)) return 'code';
  if (/(写一封|写篇|起草|周报|邮件|摘要|润色|文案|总结成|写成)/.test(t)) return 'write';
  if (/(查一下|找一下|在哪|搜一下|找找|分析|对比|调研|排查|为什么|原因|哪些文件|汇总)/.test(t)) return 'research';
  return 'general';
}

function extractExplicitConstraints(taskText: string): string[] {
  const segs = taskText
    .split(/[\n。；;]+/)
    .map((s) => s.replace(/^\s*(?:\d+[.、)]|[-*•])\s*/, '').trim())
    .filter((s) => s.length >= 4 && s.length <= 90);
  const hits = segs.filter((s) => /必须|需要|要求|不超过|至少|以内|包含|不要|禁止|只输出|严格|务必|格式/.test(s));
  return [...new Set(hits)].slice(0, 2);
}

/** 派发时生成的验收判据（2–4 条，稳定、可读，写入 blackboard 并拼进首轮 prompt） */
export function deriveAcceptanceCriteria(
  taskText: string,
  opts: { source?: string; codeCwd?: string; botId?: string; deliberate?: boolean } = {},
): string[] {
  if (opts.deliberate) return ['议题结论有明确取舍依据', '行动建议具体可执行'];
  const domain = classifyTaskDomain(taskText, opts.source);
  if (domain === 'confirm') return ['简短准确确认即可，不额外执行无关操作'];

  const explicit = extractExplicitConstraints(taskText);
  const domainDefaults: Record<Exclude<TaskDomain, 'confirm'>, string[]> = {
    code: [
      opts.codeCwd ? `改动落在指定项目目录（${opts.codeCwd}）内，并说明修改/新增的文件` : '代码改动落在目标项目目录内，并说明修改/新增的文件',
      '如实说明测试或构建验证结果；未运行或未通过的部分不得声称「已通过」',
    ],
    translate: ['完整覆盖原文信息与语气，无漏译、错译或擅自增删', '目标语言与格式符合要求，译文可直接使用'],
    write: ['文体、结构与格式符合要求，成品完整可直接使用', '事实、数据与专有名词有依据，不编造素材里没有的信息'],
    research: ['结论直接回应核心问题，并给出关键依据或文件/网页来源', '查不到或不确定的部分如实说明，不拿猜测冒充事实'],
    general: ['逐项覆盖用户的原始要求与关键约束，无跑题或漏项', '交付完整清楚，不含「待补充」类占位符或未完成结尾'],
  };
  const strictOutput = /不超过\s*\d{1,5}\s*字|\d{1,5}\s*字以内|只输出|只回答|一句话/.test(taskText);
  // 严格短输出/纯结果任务只保留显式约束 + 最多 1 条领域核心判据，避免通用套话稀释字数与格式约束
  const maxDefaults = strictOutput && domain === 'general' ? 0 : strictOutput ? 1 : 4;
  const out: string[] = [...explicit];
  for (const d of domainDefaults[domain]) {
    if (out.length - explicit.length >= maxDefaults || out.length >= 4) break;
    if (!out.some((x) => x.slice(0, 10) === d.slice(0, 10))) out.push(d);
  }
  return out.slice(0, 4);
}

/**
 * 拼进首轮消息里的简短交付契约（不污染议题标题，圆桌不拼）。
 * 注意：判据必须声明为「内部核对用，不外写自证备注」——否则模型会在短正文后附「核对：…无占位符」「依据：…链接」，把严格字数交付撑爆。
 */
export function formatCriteriaBlock(criteria: string[]): string {
  if (criteria.length === 0) return '';
  return `\n\n【交付判据（仅供内部核对，不写进交付正文）】请在交付前自行核对这些标准，严禁把「核对」「自检」「依据/来源附注」「未超字数/无占位符」等自证说明附在成品后面（用户明确要求写出依据的除外），只输出用户要求的正文本身；若确实达不到则在正文中简要如实说明缺口：\n${criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`;
}

export function runDeterministicChecks(input: {
  taskText: string;
  finalText: string;
  confirmOnly?: boolean;
}): string[] {
  const issues: string[] = [];
  const text = input.finalText.trim();
  if (!text) {
    issues.push('交付正文为空');
    return issues;
  }
  if (!input.confirmOnly) {
    const shortByDesign = /不超过\s*\d{1,5}\s*字|\d{1,5}\s*字以内|控制在\s*\d{1,5}\s*字|只写答案|只给.{0,4}(?:答案|数字|结果)|只回答.{0,4}|只输出|直接回答|一句话/.test(input.taskText);
    if (!shortByDesign && text.length < 6) issues.push(`交付正文过短（仅 ${text.length} 字），缺少实质内容`);
    if (/待补充|此处省略|（略）|未完待续|\[待填|\[待补充/.test(text)) {
      issues.push('正文包含「待补充 / 省略 / 未完待续」等未完成标记');
    }
    const limitMatch = input.taskText.match(/不超过\s*(\d{1,5})\s*字|(\d{1,5})\s*字以内|控制在\s*(\d{1,5})\s*字(?:以内|之内)?/);
    const limit = limitMatch ? Number(limitMatch[1] ?? limitMatch[2] ?? limitMatch[3]) : 0;
    if (limit > 0) {
      const chars = text.replace(/\s+/g, '').length;
      if (chars > limit) issues.push(`字数要求「${limit} 字以内」，实际非空白字符约 ${chars} 个`);
    }
  }
  return issues;
}

/** 提取一次 run 里执行过的工具名（子代理 capability span + 本地工具 tool.input/tool.output 事件，区分只读子代理与有副作用工具） */
export function toolNamesFromResult(result: unknown): string[] {
  const spans = (result as { trace?: { spans?: Array<Record<string, unknown>> } } | undefined)?.trace?.spans ?? [];
  const names = new Set<string>();
  for (const s of spans) {
    if (s?.kind === 'capability') {
      const attrs = (s.attributes ?? {}) as Record<string, unknown>;
      const tool = typeof attrs.tool === 'string' && attrs.tool ? attrs.tool : '';
      const name = String(s.name ?? '');
      const subagent = typeof attrs.subagent === 'string' && attrs.subagent ? attrs.subagent : '';
      if (tool) names.add(tool);
      if (name && !names.has(name)) names.add(name);
      if (subagent) names.add(subagent);
    }
    // 本地 worker 工具（code_agent / bash 等）不产生 capability span，只在 span 事件里记录调用；
    // 漏掉事件会把已发生的 code_agent 误判成未调用，也会漏判 SIDE_EFFECT_TOOLS 保护。
    const events = Array.isArray(s?.events) ? (s.events as Array<Record<string, unknown>>) : [];
    for (const ev of events) {
      if (ev?.name !== 'tool.input' && ev?.name !== 'tool.output') continue;
      const body = (ev.body ?? {}) as Record<string, unknown>;
      if (typeof body.tool === 'string' && body.tool) names.add(body.tool);
    }
  }
  return [...names];
}

export const SIDE_EFFECT_TOOLS = new Set(['code_agent', 'bash', 'screen_click', 'screen_set_text']);

export interface TextCallRequest {
  model: string;
  system: string;
  prompt: string;
  maxTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type TextCallModel = (req: TextCallRequest) => Promise<string>;

/** 直接打 Anthropic Messages 非流式接口（与 deliberate 圆桌的非流式调用同契约，禁 thinking 提速） */
export function anthropicTextModel(): TextCallModel {
  return async (req) => {
    const baseURL = (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
    const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), req.timeoutMs);
    const onAbort = (): void => ctrl.abort();
    req.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const headers = {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(apiKey ? { 'x-api-key': apiKey, authorization: `Bearer ${apiKey}` } : {}),
      };
      const baseBody = {
        model: req.model,
        stream: false,
        max_tokens: req.maxTokens,
        thinking: { type: 'disabled' },
        system: req.system,
        messages: [{ role: 'user', content: req.prompt }],
      };
      // 部分网关（如 Kimi coding 网关）只允许 temperature=0.6；若通道报温度限制则去掉该参数重试一次
      let res = await fetch(`${baseURL}/v1/messages`, {
        method: 'POST',
        redirect: 'manual',
        headers,
        body: JSON.stringify({ ...baseBody, temperature: 0.6 }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        if (res.status === 400 && /temperature/i.test(detail)) {
          res = await fetch(`${baseURL}/v1/messages`, {
            method: 'POST',
            redirect: 'manual',
            headers,
            body: JSON.stringify(baseBody),
            signal: ctrl.signal,
          });
        } else {
          throw new Error(`HTTP ${res.status}: ${detail.slice(0, 160)}`);
        }
      }
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 160);
        throw new Error(`HTTP ${res.status}: ${detail}`);
      }
      const body = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
      const text = (Array.isArray(body.content) ? body.content : [])
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text as string)
        .join('\n')
        .trim();
      if (!text) throw new Error('复核模型返回空正文');
      return text;
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
    }
  };
}

const CRITIC_RESULT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    pass: { type: 'boolean' },
    issues: { type: 'array', maxItems: 5, items: { type: 'string' } },
    note: { type: 'string' },
  },
  required: ['pass', 'issues', 'note'],
  additionalProperties: false,
};

function normalizeCriticObject(parsed: { pass?: unknown; issues?: unknown; note?: unknown; summary?: unknown }): { pass: boolean; issues: string[]; note: string } | undefined {
  if (typeof parsed.pass !== 'boolean') return undefined;
  const issues = Array.isArray(parsed.issues)
    ? parsed.issues.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim().slice(0, 160)).slice(0, 5)
    : [];
  const noteRaw = typeof parsed.note === 'string' ? parsed.note : typeof parsed.summary === 'string' ? parsed.summary : '';
  return { pass: parsed.pass, issues, note: noteRaw.slice(0, 200) };
}

function parseCriticJson(raw: string): { pass: boolean; issues: string[]; note: string } | undefined {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  try {
    const parsed = JSON.parse(match[0]) as { pass?: unknown; issues?: unknown; note?: unknown; summary?: unknown };
    return normalizeCriticObject(parsed);
  } catch {
    return undefined;
  }
}

export interface VerifyDeliveryInput {
  taskText: string;
  finalText: string;
  criteria: string[];
  source?: string;
  toolNames?: string[];
  deliberate?: boolean;
  mock?: boolean;
  skipModelReview?: boolean;
  /** 工具真实返回的摘要证据（buildEvidencePack 产出），供复核模型对照正文事实而非只看工具名 */
  evidenceText?: string;
  evidenceSources?: string[];
  /** 工具证据统计（网页抓取成功率、检索空结果数等），用于零结果硬拦截与跳过模型复核前的把关 */
  grounding?: GroundingSignals;
  /** 硬路由必须实际调用到的工具（如代码硬路由要求 code_agent）：trace 未调用则确定性判硬伤，不自动改写正文 */
  requireTools?: string[];
  /** 只读方案（plan）任务：正文列出未来计划改动的文件不等于本轮已改文件 */
  planMode?: boolean;
  signal?: AbortSignal;
  now?: () => number;
}

/**
 * 保守判断「无需再花一次模型调用做复核」的简单交付：
 * - 只限无本机/代码副作用工具的短回答（≤120 字、判据 ≤2 条且确定性规则自检零问题）或简短规矩确认；
 * - 显式设 SUPERDESK_VERIFY_MODEL=0 可全局关闭模型复核（仍保留规则自检）。
 * 长报告、方案对比、代码/点屏/命令结果照常走模型复核。
 */
export function shouldSkipModelReview(input: {
  taskText: string;
  finalText: string;
  criteria: string[];
  source?: string;
  toolNames?: string[];
  grounding?: GroundingSignals;
  requireTools?: string[];
}): boolean {
  if (process.env.SUPERDESK_VERIFY_MODEL === '0') return true;
  if ((input.requireTools ?? []).length > 0) {
    const have = new Set(input.toolNames ?? []);
    if ((input.requireTools ?? []).some((t) => !have.has(t))) return false;
  }
  const text = input.finalText.trim();
  if (!text || input.criteria.length > 2) return false;
  // 抓取/检索证据本身存在硬伤时绝不走「简短免复核」
  if (researchGroundingIssues(input.grounding, text).length > 0) return false;
  const toolNames = input.toolNames ?? [];
  if (toolNames.some((t) => SIDE_EFFECT_TOOLS.has(t))) return false;
  if (classifyTaskDomain(input.taskText, input.source) === 'confirm') return true;
  return text.length <= 120 && runDeterministicChecks({ taskText: input.taskText, finalText: text }).length === 0;
}

export interface VerifyDeliveryDeps {
  callModel?: TextCallModel;
  modelName?: string;
}

/** 交付前自检入口：保证返回一个可落盘的 verification，并视情况返回修订后的 finalText */
export async function verifyDelivery(
  input: VerifyDeliveryInput,
  deps: VerifyDeliveryDeps = {},
): Promise<{ verification: DeliveryVerification; finalText: string }> {
  const now = input.now ?? Date.now;
  const taskText = input.taskText.slice(0, 4000);
  const criteria = input.criteria.length > 0 ? input.criteria.slice(0, 4) : deriveAcceptanceCriteria(taskText, { source: input.source });
  const domain = classifyTaskDomain(taskText, input.source);
  const confirmOnly = domain === 'confirm';
  const finalText = input.finalText;

  const finish = (v: Omit<DeliveryVerification, 'checkedAt'>, text: string): { verification: DeliveryVerification; finalText: string } => ({
    verification: { ...v, checkedAt: now() },
    finalText: text,
  });

  if (input.deliberate) {
    return finish({ status: 'skipped', mode: 'none', criteria, issues: [], notes: '圆桌探讨已有交叉质询与定稿环节，跳过重复复核' }, finalText);
  }

  const groundingIssues = researchGroundingIssues(input.grounding, finalText);
  const inputToolNames = input.toolNames ?? [];
  const missingIssues = (input.requireTools ?? [])
    .filter((t) => !inputToolNames.includes(t))
    .map((t) => `指定编程硬路由要求实际调用 ${t}，但本轮执行记录未调用该工具（模型只给了文字答复，未真正执行编程）`);
  const detIssues = [...runDeterministicChecks({ taskText, finalText, confirmOnly }), ...groundingIssues, ...missingIssues];
  if (input.mock || input.skipModelReview || process.env.SUPERDESK_VERIFY_DELIVERY === '0' || !finalText.trim()) {
    return finish(
      {
        status: detIssues.length > 0 ? 'issues_found' : 'passed',
        mode: 'rules',
        criteria,
        issues: detIssues,
        ...(missingIssues.length > 0
          ? { notes: '硬路由执行核验未通过：未实际调用要求的编程工具' }
          : groundingIssues.length > 0
          ? { notes: '证据核验未通过：工具抓取/检索结果与交付结论不一致' }
          : input.mock
            ? { notes: '演示模式：已做规则自检' }
            : input.skipModelReview && !finalText.trim()
              ? { notes: '空正文：仅做规则自检' }
              : input.skipModelReview
                ? { notes: '简短交付：规则自检通过，按策略免模型复核' }
                : {}),
      },
      finalText,
    );
  }

  const routerCfg = getRouterConfigStatus();
  const routerKey = currentRouterApiKey();
  // 默认生产路径按当前主模型协议（Anthropic 或 OpenAI）构造 client；测试注入 callModel 时保持原有字符串契约
  const defaultTextCallModel = textModelFromClient(createConfiguredModelClient({
    protocol: routerCfg.protocol,
    baseURL: routerCfg.baseUrl,
    ...(routerKey ? { apiKey: routerKey } : {}),
  }));
  const callModel = deps.callModel ?? defaultTextCallModel;
  const model = deps.modelName || process.env.SUPERDESK_VERIFIER_MODEL?.trim() || (routerCfg.protocol === 'anthropic' ? fallbackModelsFor(currentPrimaryModel())[0] || currentPrimaryModel() : currentPrimaryModel());
  const toolNames = input.toolNames ?? [];
  const sideEffect = toolNames.some((t) => SIDE_EFFECT_TOOLS.has(t));
  const evidenceBlock = input.evidenceText
    ? `【本轮工具实际返回的证据摘录】\n${input.evidenceText.slice(0, 12_000)}${
        input.evidenceSources?.length ? `\n【涉及来源】\n${input.evidenceSources.slice(0, 15).join('、')}` : ''
      }`
    : '';

  try {
    const criticSystem =
      '你是严格的交付验收员。根据交付判据、用户原话、实际执行工具与工具真实返回的证据摘录核对交付正文。' +
      '若用户要求查资料/读文件/核网页，正文中的关键事实、数字、结论必须能在证据摘录或子代理报告里找到支撑；' +
      '证据显示抓取失败、检索无结果而正文未如实说明、或正文编造了证据里不存在的精确数字与出处时，判 pass:false。' +
      '若用户只是要求纯写作/翻译/润色且未要求查证，不要苛求外部证据。不要苛求判据之外的锦上添花。';
    const buildCriticPrompt = (text: string): string => [
      `【用户原始要求】\n${taskText}`,
      `【交付判据】\n${criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`,
      `【本轮实际调用的工具】\n${toolNames.length > 0 ? toolNames.join('、') : '（无工具调用，纯文本回复）'}`,
      ...(evidenceBlock ? [evidenceBlock] : []),
      `【交付正文】\n${text.slice(0, 16_000)}`,
      ...(input.planMode
        ? [
            '【任务模式说明】本轮是只读方案（plan）任务：用户要求「不要改文件」指本轮执行不改盘；正文列出未来若要落地需要新增/修改哪些文件是方案的正常内容，绝不能因此判「与用户要求冲突」或「未执行修改」。另工具返回在证据摘录中可能因长度被截断（截断不代表未发生），方案中的合理步骤展开若与已给证据方向一致，不要仅因细节落在摘录截断区外就判编造；明显虚构不存在的文件或函数仍应指出。',
          ]
        : []),
    ].join('\n\n');

    // 生产默认走 resultSchema 结构化提交（schema 强校验）；显式传入 callModel 的测试/自定义路径走原字符串解析
    // 初审与自动修订后的复查共用同一调用函数，防止「修订只跑规则就标 passed」高估通过率
    const callCriticFor = async (text: string): Promise<{ pass: boolean; issues: string[]; note: string } | undefined> => {
      const criticPrompt = buildCriticPrompt(text);
      return deps.callModel
        ? parseCriticJson(await callModel({
            model,
            timeoutMs: 25_000,
            maxTokens: 700,
            ...(input.signal ? { signal: input.signal } : {}),
            system: `${criticSystem}只输出 JSON：{"pass":true或false,"issues":["具体问题"],"note":"一句话总结"}`,
            prompt: criticPrompt,
          }))
        : (async () => {
            const typed = await completeStructured<{ pass: boolean; issues: string[]; note: string }>({
              system: `${criticSystem}完成后调用 submit_result 提交结果（pass、issues 数组、note 一句话总结）。`,
              prompt: criticPrompt,
              model,
              schema: CRITIC_RESULT_SCHEMA,
              protocol: routerCfg.protocol,
              baseURL: routerCfg.baseUrl,
              ...(routerKey ? { apiKey: routerKey } : {}),
              maxTokens: 700,
              timeoutMs: 25_000,
              priceOverrides: localModelPriceOverride(routerCfg.baseUrl, model),
              ...(input.signal ? { signal: input.signal } : {}),
            });
            return typed ? normalizeCriticObject(typed) : undefined;
          })();
    };
    const critic = await callCriticFor(finalText);
    if (!critic) {
      return finish(
        { status: detIssues.length > 0 ? 'issues_found' : 'unverified', mode: 'rules', criteria, issues: detIssues, notes: '模型复核返回格式异常，未完成模型复核；仅确定性规则未发现硬伤，请人工过目' },
        finalText,
      );
    }

    const mergedIssues = [...new Set([...detIssues, ...critic.issues])].slice(0, 5);
    if (critic.pass && detIssues.length === 0) {
      return finish(
        { status: 'passed', mode: 'model+rules', criteria, issues: [], ...(critic.note ? { notes: critic.note } : {}), model },
        finalText,
      );
    }

    // 纯文本交付才允许一次「无工具修订」；涉及代码/命令/点屏或证据硬伤的任务只标疑点，绝不改写事实
    const canAutoRevise =
      groundingIssues.length === 0 && missingIssues.length === 0 && !sideEffect && !confirmOnly && finalText.length <= 24_000 && mergedIssues.length > 0;
    if (canAutoRevise) {
      try {
        const revisedRaw = await callModel({
          model: deps.modelName || currentPrimaryModel(),
          timeoutMs: 35_000,
          maxTokens: 4096,
          ...(input.signal ? { signal: input.signal } : {}),
          system: '你是交付物修订助手。根据用户原始要求、交付判据与复核意见修订草稿，保留正确事实与原有优点，不编造未核实的新事实、不假装执行过工具；若提供了工具证据摘录，修订不得引入证据之外的新事实。直接输出修订后的成品正文，不要任何「以下是修订版」之类的前言或解释。',
          prompt: [
            `【用户原始要求】\n${taskText}`,
            `【交付判据】\n${criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`,
            ...(evidenceBlock ? [evidenceBlock] : []),
            `【复核发现的问题】\n${mergedIssues.map((x) => `- ${x}`).join('\n')}`,
            `【待修订草稿】\n${finalText.slice(0, 24_000)}`,
          ].join('\n\n'),
        });
        const cleaned = revisedRaw.replace(/^```(?:markdown|md|text)?\n([\s\S]*?)\n```$/i, '$1').trim();
        if (cleaned.length >= 15) {
          const afterIssues = runDeterministicChecks({ taskText, finalText: cleaned, confirmOnly });
          if (afterIssues.length === 0) {
            let recritic: { pass: boolean; issues: string[]; note: string } | undefined;
            try {
              recritic = await callCriticFor(cleaned);
            } catch {
              recritic = undefined;
            }
            if (recritic?.pass) {
              return finish(
                {
                  status: 'passed',
                  mode: 'model+rules',
                  criteria,
                  issues: [],
                  revised: true,
                  notes: `已按复核意见自动修订并复查通过：${recritic.note || critic.note || mergedIssues.join('；')}`,
                  model,
                },
                cleaned,
              );
            }
            if (!recritic) {
              // 规则复检通过但模型复查未完成：不替换原稿，降级 unverified，绝不冒充 passed
              return finish(
                {
                  status: 'unverified',
                  mode: 'model+rules',
                  criteria,
                  issues: mergedIssues,
                  notes: `已生成修订稿但模型复查未返回有效结论，保留原稿；原复核意见：${critic.note || mergedIssues.join('；')}`,
                  model,
                },
                finalText,
              );
            }
            const remain = recritic.issues.slice(0, 5).filter(Boolean);
            return finish(
              {
                status: 'issues_found',
                mode: 'model+rules',
                criteria,
                issues: remain.length > 0 ? remain : ['自动修订后模型复查仍未通过'],
                revised: false,
                notes: `自动修订后复查仍有未满足项（保留原稿）：${recritic.note || remain.join('；')}`,
                model,
              },
              finalText,
            );
          }
          return finish(
            { status: 'issues_found', mode: 'model+rules', criteria, issues: afterIssues, revised: false, notes: critic.note || '自动修订后仍有未满足项', model },
            finalText,
          );
        }
      } catch {
        // 修订失败不阻塞交付，退回原始稿并附复核意见
      }
    }

    return finish(
      {
        status: 'issues_found',
        mode: 'model+rules',
        criteria,
        issues: mergedIssues,
        notes: sideEffect ? `涉及本机/编程操作，未自动改写交付正文：${critic.note || '请结合疑点确认'}` : critic.note || '交付与判据存在差距，请过目',
        model,
      },
      finalText,
    );
  } catch {
    return finish(
      {
        status: detIssues.length > 0 ? 'issues_found' : 'unverified',
        mode: 'rules',
        criteria,
        issues: detIssues,
        notes: '模型复核暂不可用（超时或通道异常），未完成模型复核；仅确定性规则未发现硬伤，结论标记为未完整验证',
      },
      finalText,
    );
  }
}
