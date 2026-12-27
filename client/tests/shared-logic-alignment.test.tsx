/**
 * 桌面与手机共享业务逻辑 + review 修复的 P0 逻辑缺陷回归测试。
 */
import { expect, test } from "nsh/test";
import { BASE, doneRecord, fakeSuperdesk, phone, desktop } from "./harness";
import {
  filterMemoryList,
  memoryKindOf,
  normalizeMemoryDto,
  pendingMemoryList,
} from "../features/core/protocol/memory-model";
import { taskSearchHaystack } from "../features/core/protocol/board-filter";
import { type MemoryDto } from "../features/core/api/client";

test("共享记忆模型：统一前缀分类、待确认与生效列表不重复、缺失计数字段自动补齐", () => {
  expect(memoryKindOf({ key: "rule:writer:r1" })).toBe("guardrail");
  expect(memoryKindOf({ key: "pref:周报格式" })).toBe("preference");
  expect(memoryKindOf({ key: "guard:勿删库" })).toBe("guardrail");
  expect(memoryKindOf({ key: "fact.branch", kind: "fact" })).toBe("fact");

  const data: MemoryDto = {
    entries: [
      { id: "p1", key: "pref.a", value: "候选偏好", tier: "semantic", origin: "inferred", source: "t1", at: 10, confidence: 0.7, kind: "preference", needConfirm: true },
      { id: "a1", key: "fact.b", value: "生效事实", tier: "semantic", origin: "user", source: "t2", at: 20, confidence: 0.9, kind: "fact" },
    ],
    count: 2,
  };
  const activeOnly = filterMemoryList(data, { excludePending: true });
  expect(activeOnly.length).toBe(1);
  expect(activeOnly[0]?.id).toBe("a1");
  expect(pendingMemoryList(data).length).toBe(1);
  const normalized = normalizeMemoryDto({ entries: data.entries, count: 1 } as MemoryDto);
  expect(normalized.pendingCount).toBe(1);
});

test("共享搜索口径：标题/结果之外，专员名、步骤标签与待批详情同样纳入匹配文本", () => {
  const t = {
    ...({} as Record<string, unknown>),
    title: "整理季度数据",
    resultText: "结论正文",
    error: "超时错误",
    steps: [{ label: "抓取数据源" }],
    pending: [{ action: "bash", detail: "rm -rf build" }],
  } as never;
  const hay = taskSearchHaystack(t, { name: "鲁班", role: "写代码" });
  expect(hay.includes("鲁班") && hay.includes("抓取数据源") && hay.includes("rm -rf build")).toBe(true);
});

test("桌面记忆页修复：待确认项只在确认框出现一次，按 id 撤销不误删同 key 的另一条记忆", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  fake.memoryEntries.push(
    { id: "mp1", key: "pref.candidate", value: "待确认偏好只出现一次", tier: "semantic", origin: "inferred", source: "auto", at: 10, confidence: 0.7, kind: "preference", needConfirm: true },
    { id: "m_scope_a", key: "fact.shared_key", value: "A 空间的同 key 记忆", tier: "semantic", origin: "user", source: "ui", at: 11, confidence: 0.9, kind: "fact" },
    { id: "m_scope_b", key: "fact.shared_key", value: "B 空间的同 key 记忆", tier: "semantic", origin: "user", source: "ui", at: 12, confidence: 0.9, kind: "fact" },
  );
  const app = await desktop(fake.routes);
  await app.press("id:nav-governance");
  await app.press("id:gov-view-memory");
  await app.waitFor("id:gov-memory");

  // 顶部待确认框展示一次；下方主列表不再重复出现同一条待确认项
  await app.waitFor("text:待确认偏好只出现一次");
  expect(app.texts().filter((t) => t === "待确认偏好只出现一次").length).toBe(1);

  // 撤销第一条（按钮 testID 用 key 保持兼容，内部传 memoryKeyOf = id 精确撤销）
  await app.press("id:memory-revoke-fact_shared_key >> nth=0");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/memory/revoke")));
  const revokeReq = app.requests().filter((r) => r.url.endsWith("/memory/revoke")).pop();
  expect(JSON.parse(revokeReq?.body ?? "{}").key).toBe("m_scope_a");
  await app.waitUntil(() => !app.texts().includes("A 空间的同 key 记忆"));
  expect(app.texts()).toContain("B 空间的同 key 记忆");
});

test("桌面详情赞踩闭环：点「要改进」可补一句具体原因，note 随 feedback 接口提交并显示结果", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(fake.routes);
  await app.waitFor("id:task-criticize-btn");
  await app.press("id:task-criticize-btn");
  await app.waitFor("id:task-feedback-note-input");
  await app.type("id:task-feedback-note-input", "报价部分缺少来源链接");
  await app.press("id:task-feedback-submit");
  await app.waitUntil(() => {
    const reqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/feedback"));
    return reqs.some((r) => {
      const b = JSON.parse(r.body ?? "{}") as { rating?: string; note?: string };
      return b.rating === "down" && b.note === "报价部分缺少来源链接";
    });
  });
  await app.waitFor("text:已记下改进意见，会自动提炼进长期记忆候选");
});

test("手机详情赞踩闭环：改进意见 note 提交到 feedback 接口，手机端直接显示常驻结果提示", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const app = await phone(fake.routes);
  await app.press("id:phone-task-task_done");
  await app.waitFor("id:phone-task-criticize");
  await app.press("id:phone-task-criticize");
  await app.waitFor("id:phone-task-feedback-note");
  await app.type("id:phone-task-feedback-note", "结论太啰嗦，希望控制在三条以内");
  await app.press("id:phone-task-feedback-submit");
  await app.waitUntil(() => {
    const reqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/feedback"));
    return reqs.some((r) => {
      const b = JSON.parse(r.body ?? "{}") as { rating?: string; note?: string };
      return b.rating === "down" && b.note === "结论太啰嗦，希望控制在三条以内";
    });
  });
  await app.waitFor("text:已记下改进意见，会自动提炼进长期记忆候选");
});

test("手机同一 Mac 服务重新保存连接不再清空当前选中的协作空间", async () => {
  const fake = fakeSuperdesk({ collab: { spaces: [{ id: "sp_keep", name: "保留空间" }] } });
  const app = await phone(fake.routes);
  // 通过真实 UI 切到「保留空间」，写入当前 App 实例的 Storage 沙盒
  await app.press("id:phone-nav-manage");
  await app.waitFor("id:phone-manage-row-space");
  await app.press("id:phone-manage-row-space");
  await app.waitFor("id:phone-space-switch-sp_keep");
  await app.press("id:phone-space-switch-sp_keep");
  await app.waitUntil(() => app.storage()["superbot.activeSpaceId"] === "sp_keep");

  // 回到工作台进入连接面板，点击「测试并保存连接」重连同一 Mac 地址
  await app.press("id:phone-nav-tasks");
  await app.waitFor("id:phone-connection-open");
  await app.press("id:phone-connection-open");
  await app.waitFor("id:phone-connection-save");
  await app.press("id:phone-connection-save");
  await app.waitFor(`text:已连接 ${BASE}，地址和密钥已保存在这台手机。`);
  await app.waitUntil(() => app.storage()["superbot.activeSpaceId"] === "sp_keep");
});
