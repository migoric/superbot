/**
 * 自动专员（Agent）进化闭环 HTTP 接口封装（领域模块，client.ts 门面显式重导出）。
 */
import { getJson, postJson } from "./http-api";

export interface AutoAgentConfigDto {
  enabled: boolean;
  intervalMs: number;
  minSourceTasks: number;
  maxProposalsPerDay: number;
  maxCostUsdPerDay: number;
  repeat: number;
  rolloutMode: "canary-first" | "direct";
  canaryRatio: number;
  canaryWindowMs: number;
  maxLiveAgents: number;
  allowMainModelForDistill: boolean;
  baselineSkipThreshold?: number;
  extendSilentCanary?: boolean;
  minCanaryUses?: number;

}

export interface AutoAgentViewDto {
  id: string;
  name: string;
  role: string;
  brief: string;
  status: "canary" | "active" | "paused";
  version: number;
  subagentName: string;
  inputKey: string;
  toolMenu: string;
  canaryRatio: number | null;
  createdAt: number;
  stats: { calls: number; praises: number; criticisms: number };
}

export interface AutoAgentEventDto {
  at: number;
  kind: string;
  botId?: string;
  botName?: string;
  summary: string;
}

export interface AutoAgentEvolutionDto {
  config: AutoAgentConfigDto;
  running: boolean;
  runningSince: number | null;
  lastTickAt: number;
  lastAutoRunAt: number;
  lastManualRunAt: number;
  nextAutoRunAt: number;
  lastRunSummary: string;
  budget24h: { proposals24h: number; maxProposalsPerDay: number; costUsd24h: number; maxCostUsdPerDay: number };
  counts: { active: number; canary: number; paused: number };
  agents: AutoAgentViewDto[];
  events: AutoAgentEventDto[];
}

export function fetchAgentEvolution(): Promise<AutoAgentEvolutionDto> {
  return getJson<AutoAgentEvolutionDto>("/agents/auto-evolution");
}

export async function postAgentEvolutionConfig(patch: Partial<AutoAgentConfigDto>): Promise<AutoAgentEvolutionDto> {
  const r = await postJson<{ ok: boolean; snapshot: AutoAgentEvolutionDto }>("/agents/auto-evolution/config", patch);
  return r.snapshot;
}

export async function postAgentEvolutionRun(): Promise<AutoAgentEvolutionDto> {
  const r = await postJson<{ ok: boolean; snapshot: AutoAgentEvolutionDto }>("/agents/auto-evolution/run", {});
  return r.snapshot;
}

export async function postAgentEvolutionAction(
  id: string,
  action: "promote" | "pause" | "resume" | "delete",
): Promise<{ ok: boolean; summary: string; snapshot: AutoAgentEvolutionDto }> {
  return postJson<{ ok: boolean; summary: string; snapshot: AutoAgentEvolutionDto }>("/agents/auto-evolution/action", { id, action });
}
