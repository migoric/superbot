import { expect, test } from "nsh/test";
import {
  BASE,
  doneRecord,
  readyClaude,
  codingWaitingRecord,
  fakeSuperdesk,
  desktop
} from "./harness";
test("桌面：输入 coding 任务时预判交给鲁班，并提示需批准", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.type("id:dispatch", "在 botfloor 里修个 bug");
  await app.waitFor("text:大概交给 鲁班");
  await app.waitFor("text:需批准");
});

test("桌面：coding 任务归属鲁班，步骤和审批卡说清用 Claude Code 改哪个项目", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord(), codingWaitingRecord()] });
  const app = await desktop(routes);
  await app.waitFor("text:在 botfloor 里修复状态栏计数不更新的 bug");
  expect(app.texts()).toContain("鲁班");
  await app.press("id:task-task_code");
  await app.waitFor("text:用你的 Claude Code 改 SuperBot");
  expect(app.texts()).toContain("用 Claude Code 改 SuperBot");
  // 审批卡把会执行的命令和目录原样摊开，步骤下有等宽小注说明模式与目录
  expect(app.texts()).toContain(
    'claude -p "修复状态栏计数不更新的 bug，并跑一遍 nsh test" --output-format json --dangerously-skip-permissions',
  );
  expect(app.texts()).toContain("可改文件、跑命令 · /Users/migor/Documents/development/software/botfloor");
});

test("桌面：批准 coding 任务的审批卡会 POST /tasks/:id/approve（tu_code）", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord(), codingWaitingRecord()] });
  const app = await desktop(routes);
  await app.waitFor("text:用你的 Claude Code 改 SuperBot");
  await app.press("role:button[批准]");
  await app.waitFor("text:用你的 Claude Code 改 SuperBot", { state: "gone" });
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/approve"));
  expect(req?.url).toBe(`${BASE}/tasks/task_code/approve`);
  expect(req?.body).toContain('"tu_code":true');
});

test("桌面：Claude Code 没登录时侧栏鲁班下方安静地提示，不拦别的功能", async () => {
  const coders = [{ ...readyClaude(), ready: false, note: "本机 Claude Code 还没登录：终端运行 claude 后 /login" }];
  const { routes } = fakeSuperdesk({ coders });
  const app = await desktop(routes);
  await app.waitFor("text:Claude Code 未登录");
  expect(app.texts()).toContain("鲁班");
  // 还能正常派别的活
  await app.type("id:dispatch", "帮我整理这周的周报");
  await app.waitFor("text:大概交给 主笔");
});

test("桌面：Claude Code 就绪时侧栏不显示提示", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:鲁班");
  expect(app.shows("id:coder-hint")).toBe(false);
});

test("桌面：详情是产品化的文档——短编号、落款，Claude Code 审批卡摊开要跑的命令", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord(), codingWaitingRecord()] });
  const app = await desktop(routes);
  await app.waitFor("text:鲁班");
  await app.press("id:task-task_code");
  await app.waitFor("text:用你的 Claude Code 改 SuperBot");
  expect(app.texts()).toContain("SB-CODE");
  expect(app.texts()).toContain('claude -p "修复状态栏计数不更新的 bug，并跑一遍 nsh test" --output-format json --dangerously-skip-permissions');
  expect(app.texts()).toContain("/Users/migor/Documents/development/software/botfloor");
  // 选已完成的那条：结果是一张带落款与复制按钮的纸卡
  await app.press("id:task-task_done");
  await app.waitFor("text:结果");
  expect(app.texts().some((t) => t.startsWith("由 妙手 生成"))).toBe(true);
  expect(app.shows("id:copy-result")).toBe(true);
});

test("桌面：新建专员只提交真生效的本事与推理强度（无 Claude Code / 额度 / 工作区假控件）", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("text:知微");
  await app.press("id:bot-new");
  await app.waitFor("text:新建 bot");
  await app.type("id:bot-name", "小译");
  await app.type("id:bot-role", "翻译");
  await app.type("id:bot-brief", "把中英文材料互译");
  await app.type("id:bot-skills", "合同翻译, 术语统一");
  expect(app.shows("id:bot-agent-claude-code")).toBe(false);
  expect(app.shows("id:bot-quota-space")).toBe(false);
  expect(app.shows("id:bot-workspace")).toBe(false);
  await app.press("id:bot-effort-high");
  await app.press("role:button[创建]");
  await app.waitFor("text:它帮你做什么", { state: "gone" });
  const req = app.requests().find((r) => r.method === "POST" && r.url.endsWith("/bots"));
  expect(req?.body).toContain('"agent":"agentia"');
  expect(req?.body).toContain('"effort":"high"');
  expect(req?.body).toContain('"skills":["合同翻译","术语统一"]');
  expect(req?.body).not.toContain('"workspace"');
  expect(req?.body).not.toContain('"quota"');
  await app.press("id:nav-hive");
  await app.waitFor("text:TEAM · 团队协作");
  await app.press("id:hive-cell-bot_new_5");
  await app.waitFor("id:hive-detail");
  expect(app.texts().some((t) => t.includes("Agentia") && t.includes("推理高"))).toBe(true);
  expect(app.texts()).toContain("把中英文材料互译");
  expect(app.shows("id:bot-edit")).toBe(true);
});

test("桌面：多引擎 code_agent——Kimi 内置编程 Agent 就绪时不提示 Claude 缺失，审批卡如实标注引擎且不伪造 $ 命令", async () => {
  const coders = [
    { ...readyClaude(), ready: false, note: "没找到 claude 命令（不在 PATH 里）" },
    { id: "kimi", label: "Kimi Code", kind: "api" as const, model: "kimi-k2.5", bin: "", available: true, version: "kimi-k2.5", ready: true },
    { id: "deepseek", label: "DeepSeek", kind: "api" as const, model: "deepseek-chat", bin: "", available: true, version: "deepseek-chat", ready: false, note: "未配置 DEEPSEEK_API_KEY" },
  ];
  const { routes } = fakeSuperdesk({
    coders,
    records: [doneRecord(), codingWaitingRecord("code_agent", { engine: "kimi", mode: "edit" })],
  });
  const app = await desktop(routes);
  await app.waitFor("text:鲁班");
  expect(app.shows("id:coder-hint")).toBe(false);
  await app.press("id:task-task_code");
  await app.waitFor("text:用 Kimi Code 在 SuperBot 改代码跑命令");
  expect(app.texts().some((t) => t.includes("引擎：Kimi Code"))).toBe(true);
  expect(app.texts().some((t) => t.includes("claude -p"))).toBe(false);
  expect(app.texts().some((t) => t.includes("codex exec"))).toBe(false);
});

test("桌面：多引擎 code_agent——Codex CLI 审批卡展示真实 codex exec 沙箱命令，engine=auto 标为编程 Agent 自动选", async () => {
  const { routes } = fakeSuperdesk({
    records: [doneRecord(), codingWaitingRecord("code_agent", { engine: "codex", mode: "edit" })],
  });
  const app = await desktop(routes);
  await app.waitFor("text:鲁班");
  await app.press("id:task-task_code");
  await app.waitFor("text:用 Codex 在 SuperBot 改代码跑命令");
  expect(app.texts().some((t) => t.includes('codex exec --sandbox workspace-write --full-auto'))).toBe(true);

  // engine=auto 的任务步骤标注「自动选引擎」，不承诺某一个具体引擎
  const { routes: autoRoutes } = fakeSuperdesk({
    records: [doneRecord(), codingWaitingRecord("code_agent", { engine: "auto", mode: "plan" })],
  });
  const app2 = await desktop(autoRoutes);
  await app2.waitFor("text:鲁班");
  await app2.press("id:task-task_code");
  await app2.waitFor("text:让编程 Agent 只读分析 SuperBot");
  expect(app2.texts().some((t) => t.includes("自动选引擎"))).toBe(true);
});

test("桌面：多引擎 coderHint——所有编程引擎都没就绪时给出配置指引，指定 Codex 未登录时点名 Codex", async () => {
  const noneReady = [
    { ...readyClaude(), ready: false, note: "没找到 claude 命令（不在 PATH 里）" },
    { id: "kimi", label: "Kimi Code", kind: "api" as const, model: "kimi-k2.5", bin: "", available: true, version: "kimi-k2.5", ready: false, note: "未配置 KIMI_API_KEY" },
  ];
  const { routes } = fakeSuperdesk({ coders: noneReady });
  const app = await desktop(routes);
  await app.waitFor("text:未配置可用的编程引擎（可配 Kimi/DeepSeek Key）");

  const codexNoLogin = [
    { ...readyClaude(), ready: false, note: "没找到 claude 命令（不在 PATH 里）" },
    { id: "codex", label: "Codex", kind: "cli" as const, bin: "codex", available: true, version: "0.42.0", ready: false, note: "本机 Codex 还没登录：在终端运行 codex login 完成登录" },
  ];
  const { routes: r2 } = fakeSuperdesk({ coders: codexNoLogin });
  const app2 = await desktop(r2);
  await app2.waitFor("text:Codex 未登录");
});

test("桌面：编程选项默认不带 codeOpts，显式选 Kimi/只读方案/指定目录后才带上，切回默认再次省略", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:dispatch");

  await app.type("id:dispatch", "先按默认方式改一下登录页样式");
  await app.press("role:button[派活]");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/dispatch")));
  const first = JSON.parse(
    app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).pop()?.body ?? "{}",
  ) as Record<string, unknown>;
  expect("codeOpts" in first).toBe(false);

  await app.press("id:open-settings-side");
  await app.waitFor("id:code-options-panel");
  await app.press("id:code-engine-kimi");
  await app.press("id:code-mode-plan");
  await app.press("id:code-cwd-select");
  await app.waitFor("id:code-cwd-0");
  await app.press("id:code-cwd-0");
  await app.press("id:settings-close");
  await app.waitFor("id:settings-panel", { state: "gone" });
  await app.waitFor("id:code-active-summary");
  expect(app.texts()).toContain("编程默认：Kimi Code · 只读方案 · SuperBot");
  await app.type("id:dispatch", "用 Kimi 只读分析 botfloor 登录模块");
  await app.press("role:button[派活]");
  await app.waitUntil(() =>
    app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).length >= 2,
  );
  const second = JSON.parse(
    app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).pop()?.body ?? "{}",
  ) as { codeOpts?: Record<string, unknown> };
  expect(second.codeOpts).toEqual({
    engine: "kimi",
    mode: "plan",
    cwd: "/Users/migor/Documents/development/software/botfloor",
  });

  await app.press("id:code-active-reset");
  await app.waitFor("id:code-active-summary", { state: "gone" });
  await app.type("id:dispatch", "再派一条默认参数的");
  await app.press("role:button[派活]");
  await app.waitUntil(() =>
    app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).length >= 3,
  );
  const third = JSON.parse(
    app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).pop()?.body ?? "{}",
  ) as Record<string, unknown>;
  expect("codeOpts" in third).toBe(false);
});

test("桌面：默认编程参数启动时从 superdesk 恢复，修改与重置即时落盘持久化", async () => {
  const fake = fakeSuperdesk({
    records: [doneRecord()],
    codeDefaults: { engine: "codex", mode: "plan", cwd: "/Users/migor/Documents/development/software/superdesk" },
  });
  const app = await desktop(fake.routes);
  // 不开设置页，主界面直接恢复服务端存好的默认参数摘要
  await app.waitFor("text:编程默认：Codex · 只读方案 · superdesk");
  expect(fake.codeDefaults.engine).toBe("codex");

  await app.press("id:open-settings-side");
  await app.waitFor("id:code-options-panel");
  await app.press("id:code-engine-kimi");
  await app.press("id:code-cwd-select");
  await app.waitFor("id:code-cwd-auto");
  await app.press("id:code-cwd-auto");
  await app.waitUntil(
    () => fake.codeDefaults.engine === "kimi" && fake.codeDefaults.cwd === "" && fake.codeDefaults.mode === "plan",
  );
  const patches = app.requests().filter((r) => r.method === "PATCH" && r.url.endsWith("/settings/code-defaults"));
  expect(patches.length).toBeGreaterThanOrEqual(2);
  expect(app.texts()).toContain("已自动保存");

  await app.press("id:settings-close");
  await app.waitFor("id:settings-panel", { state: "gone" });
  await app.press("id:code-active-reset");
  await app.waitUntil(
    () => fake.codeDefaults.engine === "auto" && fake.codeDefaults.mode === "edit" && fake.codeDefaults.cwd === "",
  );
  await app.waitFor("id:code-active-summary", { state: "gone" });
});

test("桌面：编程引擎列表与默认引擎分段按钮展示各家官方品牌图标", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-code");
  await app.waitFor("id:coder-brand-claude");
  for (const id of ["claude", "codex", "kimi", "deepseek"]) {
    expect(app.shows(`id:coder-brand-${id}`)).toBe(true);
    expect(app.shows(`id:code-engine-${id}`)).toBe(true);
  }
});

test("桌面：发现本机 DeepSeek Harness 后展示独立 CLI 行与鲸鱼图标，未配 Key 时给配置入口", async () => {
  const base = fakeSuperdesk();
  const routes = {
    ...base.routes,
    [`GET ${BASE}/coders`]: () => ({
      body: {
        coders: [
          { id: "claude", label: "Claude Code", kind: "cli", bin: "/usr/local/bin/claude", available: true, version: "2.1", ready: true },
          { id: "dsh", label: "DeepSeek Harness", kind: "cli", bin: "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh", available: true, version: "0.3.0-rc.5", ready: false, note: "无头模式需 DeepSeek API Key" },
        ],
        credentials: {
          deepseek: { configured: false, source: null, preview: null, baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
          kimi: { configured: false, source: null, preview: null, baseUrl: "https://api.moonshot.cn/anthropic", model: "kimi-k2.5" },
        },
      },
    }),
  };
  const app = await desktop(routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-code");
  await app.waitFor("id:coder-row-dsh");
  expect(app.shows("id:coder-brand-dsh")).toBe(true);
  expect(app.shows("id:dsh-key-open")).toBe(true);
  expect(app.texts()).toContain("DeepSeek Harness");
  await app.press("id:code-engine-dsh");
  await app.waitUntil(() => app.requests().some((r) => r.method === "PATCH" && (r.body ?? "").includes('"engine":"dsh"') || r.method === "PUT" && (r.body ?? "").includes('"engine":"dsh"') || (r.url.includes("code-defaults") && (r.body ?? "").includes('"engine":"dsh"'))));
});
