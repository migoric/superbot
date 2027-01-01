import { expect, test } from "nsh/test";
import { open } from "nsh/test";
import { BASE, fakeSuperdesk, doneRecord, desktop, type FakeRecord } from "./harness";

function activeRecord(id: string, title: string): FakeRecord {
  return {
    taskId: id,
    status: "running",
    createdAt: Date.now() - 20_000,
    startedAt: Date.now() - 20_000,
    spec: { messages: [{ role: "user", content: title }] },
    result: {
      trace: {
        spans: [
          {
            kind: "run",
            name: "superdesk-router",
            events: [{ time: 1, name: "tool.input", body: { tool: "web_search", tool_use_id: "tu_s", input: '{"query":"AI 新闻"}' } }],
          },
        ],
      },
    },
  } as unknown as FakeRecord;
}

test("右缘工作台：在跑卡片提供「立即插话」与「排队交代」，发送到 steer 接口并可切换模式", async () => {
  const { routes } = fakeSuperdesk({ records: [activeRecord("task_run_edge", "整理本周 AI 新闻")] });
  (routes as Record<string, unknown>)[`POST ${BASE}/tasks/task_run_edge/steer`] = (req: { body?: string }) => {
    const b = JSON.parse(req.body ?? "{}") as { mode?: string };
    return { body: { ok: true, mode: b.mode ?? "steer", taskId: "task_steered_new", queued: b.mode === "queue", dispatched: false } };
  };
  const app = await open("./edge-harness-app.tsx", { platform: "macos", width: 1280, height: 800, network: routes as never, clipboard: "" });
  await app.waitFor("id:edge-workbench");
  await app.waitFor("id:edge-steer-btn-task_run_edge");

  // 立即插话（默认模式即 steer）
  await app.press("id:edge-steer-btn-task_run_edge");
  await app.waitFor("id:edge-steer-banner");
  await app.type("id:edge-input", "别查了，直接基于已有材料写三条结论");
  await app.submit("id:edge-input");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url === `${BASE}/tasks/task_run_edge/steer` && String(r.body).includes("三条结论")),
  );
  const first = app.requests().find((r) => r.url === `${BASE}/tasks/task_run_edge/steer`);
  expect(JSON.parse(String(first?.body)).mode).toBe("steer");
  await app.waitUntil(() => !app.shows("id:edge-steer-banner"));
  expect(app.value("id:edge-input")).toBe("");

  // 排队交代按钮 + 顶部切换回立即插话按钮验证模式状态可控
  await app.press("id:edge-queue-btn-task_run_edge");
  await app.waitFor("id:edge-steer-banner");
  await app.type("id:edge-input", "补充一个国内政策角度");
  await app.submit("id:edge-input");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url === `${BASE}/tasks/task_run_edge/steer` && String(r.body).includes("国内政策角度")),
  );
  const second = app.requests().filter((r) => r.url === `${BASE}/tasks/task_run_edge/steer`)[1];
  expect(JSON.parse(String(second?.body)).mode).toBe("queue");
});

test("桌面详情：在跑任务「接着交代」支持排队/立即插话两种模式，已交付任务支持点赞反馈", async () => {
  const { routes } = fakeSuperdesk({ records: [activeRecord("task_active_1", "调研竞品动态"), doneRecord()] });
  (routes as Record<string, unknown>)[`POST ${BASE}/tasks/task_active_1/steer`] = () => ({ body: { ok: true, mode: "queue", queued: true, dispatched: false, items: [] } });
  (routes as Record<string, unknown>)[`GET ${BASE}/tasks/task_active_1/queue`] = () => ({ body: { chainId: "c1", items: [], pendingCount: 0 } });

  const app = await desktop(routes);
  await app.waitFor("id:task-task_active_1");
  await app.press("id:task-task_active_1");
  await app.waitFor("id:followup-input");
  await app.wheel("id:detail-scroll", { y: 1600 });
  await app.waitFor("id:followup-mode-queue");
  await app.waitFor("id:followup-mode-steer");

  // 排队模式发送
  await app.press("id:followup-mode-queue");
  await app.type("id:followup-input", "跑完顺便对比一下价格");
  await app.press("id:followup-send");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url === `${BASE}/tasks/task_active_1/steer`));
  const qReqs = app.requests().filter((r) => r.method === "POST" && r.url === `${BASE}/tasks/task_active_1/steer`);
  expect(JSON.parse(String(qReqs[0]?.body)).mode).toBe("queue");

  // 切换到立即插话模式
  await app.press("id:followup-mode-steer");
  await app.type("id:followup-input", "立刻改方向只看国内竞品");
  await app.press("id:followup-send");
  await app.waitUntil(() => app.requests().filter((r) => r.method === "POST" && r.url === `${BASE}/tasks/task_active_1/steer`).length >= 2);
  const allS = app.requests().filter((r) => r.method === "POST" && r.url === `${BASE}/tasks/task_active_1/steer`);
  expect(JSON.parse(String(allS[1]?.body)).mode).toBe("steer");

  // 打开已完成任务详情点「干得不错」
  await app.press("id:task-task_done");
  await app.waitFor("id:followup-input");
  await app.wheel("id:detail-scroll", { y: -2600 });
  await app.waitFor("id:task-praise-btn");
  await app.press("id:task-praise-btn");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/tasks/task_done/feedback")));
  const fReq = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/tasks/task_done/feedback"));
  expect(JSON.parse(String(fReq?.body)).rating).toBe("up");
});

test("权限记忆：待确认记忆确认后才生效；专员手艺库草稿一键启用到线上目录", async () => {
  let confirmed = false;
  let approved = false;
  const baseEntry = { key: "guard.test", value: "测试未确认记忆不注入", tier: "semantic", origin: "tool", source: "test", at: 1, confidence: 0.6 };
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const r = routes as Record<string, unknown>;
  r[`GET ${BASE}/memory`] = () => ({
    body: {
      entries: confirmed ? [{ ...baseEntry, needConfirm: false, id: "m_1" }] : [{ ...baseEntry, needConfirm: true, id: "m_1" }],
      count: 1,
      pendingCount: confirmed ? 0 : 1,
    },
  });
  r[`POST ${BASE}/memory/confirm`] = (req: { body?: string }) => {
    const b = JSON.parse(req.body ?? "{}") as { key?: string };
    if (b.key === "m_1") confirmed = true;
    return { body: { ok: true, entries: [{ ...baseEntry, needConfirm: false, id: "m_1" }], count: 1, pendingCount: 0 } };
  };
  const skillObj = () => ({
    id: "sk_demo1",
    name: "AI 新闻快筛手艺",
    description: "三步筛出高价值 AI 新闻",
    status: approved ? "active" : "draft",
    ownerBots: ["research"],
    triggers: ["新闻"],
    createdAt: 1,
    updatedAt: 2,
    latestVersion: 1,
    liveVersion: approved ? 1 : null,
    versions: [{ version: 1, at: 1, note: "首次提案", sourceTaskIds: ["t1"], distilledBy: "llm", chars: 200 }],
    stats: { uses: 0 },
  });
  r[`GET ${BASE}/skills`] = () => ({
    body: {
      skills: [skillObj()],
      catalog: approved ? [{ id: "superbot:sk_demo1", name: "AI 新闻快筛手艺", description: "三步筛出高价值 AI 新闻", source: "superbot" }] : [],
    },
  });
  r[`POST ${BASE}/skills/sk_demo1/approve`] = () => {
    approved = true;
    return { body: { ok: true, skill: skillObj() } };
  };

  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.press("id:gov-view-memory");
  await app.waitFor("id:memory-pending-box");
  await app.waitFor("id:memory-confirm-m_1");
  await app.press("id:memory-confirm-m_1");
  await app.waitUntil(() => confirmed);
  await app.waitFor("id:memory-pending-m_1", { state: "gone" });

  // 切到专员手艺库 Tab 审阅并启用草稿
  await app.press("id:gov-view-skills");
  await app.waitFor("id:skill-row-sk_demo1");
  expect(app.texts()).toContain("AI 新闻快筛手艺");
  await app.press("id:skill-approve-sk_demo1");
  await app.waitUntil(() => approved && app.requests().some((req) => req.method === "POST" && req.url.endsWith("/skills/sk_demo1/approve")));
  await app.waitUntil(() => !app.shows("id:skill-approve-sk_demo1"));
});

test("模型设置：Utility Model 与单次任务 token 硬顶可保存到后端设置接口", async () => {
  let savedBody: Record<string, unknown> = {};
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  (routes as Record<string, unknown>)[`PATCH ${BASE}/settings`] = (req: { body?: string }) => {
    savedBody = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
    return { body: savedBody };
  };
  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.waitFor("id:governance-open-settings");
  await app.press("id:governance-open-settings");
  await app.waitFor("id:settings-panel");
  await app.press("id:settings-tab-model");
  await app.waitFor("id:utility-guard-card");
  await app.clear("id:utility-model-input");
  await app.type("id:utility-model-input", "deepseek-chat");
  await app.clear("id:max-run-tokens-input");
  await app.type("id:max-run-tokens-input", "300000");
  await app.press("id:utility-save-btn");
  await app.waitUntil(() => Boolean(savedBody.utilityModel));
  expect(savedBody.utilityModel).toBe("deepseek-chat");
  expect(savedBody.maxRunTokens).toBe(300000);
});

test("右缘玩偶彩蛋：拍一拍玩偶弹出鼓励气泡，连拍第 5 次触发祝福文案", async () => {
  const { patQuipFor } = await import("../features/edge/edge-visuals");
  expect(patQuipFor(5)).toContain("催专员干活");
  expect(patQuipFor(1).length).toBeGreaterThan(0);

  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await open("./edge-harness-app.tsx", { platform: "macos", width: 1280, height: 800, network: routes as never, clipboard: "" });
  await app.waitFor("id:edge-doll-pat");
  await app.press("id:edge-doll-pat");
  await app.waitFor("id:edge-pat-quip");
  for (let i = 0; i < 4; i++) await app.press("id:edge-doll-pat");
  await app.waitUntil(() => app.texts().some((t) => t.includes("催专员干活")));
});

test("上下文预算卡：展示链占用估算，点「压缩本链上下文」后标记已启用压缩备忘", async () => {
  let compacted = false;
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const r = routes as Record<string, unknown>;
  const prevTasksGet = r[`GET ${BASE}/tasks/*`] as (req: unknown) => unknown;
  r[`GET ${BASE}/tasks/*`] = (req: { url?: string }) => {
    if (String(req?.url ?? "").includes("/context-stats")) {
      return {
        body: {
          chainId: "c_done",
          contextChars: compacted ? 1200 : 24000,
          estimatedContextTokens: compacted ? 550 : 11000,
          contextBudgetTokens: 80000,
          contextUsageRatio: compacted ? 0.007 : 0.14,
          chainTotalTokens: 68000,
          taskCount: 2,
          compacted,
        },
      };
    }
    return prevTasksGet(req);
  };
  r[`POST ${BASE}/tasks/task_done/context/compact`] = () => {
    compacted = true;
    return { body: { ok: true, beforeChars: 24000, afterChars: 1200, savedPct: 95, method: "rule" } };
  };
  const app = await desktop(routes);
  await app.waitFor("id:task-task_done");
  await app.press("id:task-task_done");
  await app.waitFor("id:context-budget-card");
  await app.wheel("id:detail-scroll", { y: 900 });
  await app.press("id:compact-context-btn");
  await app.waitFor("id:context-compacted-badge");
  const req = app.requests().find((q) => q.method === "POST" && q.url.endsWith("/tasks/task_done/context/compact"));
  expect(req !== undefined).toBe(true);
});

test("外部 Claude 会话卡：只读列出摘要并可一键接力派活给专员", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  (routes as Record<string, unknown>)[`GET ${BASE}/external-sessions?limit=10`] = () => ({
    body: {
      rootDir: "/tmp/fake-claude",
      scannedAt: Date.now(),
      sessions: [{ id: "sess_relay_1", sessionId: "sess_relay_1", cwd: "/Users/migor/demo-app", projectDirLabel: "demo-app", gitBranch: "fix/ui", lastActiveAt: Date.now(), messageCount: 8, summary: "修复登录页按钮错位", lastReply: "已定位 flex 容器对齐问题" }],
    },
  });
  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.press("id:gov-view-skills");
  await app.waitFor("id:external-relay-sess_relay_1");
  await app.press("id:external-relay-sess_relay_1");
  await app.waitUntil(() =>
    app.requests().some((q) => q.method === "POST" && q.url === `${BASE}/dispatch` && String(q.body).includes("external-session") && String(q.body).includes("修复登录页按钮错位")),
  );
});

test("专员手艺库：一键回放验证展示报告分，灰度按钮将手艺切换为灰度试用", async () => {
  let validated = false;
  let canary = false;
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const r = routes as Record<string, unknown>;
  const sk = () => ({
    id: "sk_val1",
    name: "调研收口手艺",
    description: "三搜两读一收口",
    status: canary ? "canary" : "active",
    canaryRatio: canary ? 0.2 : undefined,
    ownerBots: ["research"],
    triggers: ["调研"],
    createdAt: 1,
    updatedAt: 2,
    latestVersion: 1,
    liveVersion: 1,
    lastValidation: validated ? { version: 1, at: 3, mode: "simulation", scoreBaseline: 60, scoreCandidate: 85, delta: 25, tokenOverheadPct: 4, verdict: "pass", securityPass: true, securityIssues: [], sampleTaskIds: ["t9"], simulated: true, report: "基线 60 → 技能 85" } : undefined,
    versions: [{ version: 1, at: 1, note: "v1", sourceTaskIds: ["t1"], distilledBy: "llm", chars: 200 }],
    stats: { uses: 3 },
  });
  r[`GET ${BASE}/skills`] = () => ({ body: { skills: [sk()], catalog: [{ id: "superbot:sk_val1", name: "调研收口手艺", description: "三搜两读一收口", source: "superbot" }] } });
  r[`POST ${BASE}/skills/sk_val1/validate`] = () => { validated = true; return { body: { ok: true, skill: sk(), validation: sk().lastValidation } }; };
  r[`POST ${BASE}/skills/sk_val1/canary`] = () => { canary = true; return { body: { ok: true, skill: sk() } }; };

  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.press("id:gov-view-skills");
  await app.waitFor("id:skill-validate-sk_val1");
  await app.press("id:skill-validate-sk_val1");
  await app.waitUntil(() => validated && app.texts().some((t) => t.includes("最近回放：通过")));

  await app.press("id:skill-canary-sk_val1");
  await app.waitUntil(() => canary && app.texts().some((t) => t.includes("灰度试用 20%")));
});

test("专员手艺库：点击回放验证请求 harness 沙盒模式并展示通过率对比", async () => {
  let requestedMode = "";
  const sk = () => ({
    id: "sk_h1", name: "周报收口手艺", description: "周报格式收口", status: "draft", ownerBots: [], triggers: ["周报"],
    createdAt: 1, updatedAt: 2, latestVersion: 1, liveVersion: null,
    lastValidation: validated ? { version: 1, at: 3, mode: "harness", scoreBaseline: 50, scoreCandidate: 100, delta: 50, tokenOverheadPct: 5, verdict: "pass", securityPass: true, securityIssues: [], sampleTaskIds: ["t9"], simulated: false, report: "沙盒真实回放验证\n通过率 50% → 100%" } : undefined,
    versions: [{ version: 1, at: 1, note: "v1", sourceTaskIds: ["t1"], distilledBy: "llm", chars: 200 }],
    stats: { uses: 0 },
  });
  let validated = false;
  const { routes } = fakeSuperdesk({ records: [] });
  const r = routes as Record<string, unknown>;
  r[`GET ${BASE}/skills`] = () => ({ body: { skills: [sk()], catalog: [], consolidation: { unused: [], overlapping: [] } } });
  r[`GET ${BASE}/skills/sk_h1`] = () => ({ body: { skill: sk(), draftContent: "draft", liveContent: null } });
  r[`POST ${BASE}/skills/sk_h1/validate`] = (req: { body?: string }) => {
    requestedMode = String((JSON.parse(req.body ?? "{}") as { mode?: string }).mode ?? "");
    validated = true;
    return { body: { ok: true, skill: sk(), validation: sk().lastValidation } };
  };
  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.press("id:gov-view-skills");
  await app.waitFor("id:skill-validate-sk_h1");
  await app.press("id:skill-validate-sk_h1");
  await app.waitUntil(() => requestedMode === "harness" && app.texts().some((t) => t.includes("沙盒回放：通过（通过率 50% → 100%）")));
});

test("全自动进化面板：展示总开关状态，支持关闭自动闭环与立即跑一轮", async () => {
  let enabled = true;
  let runCalled = false;
  const snap = () => ({
    config: { enabled, intervalMs: 1_800_000, minSourceTasks: 4, maxProposalsPerDay: 2, maxCostUsdPerDay: 1, repeat: 2, rolloutMode: "canary-first", canaryRatio: 0.2, canaryWindowMs: 43_200_000, maxLiveSkills: 12, skillCooldownMs: 86_400_000, allowMainModelForDistill: true },
    running: false, runningSince: null, lastTickAt: 0, lastAutoRunAt: 0, lastManualRunAt: 0, nextAutoRunAt: 3_600_000, lastRunSummary: "",
    budget24h: { proposals24h: 0, maxProposalsPerDay: 2, costUsd24h: 0, maxCostUsdPerDay: 1 },
    counts: { active: 0, canary: 0, draft: 0, paused: 0, archived: 0 },
    events: runCalled ? [{ at: 1_700_000_000_000, kind: "proposal_skipped", summary: "本轮自动扫描完成：无合格新任务簇" }] : [],
  });
  const { routes } = fakeSuperdesk({ records: [] });
  const r = routes as Record<string, unknown>;
  r[`GET ${BASE}/skills/auto-evolution`] = () => ({ body: snap() });
  r[`POST ${BASE}/skills/auto-evolution/config`] = (req: { body?: string }) => {
    enabled = (JSON.parse(req.body ?? "{}") as { enabled?: boolean }).enabled !== false;
    return { body: { ok: true, snapshot: snap() } };
  };
  r[`POST ${BASE}/skills/auto-evolution/run`] = () => {
    runCalled = true;
    return { body: { ok: true, result: { outcome: "skipped", summary: "本轮自动扫描完成：无合格新任务簇" }, snapshot: snap() } };
  };

  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.press("id:gov-view-skills");
  await app.waitFor("id:skill-auto-panel");
  await app.waitUntil(() => app.texts().some((t) => t.includes("自动运行中")));

  await app.press("id:skill-auto-toggle");
  await app.waitUntil(() => !enabled && app.texts().some((t) => t.includes("已暂停（全手动）")));

  await app.press("id:skill-auto-run-now");
  await app.waitUntil(() => runCalled && app.requests().some((req) => req.method === "POST" && req.url.endsWith("/skills/auto-evolution/run")));
});

test("自动专员进化面板：渲染 agentia 子代理卡片，开关与转正/暂停动作打到专用接口", async () => {
  let enabled = true;
  let agentStatus: "canary" | "active" | "paused" = "canary";
  const actions: Array<{ id: string; action: string }> = [];
  const snap = () => ({
    config: { enabled, intervalMs: 7_200_000, minSourceTasks: 4, maxProposalsPerDay: 1, maxCostUsdPerDay: 1.5, repeat: 2, rolloutMode: "canary-first", canaryRatio: 0.2, canaryWindowMs: 43_200_000, maxLiveAgents: 6, allowMainModelForDistill: true },
    running: false, runningSince: null, lastTickAt: 0, lastAutoRunAt: 0, lastManualRunAt: 0, nextAutoRunAt: 7_200_000, lastRunSummary: "",
    budget24h: { proposals24h: 0, maxProposalsPerDay: 1, costUsd24h: 0, maxCostUsdPerDay: 1.5 },
    counts: { active: agentStatus === "active" ? 1 : 0, canary: agentStatus === "canary" ? 1 : 0, paused: agentStatus === "paused" ? 1 : 0 },
    agents: [{
      id: "bot_ca1", name: "合同风险审校", role: "合同审校", brief: "专攻合同风险清单审查", status: agentStatus, version: 1,
      subagentName: "agent_contract01", inputKey: "task", toolMenu: "skills", canaryRatio: agentStatus === "canary" ? 0.2 : null,
      createdAt: 1, stats: { calls: 3, praises: 1, criticisms: 0 },
    }],
    events: [],
  });
  const { routes } = fakeSuperdesk({ records: [] });
  const r = routes as Record<string, unknown>;
  r[`GET ${BASE}/agents/auto-evolution`] = () => ({ body: snap() });
  r[`POST ${BASE}/agents/auto-evolution/config`] = (req: { body?: string }) => {
    enabled = (JSON.parse(req.body ?? "{}") as { enabled?: boolean }).enabled !== false;
    return { body: { ok: true, snapshot: snap() } };
  };
  r[`POST ${BASE}/agents/auto-evolution/action`] = (req: { body?: string }) => {
    const body = JSON.parse(req.body ?? "{}") as { id: string; action: "promote" | "pause" | "resume" | "delete" };
    actions.push(body);
    if (body.action === "promote") agentStatus = "active";
    if (body.action === "pause") agentStatus = "paused";
    return { body: { ok: true, summary: "已更新专员状态", snapshot: snap() } };
  };

  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.press("id:gov-view-skills");
  await app.waitFor("id:agent-auto-panel");
  await app.waitFor("id:agent-auto-item-bot_ca1");
  expect(app.texts().some((t) => t.includes("agent_contract01")) && app.texts().some((t) => t.includes("灰度 20%"))).toBeTruthy();

  await app.press("id:agent-auto-toggle");
  await app.waitUntil(() => !enabled && app.texts().some((t) => t === "已暂停（全手动）"));

  await app.press("id:agent-auto-promote-bot_ca1");
  await app.waitUntil(() => agentStatus === "active" && app.texts().some((t) => t === "正式启用"));
  expect(actions).toEqual([{ id: "bot_ca1", action: "promote" }]);
});
