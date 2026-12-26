import { expect, test } from "nsh/test";
import { BASE, desktop, fakeSuperdesk, doneRecord } from "./harness";

function runRec(taskId: string, text: string) {
  return {
    taskId,
    status: "running",
    createdAt: Date.now() - 4000,
    startedAt: Date.now() - 4000,
    spec: { messages: [{ role: "user", content: text }] },
  };
}

function twoPendingRecord(taskId = "task_two_pend") {
  return {
    taskId,
    status: "suspended",
    suspendedReason: "approval",
    createdAt: Date.now() - 120000,
    pendingApprovals: ["tu_1", "tu_2"],
    spec: {
      messages: [
        { role: "user", content: "重新打包前先清理缓存" },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu_1", name: "bash", input: { command: "rm -rf client/.nsh/build" } },
            { type: "tool_use", id: "tu_2", name: "bash", input: { command: "npm run package:macos" } },
          ],
        },
      ],
    },
  };
}

test("v3 契约：「此刻」跳入待批任务不串成列表第一条，origin-back 原路返回「此刻」", async () => {
  const a = twoPendingRecord("task_alpha_wait");
  const b = doneRecord();
  const { routes } = fakeSuperdesk({ records: [a as never, b] });
  const app = await desktop(routes);

  await app.press("id:nav-now");
  await app.waitFor("id:now-task-task_alpha_wait");
  await app.press("id:now-task-task_alpha_wait");

  await app.waitFor("id:origin-back");
  await app.waitFor("text:批准这 2 条");
  expect(app.shows("text:批准这 2 条")).toBe(true);

  await app.press("id:origin-back");
  await app.waitFor("id:origin-back", { state: "gone" });
  await app.waitFor("id:now-task-task_alpha_wait");
});

test("v3 契约：追问坞切会话模式仍挂载且草稿按任务独立保留", async () => {
  const t1 = runRec("task_fup_a", "任务甲调研");
  const t2 = doneRecord();
  const { routes } = fakeSuperdesk({ records: [t1 as never, t2] });
  const app = await desktop(routes);

  await app.waitFor("id:task-task_fup_a");
  await app.press("id:task-task_fup_a");
  await app.waitFor("id:followup-input");
  await app.type("id:followup-input", "先记着这句补充");

  await app.press("id:detail-mode-session");
  await app.waitFor("id:followup-input");
  expect(app.value("id:followup-input")).toBe("先记着这句补充");

  await app.press("id:detail-mode-doc");
  await app.press("id:task-task_done");
  await app.waitUntil(() => app.value("id:followup-input") === "");
  await app.press("id:task-task_fup_a");
  await app.waitUntil(() => app.value("id:followup-input") === "先记着这句补充");
});

test("v3 契约：「此刻」⌘⏎ 批准当前右栏聚焦的待批卡，不误批第一张", async () => {
  const tA = twoPendingRecord("task_multi_cmd");
  const tB = {
    ...twoPendingRecord("task_second_cmd"),
    pendingApprovals: ["tu_9"],
    createdAt: Date.now() - 30000,
    spec: {
      messages: [
        { role: "user", content: "第二条推送命令" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_9", name: "bash", input: { command: "git push origin main" } }] },
      ],
    },
  };
  const { routes } = fakeSuperdesk({ records: [tA as never, tB as never] });
  const app = await desktop(routes);

  await app.press("id:nav-now");
  await app.waitFor("id:now-approval-task_multi_cmd");
  await app.press("id:now-queue-item-task_second_cmd");
  await app.waitFor("id:now-approval-task_second_cmd");
  expect(app.shows("id:now-approval-task_multi_cmd")).toBe(false);

  await app.keyboard.press("mod+enter");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url.endsWith("/tasks/task_second_cmd/approve")),
  );
  expect(app.requests().some((r) => r.method === "POST" && r.url.includes("task_multi_cmd/approve"))).toBe(false);
});

test("v3 契约：中止重开 steer 返回新 taskId 时自动拉取并切到新任务", async () => {
  const tOld = runRec("task_run_old", "旧调研方向");
  const { routes } = fakeSuperdesk({ records: [tOld as never] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_run_old");
  await app.press("id:task-task_run_old");
  await app.waitFor("id:followup-mode-steer");
  await app.press("id:followup-mode-steer");
  await app.type("id:followup-input", "不要看国外竞品，改看国内");
  await app.press("id:followup-send");
  await app.waitUntil(() =>
    app.requests().some((q) => q.method === "GET" && /\/tasks\/task_steer_\d+$/.test(q.url)),
  );
  await app.waitUntil(() => app.texts("id:detail-column").join(" ").includes("不要看国外竞品，改看国内"));
});
