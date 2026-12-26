/**
 * RSI / 记忆治理 / 来源可达性 / 专员手艺库 / 插话队列 前端状态与动作。
 * 独立成模块，避免继续膨胀 store.ts；通过导入 store 的 memoryData / refresh 保持单一任务与记忆缓存。
 */
import { signal, Storage } from "nsh";
import { filterMemoryList, memoryKeyOf, memoryLearnNotice, normalizeMemoryDto } from "../core/memory-model";
export { memoryKeyOf } from "../core/memory-model";
import {
  fetchMemory,
  fetchSourceStats,
  fetchFeedback,
  fetchSkills,
  fetchSkillDetail,
  postMemoryConfirm,
  postMemoryReject,
  postMemoryUpdate,
  postMemoryLearn,
  postSourceStatsReset,
  postSkillPropose,
  postSkillAction,
  postSkillEdit,
  postTaskSteer,
  postTaskFeedback,
  cancelTaskQueueItem,
  postSkillValidate,
  fetchExternalSessions,
  type MemoryDto,
  type MemoryKind,
  type MemoryScopeDto,
  type SourceStatsDto,
  type FeedbackDto,
  type SkillsDto,
  type SkillDetailDto,
  type SteerResponseDto,
  type ExternalSessionsDto,
} from "../core/api";
import { memoryData, refresh, governanceError } from "./store";

export const sourceStatsData = signal<SourceStatsDto | null>(null);
export const feedbackData = signal<FeedbackDto | null>(null);
export const skillsData = signal<SkillsDto | null>(null);
export const skillDetailData = signal<SkillDetailDto | null>(null);
export const skillForceHint = signal<string | null>(null);
export const skillForceAction = signal<"approve" | "canary">("approve");
export const externalSessionsData = signal<ExternalSessionsDto | null>(null);
export const rsiBusy = signal<string | null>(null);
export const rsiNotice = signal<string | null>(null);

export const memoryKindFilter = signal<"all" | MemoryKind>("all");
export const memoryOnlyPending = signal(false);
export const memorySearchText = signal("");

function messageOf(e: unknown): string {
  return e instanceof Error && e.message ? e.message : String(e);
}

export async function refreshRsiGovernance(): Promise<void> {
  const [ss, fb, sk, mem, es] = await Promise.all([
    fetchSourceStats().catch(() => null),
    fetchFeedback(80).catch(() => null),
    fetchSkills(false).catch(() => null),
    fetchMemory().catch(() => null),
    fetchExternalSessions(10).catch(() => null),
  ]);
  if (es) externalSessionsData.set(es);
  if (ss) sourceStatsData.set(ss);
  if (fb) feedbackData.set(fb);
  if (sk) skillsData.set(sk);
  if (mem) memoryData.set(mem);
}

export function filteredMemoryEntries(data: MemoryDto | null) {
  // 主列表只展示已生效记忆（顶部待确认框单独展示 pending），避免同一条待确认记忆在一屏出现两次
  return filterMemoryList(data, {
    query: memorySearchText(),
    kind: memoryKindFilter(),
    onlyPending: memoryOnlyPending(),
    excludePending: !memoryOnlyPending(),
  });
}

async function runMemoryAction(key: string, fn: () => Promise<MemoryDto>): Promise<boolean> {
  if (rsiBusy() !== null) return false;
  rsiBusy.set(key);
  governanceError.set(null);
  try {
    const dto = await fn();
    memoryData.set(normalizeMemoryDto(dto));
    return true;
  } catch (e) {
    governanceError.set(messageOf(e));
    return false;
  } finally {
    rsiBusy.set(null);
  }
}

export const confirmMemoryEntry = (key: string): Promise<boolean> => runMemoryAction(key, () => postMemoryConfirm(key));
export const rejectMemoryEntry = (key: string): Promise<boolean> => runMemoryAction(key, () => postMemoryReject(key));

export function updateMemoryScope(key: string, scope: MemoryScopeDto): Promise<boolean> {
  return runMemoryAction(key, () => postMemoryUpdate({ key, scope }));
}

export function updateMemoryKind(key: string, kind: MemoryKind): Promise<boolean> {
  return runMemoryAction(key, () => postMemoryUpdate({ key, kind }));
}

export async function learnMemoryFromText(text: string, scope?: MemoryScopeDto, apply = false): Promise<boolean> {
  const q = text.trim();
  if (!q || rsiBusy() !== null) return false;
  rsiBusy.set("learn-memory");
  governanceError.set(null);
  try {
    const r = await postMemoryLearn({ text: q, ...(scope ? { scope } : {}), ...(apply ? { apply: true } : {}) });
    memoryData.set(normalizeMemoryDto({ entries: r.entries, count: r.entries.length, pendingCount: r.pendingCount }));
    rsiNotice.set(memoryLearnNotice(r));
    return true;
  } catch (e) {
    governanceError.set(messageOf(e));
    return false;
  } finally {
    rsiBusy.set(null);
  }
}

export async function resetSourceStats(domain?: string, all = false): Promise<void> {
  if (rsiBusy() !== null) return;
  rsiBusy.set(domain ?? "all-sources");
  try {
    const next = await postSourceStatsReset(all ? { all: true } : { ...(domain ? { domain } : {}) });
    sourceStatsData.set(next);
    rsiNotice.set(domain ? `已清除 ${domain} 的历史负面抓取记录` : "已清空全部来源可达性历史");
  } catch (e) {
    governanceError.set(messageOf(e));
  } finally {
    rsiBusy.set(null);
  }
}

async function refreshSkillsList(): Promise<void> {
  const sk = await fetchSkills(false).catch(() => null);
  if (sk) skillsData.set(sk);
}

export async function proposeSkillFromRecent(input?: { botId?: string; instruction?: string; taskIds?: string[]; skillId?: string; nameHint?: string }): Promise<boolean> {
  if (rsiBusy() !== null) return false;
  rsiBusy.set("propose-skill");
  governanceError.set(null);
  try {
    const r = await postSkillPropose(input ?? {});
    await refreshSkillsList();
    skillDetailData.set(await fetchSkillDetail(r.skill.id));
    rsiNotice.set(`已生成「${r.skill.name}」候选提案（${r.distilledBy === "llm" ? "模型蒸馏" : "模板整理"}），请审阅后点「启用」才会交给专员使用`);
    return true;
  } catch (e) {
    governanceError.set(messageOf(e));
    return false;
  } finally {
    rsiBusy.set(null);
  }
}

export async function openSkillDetail(id: string): Promise<void> {
  try {
    skillDetailData.set(await fetchSkillDetail(id));
  } catch (e) {
    governanceError.set(messageOf(e));
  }
}

export function closeSkillDetail(): void {
  skillDetailData.set(null);
}

export async function skillAction(id: string, action: "approve" | "pause" | "archive" | "rollback" | "canary", versionOrForce?: number | boolean): Promise<boolean> {
  if (rsiBusy() !== null) return false;
  rsiBusy.set(`skill:${id}`);
  skillForceHint.set(null);
  try {
    const body: Record<string, unknown> = {};
    if (typeof versionOrForce === "number") body.version = versionOrForce;
    if (versionOrForce === true) body.force = true;
    if (action === "canary") body.ratio = 0.2;
    await postSkillAction(id, action, body);
    await refreshSkillsList();
    if (skillDetailData()?.skill.id === id) {
      skillDetailData.set(action === "archive" ? null : await fetchSkillDetail(id));
    }
    rsiNotice.set(action === "approve" ? "已启用手艺 ✓ 专员后续匹配任务将按需加载" : action === "canary" ? "已进入灰度试用（20% 匹配任务随机分流，负向反馈过高会自动回滚）" : action === "rollback" ? "已回滚到指定版本 ✓" : action === "pause" ? "已暂停该手艺（不再自动加载）" : "已归档并停用该手艺");
    return true;
  } catch (e) {
    if ((e as { status?: number } | null)?.status === 409 && (action === "approve" || action === "canary")) {
      skillForceAction.set(action);
      skillForceHint.set(id);
    }
    governanceError.set(messageOf(e));
    rsiNotice.set(messageOf(e));
    return false;
  } finally {
    rsiBusy.set(null);
  }
}

export async function validateSkillReplay(id: string, mode: "simulation" | "static" = "simulation"): Promise<boolean> {
  if (rsiBusy() !== null) return false;
  rsiBusy.set(`validate:${id}`);
  governanceError.set(null);
  try {
    const r = await postSkillValidate(id, mode);
    await refreshSkillsList();
    if (skillDetailData()?.skill.id === id) skillDetailData.set(await fetchSkillDetail(id));
    rsiNotice.set(`回放验证${r.validation.verdict === "pass" ? "通过 ✓" : "未通过 ✗"}（基线 ${r.validation.scoreBaseline} → 技能 ${r.validation.scoreCandidate}，Δ ${r.validation.delta >= 0 ? "+" : ""}${r.validation.delta}，模拟推演无外部副作用）`);
    return true;
  } catch (e) {
    governanceError.set(messageOf(e));
    return false;
  } finally {
    rsiBusy.set(null);
  }
}

export async function refreshExternalSessionsNow(): Promise<void> {
  const es = await fetchExternalSessions(10, true).catch(() => null);
  if (es) externalSessionsData.set(es);
}

export async function saveSkillDraft(id: string, content: string, approveNow: boolean): Promise<boolean> {
  if (rsiBusy() !== null) return false;
  rsiBusy.set(`skill:${id}`);
  try {
    await postSkillEdit(id, { content, approve: approveNow });
    await refreshSkillsList();
    skillDetailData.set(await fetchSkillDetail(id));
    rsiNotice.set(approveNow ? "已保存并启用最新版本 ✓" : "已保存为候选提案（线上仍用旧版本，点「启用」后生效）");
    return true;
  } catch (e) {
    governanceError.set(messageOf(e));
    return false;
  } finally {
    rsiBusy.set(null);
  }
}

export async function cancelQueueItem(taskId: string, queueId: string): Promise<void> {
  try {
    await cancelTaskQueueItem(taskId, queueId);
    await refresh();
  } catch (e) {
    governanceError.set(messageOf(e));
  }
}

/** 在跑任务插话/排队：返回后端响应，由调用方决定跳转或提示 */
export async function steerActiveTask(taskId: string, text: string, mode: "steer" | "queue", botId?: string): Promise<SteerResponseDto> {
  const res = await postTaskSteer(taskId, text, mode, botId);
  await refresh().catch(() => undefined);
  return res;
}

const TASK_RATING_STORAGE_KEY = "superbot.taskRatings";
export const taskRatingMap = signal<Record<string, "up" | "down">>({});
export const taskRatingBusy = signal<string | null>(null);
/** 详情页直接可读的最新一次反馈结果/错误（toast 之外的常驻可访问反馈，手机与桌面详情共用） */
export const taskRatingFeedback = signal<{ taskId: string; ok: boolean; text: string } | null>(null);

let taskRatingsHydrated = false;
export function hydrateTaskRatings(): void {
  if (taskRatingsHydrated) return;
  taskRatingsHydrated = true;
  void Storage.getItem(TASK_RATING_STORAGE_KEY)
    .then((raw) => {
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, "up" | "down">;
      if (parsed && typeof parsed === "object") taskRatingMap.update((cur) => ({ ...parsed, ...cur }));
    })
    .catch(() => undefined);
}

export async function rateTaskDelivery(taskId: string, rating: "up" | "down", note?: string): Promise<boolean> {
  hydrateTaskRatings();
  if (taskRatingBusy()) return false;
  const cleanNote = (note ?? "").trim().slice(0, 400);
  taskRatingBusy.set(taskId);
  try {
    await postTaskFeedback(taskId, rating, cleanNote || undefined);
    taskRatingMap.update((m) => ({ ...m, [taskId]: rating }));
    void Storage.setItem(TASK_RATING_STORAGE_KEY, JSON.stringify(taskRatingMap())).catch(() => undefined);
    const msg = cleanNote
      ? `已记下${rating === "up" ? "好评与补充说明" : "改进意见"}，会自动提炼进长期记忆候选`
      : rating === "up"
        ? "已记下好评，这次做法会作为提炼好手艺的优先素材"
        : "已记下改进反馈；补一句具体哪里不对，会自动沉淀成避坑记忆";
    rsiNotice.set(msg);
    taskRatingFeedback.set({ taskId, ok: true, text: msg });
    return true;
  } catch {
    const msg = "反馈记录失败，请检查与 Mac 服务的连接后重试";
    taskRatingFeedback.set({ taskId, ok: false, text: msg });
    return false;
  } finally {
    taskRatingBusy.set(null);
  }
}
