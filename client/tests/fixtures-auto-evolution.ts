/**
 * 全自动手艺进化接口的默认 fake 路由（从 harness.ts 拆出以守住历史文件行数基线）。
 */
const agentSnap = (enabled: boolean, lastRunSummary = "") => ({
  config: {
    enabled, intervalMs: 7_200_000, minSourceTasks: 4, maxProposalsPerDay: 1, maxCostUsdPerDay: 1.5, repeat: 2,
    rolloutMode: "canary-first", canaryRatio: 0.2, canaryWindowMs: 43_200_000, maxLiveAgents: 6, allowMainModelForDistill: true,
  },
  running: false, runningSince: null, lastTickAt: 0, lastAutoRunAt: 0, lastManualRunAt: 0,
  nextAutoRunAt: 7_200_000, lastRunSummary,
  budget24h: { proposals24h: 0, maxProposalsPerDay: 1, costUsd24h: 0, maxCostUsdPerDay: 1.5 },
  counts: { active: 0, canary: 0, paused: 0 },
  agents: [],
  events: [],
});

export function autoEvolutionFakeRoutes(base: string): Record<string, (req?: { body?: string }) => { body: unknown }> {
  const snap = (enabled: boolean, lastRunSummary = "", events: Array<{ at: number; kind: string; summary: string }> = []) => ({
    config: {
      enabled, intervalMs: 1_800_000, minSourceTasks: 4, maxProposalsPerDay: 2, maxCostUsdPerDay: 1, repeat: 2,
      rolloutMode: "canary-first", canaryRatio: 0.2, canaryWindowMs: 43_200_000, maxLiveSkills: 12,
      skillCooldownMs: 86_400_000, allowMainModelForDistill: true,
    },
    running: false, runningSince: null, lastTickAt: 0, lastAutoRunAt: 0, lastManualRunAt: 0,
    nextAutoRunAt: 1_800_000, lastRunSummary,
    budget24h: { proposals24h: 0, maxProposalsPerDay: 2, costUsd24h: 0, maxCostUsdPerDay: 1 },
    counts: { active: 1, canary: 0, draft: 0, paused: 0, archived: 0 },
    events,
  });
  return {
    [`GET ${base}/skills/auto-evolution`]: () => ({ body: snap(true) }),
    [`POST ${base}/skills/auto-evolution/config`]: (req) => {
      const patch = JSON.parse(req?.body ?? "{}") as { enabled?: boolean };
      return { body: { ok: true, snapshot: snap(patch.enabled !== false) } };
    },
    [`POST ${base}/skills/auto-evolution/run`]: () => ({
      body: {
        ok: true,
        result: { outcome: "skipped", summary: "暂无满足一致性候选任务簇" },
        snapshot: snap(true, "暂无满足一致性候选任务簇", [{ at: 1, kind: "proposal_skipped", summary: "暂无满足一致性候选任务簇" }]),
      },
    }),
    [`GET ${base}/agents/auto-evolution`]: () => ({ body: agentSnap(true) }),
    [`POST ${base}/agents/auto-evolution/config`]: (req) => {
      const patch = JSON.parse(req?.body ?? "{}") as { enabled?: boolean };
      return { body: { ok: true, snapshot: agentSnap(patch.enabled !== false) } };
    },
    [`POST ${base}/agents/auto-evolution/run`]: () => ({
      body: { ok: true, result: { outcome: "skipped", summary: "暂无新专员候选簇" }, snapshot: agentSnap(true, "暂无新专员候选簇") },
    }),
  };
}
