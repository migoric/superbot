/**
 * Coding 工具 `code_agent` —— 挂在 Router 顶层（approval:'required' 的工具只能放顶层，
 * 原因见 workers/index.ts：agentia 不把 @SubAgent 内部的挂起冒泡到 run）。
 *
 * 统一承接多引擎编程任务：Claude Code（本机 CLI）/ Codex（本机 Codex CLI）/
 * Kimi Code（内置模型编程 Agent）/ DeepSeek（内置模型编程 Agent）。
 * 属于「会动到外部世界的动作」——和 screen_* 一样必须过审批闸，且支持按项目目录精确放权。
 */
import { Tool } from '@migor/agentia';
import { runCodingTask, type CodingMode, type CoderEngine } from '../coders.js';

export class CodingTools {
  @Tool({
    name: 'code_agent',
    description:
      '把一项 coding 任务交给编程 Agent（支持 Claude Code / Codex / Kimi / DeepSeek 多引擎），在指定项目目录里读代码、改代码、跑测试。' +
      'cwd 必须是 system 里「可编码的项目」列出的绝对路径；mode=edit 直接改文件并验证，mode=plan 只读分析给方案。' +
      'engine 默认 auto（自动挑当前已安装/已配置好密钥的就绪引擎）；只有用户明确点名「用 Claude / 用 Codex / 用 Kimi / 用 DeepSeek」时才填对应值。' +
      '有副作用，调用前会先让用户批准。',
    schema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '项目目录的绝对路径，例如 /Users/migor/Documents/development/software/botfloor' },
        task: { type: 'string', description: '要完成的 coding 任务：目标、验收标准、相关线索（文件/报错）' },
        mode: { type: 'string', enum: ['edit', 'plan'], description: 'edit = 直接改文件并跑命令；plan = 只读分析给方案' },
        engine: {
          type: 'string',
          enum: ['auto', 'claude', 'codex', 'kimi', 'deepseek'],
          description: '编程引擎：auto 自动挑选已就绪引擎；claude=Claude Code CLI；codex=Codex CLI；kimi=Kimi 内置编程 Agent；deepseek=DeepSeek 内置编程 Agent',
        },
      },
      required: ['cwd', 'task', 'mode', 'engine'],
      additionalProperties: false,
    },
    strict: true,
    approval: 'required',
  })
  async code_agent(input: { cwd: string; task: string; mode?: CodingMode; engine?: CoderEngine }): Promise<string> {
    const r = await runCodingTask({
      engine: input.engine ?? 'auto',
      cwd: input.cwd,
      task: input.task,
      mode: input.mode === 'plan' ? 'plan' : 'edit',
    });
    return r.text;
  }
}
