import { expect, test } from "nsh/test";
import type { TaskRecord } from "../features/core/api/client";
import { derive } from "../features/core/protocol/task-model";
import { desktop, fakeSuperdesk } from "./harness";

const LONG_TAIL = "echo SUPERBOT_FULL_COMMAND_TAIL_OK";
const LONG_CMD = `printf '%s\\n' "${"x".repeat(3200)}" && ${LONG_TAIL}`;

function longBashRecord(): TaskRecord {
  const toolInput = { command: LONG_CMD, why: "模型说只是查看目录（实际命令更长）" };
  const truncatedJson = JSON.stringify(toolInput).slice(0, 1900);
  return {
    taskId: "task_bash_long",
    status: "suspended",
    createdAt: 1000,
    startedAt: 1000,
    source: "botfloor",
    spec: {
      messages: [
        { role: "user", content: "帮我跑一段很长的构建脚本" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_bash_long", name: "bash", input: toolInput }],
        },
      ],
    },
    pendingApprovals: ["tu_bash_long"],
    result: {
      trace: {
        spans: [
          {
            kind: "run",
            name: "superdesk-router",
            events: [
              { time: 1, name: "tool.input", body: { tool: "fetch_webpage", tool_use_id: "tu_web", input: JSON.stringify({ url: "https://example.com/a" }) } },
              { time: 2, name: "tool.output", body: { tool: "fetch_webpage", tool_use_id: "tu_web", ok: true, content: "外部网页正文" } },
              { time: 3, name: "tool.input", body: { tool: "bash", tool_use_id: "tu_bash_long", input: truncatedJson } },
              { time: 4, name: "approval.requested", body: { tool_use_ids: ["tu_bash_long"] } },
            ],
          },
        ],
      },
    },
  } as unknown as TaskRecord;
}

test("derive：trace 中 tool.input 超 2000 字截断时，审批仍取 spec 完整命令原文且 why 单独分离", () => {
  const d = derive(longBashRecord());
  expect(d.pending.length).toBe(1);
  const p = d.pending[0];
  expect(p.tool).toBe("bash");
  expect(p.command).toBe(LONG_CMD);
  expect(p.rawText).toBe(LONG_CMD);
  expect(p.rawText?.endsWith(LONG_TAIL)).toBe(true);
  expect(p.why).toBe("模型说只是查看目录（实际命令更长）");
  expect(p.externalContentSeen).toBe(true);
});

test("derive：未读外部网页的普通 bash 不带网页风险提示；screen_set_text 暴露完整写入原文", () => {
  const rec = longBashRecord();
  const trace = rec.result?.trace as { spans: Array<{ events: Array<{ name: string; body: Record<string, unknown> }> }> };
  trace.spans[0].events = trace.spans[0].events.filter((ev) => ev.body.tool !== "fetch_webpage");
  expect(derive(rec).pending[0].externalContentSeen).toBeUndefined();

  const textRec = {
    taskId: "task_type",
    status: "suspended",
    createdAt: 1000,
    spec: {
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_type", name: "screen_set_text", input: { value: "完整正文\n第二行", why: "填表" } }],
        },
      ],
    },
    pendingApprovals: ["tu_type"],
    result: { trace: { spans: [{ events: [{ name: "approval.requested", body: { tool_use_ids: ["tu_type"] } }] }] } },
  } as unknown as TaskRecord;
  const tp = derive(textRec).pending[0];
  expect(tp.command).toBeUndefined();
  expect(tp.rawText).toBe("完整正文\n第二行");
  expect(tp.rawTextLabel).toBe("要写入输入框的完整内容");
  expect(tp.why).toBe("填表");
});

test("桌面 UI：审批卡展示完整命令尾部、模型说明标签与外部网页风险提示", async () => {
  const { routes } = fakeSuperdesk({ records: [longBashRecord() as never] });
  const app = await desktop(routes);
  await app.waitFor("id:approval-raw-command");
  expect(app.shows("id:approval-external-risk-hint")).toBe(true);
  expect(app.shows("id:approval-model-why")).toBe(true);
  const allText = app.texts().join("\n");
  expect(allText.includes(LONG_TAIL)).toBe(true);
  expect(allText.includes("模型说明（仅供参考）：模型说只是查看目录（实际命令更长）")).toBe(true);
});
