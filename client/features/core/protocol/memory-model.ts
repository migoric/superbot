/**
 * 记忆领域共享纯模型：桌面「权限与记忆 → 长期规矩与记忆」与手机「管理 → 长期记忆」共用同一份分类、标签、
 * 过滤、去重计数与结果文案口径；两端只保留各自的 UI 布局与展示样式差异。
 */
import type { MemoryDto, MemoryEntryDto, MemoryKind } from "../api/client";

export type MemoryFilterTab = "all" | MemoryKind;

export const MEMORY_KIND_LABEL: Record<MemoryKind, string> = {
  fact: "事实",
  preference: "偏好",
  guardrail: "避坑规矩",
};

export const MEMORY_KIND_BADGE_CLS: Record<MemoryKind, string> = {
  fact: "bg-secondary text-muted-foreground",
  preference: "bg-primary/12 text-signal-ink",
  guardrail: "bg-amber-500/12 text-approval",
};

export const MEMORY_FILTER_OPTIONS: Array<{ id: MemoryFilterTab; label: string }> = [
  { id: "all", label: "全部" },
  { id: "guardrail", label: "避坑规矩" },
  { id: "preference", label: "偏好" },
  { id: "fact", label: "事实" },
];

/** 与后端 inferMemoryKind 对齐，并兼容历史 rule: / fact: / pref: / guard: 前缀条目 */
export function memoryKindOf(e: { key: string; kind?: MemoryKind }): MemoryKind {
  if (e.key.startsWith("rule:")) return "guardrail";
  if (e.kind === "fact" || e.kind === "preference" || e.kind === "guardrail") return e.kind;
  if (e.key.startsWith("guard:") || e.key.startsWith("guard.")) return "guardrail";
  if (e.key.startsWith("pref:") || e.key.startsWith("pref.")) return "preference";
  return "fact";
}

export function memoryKeyOf(e: { id?: string; key: string }): string {
  return e.id ?? e.key;
}

export function memoryScopeLabel(
  scope: { kind: string; id?: string } | undefined,
  resolveBotName?: (id: string) => string | undefined,
): string {
  if (!scope || scope.kind === "global" || !scope.id) return "全局通用";
  if (scope.kind === "bot") return `仅 ${resolveBotName?.(scope.id) ?? scope.id}`;
  if (scope.kind === "workspace") return `空间 ${scope.id === "default" ? "默认" : scope.id}`;
  return `项目 ${scope.id}`;
}

export const MEMORY_ORIGIN_LABEL: Record<MemoryEntryDto["origin"], string> = {
  user: "你亲口说的",
  tool: "工具实测",
  web: "网页外部",
  inferred: "经验提炼",
};

export function memorySourceSummary(e: MemoryEntryDto): string {
  if (e.key.startsWith("rule:")) return "长期规矩（同步专员档案）";
  return `${MEMORY_ORIGIN_LABEL[e.origin] ?? e.origin} · ${(e.source ?? "").slice(0, 40)}`;
}

export function pendingMemoryList(data: MemoryDto | null | undefined): MemoryEntryDto[] {
  return (data?.entries ?? [])
    .filter((e) => !e.revoked && e.needConfirm)
    .sort((a, b) => b.at - a.at);
}

export function activeMemoryCount(data: MemoryDto | null | undefined): number {
  return (data?.entries ?? []).filter((e) => !e.revoked && !e.needConfirm).length;
}

/** 统一主列表/筛选过滤：默认主列表 excludePending=true，避免待确认项与顶部确认框重复出现 */
export function filterMemoryList(
  data: MemoryDto | null | undefined,
  opts: { query?: string; kind?: MemoryFilterTab; onlyPending?: boolean; excludePending?: boolean } = {},
): MemoryEntryDto[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const kind = opts.kind ?? "all";
  return (data?.entries ?? []).filter((e) => {
    if (e.revoked) return false;
    if (opts.onlyPending && !e.needConfirm) return false;
    if (opts.excludePending && e.needConfirm) return false;
    if (kind !== "all" && memoryKindOf(e) !== kind) return false;
    if (q && !`${e.key}\n${e.value}\n${e.source}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

/** 接口部分响应（如 /memory/revoke 不返回 count）统一补齐 count 与 pendingCount */
export function normalizeMemoryDto(dto: Partial<MemoryDto> & { entries: MemoryEntryDto[] }): MemoryDto {
  const entries = dto.entries ?? [];
  const computedPending = entries.filter((e) => !e.revoked && e.needConfirm).length;
  const computedCount = entries.filter((e) => !e.revoked).length;
  return {
    entries,
    count: typeof dto.count === "number" ? dto.count : computedCount,
    pendingCount: typeof dto.pendingCount === "number" ? dto.pendingCount : computedPending,
  };
}

export function memoryLearnNotice(r: { written: number; pending: number }): string {
  if (r.pending > 0) return `已提炼 ${r.pending} 条候选记忆，点「确认生效」后才会注入任务（避免未验证经验污染行为）`;
  if (r.written > 0) return `已提炼并写入 ${r.written} 条记忆`;
  return "这段材料里没有提炼出新的可复用经验";
}
