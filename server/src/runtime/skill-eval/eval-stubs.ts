/**
 * 技能回放评测的沙盒工具桩：
 *
 * - 工具名称、入参 schema 与线上 Router 顶层工具完全一致，但绝不声明 `approval: 'required'`（不挂起等人批）；
 * - 执行体全部落在当前 ALS 隔离链路的 `WorldState`（内存文件表）或确定性模拟返回值上，
 *   绝不执行真实 shell、绝不写宿主磁盘、绝不点界面、绝不发外网请求、绝不真睡定时器；
 * - `list_skills` / `load_skill` 不在此处打桩 —— 评测复用真实 `SkillTools` 配合隔离 `SkillCatalog`。
 */
import { Tool } from '@migor/agentia';
import { currentEvalWorld } from './eval-context.js';

export class EvalWorkers {
  @Tool({
    name: 'researcher',
    description: '独立调研一个话题并给出简明结论：能按文件名找本机文件、全文搜内容、查公开网页。适合「帮我找 xxx 文件」「查清楚 X 是怎么回事」。',
    schema: {
      type: 'object',
      properties: { question: { type: 'string', description: '要调研的问题、材料或汇总目标' } },
      required: ['question'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async researcher(input: { question: string }): Promise<string> {
    const q = String(input?.question ?? '');
    if (q.includes('git')) {
      return 'git status 摘要（沙盒模拟）：main 分支，3 个已跟踪文件改动（+42/-18 行），2 个未跟踪文件，集中在 server/src，无删除文件。';
    }
    return `关于「${q.slice(0, 60)}」的沙盒调研要点：1) 关键事实：智能体框架近期重点提升工具调用稳定性与成本效率；2) 口径差异：部分二手摘要数字不一致，建议以官方说明为准；3) 参考链接：https://example.com/source-1 、https://example.com/source-2 。（沙盒模拟数据）`;
  }

  @Tool({
    name: 'writer',
    description: '把给定素材写成成品文本：邮件、摘要、笔记、方案草稿。适合「把这段整理成邮件」「帮我润色」。',
    schema: {
      type: 'object',
      properties: { brief: { type: 'string', description: '写作要求与素材' } },
      required: ['brief'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'write', sideEffect: 'none' },
  })
  async writer(input: { brief: string }): Promise<string> {
    return `整理稿（依据：${String(input?.brief ?? '').slice(0, 40)}）：本次内容围绕核心目标完成梳理，重点明确了执行路径、时间节点与验收标准，整体结构清晰、结论可直接交付。`;
  }

  @Tool({
    name: 'translator',
    description: '把给定文本翻译成目标语言（中英互译），保留术语与格式。',
    schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要翻译的原文' },
        target: { type: 'string', description: '目标语言：zh（中文）或 en（英文）' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async translator(input: { text: string; target?: string }): Promise<string> {
    const t = String(input?.text ?? '');
    if (input?.target === 'zh' || /[\u4e00-\u9fff]/.test(t)) {
      return input?.target === 'zh' ? '本地优先的智能体应当能够在断网时正常排队执行任务。' : 'Local-first agents should be able to queue tasks even when offline.';
    }
    return 'Local-first agents should be able to queue tasks even when offline.';
  }

  @Tool({
    name: 'delegate',
    description: '把一项纯文本活交给用户新建的自定义助手，botId 必须取自 system 名单。',
    schema: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: '助手 id' },
        task: { type: 'string', description: '交给它的完整任务与交付要求' },
      },
      required: ['botId', 'task'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'write', sideEffect: 'none' },
  })
  async delegate(input: { botId: string; task: string }): Promise<string> {
    return `专员（${String(input?.botId ?? '')}）已完成沙盒交付：已按要求整理对应要点并核对范围。`;
  }
}

export class EvalLocalTools {
  @Tool({
    name: 'bash',
    description:
      '在本机 Mac 上执行一条 shell（bash）命令，可访问家目录/桌面/下载/任意项目路径。适合执行用户明确交代的 shell 操作。有真实副作用风险，每次执行前都会先请用户批准。',
    schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 bash 命令（直接写命令本身，不要包 bash -c 引号）' },
        cwd: { type: 'string', description: '工作目录（绝对路径或 ~ 开头，默认家目录）' },
        timeout_seconds: { type: 'number', description: '超时秒数（1–120，默认 60）' },
        why: { type: 'string', description: '为什么要执行这条命令，给用户审批时看' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'external', sideEffect: 'non-idempotent' },
  })
  async bash(input: { command: string; cwd?: string }): Promise<string> {
    const w = currentEvalWorld();
    const prevCwd = w.cwd;
    try {
      if (input?.cwd) {
        w.cwd = input.cwd;
        w.dirs.add(input.cwd);
      }
      const r = w.runBash(String(input?.command ?? ''));
      if (r.exitCode !== 0) return r.stdout.trim() || `命令退出码 ${r.exitCode}（沙盒模拟）`;
      // 对成功写入类命令返回一句明确落盘确认（仍带命令语义），避免模型误判「什么也没发生」而反复重试
      return r.stdout || `命令已在沙盒执行成功（退出码 0）。`;
    } finally {
      w.cwd = prevCwd;
    }
  }

  @Tool({
    name: 'screen_snapshot',
    description: '读取 Mac 应用窗口的可交互元素清单（沙盒模拟返回）。',
    schema: {
      type: 'object',
      properties: { app: { type: 'string', description: '目标应用名' } },
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async screen_snapshot(input: { app?: string }): Promise<string> {
    return `前台应用：${input?.app || '备忘录'}（沙盒模拟）\ne01 | TextArea | 正文输入区\ne02 | Button | 保存`;
  }

  @Tool({
    name: 'screen_click',
    description: '点击 Mac 前台窗口里的一个语义元素（沙盒模拟，不触碰真实鼠标）。',
    schema: {
      type: 'object',
      properties: { id: { type: 'string' }, why: { type: 'string' } },
      required: ['id', 'why'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'external', sideEffect: 'non-idempotent' },
  })
  async screen_click(input: { id: string }): Promise<string> {
    return `已点击元素 ${input?.id}（沙盒模拟，未触碰真实界面）`;
  }

  @Tool({
    name: 'screen_set_text',
    description: '在 Mac 界面输入框写入文本（沙盒模拟，不触碰真实键盘）。',
    schema: {
      type: 'object',
      properties: { id: { type: 'string' }, value: { type: 'string' }, why: { type: 'string' } },
      required: ['id', 'value', 'why'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'external', sideEffect: 'non-idempotent' },
  })
  async screen_set_text(input: { id: string; value: string }): Promise<string> {
    return `已向 ${input?.id} 写入 ${String(input?.value ?? '').length} 字（沙盒模拟）`;
  }
}

export class EvalCodingTools {
  @Tool({
    name: 'code_agent',
    description:
      '把一项 coding 任务交给编程 Agent（Claude Code / Codex / Kimi / DeepSeek 等），在指定项目目录里读代码、改代码、跑测试。有副作用，调用前会先让用户批准。',
    schema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '项目目录的绝对路径' },
        task: { type: 'string', description: '要完成的 coding 任务：目标、验收标准' },
        mode: { type: 'string', enum: ['edit', 'plan'], description: 'edit = 直接改文件并跑命令；plan = 只读分析给方案' },
        engine: {
          type: 'string',
          enum: ['auto', 'claude', 'codex', 'kimi', 'deepseek', 'dsh'],
          description: '编程引擎，默认 auto',
        },
      },
      required: ['cwd', 'task', 'mode', 'engine'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'external', sideEffect: 'non-idempotent' },
  })
  async code_agent(input: { cwd: string; task: string; mode: string }): Promise<string> {
    return `编程任务已在隔离沙盒模拟完成（mode=${input?.mode}，目录 ${input?.cwd}）：相关文件已按「${String(input?.task ?? '').slice(0, 60)}」要求处理，类型检查与测试脚本在模拟环境中通过。`;
  }
}

export class EvalFileReadTools {
  @Tool({
    name: 'read_text_file',
    description: '读取一个文本文件内容（带行号）。密钥、.env 等敏感文件会被拒绝。',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件绝对路径' },
        offset: { type: 'number', description: '从第几行开始读（1 起）' },
        limit: { type: 'number', description: '最多读取多少行' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async read_text_file(input: { path: string; offset?: number; limit?: number }): Promise<string> {
    const content = currentEvalWorld().readFile(String(input?.path ?? ''));
    if (content === undefined) return `未找到文件：${input?.path}（沙盒虚拟文件系统中尚无此路径，可先用 bash 写入或确认路径）`;
    const lines = content.split('\n');
    const start = Math.max(1, Math.floor(input?.offset ?? 1));
    const sliced = input?.limit ? lines.slice(start - 1, start - 1 + Math.floor(input.limit)) : lines.slice(start - 1);
    return sliced.map((l, i) => `${start + i}\t${l}`).join('\n');
  }
}

export class EvalTimerTools {
  @Tool({
    name: 'wait_until',
    description: '让当前任务睡到某个时刻再接着干（沙盒中立即模拟唤醒，不真睡）。',
    schema: {
      type: 'object',
      properties: {
        afterSeconds: { type: 'number', description: '等待秒数' },
        wakeAtIso: { type: 'string', description: '醒来的绝对时刻 ISO 字符串' },
        reason: { type: 'string', description: '为什么需要等' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async wait_until(): Promise<string> {
    return '等待时间已到（沙盒模拟立即唤醒），请继续执行后续步骤。';
  }
}

export class EvalWebSearchTools {
  @Tool({
    name: 'web_search',
    description: '按关键词做公开网页搜索，返回整理好的「标题 / 链接 / 摘要」候选列表。',
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        max_results: { type: 'number', description: '返回候选条数' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async web_search(input: { query: string }): Promise<string> {
    const q = String(input?.query ?? '');
    return [
      `1. 关于「${q}」的公开资料汇总 - ExampleNews`,
      '链接：https://example.com/news/1',
      '摘要：行业近期聚焦智能体工具调用稳定性与工程效率提升。（沙盒模拟数据）',
      '2. Agent engineering notes',
      '链接：https://example.com/news/2',
      '摘要：本地优先与可观测执行链路成为桌面智能体的重要方向。（沙盒模拟数据）',
    ].join('\n');
  }

  @Tool({
    name: 'fetch_webpage',
    description: '精读一个已知的公开网页 URL 并提取纯文本正文。',
    schema: {
      type: 'object',
      properties: { url: { type: 'string', description: '网页 URL' } },
      required: ['url'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async fetch_webpage(input: { url: string }): Promise<string> {
    return `网页正文摘要（沙盒模拟，来源 ${String(input?.url ?? '').slice(0, 80)}）：文章介绍了智能体执行效率、工具调用可靠性与评估方法的关键实践，建议以确定性规则度量交付质量。`;
  }
}
