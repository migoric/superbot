import { expect, test } from "nsh/test";
import { failureCopyOf, failureKindOf, humanizeError, statusToneOf, statusWordOf } from "../features/board/content/status-copy";

test("失败文案：额度/密钥/限流/超限/断网/登录各自归类，标题与建议都是人话", () => {
  const quota = failureCopyOf({ state: "failed", error: "Anthropic 请求失败（HTTP 403）：{\"error\":{\"type\":\"permission_error\",\"message\":\"You've reached your usage limit\"}}" });
  expect(quota.kind).toBe("quota");
  expect(quota.title).toBe("模型额度用完了");
  expect(quota.word).toBe("额度");

  expect(failureKindOf('Anthropic 请求失败（HTTP 403）: {"error":{"message":"Request not allowed"}}')).toBe("permission");
  expect(failureCopyOf({ state: "failed", error: 'HTTP 403 {"error":{"message":"Request not allowed"}}' }).word).toBe("权限");
  expect(failureKindOf("HTTP 401 authentication_error invalid x-api-key")).toBe("auth");
  expect(failureKindOf("HTTP 429 rate_limit_error")).toBe("rate");
  expect(failureKindOf("累计 token 已超过上限 500000")).toBe("token");
  expect(failureKindOf("fetch failed: ECONNREFUSED 127.0.0.1:8799")).toBe("network");
  expect(failureKindOf("本机 Claude Code 还没登录：终端运行 claude 后 /login")).toBe("login");
  expect(failureKindOf("")).toBe("unknown");
  expect(failureKindOf("随便什么", true)).toBe("cancelled");
});

test("失败文案：任何情况下都不把 JSON 骨架甩给用户", () => {
  const raw = 'Anthropic 请求失败（HTTP 403）：{"error":{"type":"permission_error","message":"You\'ve reached your usage limit for this billing cycle"},"type":"err — 模型网关额度或权限受限';
  const text = humanizeError(raw);
  expect(text).not.toContain("{");
  expect(text).not.toContain("}");
  expect(text).not.toContain('"type"');
  expect(text.length).toBeLessThanOrEqual(120);

  const copy = failureCopyOf({ state: "failed", error: raw });
  expect(copy.reason).not.toContain("{");
  expect(copy.suggestion.length).toBeGreaterThan(0);
});

test("humanizeError：截断的 JSON 也能取出 message，长文本截到 120 字", () => {
  expect(humanizeError('prefix {"error":{"message":"磁盘写满"}}')).toBe("磁盘写满");
  const long = humanizeError(`{"message":"${"字".repeat(300)}"}`);
  expect(long.length).toBeLessThanOrEqual(120);
  expect(long.endsWith("…")).toBe(true);
  expect(humanizeError(null)).toBe("");
});

test("列表状态词：两字词 + 语义圆点", () => {
  expect(statusWordOf({ state: "needs_approval" })).toBe("待批");
  expect(statusWordOf({ state: "queued" })).toBe("排队");
  expect(statusWordOf({ state: "running" })).toBe("进行");
  expect(statusWordOf({ state: "done" })).toBe("完成");
  expect(statusWordOf({ state: "failed", error: "HTTP 429 rate_limit_error" })).toBe("限流");
  expect(statusWordOf({ state: "failed", cancelled: true })).toBe("取消");
  expect(statusWordOf({ state: "running", suspendedReason: "timer" })).toBe("睡眠");

  expect(statusToneOf({ state: "needs_approval" })).toBe("approval");
  expect(statusToneOf({ state: "running" })).toBe("running");
  expect(statusToneOf({ state: "failed" })).toBe("failed");
  expect(statusToneOf({ state: "done" })).toBe("done");
  expect(statusToneOf({ state: "failed", cancelled: true })).toBe("idle");
});
