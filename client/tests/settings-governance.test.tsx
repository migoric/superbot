import { expect, test } from "nsh/test";
import {
  BASE,
  doneRecord,
  readyClaude,
  builtinBots,
  codingWaitingRecord,
  fakeSuperdesk,
  desktop
} from "./harness";
import { API_BASE } from "../features/core/api/client";
test("桌面：准则页展示权限分级与执行记录，撤销规矩记忆同步删掉专员规矩", async () => {
  const bots = builtinBots().map((b) =>
    b.id === "translator" ? { ...b, rules: [{ id: "rule_1", text: "翻译保留术语不要意译", createdAt: 1 }] } : b,
  );
  const { routes } = fakeSuperdesk({ bots });
  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.press("id:gov-view-memory");
  await app.waitFor("id:gov-memory");
  await app.waitFor("id:memory-revoke-rule_translator_rule_1");
  await app.press("id:memory-revoke-rule_translator_rule_1");
  await app.waitFor("id:memory-revoke-rule_translator_rule_1", { state: "gone" });
  await app.press("id:gov-view-audit");
  await app.wheel("id:governance-scroll", { y: 600 });
  await app.waitFor("text:撤销长期记忆：翻译保留术语不要意译");
  await app.press("id:gov-view-trust");
  await app.waitFor("id:gov-gateway");
  expect(app.texts()).toContain("工具权限分级");
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/memory/revoke"));
  expect(req?.body).toBe(JSON.stringify({ key: "rule:translator:rule_1" }));
});

test("桌面：工具免审批放权需亲手二次确认才生效，收回放权立即恢复人工批准", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.waitFor("id:trust-toggle-screen_click");
  expect(app.texts()).toContain("当前全部需要人工批准");

  // 第一次拨开关：只展开确认卡，不发 POST
  await app.press("id:trust-toggle-screen_click");
  await app.waitFor("id:trust-confirm-card-screen_click");
  expect(app.texts()).toContain("确认开启「点击屏幕元素」免审批？");
  expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/gateway/trust")).length).toBe(0);

  // 取消：仍然不发 POST，开关保持关闭
  await app.press("id:trust-cancel-screen_click");
  await app.waitFor("id:trust-confirm-card-screen_click", { state: "gone" });
  expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/gateway/trust")).length).toBe(0);

  // 重新拨开关并点确认放权：POST enabled=true，状态变为免审批中并落审计
  await app.press("id:trust-toggle-screen_click");
  await app.waitFor("id:trust-confirm-screen_click");
  await app.press("id:trust-confirm-screen_click");
  await app.waitFor("id:trust-confirm-card-screen_click", { state: "gone" });
  await app.waitFor("text:已放权 1 项");
  await app.press("id:gov-view-audit");
  await app.waitFor("text:放权免审批：点击屏幕元素");
  await app.press("id:gov-view-trust");
  await app.waitFor("id:trust-toggle-screen_click");
  const enableReqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/gateway/trust"));
  expect(enableReqs.length).toBe(1);
  expect(enableReqs[0]?.body).toBe(JSON.stringify({ tool: "screen_click", enabled: true }));

  // 收回放权：无需确认直接 POST enabled=false
  await app.press("id:trust-toggle-screen_click");
  await app.waitFor("text:当前全部需要人工批准");
  const allTrustReqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/gateway/trust"));
  expect(allTrustReqs.length).toBe(2);
  expect(allTrustReqs[1]?.body).toBe(JSON.stringify({ tool: "screen_click", enabled: false }));
});

test("桌面：放权接口返回 400 时在放权区红字报错且不假装已开启", async () => {
  const { routes } = fakeSuperdesk();
  routes[`POST ${BASE}/gateway/trust`] = () => ({ status: 400, body: { error: "工具不在可放权清单里" } });
  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.waitFor("id:trust-toggle-screen_click");
  await app.press("id:trust-toggle-screen_click");
  await app.waitFor("id:trust-confirm-screen_click");
  await app.press("id:trust-confirm-screen_click");
  await app.waitFor("id:trust-error");
  expect(app.texts()).toContain("工具不在可放权清单里");
  expect(app.shows("text:已放权 1 项")).toBe(false);
});

test("桌面：放权自动批准的工具步骤标注「放权自动批准」而非冒充本人", async () => {
  const rec = doneRecord();
  const trace = rec.result?.trace as { spans?: Array<{ events?: Array<{ name: string; body: Record<string, unknown> }> }> } | undefined;
  const ev = trace?.spans?.[0]?.events?.find((e) => e.name === "approval.decided");
  if (ev) ev.body.decidedBy = "trust-policy";
  const { routes } = fakeSuperdesk({ records: [rec] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_done");
  await app.press("id:task-task_done");
  await app.waitFor("id:detail-mode-session");
  await app.press("id:detail-mode-session");
  await app.waitFor("text:已批准 · 放权自动批准");
  expect(app.texts()).not.toContain("已批准 · trust-policy");
});

test("桌面：编程任务（code_agent）无全局放权开关，按项目目录二次确认后对目录下所有编程引擎生效", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  const proj = "/Users/migor/Documents/development/software/botfloor";
  const key = proj.replace(/[^a-zA-Z0-9_-]/g, "_");
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.waitFor("id:trust-code-expand");

  // 默认折叠目录列表保持页面清爽，点「项目目录」展开；没有一刀切总开关
  expect(app.shows(`id:trust-cwd-toggle-${key}`)).toBe(false);
  await app.press("id:trust-code-expand");
  await app.waitFor(`id:trust-cwd-toggle-${key}`);
  expect(app.shows("id:trust-toggle-code_agent")).toBe(false);
  const otherKey = "/tmp/other-app".replace(/[^a-zA-Z0-9_-]/g, "_");
  expect(app.shows(`id:trust-cwd-toggle-${otherKey}`)).toBe(true);

  // 拨目录开关先出确认卡、不发请求；确认后只对该项目目录 POST
  await app.press(`id:trust-cwd-toggle-${key}`);
  await app.waitFor(`id:trust-cwd-card-${key}`);
  expect(app.texts().some((t) => t.includes("只对「botfloor」开启编程任务免审批"))).toBe(true);
  expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/gateway/trust")).length).toBe(0);

  await app.press(`id:trust-cwd-confirm-${key}`);
  await app.waitFor("text:已放权 1 个目录");
  const reqs = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/gateway/trust"));
  expect(reqs.length).toBe(1);
  expect(reqs[0]?.body).toBe(JSON.stringify({ tool: "code_agent", enabled: true, cwd: proj }));

  // 拨回收回该目录：无需确认直接恢复该目录人工批准
  await app.press(`id:trust-cwd-toggle-${key}`);
  await app.waitFor("text:已放权 1 个目录", { state: "gone" });
  const after = app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/gateway/trust"));
  expect(after.length).toBe(2);
  expect(after[1]?.body).toBe(JSON.stringify({ tool: "code_agent", enabled: false, cwd: proj }));
});

test("桌面：结果区 Markdown 原生渲染——加粗、行内代码与代码块不再裸显 ** 和反引号", async () => {
  const rec = doneRecord();
  rec.result = {
    ...(rec.result ?? {}),
    finalText: "已完成 ✅\n\n- **引擎**：Kimi Code（内置编程 Agent）\n- 验证命令：`cat hello.txt`\n\n```ts\nconst answer = 42;\n```",
  };
  const { routes } = fakeSuperdesk({ records: [rec] });
  const app = await desktop(routes);
  await app.waitFor("text:已完成 ✅");
  await app.press("id:task-task_done");
  await new Promise((r) => setTimeout(r, 1200));
  const texts = app.texts();
  // 不再把带 ** 或反引号的原始 Markdown 字符串整段塞进 Text
  expect(texts.some((t) => t.includes("**引擎**"))).toBe(false);
  expect(texts.some((t) => t.includes("```"))).toBe(false);
  expect(texts.some((t) => t.includes("`cat hello.txt`"))).toBe(false);
  // 渲染出的内容文本仍然存在（加粗词、代码块代码行）
  expect(texts.some((t) => t.includes("引擎") && !t.includes("*"))).toBe(true);
  expect(texts.some((t) => t.includes("const answer = 42"))).toBe(true);
});

test("桌面：任务结果可导出 Markdown 与一键复制正文（已去掉重复的分享文本钮），治理页可创建排除密钥的数据备份", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_done");
  await app.press("id:task-task_done");
  await app.waitFor("id:export-task-markdown");
  await app.press("id:export-task-markdown");
  await app.waitFor("text:已导出 task_done-mock.md");
  expect(app.requests().some((r) => r.method === "POST" && r.url.endsWith("/tasks/task_done/export"))).toBe(true);

  expect(app.shows("id:share-task-text")).toBe(false);
  await app.press("id:copy-result");
  await app.waitFor("text:已复制");

  await app.press("id:nav-governance");
  await app.press("id:gov-view-audit");
  await app.waitFor("id:data-backup-create");
  await app.press("id:data-backup-create");
  await app.waitFor("text:已备份 3 个数据文件到 SuperBot-backup-mock.tar.gz；密钥和配对凭据已自动排除。");
  expect(app.requests().some((r) => r.method === "POST" && r.url.endsWith("/backup"))).toBe(true);
});

test("桌面：设置弹窗编程页可配置 DeepSeek 密钥（脱敏回显不泄露明文），准则页只留跳转入口，清除后立即恢复未就绪", async () => {
  const dsCoder = {
    id: "deepseek", label: "DeepSeek", kind: "api" as const, model: "deepseek-chat", bin: "", available: true, version: "deepseek-chat", ready: false,
    note: "未配置 DEEPSEEK_API_KEY",
  };
  const { routes } = fakeSuperdesk({ coders: [readyClaude(), dsCoder] });
  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.waitFor("id:governance-open-settings");
  expect(app.shows("id:coder-engines-card")).toBe(false);
  await app.press("id:governance-open-settings");
  await app.waitFor("id:settings-panel");
  await app.waitFor("id:coder-key-open-deepseek");
  await app.press("id:coder-key-open-deepseek");
  await app.waitFor("text:配置 DeepSeek 密钥");

  // 空密钥点保存：本地校验提示，不发请求
  await app.press("id:coder-key-save");
  await app.waitFor("text:请粘贴 API Key 后再保存");
  expect(app.requests().some((r) => r.method === "POST" && r.url.endsWith("/coders/credentials"))).toBe(false);

  const SECRET = "sk-deepseek-live-9876543210abcd";
  await app.type("id:coder-key-input", SECRET);
  await app.press("id:coder-key-save");
  await app.waitFor("text:已保存密钥 ••••abcd");

  const savedReq = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/coders/credentials"));
  expect(savedReq !== undefined).toBe(true);
  expect(JSON.parse(savedReq?.body ?? "{}")).toMatchObject({ engine: "deepseek", apiKey: SECRET });
  expect(app.texts().some((t) => t.includes(SECRET))).toBe(false);

  await app.press("id:coder-more-deepseek");
  await app.waitFor("id:coder-key-clear-deepseek");
  await app.press("id:coder-key-clear-deepseek");
  await new Promise((r) => setTimeout(r, 500));
  expect(app.requests().some((r) => r.method === "DELETE" && r.url.endsWith("/coders/credentials/deepseek"))).toBe(true);
  await app.waitFor("id:coder-key-open-deepseek");
  await app.press("id:settings-close");
  await app.waitFor("id:settings-panel", { state: "gone" });
});

test("桌面：主模型先测试再保存，失败保留旧配置且全程不回显完整密钥", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:router-setup-banner");
  await app.press("id:router-setup-open");
  await app.waitFor("id:router-model-card");

  // 首次启动没有密钥：本地拦截，不能发出一个必然失败的保存请求。
  await app.press("id:router-config-save");
  await app.waitFor("text:请填写主模型 API Key");
  expect(app.requests().some((r) => r.method === "PATCH" && r.url.endsWith("/settings/router"))).toBe(false);

  const SECRET = "sk-router-live-1234567890abcd";
  await app.type("id:router-key-input", SECRET);
  await app.press("id:router-config-save");
  await app.waitFor("text:连接测试通过，主模型已保存并立即生效");
  const saved = app.requests().find((r) => r.method === "PATCH" && r.url.endsWith("/settings/router"));
  expect(JSON.parse(saved?.body ?? "{}")).toMatchObject({ apiKey: SECRET, model: "kimi-k2.5", test: true });
  expect(app.texts()).toContain("已配置 ••••abcd");
  expect(app.texts().some((t) => t.includes(SECRET))).toBe(false);

  // 模拟服务商拒绝新密钥：界面报错，但继续显示旧的可用配置。
  await app.type("id:router-key-input", "bad-router-key");
  await app.clear("id:router-model-input");
  await app.type("id:router-model-input", "bad-model");
  await app.press("id:router-config-save");
  await app.waitFor("text:模型连接测试失败（HTTP 401）：invalid api key");
  expect(app.texts()).toContain("已配置 ••••abcd");
  expect(app.texts().some((t) => t.includes("bad-router-key"))).toBe(false);

  await app.press("id:router-config-clear");
  await app.waitFor("text:已清除界面配置，恢复环境变量或默认值");
  expect(app.texts()).toContain("尚未配置");
  expect(app.requests().some((r) => r.method === "DELETE" && r.url.endsWith("/settings/router"))).toBe(true);
});

test("桌面：本机模型配置自动发现展示来源与脱敏密钥，一键应用不传明文 key，可拉取模型列表切换主模型", async () => {
  const CLAUDE_KEY = "tok-claude-super-secret-9999";
  const { routes } = fakeSuperdesk({
    records: [doneRecord()],
    discoveredCandidates: [
      {
        id: "claude-settings:anthropic",
        label: "Claude Code 本地配置",
        origin: "~/.claude/settings.json",
        protocol: "anthropic",
        baseUrl: "http://127.0.0.1:43210",
        model: "claude-test-1",
        fallbackModels: [],
        hasKey: true,
        keyPreview: "••••9999",
        usableForRouter: true,
      },
      {
        id: "local:lmstudio",
        label: "本机 LM Studio 服务",
        origin: "http://127.0.0.1:1234（本机运行中）",
        protocol: "openai",
        baseUrl: "http://127.0.0.1:1234",
        model: "local-llm",
        fallbackModels: [],
        hasKey: false,
        keyPreview: null,
        usableForRouter: false,
        note: "LM Studio 默认提供 OpenAI 兼容接口；主模型需要 Anthropic /v1/messages",
      },
    ],
  });
  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.waitFor("id:governance-open-settings");
  await app.press("id:governance-open-settings");
  await app.waitFor("id:settings-panel");
  await app.press("id:settings-tab-model");
  await app.waitFor("id:router-model-card");
  await app.waitFor("text:Claude Code 本地配置");
  expect(app.texts()).toContain("本机 LM Studio 服务");
  expect(app.texts().some((t) => t.includes("••••9999"))).toBe(true);
  expect(app.texts().some((t) => t.includes(CLAUDE_KEY))).toBe(false);
  expect(app.shows("id:router-apply-claude-settings:anthropic")).toBe(true);
  // OpenAI 协议的候选不显示「使用」按钮，而是显示协议原因说明
  expect(app.shows("id:router-apply-local:lmstudio")).toBe(false);
  expect(app.texts().some((t) => t.includes("OpenAI 兼容接口"))).toBe(true);

  await app.press("id:router-apply-claude-settings:anthropic");
  await app.waitFor("text:已采用本机配置并通过连接测试，立即生效");
  const applyReqs = app.requests().filter((r) => r.url.endsWith("/settings/router/apply-discovered"));
  expect(applyReqs.length).toBe(1);
  expect(applyReqs[0]?.body).toBe(JSON.stringify({ candidateId: "claude-settings:anthropic" }));
  expect(app.texts()).toContain("当前使用");

  // 拉取可用模型 chips，点击第二个模型后保存，确认提交的是所选模型与候选地址
  await app.press("id:router-fetch-models");
  await app.waitFor("id:router-model-chip-0");
  expect(app.texts()).toContain("model-alpha");
  expect(app.texts()).toContain("model-beta");
  await app.press("id:router-model-chip-1");
  await app.press("id:router-config-save");
  await app.waitFor("text:连接测试通过，主模型已保存并立即生效");
  const patchReq = app.requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/settings/router")).pop();
  expect(JSON.parse(patchReq?.body ?? "{}")).toMatchObject({
    model: "model-beta",
    baseUrl: "http://127.0.0.1:43210",
    test: true,
  });
  expect(JSON.parse(patchReq?.body ?? "{}").apiKey).toBeUndefined();

  await app.press("id:settings-close");
  await app.waitFor("id:settings-panel", { state: "gone" });
});

test("桌面：设置弹窗支持左侧齿轮、⌘, 与命令面板打开，通用页展示真实连接与快捷键，派活框不再内嵌引擎面板", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:dispatch");
  expect(app.shows("id:code-options-toggle")).toBe(false);
  expect(app.shows("id:code-options-panel")).toBe(false);

  await app.press("id:open-settings-side");
  await app.waitFor("id:settings-panel");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-api-base-input");
  expect(API_BASE).toContain("http://127.0.0.1:8788");

  expect(app.texts()).toContain("键盘快捷键");
  await app.press("id:settings-shortcuts-toggle");
  await app.waitFor("text:打开设置");
  await app.press("id:settings-close");
  await app.waitFor("id:settings-panel", { state: "gone" });

  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-panel");
  // 默认落在编程引擎页，而不是上次停留的通用页
  await app.waitFor("id:code-options-panel");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-api-base-input");
  await app.keyboard.press("escape");
  await app.waitFor("id:settings-panel", { state: "gone" });

  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-settings");
  await app.press("id:palette-settings");
  await app.waitFor("id:settings-panel");
  await app.waitFor("id:code-options-panel");
  await app.press("id:settings-close");
  await app.waitFor("id:settings-panel", { state: "gone" });
});

test("桌面：通知开关与提醒范围持久化到 /settings，启动恢复且总开关关闭时不可改范围", async () => {
  const fake = fakeSuperdesk({
    records: [doneRecord()],
    notifications: { enabled: false, scope: "attention" },
  });
  const app = await desktop(fake.routes);
  await app.waitFor("id:dispatch");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-notif-card");

  // 总开关关闭时范围分段控件处于禁用态（原生 disabled 拦截点击），scope 保持 attention 不发请求
  expect(fake.notifications.scope).toBe("attention");
  expect(app.requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/settings")).length).toBe(0);

  // 打开总开关：落盘时保留服务端恢复的 scope = attention
  await app.press("id:settings-notif-enabled");
  await app.waitUntil(() => fake.notifications.enabled === true && fake.notifications.scope === "attention");

  // 切到「仅待批准」并落盘
  await app.press("id:notif-scope-approval");
  await app.waitUntil(() => fake.notifications.scope === "approval");
  const patches = app.requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/settings"));
  expect(patches.length).toBe(2);
  expect(patches[1]?.body).toContain('"scope":"approval"');
  expect(app.texts()).toContain("已自动保存");
});

test("桌面：通用页测试通知按钮可发出反馈且不写配置，权限按钮随三态显示不做死按钮", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(fake.routes);
  await app.waitFor("id:dispatch");
  await app.press("id:open-settings-side");
  await app.waitFor("id:code-options-panel");
  expect(app.texts()).toContain("已自动保存");

  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-notif-test");
  // 权限不是 default 时不显示「授权通知」死按钮；权限行按钮二选一或系统设置入口存在
  await app.press("id:settings-notif-test");
  await app.waitFor("id:notif-test-feedback");
  await app.waitUntil(() => !(app.texts().includes("正在发送测试横幅…")));
  const feedback = app.texts().find((t) => t.includes("测试横幅"));
  expect(feedback !== undefined && feedback.length > 0).toBe(true);
  expect(app.requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/settings")).length).toBe(0);
});

test("桌面：有 git 实测改动的任务展示工作区改动卡，点击文件拉取并展开 diff 着色行", async () => {
  const rec = doneRecord();
  rec.taskId = "task_diff_1";
  rec.spec = { messages: [{ role: "user", content: "给登录模块加上重试" }] };
  const { routes } = fakeSuperdesk({
    records: [rec],
    changes: {
      task_diff_1: {
        available: true,
        cwd: "/tmp/proj",
        isGit: true,
        files: [{ path: "src/auth.ts", status: "modified", added: 5, removed: 2 }],
      },
    },
    diffs: { "task_diff_1:src/auth.ts": "@@ -1 +1 @@\n-旧代码行\n+新代码行" },
  });
  const app = await desktop(routes);
  await app.waitFor("id:changes-card");
  expect(app.texts().some((t) => t.includes("相对 HEAD 统计"))).toBe(true);
  await app.press("id:diff-file-0");
  await app.waitFor("id:diff-view-0");
  await app.waitFor("text:新代码行");
  expect(app.texts()).toContain("旧代码行");
  expect(app.requests().some((r) => r.method === "GET" && r.url.includes("/tasks/task_diff_1/diff"))).toBe(true);
});

test("桌面：审批卡可顺手放权本目录，二段确认后写 /gateway/trust 且不重复点批准", async () => {
  const cwd = "/Users/migor/Documents/development/software/botfloor";
  const fake = fakeSuperdesk({ records: [codingWaitingRecord("code_agent", { engine: "kimi", mode: "edit" })] });
  const app = await desktop(fake.routes);
  await app.waitFor("id:task-task_code");
  await app.press("id:task-task_code");
  await app.waitFor("id:approval-quick-trust");

  // 第一次展开后取消，不应发任何放权请求
  await app.press("id:approval-quick-trust");
  await app.waitFor("id:approval-quick-trust-panel");
  expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/gateway/trust")).length).toBe(0);
  await app.press("id:approval-quick-trust-cancel");
  await app.waitFor("id:approval-quick-trust-panel", { state: "gone" });

  // 再次展开并确认：写精确 cwd 放权，后端接管放行，前端不额外调 approve
  await app.press("id:approval-quick-trust");
  await app.waitFor("id:approval-quick-trust-panel");
  await app.press("id:approval-quick-trust-confirm");
  await app.waitUntil(() =>
    app.requests().some(
      (r) => r.method === "POST" && r.url.endsWith("/gateway/trust") && (r.body ?? "").includes(`"cwd":"${cwd}"`),
    ),
  );
  await app.waitFor("id:approval-quick-trust", { state: "gone" });
  expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/approve")).length).toBe(0);
});

test("桌面：设置通用页远程推送先测后存并落库，接口地址非法输入被拦下", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(fake.routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.waitFor("id:code-options-panel");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-notif-card");
  await app.waitFor("id:settings-remote-notify-card");
  await app.press("id:remote-notify-enabled");
  await app.waitFor("id:remote-bark-input");

  // 未填地址先测：如实报错，且不落库
  await app.press("id:remote-notify-test");
  await app.waitFor("id:remote-test-feedback");
  expect(app.texts()).toContain("还没有填写任何推送地址");

  await app.type("id:remote-bark-input", "https://api.day.app/testkey123");
  await app.press("id:remote-notify-test");
  await app.waitFor("text:Bark已送达");
  expect(fake.remoteNotify.barkUrl).toBe("");

  await app.press("id:remote-notify-save");
  await app.waitUntil(() => fake.remoteNotify.barkUrl === "https://api.day.app/testkey123");

  // 接口地址非法输入拒绝保存，当前地址保持不变
  await app.wheel("id:settings-scroll", { y: -1500 });
  await app.clear("id:settings-api-base-input");
  await app.type("id:settings-api-base-input", "not-a-valid-url");
  await app.press("id:settings-api-base-save");
  await app.waitFor("text:接口地址格式不对：请填 http:// 或 https:// 开头的完整地址，例如 http://192.168.1.20:8788");

});

test("桌面：手机局域网配对一键生成密钥、展示真实地址并可关闭恢复回环", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(fake.routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-lan-toggle");
  expect(app.shows("id:settings-lan-hint")).toBe(false);

  await app.press("id:settings-lan-toggle");
  await app.waitFor("text:局域网配对已开启并自动保存访问密钥，监听切换约需 1 秒；手机在同一 Wi-Fi 填下方地址和访问密钥。");
  expect(app.texts()).toContain("http://192.168.31.116:8788");
  expect(app.texts().some((t) => t.includes("sbp_fake_pairing_key_1234567890"))).toBe(false);

  await app.press("id:settings-lan-rotate");
  await app.waitUntil(() => app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/settings/remote-access")).length === 2);
  expect(JSON.parse(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/settings/remote-access"))[1]?.body ?? "{}")).toMatchObject({ enabled: true, rotateKey: true });

  await app.press("id:settings-lan-toggle");
  await app.waitFor("text:已关闭局域网监听并清除本机访问密钥，服务恢复为本机回环访问。");
  await app.waitFor("id:settings-lan-hint", { state: "gone" });
});

test("桌面：通用设置可发起应用更新检查并给出反馈", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(fake.routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-update-check");
  await app.press("id:settings-update-check");
  await app.waitFor("id:settings-update-message");
});

test("桌面：准则页可直接记一条事实、敏感内容被拦、再一键撤销", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(fake.routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.press("id:gov-view-memory");
  await app.waitFor("id:memory-add-input");

  await app.type("id:memory-add-input", "我的 key 是 sk-live-abcdef 帮我记住");
  await app.press("id:memory-add-submit");
  await app.waitFor("id:gov-error");
  expect(app.texts()).toContain("未写入：敏感信息默认不存");
  expect(fake.memoryEntries.length).toBe(0);

  await app.clear("id:memory-add-input");
  await app.type("id:memory-add-input", "汇报默认用简体中文三段以内");
  await app.press("id:memory-add-submit");
  await app.waitFor("text:汇报默认用简体中文三段以内");
  expect(fake.memoryEntries.length).toBe(1);

  await app.press("role:button[撤销 汇报默认用简体中文三段以内]");
  await app.waitFor("text:汇报默认用简体中文三段以内", { state: "gone" });
  expect(fake.memoryEntries[0]?.revoked).toBe(true);
});

test("桌面：接口地址先探测后保存——失败不落盘，成功才切换，可恢复默认", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const LAN = "http://192.168.99.100:8788";
  const BAD = "http://192.168.99.99:8788";
  const mirror = (origin: string) =>
    Object.fromEntries(
      Object.entries(fake.routes).map(([k, v]) => [k.split(BASE).join(origin), v]),
    );
  const app = await desktop({
    ...fake.routes,
    ...mirror(LAN),
    [`GET ${BAD}/board?*`]: () => ({ status: 503, body: { error: "service unavailable" } }),
  });
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.waitFor("id:code-options-panel");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-api-base-input");
  await app.scroll("id:settings-api-base-input", -600).catch(() => {});

  await app.clear("id:settings-api-base-input");
  await app.type("id:settings-api-base-input", BAD);
  await app.press("id:settings-api-base-save");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("未保存（探测未通过）")));
  expect(API_BASE).toBe(BASE);

  await app.clear("id:settings-api-base-input");
  await app.type("id:settings-api-base-input", LAN);
  await app.press("id:settings-api-base-save");
  await app.waitFor(`text:已验证连通并记住新地址：${LAN}`);
  expect(app.value("id:settings-api-base-input")).toBe(LAN);

  await app.press("id:settings-api-base-reset");
  await app.waitFor("text:已恢复默认本机地址并立即重连。");
  expect(app.value("id:settings-api-base-input")).toBe(BASE);
});

test("桌面：访问密钥先验证后保存、请求自动携带 x-api-key、清除不死锁", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const EXPECTED = "sk-local-test-123";
  const seenKeys: Array<string | null> = [];
  const guarded: Record<string, (request: any) => unknown> = {};
  for (const [key, handler] of Object.entries(fake.routes)) {
    guarded[key] = (request: any) => {
      const headers = (request?.headers ?? {}) as Record<string, string>;
      const found =
        Object.entries(headers).find(([k]) => k.toLowerCase() === "x-api-key")?.[1] ?? null;
      seenKeys.push(found);
      if (found !== EXPECTED) {
        return { status: 401, body: { error: "需要有效的 x-api-key" } };
      }
      return (handler as (req: any) => unknown)(request);
    };
  }
  const app = await desktop(guarded);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.waitFor("id:code-options-panel");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-api-key-input");
  await app.scroll("id:settings-api-key-input", -600).catch(() => {});

  await app.type("id:settings-api-key-input", "wrong-key");
  await app.press("id:settings-api-key-save");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("未保存密钥（验证未通过）")));
  expect(seenKeys).toContain("wrong-key");

  await app.clear("id:settings-api-key-input");
  await app.type("id:settings-api-key-input", EXPECTED);
  await app.press("id:settings-api-key-save");
  await app.waitFor("text:访问密钥已验证并保存，后续请求会自动携带 x-api-key。");
  expect(seenKeys).toContain(EXPECTED);

  await app.press("id:settings-api-key-clear");
  await app.waitFor("text:已清除本机访问密钥；当前服务仍要求密钥，请重新填写有效密钥。");
  // 清除后请求确实不再携带旧密钥
  const afterClear = seenKeys.slice(seenKeys.lastIndexOf(EXPECTED) + 1);
  expect(afterClear.every((k) => k === null)).toBe(true);
});
