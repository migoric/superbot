/**
 * 自动记忆沉淀（无需用户手动点「提炼」）：
 * - 正常完成的任务：从用户交代与交付摘要里提炼可复用偏好/事实/规矩（writePathAsync → utility model 提炼，未配置时回退规则抽取）；
 * - 赞踩反馈附带文字说明：提炼用户的纠正或偏好（bot 作用域，避免污染其它专员）；
 * - 安全门控：persistPending + gateClaims，低置信与主观主张一律进 needConfirm 待确认，确认前绝不注入 prompt；
 * - 自动优化：每次写入后跑 memory.optimize()（去重、近义合并、置信度强化与生命周期晋升）。
 */
import type { SuperdeskRuntime } from './index.js';
import { titleOfRecord } from '../bots/hive.js';

const inflightTasks = new Set<string>();

export function buildTaskAutoLearnMaterial(rec: Record<string, unknown>): { material: string; taskText: string } | null {
  if (String(rec.status) !== 'succeeded') return null;
  const bb = (rec.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
  const rawText = typeof bb.taskText === 'string' && bb.taskText.trim() ? bb.taskText : titleOfRecord(rec);
  const taskText = rawText.trim().slice(0, 1500);
  if (taskText.length < 4) return null;
  const finalTextRaw = (rec.result as { finalText?: unknown } | undefined)?.finalText;
  const finalText = typeof finalTextRaw === 'string' ? finalTextRaw.trim().slice(0, 1800) : '';
  const material = [
    '【用户本次任务交代】',
    taskText,
    finalText ? '\n【本次交付结果摘要（只用于理解偏好语境，不要把一次性交付内容本身当事实记下）】' : '',
    finalText,
  ].filter(Boolean).join('\n');
  return { material, taskText };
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
      scope: { kind: 'global' },
    });
    const opt = rt.memory.optimize();
    if (r.written.length > 0 || r.superseded.length > 0 || r.needConfirm.length > 0 || opt.merged > 0) {
      rt.audit.append({
        traceId: taskId,
        actor: 'system',
        action: `任务自动记忆沉淀：生效 ${r.written.length} 条、待确认 ${r.needConfirm.length} 条、更新旧值 ${r.superseded.length} 条${opt.merged > 0 ? `、合并重复 ${opt.merged} 条` : ''}`,
        decision: 'record',
        detail: {
          taskId,
          written: r.written.length,
          pending: r.needConfirm.length,
          superseded: r.superseded.length,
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
  input: { taskId: string; note: string; rating: 'up' | 'down'; botId?: string; taskText?: string },
): Promise<void> {
  const note = input.note.trim().slice(0, 400);
  if (note.length < 4) return;
  try {
    const material = [
      `【用户对刚完成的交付给出${input.rating === 'down' ? '批评/返工意见' : '表扬并补充偏好'}】`,
      note,
      input.taskText ? `\n【原任务背景】\n${input.taskText.slice(0, 600)}` : '',
    ].filter(Boolean).join('\n');
    const r = await rt.memory.writePathAsync(material, 'user', `feedback:${input.taskId}`, {
      persistPending: true,
      gateClaims: true,
      scope: input.botId ? { kind: 'bot', id: input.botId } : { kind: 'global' },
    });
    const opt = rt.memory.optimize();
    if (r.written.length > 0 || r.superseded.length > 0 || r.needConfirm.length > 0 || opt.merged > 0) {
      rt.audit.append({
        traceId: input.taskId,
        actor: 'system',
        action: `根据用户反馈自动沉淀记忆：生效 ${r.written.length} 条、待确认 ${r.needConfirm.length} 条`,
        decision: 'record',
        detail: { taskId: input.taskId, rating: input.rating, written: r.written.length, pending: r.needConfirm.length },
      });
    }
  } catch {
    // 忽略：反馈记录本身已落库
  }
}
