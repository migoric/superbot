import { expect, test } from "nsh/test";
import { BASE, desktop, doneRecord, fakeSuperdesk, phone, waitingRecord } from "./harness";
import { setApiKey } from "../features/core/api/client";
import { authError, collabState } from "../features/state/store";
import { activeSpaceId, myPush } from "../features/state/collab";
import { onlyMine } from "../features/board/views/task-list";

async function resetCollabGlobals(): Promise<void> {
  onlyMine.set(false);
  collabState.set(null);
  myPush.set(null);
  activeSpaceId.set("default");
  authError.set(null);
  await setApiKey(null);
}

test("桌面负责人：协作空间页可设置审批策略、邀请成员一次性显示令牌、改角色与轮换令牌", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.waitFor("id:settings-panel");
  await app.press("id:settings-tab-collab");
  await app.waitFor("id:collab-tab");
  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("/collab/state")));

  await app.press("id:collab-rename-info-toggle");
  await app.waitFor("id:collab-owner-name-input");
  await app.clear("id:collab-owner-name-input");
  await app.type("id:collab-owner-name-input", "老周");
  await app.press("id:collab-policy-owner");
  await app.press("id:collab-space-save");
  await app.waitFor("text:空间设置已保存并同步给所有成员");
  const wsPatch = app.requests().find((r) => r.method === "PATCH" && r.url.endsWith("/collab/workspace"));
  expect(wsPatch?.body).toContain('"ownerName":"老周"');
  expect(wsPatch?.body).toContain('"approvalPolicy":"owner_only"');

  await app.press("id:collab-invite-toggle");
  await app.waitFor("id:collab-member-name-input");
  await app.type("id:collab-member-name-input", "小李");
  await app.press("id:collab-role-member");
  await app.press("id:collab-member-add");
  await app.waitFor("id:collab-invite-token");
  expect(app.texts()).toContain("sbt_fake_mb_fake_1_only_once_token_9f8e7d");
  expect(app.shows("id:collab-member-row-mb_fake_1")).toBe(true);

  // 一次性令牌在关闭提示后不再明文展示
  await app.press("id:collab-dismiss-invite");
  await app.waitFor("id:collab-invite-box", { state: "gone" });
  expect(app.texts()).not.toContain("sbt_fake_mb_fake_1_only_once_token_9f8e7d");

  await app.press("id:collab-member-role-select-mb_fake_1");
  await app.waitFor("id:collab-member-role-viewer-mb_fake_1");
  await app.press("id:collab-member-role-viewer-mb_fake_1");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "PATCH" && r.url.endsWith("/collab/members/mb_fake_1") && (r.body ?? "").includes('"role":"viewer"')),
  );

  await app.press("id:collab-member-more-mb_fake_1");
  await app.waitFor("id:collab-member-rotate-mb_fake_1");
  await app.press("id:collab-member-rotate-mb_fake_1");
  await app.waitFor("text:sbt_fake_rotated_mb_fake_1_token_112233");
  expect(app.requests().some((r) => r.method === "POST" && r.url.endsWith("/collab/members/mb_fake_1/rotate"))).toBe(true);
});

test("桌面只读成员：隐藏认领与审批入口、拦截派活，但能在任务详情提交实名备注", async () => {
  const { routes } = fakeSuperdesk({
    collab: {
      me: { id: "mb_view", name: "小阅", role: "viewer" },
      members: [{ id: "mb_view", name: "小阅", role: "viewer" }],
    },
  });
  const app = await desktop(routes);

  // 派活守卫：直接通过 store 拦截并给出明确提示
  await app.waitFor("id:dispatch");
  await app.type("id:dispatch", "帮我整理本周进展");
  await app.press("role:button[派活]");
  await app.waitFor("id:dispatch-error");
  expect(app.texts()).toContain("当前是只读角色，不能派活；你可以在任务详情里添加协作备注");
  expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).length).toBe(0);

  // 待批任务的审批按钮与认领按钮均不出现
  await app.waitFor("id:task-task_wait");
  await app.press("id:task-task_wait");
  await app.waitFor("id:task-collab-card");
  await app.waitFor("id:approval-readonly-hint");
  expect(app.shows("id:task-claim-btn")).toBe(false);
  expect(app.shows("id:reject-reason-toggle")).toBe(false);

  await app.type("id:task-note-input", "这个报价先让法务看一眼再批");
  await app.press("id:task-note-submit");
  await app.waitUntil(() => app.texts().includes("这个报价先让法务看一眼再批"));
  expect(app.texts()).toContain("小阅");
  const noteReq = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/tasks/task_wait/notes"));
  expect(noteReq?.body).toContain("先让法务看一眼");
});

test("桌面协作成员：认领自己、指派给小李并同步负责人变更", async () => {
  const { routes } = fakeSuperdesk({
    collab: {
      me: { id: "mb_chen", name: "小陈", role: "member" },
      members: [
        { id: "mb_chen", name: "小陈", role: "member" },
        { id: "mb_lin", name: "小李", role: "member" },
      ],
    },
  });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_wait");

  // 先派一个新任务，发起人应记录为当前成员小陈
  await app.type("id:dispatch", "调研竞品的多人空间功能");
  await app.press("role:button[派活]");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));

  await app.press("id:task-task_wait");
  await app.waitFor("id:task-collab-card");
  await app.waitFor("text:负责人：未指派");
  expect(app.texts()).toContain("发起人：未记录");

  await app.press("id:task-claim-btn");
  await app.waitFor("text:负责人：小陈");
  expect(app.requests().some((r) => r.method === "POST" && r.url.endsWith("/tasks/task_wait/claim"))).toBe(true);

  await app.press("id:task-assign-mb_lin");
  await app.waitFor("text:负责人：小李");
  const assignReq = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/tasks/task_wait/assign"));
  expect(assignReq?.body).toContain('"assigneeId":"mb_lin"');
});

test("手机：填入成员令牌连接后显示当前成员身份与角色", async () => {
  const { routes } = fakeSuperdesk({
    collab: {
      me: { id: "mb_view", name: "小阅", role: "viewer" },
      members: [{ id: "mb_view", name: "小阅", role: "viewer" }],
    },
  });
  const app = await phone(routes);
  await app.waitFor("id:phone-connection-open");
  await app.press("id:phone-connection-open");
  await app.waitFor("id:phone-connection-panel");

  await app.clear("id:phone-api-key-input");
  await app.type("id:phone-api-key-input", "sbt_member_viewer_token");
  await app.press("id:phone-connection-save");
  await app.waitFor("text:已作为「小阅」接入协作空间（角色：只读成员），权限已按你的角色生效。");
  await app.waitFor("text:小阅 · 只读成员");

  // 清理模块级访问密钥与协作身份，避免影响后续同进程测试
  await app.clear("id:phone-api-key-input");
  await app.press("id:phone-connection-save");
  await app.waitFor(`text:已连接 ${BASE}，地址和密钥已保存在这台手机。`);
  await resetCollabGlobals();
});

test("桌面负责人：邀请卡片角色以真实成员为准，未开局域网时给出明确警告", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-collab");
  await app.waitFor("id:collab-tab");

  await app.press("id:collab-invite-toggle");
  await app.waitFor("id:collab-member-name-input");
  await app.type("id:collab-member-name-input", "小只");
  await app.press("id:collab-role-viewer");
  await app.press("id:collab-member-add");
  await app.waitFor("id:collab-invite-token");
  await app.waitFor("id:collab-invite-role");
  expect(app.texts()).toContain("角色：只读成员");
  expect(app.shows("id:collab-invite-url-warning")).toBe(true);

  await app.press("id:collab-invite-enable-lan");
  await app.waitFor("id:settings-lan-toggle");
  await app.press("id:settings-lan-toggle");
  await app.waitFor("id:settings-lan-hint");
  expect(app.texts()).toContain("http://192.168.31.116:8788");
  await app.press("id:settings-tab-collab");
  await app.waitFor("id:collab-tab");
  await app.waitFor("id:collab-invite-url-warning", { state: "gone" });

  await resetCollabGlobals();
});

test("桌面协作成员：列表负责人角标、「我负责」筛选与接手两段确认", async () => {
  const { routes } = fakeSuperdesk({
    records: [waitingRecord(), doneRecord()],
    collab: {
      workspace: { approvalPolicy: "members" },
      me: { id: "mb_chen", name: "小陈", role: "member" },
      members: [
        { id: "mb_chen", name: "小陈", role: "member" },
        { id: "mb_lin", name: "小李", role: "member" },
      ],
    },
  });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_wait");

  await app.press("id:task-task_done");
  await app.waitFor("id:task-collab-card");
  await app.press("id:task-assign-mb_lin");
  await app.waitFor("id:task-assignee-badge-task_done");
  await app.waitFor("text:小李");

  await app.press("id:filter-only-mine");
  expect(app.shows("id:task-task_done")).toBe(false);
  await app.press("id:filter-only-mine");
  await app.waitFor("id:task-task_done");

  // 已指派给小李的任务：认领需二次确认，第一次点击不发请求
  await app.press("id:task-task_done");
  await app.waitFor("id:task-claim-btn");
  await app.press("id:task-claim-btn");
  await app.waitFor("text:确认从 小李 接手");
  expect(app.requests().filter((r) => r.url.endsWith("/tasks/task_done/claim")).length).toBe(0);
  await app.press("id:task-claim-btn");
  await app.waitFor("text:负责人：小陈");

  // 成员打开设置默认落在协作空间且没有编程引擎密钥入口
  await app.press("id:open-settings-side");
  await app.waitFor("id:collab-tab");
  expect(app.shows("id:settings-tab-code")).toBe(false);
  await app.press("id:settings-close");

  await resetCollabGlobals();
});

test("桌面协作成员：发起人不能审批自己派出的任务，即使空间策略允许成员审批", async () => {
  const { routes } = fakeSuperdesk({
    collab: {
      workspace: { approvalPolicy: "members" },
      me: { id: "mb_chen", name: "小陈", role: "member" },
      members: [{ id: "mb_chen", name: "小陈", role: "member" }],
      taskRequesters: { task_wait: { id: "mb_chen", name: "小陈" } },
    },
  });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_wait");
  await app.press("id:task-task_wait");
  await app.waitFor("id:approval-readonly-hint");
  expect(app.texts()).toContain("发起人不能审批自己派出的任务，请交由其他成员或负责人复核。");
  expect(app.shows("id:reject-reason-toggle")).toBe(false);
  expect(app.requests().filter((r) => r.url.endsWith("/tasks/task_wait/approve")).length).toBe(0);

  await resetCollabGlobals();
});

test("桌面：令牌失效返回 401 时不误报离线，顶部给出重新填写凭据入口", async () => {
  const fake = fakeSuperdesk();
  const overrideBoard = () => ({ status: 401, body: { error: "无效的成员令牌或访问密钥" } });
  (fake.routes as Record<string, unknown>)[`GET ${BASE}/board`] = overrideBoard;
  (fake.routes as Record<string, unknown>)[`GET ${BASE}/board?*`] = overrideBoard;

  const app = await desktop(fake.routes);
  await app.waitFor("id:auth-error-banner");
  expect(app.shows("id:offline-banner")).toBe(false);
  expect(app.texts()).not.toContain("离线");
  expect(app.texts()).toContain("访问凭据已失效或权限不足（服务在线）");

  await app.press("id:auth-error-open-settings");
  await app.waitFor("id:settings-api-key-input");
  await app.waitFor("id:settings-auth-error-hint");

  await resetCollabGlobals();
});

test("手机只读成员：详情有协作卡可发备注、不显示续派框，列表显示负责人", async () => {
  const { routes } = fakeSuperdesk({
    collab: {
      me: { id: "mb_view", name: "小阅", role: "viewer" },
      members: [
        { id: "mb_view", name: "小阅", role: "viewer" },
        { id: "mb_lin", name: "小李", role: "member" },
      ],
      taskAssignees: { task_wait: { id: "mb_lin", name: "小李" } },
    },
  });
  const app = await phone(routes);
  await app.waitFor("id:phone-task-task_wait");
  await app.waitFor("id:phone-assignee-task_wait");
  expect(app.texts()).toContain("负责人：小李");
  await app.press("id:phone-task-task_wait");
  await app.waitFor("id:phone-collab-card");
  expect(app.shows("id:followup-input")).toBe(false);
  expect(app.shows("id:phone-task-claim-btn")).toBe(false);

  await app.type("id:phone-task-note-input", "只读补充：客户同意下午三点后操作");
  await app.press("id:phone-task-note-submit");
  await app.waitFor("text:只读补充：客户同意下午三点后操作");

  await resetCollabGlobals();
});

test("桌面负责人：成员改名撞名提示错误、改名成功后列表与负责人同步更新", async () => {
  const { routes } = fakeSuperdesk({
    collab: {
      members: [
        { id: "mb_lin", name: "林岚", role: "member" },
        { id: "mb_an", name: "阿楠", role: "member" },
      ],
    },
  });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_wait");
  await app.press("id:task-task_wait");
  await app.waitFor("id:task-collab-card");
  await app.press("id:task-assign-mb_an");
  await app.waitFor("id:task-assignee-badge-task_wait");

  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-collab");
  await app.waitFor("id:collab-tab");
  await app.press("id:collab-member-more-mb_an");
  await app.waitFor("id:collab-member-rename-btn-mb_an");
  await app.press("id:collab-member-rename-btn-mb_an");
  await app.waitFor("id:collab-member-rename-input-mb_an");
  await app.clear("id:collab-member-rename-input-mb_an");
  await app.type("id:collab-member-rename-input-mb_an", "林岚");
  await app.press("id:collab-member-rename-save-mb_an");
  await app.waitFor("id:collab-error");
  expect(app.texts()).toContain("已有同名成员「林岚」，请换一个名字以便区分实名记录");

  await app.clear("id:collab-member-rename-input-mb_an");
  await app.type("id:collab-member-rename-input-mb_an", "阿楠二号");
  await app.press("id:collab-member-rename-save-mb_an");
  await app.waitFor("text:已将成员改名为「阿楠二号」");
  await app.press("id:settings-close");
  await app.waitFor("id:task-assignee-badge-task_wait");
  await app.waitFor("text:阿楠二号");
});
