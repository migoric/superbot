/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：skills-api — 专员手艺库与 RSI
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError, postJson, getJson } from "./http-api";

export interface EvolvingSkillDto {
  id: string;
  name: string;
  description: string;
  status: "draft" | "active" | "canary" | "paused" | "archived";
  ownerBots: string[];
  triggers: string[];
  createdAt: number;
  updatedAt: number;
  latestVersion: number;
  liveVersion: number | null;
  previousLiveVersion?: number | null;
  canaryRatio?: number;
  lastValidation?: SkillValidationDto;
  versions: Array<{ version: number; at: number; note: string; sourceTaskIds: string[]; distilledBy: "llm" | "template" | "manual"; chars: number }>;
  stats: { uses: number; praises?: number; criticisms?: number; lastUsedAt?: number };
}

export interface SkillValidationDto {
  version: number;
  at: number;
  mode: "simulation" | "static" | "harness";
  scoreBaseline: number;
  scoreCandidate: number;
  delta: number;
  tokenOverheadPct: number;
  verdict: "pass" | "fail";
  securityPass: boolean;
  securityIssues: string[];
  sampleTaskIds: string[];
  simulated: boolean;
  report: string;
}

export interface SkillCatalogItemDto {
  id: string;
  name: string;
  description: string;
  source: "claude" | "superbot";
  ownerBots?: string[];
  triggers?: string[];
  scopeLabel?: string;
  canary?: boolean;
}

export interface SkillConsolidationDto {
  unused: Array<{ id: string; name: string }>;
  overlapping: Array<{ aId: string; aName: string; bId: string; bName: string; sharedTriggers: string[] }>;
}

export interface SkillsDto {
  skills: EvolvingSkillDto[];
  catalog: SkillCatalogItemDto[];
  consolidation?: SkillConsolidationDto;
}

export interface SkillDetailDto {
  skill: EvolvingSkillDto;
  draftContent: string | null;
  liveContent: string | null;
}

export async function fetchSkills(includeArchived = false): Promise<SkillsDto> {
  return getJson<SkillsDto>(`/skills${includeArchived ? "?archived=1" : ""}`);
}

export async function fetchSkillDetail(id: string): Promise<SkillDetailDto> {
  return getJson<SkillDetailDto>(`/skills/${encodeURIComponent(id)}`);
}

export async function postSkillPropose(input: {
  taskIds?: string[];
  chainId?: string;
  botId?: string;
  skillId?: string;
  nameHint?: string;
  instruction?: string;
}): Promise<{ ok: boolean; skill: EvolvingSkillDto; content: string; distilledBy: "llm" | "template" }> {
  return postJson("/skills/propose", input);
}

export async function postSkillAction(
  id: string,
  action: "approve" | "pause" | "archive" | "rollback" | "delete" | "canary",
  extra?: Record<string, unknown>,
): Promise<{ ok: boolean; skill?: EvolvingSkillDto }> {
  return postJson(`/skills/${encodeURIComponent(id)}/${action}`, extra ?? {});
}

export async function postSkillEdit(
  id: string,
  input: { content: string; approve?: boolean; name?: string; description?: string },
): Promise<{ ok: boolean; skill: EvolvingSkillDto }> {
  return postJson(`/skills/${encodeURIComponent(id)}/edit`, input);
}

export async function postSkillValidate(id: string, mode: "simulation" | "static" | "harness" = "harness"): Promise<{ ok: boolean; skill: EvolvingSkillDto; validation: SkillValidationDto }> {
  return postJson(`/skills/${encodeURIComponent(id)}/validate`, { mode });
}

export async function harvestTasksApi(input: { limit?: number; taskIds?: string[] }): Promise<{ count: number; combinedSource: string }> {
  const res = await apiFetch(`${API_BASE}/skills/rsi/harvest-failed`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { count: number; combinedSource: string };
}

export interface SkillAutoEvolutionConfigDto {
  enabled: boolean;
  intervalMs: number;
  minSourceTasks: number;
  maxProposalsPerDay: number;
  maxCostUsdPerDay: number;
  repeat: number;
  rolloutMode: "canary-first" | "direct";
  canaryRatio: number;
  canaryWindowMs: number;
  maxLiveSkills: number;
  skillCooldownMs: number;
  allowMainModelForDistill: boolean;
  failureSkillEnabled?: boolean;
  minFailureTasks?: number;
  baselineSkipThreshold?: number;
  extendSilentCanary?: boolean;
  minCanaryUses?: number;
  contentJudgeEnabled?: boolean;

}

export interface SkillAutoEvolutionEventDto {
  at: number;
  kind: string;
  skillId?: string;
  skillName?: string;
  version?: number | null;
  summary: string;
  detail?: string;
}

export interface SkillAutoEvolutionSnapshotDto {
  config: SkillAutoEvolutionConfigDto;
  running: boolean;
  runningSince: number | null;
  lastTickAt: number;
  lastAutoRunAt: number;
  lastManualRunAt: number;
  nextAutoRunAt: number;
  lastRunSummary: string;
  budget24h: { proposals24h: number; maxProposalsPerDay: number; costUsd24h: number; maxCostUsdPerDay: number };
  counts: { active: number; canary: number; draft: number; paused: number; archived: number };
  events: SkillAutoEvolutionEventDto[];
}

export async function fetchSkillAutoEvolution(): Promise<SkillAutoEvolutionSnapshotDto> {
  return getJson<SkillAutoEvolutionSnapshotDto>("/skills/auto-evolution");
}

export async function postSkillAutoEvolutionConfig(
  patch: Partial<SkillAutoEvolutionConfigDto>,
): Promise<{ ok: boolean; snapshot: SkillAutoEvolutionSnapshotDto }> {
  return postJson("/skills/auto-evolution/config", patch);
}

export async function postSkillAutoEvolutionRun(): Promise<{
  ok: boolean;
  result: { outcome: string; summary: string; skillId?: string };
  snapshot: SkillAutoEvolutionSnapshotDto;
}> {
  return postJson("/skills/auto-evolution/run", {});
}
