/**
 * 本地操作 Worker 的工具集。
 *
 * 设计取舍（与 duo-agent 一脉相承）：
 * - snapshot 只读，不审批
 * - click / set_text 有副作用，approval: 'required' → HITL 闸，手机端批准才执行
 * - 工具不持有连接，从 blackboard 取 bridge；没有 bridge 时返回可读错误而非崩溃
 *
 * 这里不依赖 DuoRemote 的具体类型，只约定duck type（snapshot/click/setText），
 * 因此既可接真 DuoRemote，也可在 mock 模式塞一个假 bridge。
 */
import { Tool, RunContext } from '@migor/agentia';
import { runBashSafe } from '../tools/shell-runner.js';
import { childSignalForRun, currentRunToken } from '../tasks/live.js';

export interface AxSnapshot {
  app: string;
  items: Array<{ id: string; role: string; title?: string; value?: string; enabled?: boolean }>;
  texts?: string[];
  rev?: number;
  truncated?: boolean;
}

export interface AxResult {
  ok: boolean;
  rev?: number;
  error?: string;
}

export interface Bridge {
  snapshot(app?: string): Promise<AxSnapshot>;
  click(id: string): Promise<AxResult>;
  setText(id: string, value: string): Promise<AxResult>;
}

function bridge(): Bridge {
  const b = RunContext.current()?.get('bridge') as Bridge | undefined;
  if (!b) throw new Error('本任务没有本地执行桥（bridge）。只能在连着 Mac 宿主的任务里做界面操作。');
  return b;
}

export class LocalTools {
  @Tool({
    name: 'screen_snapshot',
    description:
      '读取 Mac 应用窗口的可交互元素清单（按钮、输入框、菜单等）与可见文字。任何点击或输入前必须先调用本工具拿有效元素 id。可传 app 参数先切换到目标应用（如「计算器」「备忘录」），不传则读当前前台应用。',
    schema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: '可选：目标应用名（中英文均可，如 Calculator / 计算器、Notes / 备忘录、Safari）。不传读当前前台应用' },
      },
      additionalProperties: false,
    },
    strict: true,
  })
  async screen_snapshot(input?: { app?: string }): Promise<string> {
    try {
      const s = await bridge().snapshot(input?.app);
      const lines = s.items.map((i) => {
        const label =
          i.title && i.value !== undefined
            ? `${i.title}（当前：${i.value}）`
            : (i.title ?? i.value ?? '（无标题）');
        return `${i.id} | ${i.role.replace(/^AX/, '')} | ${label}${i.enabled === false ? ' [禁用]' : ''}`;
      });
      const out = [`前台应用：${s.app}${s.truncated ? '（已截断）' : ''}`, '可交互元素：', ...lines];
      if (s.texts && s.texts.length > 0) out.push('可见文字：' + s.texts.slice(0, 24).join(' | ').slice(0, 1200));
      return out.join('\n');
    } catch (e) {
      return `读取屏幕失败：${e instanceof Error ? e.message : String(e)}`;
    }
  }

  @Tool({
    name: 'screen_click',
    description: '点击 Mac 前台窗口里的一个语义元素（按 id）。id 必须来自最近的 screen_snapshot。有副作用，需用户审批。',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '元素 id，例如 e02' },
        why: { type: 'string', description: '为什么点它，给用户审批时看' },
      },
      required: ['id', 'why'],
      additionalProperties: false,
    },
    strict: true,
    approval: 'required',
  })
  async screen_click(input: { id: string; why: string }): Promise<string> {
    const r = await bridge().click(input.id);
    return r.ok ? `已点击 ${input.id}（界面版本 ${r.rev ?? '?'}）` : `点击失败：${r.error ?? `元素 ${input.id} 已失效，请重新 snapshot`}`;
  }

  @Tool({
    name: 'screen_set_text',
    description: '给 Mac 前台窗口的输入框写文本（按 id）。有副作用，需用户审批。',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '输入框元素 id' },
        value: { type: 'string', description: '要写入的文本' },
        why: { type: 'string', description: '为什么写这段文本，给用户审批时看' },
      },
      required: ['id', 'value', 'why'],
      additionalProperties: false,
    },
    strict: true,
    approval: 'required',
  })
  async screen_set_text(input: { id: string; value: string; why: string }): Promise<string> {
    const r = await bridge().setText(input.id, input.value);
    return r.ok ? `已写入 ${input.id}：${input.value}` : `写入失败：${r.error ?? `元素 ${input.id} 不是输入框或已失效`}`;
  }

  @Tool({
    name: 'bash',
    description:
      '在本机 Mac 上执行一条 shell（bash）命令，可访问家目录/桌面/下载/任意项目路径（不限于编程项目目录）。' +
      '适合：跨目录找文件（find/mdfind）、全文搜内容（grep）、跑命令查看系统状态、批量处理或执行用户明确交代的 shell 操作。' +
      '有真实副作用风险，每次执行前都会先请用户批准（why 与 command 会展示在审批卡片上）。单条超时上限 120 秒。',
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
    approval: 'required',
    metadata: { risk: 'external', sideEffect: 'non-idempotent' },
  })
  async bash(input: { command: string; cwd?: string; timeout_seconds?: number; why?: string }): Promise<string> {
    const token = currentRunToken();
    const signal = childSignalForRun(token);
    return runBashSafe(input, { readOnly: false, ...(signal ? { signal } : {}) });
  }
}
