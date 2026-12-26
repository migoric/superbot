/**
 * 自动记忆沉淀（无需用户手动点「提炼」，但 fail-closed 先经人确认）：
 * - 正常完成的任务：从用户交代原文提炼可复用偏好/事实/规矩候选（不混入 AI 交付结果，防止把模型自己的话误记成用户偏好）；
 * - 赞踩反馈附带文字说明：提炼用户的纠正或偏好（优先绑定专员 scope）；
 * - 门控铁律：自动提炼一律 forceConfirm=true 写入 needConfirm 待确认区，**确认前绝不注入 prompt**。
 *   只有用户亲口说的「以后…/记住…」显式规矩走 addRule + writeFact 直通生效，不经过自动推测管线；
 * - 作用域：优先绑定执行专员 bot scope（跨项目/跨任务安全且子代理能召回），无明确专员时绑当前 workspace spaceId，绝不默认污染全局；
 * - 自动优化：每次写入后跑 memory.optimize()（去重、近义合并、置信度强化与生命周期晋升）。
 */
import type { SuperdeskRuntime } from './index.js';
import { titleOfRecord } from '../bots/hive.js';
import { taskSpaceOfRecord } from '../tasks/task-space.js';
import type { MemoryScope } from './types.js';

const inflightTasks = new Set<string>();

export function buildTaskAutoLearnMaterial(rec: Record<string, unknown>): { material: string; taskText: string } | null {
  if (String(rec.status) !== 'succeeded') return null;
  const bb = (rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
  const rawText = typeof bb.taskText === 'string' && bb.taskText.trim() ? bb.taskText : titleOfRecord(rec);
  const taskText = rawText.trim().slice(0, 1500);
  if (taskText.length < 4) return null;
  // 只提炼用户本人交代的内容：不混入 AI 交付结果，避免把模型自己说的话误记成「用户偏好/规矩」
  const material = `【用户本次任务交代】\n${taskText}`;
  return { material, taskText };
}

function autoScopeForTask(rec: Record<string, unknown>, botIdHint?: string): MemoryScope {
  const bb = (rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
  const botId = botIdHint ?? (typeof bb.botId === 'string' ? bb.botId : '');
  if (botId && botId !== 'assistant') return { kind: 'bot', id: botId };
  const spaceId = taskSpaceOfRecord(rec);
  return spaceId ? { kind: 'workspace', id: spaceId } : { kind: 'workspace', id: 'default' };
}

export async function autoLearnFromTask(rt: SuperdeskRuntime, rec: Record<string, unknown>): Promise<void> {
  const taskId = String(rec.taskId ?? '');
  if (!taskId || inflightTasks.has(taskId)) return;
  const built = buildTaskAutoLearnMaterial(rec);
  if (!built) return;
  inflightTasks.add(taskId);
  try {
    const r = await rt.memory.writePathAsync(built.material, 'user', `auto-task:${taskId}`, {
      persistPending: true,
      gateClaims: true,
      forceConfirm: true,
      scope: autoScopeForTask(rec),
    });
    const opt = rt.memory.optimize();
    if (r.needConfirm.length > 0 || opt.merged > 0) {
      rt.audit.append({
        traceId: taskId,
        actor: 'system',
        action: `任务自动记忆候选：待确认 ${r.needConfirm.length} 条（确认前不注入）${opt.merged > 0 ? `、合并重复 ${opt.merged} 条` : ''}`,
        decision: 'record',
        detail: {
          taskId,
          written: 0,
          pending: r.needConfirm.length,
          superseded: 0,
          merged: opt.merged,
        },
      });
    }
  } catch {
    // 记忆沉淀失败绝不影响任务终态与交付
  } finally {
    inflightTasks.delete(taskId);
  }
}

export async function autoLearnFromFeedbackNote(
  rt: SuperdeskRuntime,
  input: { taskId: string; note: string; rating: 'up' | 'down'; botId?: string; taskText?: string; spaceId?: string },
): Promise<void> {
  const note = input.note.trim().slice(0, 400);
  if (note.length < 4) return;
  try {
    const material = [
      `【用户对刚完成的交付给出${input.rating === 'down' ? '批评/返工意见' : '表扬并补充偏好'}】`,
      note,
      input.taskText ? `\n【原任务背景】\n${input.taskText.slice(0, 600)}` : '',
    ].filter(Boolean).join('\n');
    const scope: MemoryScope = input.botId
      ? { kind: 'bot', id: input.botId }
      : { kind: 'workspace', id: input.spaceId || 'default' };
    const r = await rt.memory.writePathAsync(material, 'user', `feedback:${input.taskId}`, {
      persistPending: true,
      gateClaims: true,
      forceConfirm: true,
      scope,
    });
    const opt = rt.memory.optimize();
    if (r.needConfirm.length > 0 || opt.merged > 0) {
      rt.audit.append({
        traceId: input.taskId,
        actor: 'system',
        action: `根据用户反馈沉淀记忆候选：待确认 ${r.needConfirm.length} 条（确认前不注入）`,
        decision: 'record',
        detail: { taskId: input.taskId, rating: input.rating, written: 0, pending: r.needConfirm.length },
      });
    }
  } catch {
    // 忽略：反馈记录本身已落库
  }
}
