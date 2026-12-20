/**
 * 显式注册表。
 * - workers：纯文本 @SubAgent（researcher / writer / delegate）
 * - local-tools：本地操作 @Tool（带审批闸），挂在 Router 顶层
 * - coding-tools：claude_code @Tool（带审批闸），调用户本机的 Claude Code，同样挂 Router 顶层
 *   —— 因为 agentia 不向上传播 SubAgent 内部的挂起，见 workers/index.ts 注释
 */
import type { Provider } from '@migor/agentia';
import { Workers } from './workers/index.js';
import { LocalTools } from './workers/tools.js';
import { CodingTools } from './workers/coding.js';

export const providers: Provider[] = [
  { provide: 'workers', useClass: Workers },
  { provide: 'local-tools', useClass: LocalTools },
  { provide: 'coding-tools', useClass: CodingTools },
];
