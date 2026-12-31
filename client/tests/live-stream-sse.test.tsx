import { expect, test } from "nsh/test";
import { BASE, fakeSuperdesk, desktop, type FakeRecord } from "./harness";

function runningRecord(id: string, title: string): FakeRecord {
  return {
    taskId: id,
    status: "running",
    createdAt: Date.now() - 8_000,
    startedAt: Date.now() - 8_000,
    spec: { messages: [{ role: "user", content: title }] },
  } as unknown as FakeRecord;
}

function sseFrame(patch: { streamText: string; thinking: string; active: boolean }): string {
  const payload = {
    active: patch.active,
    phase: "writing",
    streamText: patch.streamText,
    thinking: [{ id: "th_sse_1", source: "主专员", text: patch.thinking, at: 1_700_000_000_000 }],
    updatedAt: 1_700_000_000_000,
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

test("实时流优先 SSE 推送：思考与正文增量直接上屏且不产生轮询", async () => {
  const { routes } = fakeSuperdesk({ records: [runningRecord("task_sse_push", "分析推理流的推送路径")] });
  const r = routes as Record<string, unknown>;
  const prevGet = r[`GET ${BASE}/tasks/*`] as (req: unknown) => unknown;
  let liveRequests = 0;
  const acceptHeaders: string[] = [];
  r[`GET ${BASE}/tasks/*`] = (req: { url?: string; headers?: Record<string, string> }) => {
    if (String(req?.url ?? "").includes("/live-stream")) {
      liveRequests += 1;
      acceptHeaders.push(String(req?.headers?.accept ?? ""));
      return {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
        body: sseFrame({ streamText: "正在汇总", thinking: "先看推理流第一段", active: true }),
        parts: [
          {
            body: sseFrame({ streamText: "正在汇总最终答案", thinking: "先看推理流第一段，再补一段校验", active: true }),
            delay: 180,
          },
        ],
        open: true,
      };
    }
    return prevGet(req);
  };

  const app = await desktop(routes);
  await app.waitFor("id:task-task_sse_push");
  await app.press("id:task-task_sse_push");
  await app.waitFor("id:live-answer-card");
  await app.waitUntil(() => app.texts().some((t) => t.includes("正在汇总最终答案")));
  await app.waitUntil(() => app.texts().some((t) => t.includes("再补一段校验")));
  expect(acceptHeaders[0] ?? "").toContain("text/event-stream");
  // 推送期间不应退化成轮询：整段时间只建了一条 SSE 连接
  await app.wait(700);
  expect(liveRequests).toBe(1);
});

test("SSE 中途断开时静默降级轮询；进入后台暂停实时拉取，回到前台立即恢复", async () => {
  const { routes } = fakeSuperdesk({ records: [runningRecord("task_sse_fallback", "SSE 断开与后台暂停")] });
  const r = routes as Record<string, unknown>;
  const prevGet = r[`GET ${BASE}/tasks/*`] as (req: { url?: string }) => unknown;
  let liveRequests = 0;
  let boardRequests = 0;
  r[`GET ${BASE}/tasks/*`] = (req: { url?: string; headers?: Record<string, string> }) => {
    if (String(req?.url ?? "").includes("/live-stream")) {
      liveRequests += 1;
      if (liveRequests === 1) {
        // 首条 SSE 连接：先推一帧，随后服务端直接关闭（模拟中间层断流 / 服务重启）
        return {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
          body: sseFrame({ streamText: "断流前正文", thinking: "断流前思考", active: true }),
        };
      }
      return {
        body: {
          active: true,
          phase: "writing",
          streamText: "断流后轮询补上的正文",
          thinking: [],
          updatedAt: Date.now(),
        },
      };
    }
    return prevGet(req);
  };
  for (const key of [`GET ${BASE}/board`, `GET ${BASE}/board?*`]) {
    const prevBoard = r[key] as (...args: unknown[]) => unknown;
    r[key] = (req: unknown) => {
      boardRequests += 1;
      return prevBoard(req);
    };
  }

  const app = await desktop(routes);
  await app.waitFor("id:task-task_sse_fallback");
  await app.press("id:task-task_sse_fallback");
  await app.waitFor("id:live-answer-card");
  // 断流后自动降级轮询，仍能拿到后续正文
  await app.waitUntil(() => app.texts().some((t) => t.includes("断流后轮询补上的正文")));
  expect(liveRequests).toBeGreaterThanOrEqual(2);

  await app.setLifecycle("background");
  await app.wait(250);
  const liveAtBg = liveRequests;
  const boardAtBg = boardRequests;
  await app.wait(1400);
  expect(liveRequests).toBe(liveAtBg);
  expect(boardRequests).toBe(boardAtBg);

  await app.setLifecycle("active");
  await app.waitUntil(() => liveRequests > liveAtBg);
  await app.waitUntil(() => boardRequests > boardAtBg);
});
