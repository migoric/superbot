/**
 * agentia 四批拓展前端配套纯逻辑与 API 契约测试：
 *  - timer 时间挂起（睡眠）映射为 queued 而非 needs_approval，列表摘要显示「睡眠中 · 预计 HH:mm 唤醒」
 *  - 审批挂起仍然映射为 needs_approval，不被 timer 分支误伤
 *  - postTaskEvent / postTaskFork / fetchTaskInsights 请求路径、方法与 body 契约正确
 */
import { expect, test } from "nsh/test";
import { summaryOf, toTask } from "../features/core/protocol/task-model";
import type { TaskRecord } from "../features/core/api/client";
import { postTaskEvent, postTaskFork, fetchTaskInsights } from "../features/core/api/client";

test("timer 睡眠挂起不进入待审批态，摘要显示唤醒时间；审批挂起仍为待拍板", () => {
  const wakeAt = new Date("2026-12-27T09:30:00").getTime();
  const sleeping = toTask({
    taskId: "t_sleep",
    status: "suspended",
    suspendedReason: "timer",
    wakeAt,
    createdAt: Date.now(),
  } as TaskRecord);
  expect(sleeping.state).toBe("queued");
  expect(sleeping.pending).toEqual([]);
  expect(sleeping.suspendedReason).toBe("timer");
  expect(sleeping.wakeAt).toBe(wakeAt);
  expect(summaryOf(sleeping)).toContain("睡眠中");
  expect(summaryOf(sleeping)).toContain("唤醒");

  const approving = toTask({
    taskId: "t_appr",
    status: "suspended",
    suspendedReason: "approval",
    createdAt: Date.now(),
  } as TaskRecord);
  expect(approving.state).toBe("needs_approval");
  expect(summaryOf(approving)).not.toContain("睡眠中");
});

test("任务事件投递、分叉重跑与运行归因 API 走正确端点与载荷", async () => {
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({
      url,
      method: init?.method ?? "GET",
      ...(init?.body ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}),
    });
    const body = url.endsWith("/events")
      ? { ok: true, eventId: "ev_1", status: "running" }
      : url.endsWith("/fork")
        ? { taskId: "task_new", status: "queued", forkedFrom: "t_old", atTurn: 1, mainTurns: 4 }
        : { insights: null, mainTurns: 0 };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const ev = await postTaskEvent("t old/1", { payload: "CI 已通过，继续合并", type: "webhook.ci" });
    expect(ev.ok).toBe(true);
    const fk = await postTaskFork("t_old", { instruction: "改用方案 B", atTurn: 1 });
    expect(fk.taskId).toBe("task_new");
    const ins = await fetchTaskInsights("t_old");
    expect(ins.mainTurns).toBe(0);
  } finally {
    globalThis.fetch = origFetch;
  }

  expect(calls.length).toBe(3);
  expect(calls[0]!.url.endsWith("/tasks/t%20old%2F1/events")).toBe(true);
  expect(calls[0]!.method).toBe("POST");
  expect(calls[0]!.body?.payload).toBe("CI 已通过，继续合并");
  expect(calls[1]!.url.endsWith("/tasks/t_old/fork")).toBe(true);
  expect(calls[1]!.body).toEqual({ instruction: "改用方案 B", atTurn: 1 });
  expect(calls[2]!.method).toBe("GET");
});
