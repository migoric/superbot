/**
 * Coding 工具 —— 挂在 Router 顶层（approval:'required' 的工具只能放顶层，
 * 原因见 workers/index.ts：agentia 不把 @SubAgent 内部的挂起冒泡到 run）。
 *
 * 放顶层的另一层理由：这不是「派给某个纯文本专员」，而是把活交给用户本机
 * 装好的 Claude Code（用他自己的登录态/订阅）在那个项目目录里动手，
 * 属于「会动到外部世界的动作」——所以和 screen_* 一样要过审批闸。
 */
import { Tool } from '@migor/agentia';
import { runClaudeCode, type CodingMode } from '../coders.js';

export class CodingTools {
  @Tool({
    name: 'claude_code',
    description:
      '把一项 coding 任务交给用户本机的 Claude Code，在指定项目目录里读代码、改代码、跑测试。' +
      'cwd 必须是 system 里「可编码的项目」列出的绝对路径；mode=edit 直接改文件，mode=plan 只读分析给方案。' +
      '有副作用，调用前会先让用户批准。',
    schema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '项目目录的绝对路径，例如 /Users/migor/Documents/development/software/botfloor' },
        task: { type: 'string', description: '要 Claude Code 完成的 coding 任务：目标、验收标准、相关线索（文件/报错）' },
        mode: { type: 'string', enum: ['edit', 'plan'], description: 'edit = 直接改文件并跑命令；plan = 只读分析给方案' },
      },
      required: ['cwd', 'task', 'mode'],
      additionalProperties: false,
    },
    strict: true,
    approval: 'required',
  })
  async claude_code(input: { cwd: string; task: string; mode?: CodingMode }): Promise<string> {
    const r = await runClaudeCode({ cwd: input.cwd, task: input.task, mode: input.mode === 'plan' ? 'plan' : 'edit' });
    return r.text;
  }
}
