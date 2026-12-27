/**
 * 前端确定性竞态与「静默吞错」回归测试（直接替换 globalThis.fetch 注入 deferred Promise，精确控制响应到达顺序）：
 *  1. 切空间代次隔离：A 空间慢 /board 在切到 B 空间后才返回 → 绝不把 A 任务写进 B 看板，也不改连接状态；
 *  2. 跨代次 loadTaskDetail 迟到响应丢弃：旧空间详情不写入已清空的 taskDetails 缓存；
 *  3. redispatch 收到 HTTP 400 HTTP 业务错误不误标全局 offline，错误原因进 actionError；
 *  4. archiveFailedTasks 部分失败时返回真实成功条数并在 actionError 如实报告失败数（不假装全成功）。
 */
import { expect, test } from "nsh/test";
import {
  tasks,
  connection,
  taskDetails,
  actionError,
  resetSpaceViewCaches,
  refresh,
  loadTaskDetail,
} from "../features/state/board/board-store";
import { redispatch, archiveFailedTasks } from "../features/state/board/task-actions";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function reqUrl(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  const u = (input as { url?: unknown } | null)?.url;
  return typeof u === "string" ? u : String(input);
}
function reqMethod(input: unknown, init?: { method?: string }): string {
  return (init?.method ?? (input as { method?: string } | null)?.method ?? "GET").toUpperCase();
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function fakeRecord(taskId: string, title: string, status = "succeeded") {
  return {
    taskId,
    status,
    createdAt: 1_700_000_000_000,
    spec: { messages: [{ role: "user", content: title }], options: { blackboard: { taskText: title } } },
    result: { finalText: `${title} 的交付结果正文` },
  };
}

function boardOf(recs: ReturnType<typeof fakeRecord>[]) {
  return { summary: { total: recs.length, inFlight: 0, needsAction: 0 }, needsAction: [], recent: recs };
}

test("切空间代次隔离：A 空间慢 /board 晚到绝不写进 B 空间看板", async () => {
  const origFetch = globalThis.fetch;
  const boards: Array<ReturnType<typeof deferred<Response>>> = [];
  let boardCalls = 0;
  globalThis.fetch = (async (input: unknown) => {
    const path = new URL(reqUrl(input), "http://test.local").pathname;
    if (path.endsWith("/board")) {
      const d = deferred<Response>();
      boards.push(d);
      boardCalls += 1;
      return d.promise;
    }
    if (path.endsWith("/bots")) return jsonRes({ bots: [] });
    return jsonRes({}, 503);
  }) as typeof fetch;

  try {
    resetSpaceViewCaches();
    const pA = refresh();
    await new Promise((r) => setTimeout(r, 10));
    expect(boardCalls).toBe(1);

    // 切到空间 B（会 bump refreshEpoch 并清空看板缓存）
    resetSpaceViewCaches();
    const pB = refresh();
    await new Promise((r) => setTimeout(r, 10));
    expect(boardCalls).toBe(2);

    // 旧空间 A 慢响应迟到：必须被直接丢弃
    boards[0]!.resolve(jsonRes(boardOf([fakeRecord("task_from_space_A", "A 空间旧任务")])));
    await pA;
    expect(tasks().some((t) => t.id === "task_from_space_A")).toBe(false);
    expect(tasks().length).toBe(0);

    // 新空间 B 响应到达：正常写入
    boards[1]!.resolve(jsonRes(boardOf([fakeRecord("task_from_space_B", "B 空间新任务")])));
    await pB;
    expect(tasks().some((t) => t.id === "task_from_space_B")).toBe(true);
    expect(tasks().length).toBe(1);
    expect(connection()).toBe("online");
  } finally {
    globalThis.fetch = origFetch;
    resetSpaceViewCaches();
  }
});

test("跨代次 loadTaskDetail 迟到响应丢弃，同代次正常缓存详情", async () => {
  const origFetch = globalThis.fetch;
  const d = deferred<Response>();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) return d.promise;
    return jsonRes(fakeRecord("task_detail_x", "详情正文"));
  }) as typeof fetch;
  try {
    resetSpaceViewCaches();
    const p1 = loadTaskDetail("task_detail_x");
    await new Promise((r) => setTimeout(r, 10));
    resetSpaceViewCaches();
    d.resolve(jsonRes(fakeRecord("task_detail_x", "旧空间详情")));
    await p1;
    expect(taskDetails()["task_detail_x"]).toBeUndefined();

    await loadTaskDetail("task_detail_x");
    expect(taskDetails()["task_detail_x"]?.taskId).toBe("task_detail_x");
  } finally {
    globalThis.fetch = origFetch;
    resetSpaceViewCaches();
  }
});

test("redispatch 遇到 HTTP 400 业务错误不误标全局 offline，原因写进 actionError", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
    const path = new URL(reqUrl(input), "http://test.local").pathname;
    const method = reqMethod(input, init);
    if (path.endsWith("/dispatch") && method === "POST") {
      return jsonRes({ error: "月度额度已达上限（测试 400）" }, 400);
    }
    return jsonRes(fakeRecord("task_redo_1", "原始重派任务", "failed"));
  }) as typeof fetch;
  try {
    resetSpaceViewCaches();
    tasks.set([{ id: "task_redo_1", taskId: "task_redo_1", title: "原始重派任务", taskText: "原始重派任务", state: "failed", createdAt: 1 } as never]);
    connection.set("online");
    actionError.set(null);
    await redispatch("task_redo_1");
    expect(connection()).toBe("online");
    expect(actionError()).toContain("月度额度已达上限");
  } finally {
    globalThis.fetch = origFetch;
    resetSpaceViewCaches();
    actionError.set(null);
  }
});

test("archiveFailedTasks 部分失败时返回真实成功数并如实报告失败数", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
    const path = new URL(reqUrl(input), "http://test.local").pathname;
    const method = reqMethod(input, init);
    if (path.endsWith("/board")) {
      return jsonRes(boardOf([fakeRecord("arch_ok", "好单", "failed"), fakeRecord("arch_fail", "坏单", "failed")]));
    }
    if (path.endsWith("/bots")) return jsonRes({ bots: [] });
    if (method === "POST" && path.endsWith("/tasks/arch_fail/meta")) {
      return jsonRes({ error: "服务端拒绝归档" }, 500);
    }
    if (method === "POST" && path.endsWith("/meta")) {
      return jsonRes({ ok: true, meta: { archived: true, pinned: false } });
    }
    return jsonRes({}, 503);
  }) as typeof fetch;
  try {
    resetSpaceViewCaches();
    actionError.set(null);
    await refresh();
    const doneCount = await archiveFailedTasks();
    expect(doneCount).toBe(1);
    expect(actionError()).toContain("1 条任务归档失败");
  } finally {
    globalThis.fetch = origFetch;
    resetSpaceViewCaches();
    actionError.set(null);
  }
});
