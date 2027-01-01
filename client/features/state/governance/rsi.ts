/**
 * RSI / 记忆治理 / 来源可达性 / 专员手艺库 / 插话队列 前端状态与动作。
 * 独立成模块，避免继续膨胀 store.ts；通过导入 store 的 memoryData / refresh 保持单一任务与记忆缓存。
 */
import { computed, signal, Storage } from "nsh";
import { filterMemoryList, memoryKeyOf, memoryLearnNotice, normalizeMemoryDto, pendingMemoryList } from "../../core/protocol/memory-model";
export { memoryKeyOf } from "../../core/protocol/memory-model";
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
  fetchSkillAutoEvolution,
  postSkillAutoEvolutionConfig,
  postSkillAutoEvolutionRun,
} from "../../core/api/client";
import { memoryData, governanceError } from "./governance-store";
import { lazyBoard } from "../store-bus";
import type { ExternalSessionsDto, FeedbackDto, MemoryDto, MemoryKind, MemoryScopeDto, SkillAutoEvolutionSnapshotDto, SkillDetailDto, SkillsDto, SourceStatsDto, SteerResponseDto } from "../../core/api/client";
const refresh = lazyBoard("refresh");

export const sourceStatsData = signal<SourceStatsDto | null>(null);
export const feedbackData = signal<FeedbackDto | null>(null);
export const skillsData = signal<SkillsDto | null>(null);
export const skillDetailData = signal<SkillDetailDto | null>(null);
export const skillForceHint = signal<string | null>(null);
export const skillForceAction = signal<"approve" | "canary">("approve");
export const externalSessionsData = signal<ExternalSessionsDto | null>(null);
export const skillAutoEvolution = signal<SkillAutoEvolutionSnapshotDto | null>(null);
export const rsiBusy = signal<string | null>(null);
export const rsiNotice = signal<string | null>(null);

export const memoryKindFilter = signal<"all" | MemoryKind>("all");
export const memoryOnlyPending = signal(false);
export const memorySearchText = signal("");

/** 待用户确认的记忆候选数（确认前不注入任务）；驱动治理主导航/分页与手机管理行的外露角标 */
export const pendingMemoryCount = computed(() => pendingMemoryList(memoryData()).length);

function messageOf(e: unknown): string {
  return e instanceof Error && e.message ? e.message : String(e);
}

export async function refreshRsiGovernance(): Promise<void> {
  const settle = <T,>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
  const [ss, fb, sk, mem, es] = await Promise.all([
    settle(fetchSourceStats()),
    settle(fetchFeedback(80)),
    settle(fetchSkills(false)),
    settle(fetchMemory()),
    settle(fetchExternalSessions(10)),
  ]);
  if (es.ok) externalSessionsData.set(es.value);
  if (ss.ok) sourceStatsData.set(ss.value);
  if (fb.ok) feedbackData.set(fb.value);
  if (sk.ok) skillsData.set(sk.value);
  if (mem.ok) memoryData.set(mem.value);
  // 加载失败必须让用户看到，不再静默吞成「空数据」
  const failed: string[] = [];
  if (!ss.ok) failed.push("来源可达性");
  if (!fb.ok) failed.push("反馈账本");
  if (!sk.ok) failed.push("手艺库");
  if (!mem.ok) failed.push("长期记忆");
  if (!es.ok) failed.push("本机会话");
  if (failed.length > 0) {
    const firstErr = !ss.ok ? ss.error : !fb.ok ? fb.error : !sk.ok ? sk.error : !mem.ok ? mem.error : !es.ok ? es.error : null;
    governanceError.set(`治理数据加载失败：${failed.join("、")}拉取未成功${firstErr ? `（${messageOf(firstErr)}）` : ""}，请检查本机连接后点刷新重试`);
  } else if ((governanceError() ?? "").startsWith("治理数据加载失败")) {
    governanceError.set(null);
  }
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
  try {
    skillsData.set(await fetchSkills(false));
  } catch (e) {
    governanceError.set(`手艺库列表刷新失败：${messageOf(e)}`);
  }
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
    rsiNotice.set(action === "approve" ? "已启用手艺 ✓ 专员后续匹配任务将按需加载" : action === "canary" ? "已进入灰度试用（按话题链稳定分桶；全自动闭环开启时系统会按观察窗自动转正或负反馈自动止损）" : action === "rollback" ? "已回滚到指定版本 ✓" : action === "pause" ? "已暂停该手艺（不再自动加载）" : "已归档并停用该手艺");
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

export async function validateSkillReplay(id: string, mode: "simulation" | "static" | "harness" = "harness"): Promise<boolean> {
  if (rsiBusy() !== null) return false;
  rsiBusy.set(`validate:${id}`);
  governanceError.set(null);
  try {
    const r = await postSkillValidate(id, mode);
    await refreshSkillsList();
    if (skillDetailData()?.skill.id === id) skillDetailData.set(await fetchSkillDetail(id));
    rsiNotice.set(
      r.validation.mode === "static"
        ? `静态结构检查${r.validation.verdict === "pass" ? "通过 ✓" : "未通过 ✗"}（仅校验安全红线与步骤结构，不代表真实效果提升）`
        : r.validation.mode === "harness"
          ? `沙盒真实回放${r.validation.verdict === "pass" ? "通过 ✓" : "未通过 ✗"}（任务通过率 基线 ${r.validation.scoreBaseline}% → 候选 ${r.validation.scoreCandidate}%，规则断言与留出盲测门禁）`
          : r.validation.simulated
            ? `模型推演对比${r.validation.verdict === "pass" ? "通过 ✓" : "未通过 ✗"}（方案级模拟基线 ${r.validation.scoreBaseline} → 技能 ${r.validation.scoreCandidate}，Δ ${r.validation.delta >= 0 ? "+" : ""}${r.validation.delta}，未跑真实工具，仅供参考）`
            : `模型推演验证未通过：${r.validation.report?.split("\n").slice(-1)[0] ?? "缺少有效模型评分样本"}`,
    );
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

export async function refreshSkillAutoEvolution(): Promise<void> {
  try {
    skillAutoEvolution.set(await fetchSkillAutoEvolution());
  } catch { /* 状态卡片读取失败不弹全局错误，下次进入或手动刷新自动恢复 */ }
}

export async function setSkillAutoEvolutionEnabled(enabled: boolean): Promise<boolean> {
  if (rsiBusy() !== null) return false;
  rsiBusy.set("skill-auto-config");
  try {
    const r = await postSkillAutoEvolutionConfig({ enabled });
    skillAutoEvolution.set(r.snapshot);
    rsiNotice.set(enabled ? "全自动手艺进化已开启：将自动提炼、沙盒验证、小流量灰度并在健康后转正（负反馈超标自动止损）" : "已暂停全自动闭环（含自动转正/自动回滚），手艺操作全部恢复由你手动控制");
    return true;
  } catch (e) {
    governanceError.set(messageOf(e));
    rsiNotice.set(messageOf(e));
    return false;
  } finally {
    rsiBusy.set(null);
  }
}

export async function runSkillAutoEvolutionNow(): Promise<boolean> {
  if (rsiBusy() !== null) return false;
  rsiBusy.set("skill-auto-run");
  rsiNotice.set("全自动闭环本轮执行中：候选任务挑选 → 模型蒸馏 → 沙盒真实回放门禁（约 1 分钟，可切换页面）…");
  try {
    const r = await postSkillAutoEvolutionRun();
    skillAutoEvolution.set(r.snapshot);
    rsiNotice.set(r.result.summary);
    await refreshSkillsList();
    return true;
  } catch (e) {
    governanceError.set(messageOf(e));
    rsiNotice.set(messageOf(e));
    return false;
  } finally {
    rsiBusy.set(null);
  }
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
