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
