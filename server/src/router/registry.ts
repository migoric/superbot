/**
 * 显式注册表。
 * - workers：纯文本 @SubAgent（researcher / writer / delegate）
 * - local-tools：本地操作 @Tool（带审批闸），挂在 Router 顶层
 * - coding-tools：code_agent @Tool（带审批闸），调多引擎编程层（Claude Code / Codex / Kimi / DeepSeek），同样挂 Router 顶层
 *   —— 因为 agentia 不向上传播 SubAgent 内部的挂起，见 workers/index.ts 注释
 */
import type { Provider } from '@migor/agentia';
import { Workers } from '../workers/index.js';
import { LocalTools } from '../workers/tools.js';
import { CodingTools } from '../workers/coding.js';
import { ResearchTools } from '../tools/research-tools.js';
import { SkillTools } from '../tools/skill-tools.js';
import { WebSearchTools } from '../tools/web-search-tools.js';
import { FileReadTools } from '../tools/file-read-tools.js';
import { TimerTools } from '../tools/timer-tools.js';

export const providers: Provider[] = [
  { provide: 'workers', useClass: Workers },
  { provide: 'local-tools', useClass: LocalTools },
  { provide: 'coding-tools', useClass: CodingTools },
  { provide: 'research-tools', useClass: ResearchTools },
  { provide: 'skill-tools', useClass: SkillTools },
  { provide: 'web-search-tools', useClass: WebSearchTools },
  { provide: 'file-read-tools', useClass: FileReadTools },
  { provide: 'timer-tools', useClass: TimerTools },
];
