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

export interface AxSnapshot {
  app: string;
  items: Array<{ id: string; role: string; title?: string; value?: string; enabled?: boolean }>;
  truncated?: boolean;
}

export interface AxResult {
  ok: boolean;
  rev?: number;
}

export interface Bridge {
  snapshot(): Promise<AxSnapshot>;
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
      '读取 Mac 当前前台窗口的可交互元素清单（按钮、输入框、菜单等）。任何点击或输入前必须先调用本工具拿有效元素 id。',
    schema: { type: 'object', properties: {}, additionalProperties: false },
    strict: true,
  })
  async screen_snapshot(): Promise<string> {
    const s = await bridge().snapshot();
    const lines = s.items.map(
      (i) => `${i.id} | ${i.role.replace(/^AX/, '')} | ${i.title ?? i.value ?? '（无标题）'}${i.enabled === false ? ' [禁用]' : ''}`,
    );
    return [`前台应用：${s.app}${s.truncated ? '（已截断）' : ''}`, '可交互元素：', ...lines].join('\n');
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
    return r.ok ? `已点击 ${input.id}（界面版本 ${r.rev ?? '?'}）` : `点击失败：元素 ${input.id} 已失效，请重新 snapshot`;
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
    return r.ok ? `已写入 ${input.id}：${input.value}` : `写入失败：元素 ${input.id} 不是输入框或已失效`;
  }
}
