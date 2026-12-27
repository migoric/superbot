import { expect, test } from "nsh/test";
import { BASE, desktop, doneRecord, fakeSuperdesk, waitingRecord } from "./harness";
import { setApiKey } from "../features/core/api/client";
import {
  activeSpaceId,
  authError,
  collabState,
  myPush,
} from "../features/state/collab";
import { dispatchError } from "../features/state/store";
import { onlyMine } from "../features/board/views/task-list";

async function cleanupGlobals(): Promise<void> {
  onlyMine.set(false);
  collabState.set(null);
  myPush.set(null);
  authError.set(null);
  dispatchError.set(null);
  await setApiKey(null); // setApiKey 同时会把 ACTIVE_SPACE_ID 归位 default
  activeSpaceId.set("default");
}

async function openCollabTab(app: any): Promise<void> {
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.waitFor("id:settings-panel");
  await app.press("id:settings-tab-collab");
  await app.waitFor("id:collab-tab");
}

const headerOf = (req: any, name: string): string => {
  const h = (req?.headers ?? {}) as Record<string, string>;
  for (const [k, v] of Object.entries(h)) if (k.toLowerCase() === name.toLowerCase()) return String(v ?? "");
  return "";
};

test("桌面多空间：新建空间、切换空间后看板按空间隔离且请求携带 x-space-id", async () => {
  const fake = fakeSuperdesk({
    records: [
      doneRecord(),
      { ...waitingRecord("task_a1", "默认空间专属任务甲"), spaceId: "default" },
      { ...waitingRecord("task_b1", "研发空间专属任务乙"), spaceId: "sp_rd" },
    ],
    collab: { spaces: [{ id: "sp_rd", name: "研发空间", approvalPolicy: "members" }] },
  });
  const boardSpaces: string[] = [];
  const routes = fake.routes as unknown as Record<string, (req: any) => unknown>;
  for (const key of [`GET ${BASE}/board`, `GET ${BASE}/board?*`]) {
    const orig = routes[key];
    routes[key] = (req: any) => {
      boardSpaces.push(headerOf(req, "x-space-id") || "default");
      return orig(req);
    };
  }

  const app = await desktop(fake.routes);
  await app.waitFor("id:task-task_a1");
  expect(app.texts().some((t) => t.includes("默认空间专属任务甲"))).toBe(true);
  expect(app.texts().some((t) => t.includes("研发空间专属任务乙"))).toBe(false);

  await openCollabTab(app);
  await app.waitFor("id:collab-space-current-select");
  await app.press("id:collab-space-current-select");
  await app.waitFor("id:collab-space-switch-sp_rd");
  await app.press("id:collab-space-switch-sp_rd");
  await app.waitFor("text:研发空间专属任务乙");
  expect(boardSpaces).toContain("sp_rd");
  expect(app.texts().some((t) => t.includes("默认空间专属任务甲"))).toBe(false);

  // 切回默认空间：B 空间任务消失、A 空间任务恢复
  await app.press("id:collab-space-current-select");
  await app.waitFor("id:collab-space-switch-default");
  await app.press("id:collab-space-switch-default");
  await app.waitFor("text:默认空间专属任务甲");
  expect(app.texts().some((t) => t.includes("研发空间专属任务乙"))).toBe(false);

  // 在协作页直接新建一个非默认空间
  await app.press("id:collab-new-space-toggle");
  await app.waitFor("id:collab-space-new-input");
  await app.type("id:collab-space-new-input", "客服小组");
  await app.press("id:collab-space-create");
  await app.waitUntil(() => fake.spaceList().some((sp) => sp.name === "客服小组"));
  const created = fake.spaceList().find((sp) => sp.name === "客服小组");
  expect(created?.approvalPolicy).toBe("members");

  await cleanupGlobals();
});

test("桌面负责人：成员所属空间切换与月度 token 额度保存/清空为不限", async () => {
  const fake = fakeSuperdesk({
    collab: {
      spaces: [{ id: "sp_rd", name: "研发空间", approvalPolicy: "members" }],
      members: [{ id: "mb_jia", name: "小甲", role: "member" }],
    },
  });
  const app = await desktop(fake.routes);
  await openCollabTab(app);
  await app.press("id:collab-member-more-mb_jia");
  await app.waitFor("id:collab-menu-space-mb_jia");
  await app.press("id:collab-menu-space-mb_jia");
  await app.waitFor("id:collab-member-space-sp_rd-mb_jia");

  await app.press("id:collab-member-space-sp_rd-mb_jia");
  await app.waitUntil(() => fake.memberList.find((m) => m.id === "mb_jia")?.spaceId === "sp_rd");
  expect(fake.memberList.find((m) => m.id === "mb_jia")?.spaceId).toBe("sp_rd");

  await app.press("id:collab-member-more-mb_jia");
  await app.waitFor("id:collab-menu-quota-mb_jia");
  await app.press("id:collab-menu-quota-mb_jia");
  await app.waitFor("id:collab-member-quota-input-mb_jia");
  await app.clear("id:collab-member-quota-input-mb_jia");
  await app.type("id:collab-member-quota-input-mb_jia", "50000");
  await app.press("id:collab-member-quota-save-mb_jia");
  await app.waitUntil(() => fake.memberList.find((m) => m.id === "mb_jia")?.monthlyTokenLimit === 50000);

  await app.clear("id:collab-member-quota-input-mb_jia");
  await app.press("id:collab-member-quota-save-mb_jia");
  await app.waitUntil(() => fake.memberList.find((m) => m.id === "mb_jia")?.monthlyTokenLimit === null);

  await cleanupGlobals();
});

test("桌面协作成员：月度额度为 0 时派活被 429 拦截并显示后端额度文案", async () => {
  const fake = fakeSuperdesk({
    collab: {
      me: { id: "mb_chen", name: "小陈", role: "member" },
      members: [{ id: "mb_chen", name: "小陈", role: "member", monthlyTokenLimit: 0 }],
      tokens: { sbt_chen_quota0: { memberId: "mb_chen" } },
    },
  });
  await setApiKey("sbt_chen_quota0");
  const app = await desktop(fake.routes);
  await app.waitFor("id:dispatch");
  await app.type("id:dispatch", "帮我再翻译一句话");
  await app.press("id:composer-send");
  await app.waitFor("id:dispatch-error");
  expect(app.texts().some((t) => t.includes("额度已用完"))).toBe(true);
  expect(fake.records.some((r) => r.source === "botfloor" && r.taskId.startsWith("task_new_"))).toBe(false);

  await cleanupGlobals();
});

test("桌面只读成员：可配置本人远程推送，保存后只回显域名不回显私钥，测试推送反馈真实结果", async () => {
  const fake = fakeSuperdesk({
    collab: { me: { id: "mb_view", name: "小阅", role: "viewer", via: "member" } },
  });
  const app = await desktop(fake.routes);
  await openCollabTab(app);
  await app.waitFor("id:collab-my-push-card");

  await app.press("id:collab-mypush-enabled");
  await app.press("id:collab-mypush-events-all");
  await app.type("id:collab-mypush-bark", "https://api.day.app/secret-key-should-hide-7788");
  await app.press("id:collab-mypush-save");

  await app.waitUntil(() => fake.pushProfiles.get("mb_view")?.barkUrl === "https://api.day.app/secret-key-should-hide-7788");
  const saved = fake.pushProfiles.get("mb_view");
  expect(saved?.enabled).toBe(true);
  expect(saved?.events).toBe("all");
  await app.waitUntil(() => app.texts().some((t) => t.includes("本人推送设置已保存")));
  expect(app.texts().join("\n")).not.toContain("secret-key-should-hide-7788");

  // 已保存地址后，草稿框留空直接测 → 沿用服务端已保存地址送达
  await app.press("id:collab-mypush-test");
  await app.waitUntil(() => app.texts().some((t) => t.includes("测试推送已送达")));
  expect(fake.pushTestCalls.length).toBeGreaterThanOrEqual(1);

  // 输入 bad 草稿测试 → 502 也解析返回渠道失败详情并显示未送达
  await app.clear("id:collab-mypush-bark");
  await app.type("id:collab-mypush-bark", "https://api.day.app/bad-key");
  await app.press("id:collab-mypush-test");
  await app.waitUntil(() => app.texts().some((t) => t.includes("未送达")));
  // 失败测试不会覆盖已保存的好地址
  expect(fake.pushProfiles.get("mb_view")?.barkUrl).toBe("https://api.day.app/secret-key-should-hide-7788");

  await cleanupGlobals();
});

test("桌面协作：长轮询收到其他客户端变更事件后自动拉取新任务上板", async () => {
  const fake = fakeSuperdesk();
  const app = await desktop(fake.routes);
  await app.waitFor("id:task-task_wait");

  // 模拟另一台设备派了任务并发布协作事件
  fake.records.push({
    ...doneRecord(),
    taskId: "task_remote_evt",
    spaceId: "default",
    customTitle: "远端设备刚派来的协同任务",
    spec: { messages: [{ role: "user", content: "远端设备刚派来的协同任务" }] },
  });
  fake.emitCollabEvent("board", "task_remote_evt");

  await app.waitFor("id:task-task_remote_evt");
  expect(app.requests().some((r) => r.url.includes("/collab/events"))).toBe(true);

  await cleanupGlobals();
});

test("桌面协作成员：个人归档只写自己的视图，不污染全局任务记录", async () => {
  const fake = fakeSuperdesk({
    records: [doneRecord(), waitingRecord()],
    collab: {
      me: { id: "mb_yi", name: "小乙", role: "member", via: "member" },
      members: [{ id: "mb_yi", name: "小乙", role: "member" }],
    },
  });
  const app = await desktop(fake.routes);
  await app.waitFor("id:task-task_wait");

  await app.rightClick("id:task-task_wait");
  await app.waitFor("id:menu-archive-task_wait");
  await app.press("id:menu-archive-task_wait");
  await app.waitFor("id:task-task_wait", { state: "gone" });

  await app.waitUntil(() => fake.viewMetaFor("mb_yi", "task_wait")?.archived === true);
  expect(fake.viewMetaFor("mb_yi", "task_wait")?.archived).toBe(true);
  expect(fake.records.find((r) => r.taskId === "task_wait")?.archived).toBeUndefined();

  await cleanupGlobals();
});
