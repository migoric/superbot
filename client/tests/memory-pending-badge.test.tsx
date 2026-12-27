import { expect, test } from "nsh/test";
import { desktop, fakeSuperdesk, phone } from "./harness";

function pendingEntry(i: number) {
  return {
    key: `guard.pending.badge${i}`,
    value: `第 ${i} 条避坑经验：交付前先核对具体验收判据`,
    tier: "semantic",
    origin: "inferred",
    source: `test:${i}`,
    at: 1000 + i,
    confidence: 0.85,
    kind: "guardrail",
    needConfirm: true,
    id: `m_badge_${i}`,
  };
}

test("桌面治理导航与分页外露待确认角标：启动即显示，确认全部后响应式消失", async () => {
  const fake = fakeSuperdesk();
  fake.memoryEntries.push(pendingEntry(1), pendingEntry(2));
  const app = await desktop(fake.routes);

  await app.waitFor("id:nav-governance-pending-badge");
  await app.press("id:nav-governance");
  await app.waitFor("id:gov-view-memory");
  await app.waitUntil(() => app.texts().includes("长期记忆 2"));

  await app.press("id:gov-view-memory");
  await app.waitFor("id:memory-confirm-m_badge_1");
  await app.press("id:memory-confirm-m_badge_1");
  await app.waitUntil(() => app.texts().includes("长期记忆 1"));

  await app.press("id:memory-confirm-m_badge_2");
  await app.waitUntil(() => !app.shows("id:nav-governance-pending-badge") && app.texts().includes("长期记忆"));
});

test("无待确认记忆时桌面不显示治理角标", async () => {
  const fake = fakeSuperdesk();
  const app = await desktop(fake.routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.waitFor("id:gov-view-memory");
  expect(app.shows("id:nav-governance-pending-badge")).toBe(false);
  expect(app.texts()).toContain("长期记忆");
  expect(app.texts()).not.toContain("长期记忆 0");
});

test("手机管理列表长期记忆入口直接露出待确认数量与提示", async () => {
  const fake = fakeSuperdesk();
  fake.memoryEntries.push(pendingEntry(1), pendingEntry(2));
  const app = await phone(fake.routes);
  await app.press("id:phone-nav-manage");
  await app.waitFor("id:phone-manage-row-memory");
  await app.waitUntil(() => app.texts().includes("2 条待确认"));
  expect(app.texts()).toContain("查看、补充或撤销已记住的内容");
  expect(app.texts()).not.toContain("有自动沉淀的经验等你确认，确认后才生效");
});
