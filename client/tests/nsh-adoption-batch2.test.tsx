import { expect, test } from "nsh/test";
import { open } from "nsh/test";
import {
  applyTaskCheckOverrides,
  taskCheckedAtIndex,
  toggleMarkdownTaskAtIndex,
} from "../features/board/content/task-checks";
import { desktop, fakeSuperdesk, doneRecord, type FakeRecord } from "./harness";

test("任务清单 Markdown 回写：按序号切换勾选、跳过代码围栏、支持多种列表符，覆盖表不漂移", () => {
  const src = [
    "- [ ] 甲",
    "  * [x] 乙",
    "1. [ ] 丙",
    "```",
    "- [ ] 代码里的忽略",
    "```",
    "普通段落 [ ] 忽略",
  ].join("\n");
  expect(taskCheckedAtIndex(src, 0)).toBe(false);
  expect(taskCheckedAtIndex(src, 1)).toBe(true);
  expect(taskCheckedAtIndex(src, 2)).toBe(false);
  expect(taskCheckedAtIndex(src, 3)).toBeNull();

  const after = toggleMarkdownTaskAtIndex(src, 0, true);
  expect(after).toContain("- [x] 甲");
  expect(after).toContain("  * [x] 乙");
  expect(after).toContain("- [ ] 代码里的忽略");

  const merged = applyTaskCheckOverrides(src, { 2: true, 0: true });
  expect(merged).toBe(["- [x] 甲", "  * [x] 乙", "1. [x] 丙", "```", "- [ ] 代码里的忽略", "```", "普通段落 [ ] 忽略"].join("\n"));
  // 原样未变时保持引用相等（不触发 TextView 多余重排）
  expect(toggleMarkdownTaskAtIndex(src, 1, true)).toBe(src);
});

test("MarkdownBody：原生 Progress 进度条语义、任务清单点击勾选并持久化、代码块「让鲁班改这段」动作", async () => {
  const app = await open("./adoption-harness-app.tsx", { platform: "macos", width: 800, height: 900 });
  await app.waitFor("id:md-sample");

  // 1. 原生 Progress：accessibility 树里存在 progressbar 角色
  const ax = app.accessibility();
  const foundRoles: string[] = [];
  (function walk(n: any) {
    if (n?.role) foundRoles.push(n.role);
    for (const c of n?.children ?? []) walk(c);
  })(ax);
  expect(foundRoles).toContain("progressbar");

  // 2. 任务清单：通过 checkbox 角色找到第一个未勾选的框并点击
  await app.press("role:checkbox >> nth=0", { position: { x: 6, y: 6 } });
  await app.wait(80);
  const stored = app.storage();
  const raw = stored["superbot.taskChecks.v1.adoption-test-task"] ?? "";
  expect(raw).not.toBe("");
  expect(JSON.parse(raw)).toMatchObject({ "0": true });
  // 代码围栏里的复选框没有被当成任务（共只有 2 个任务，第 3 个任务序号不存在）
  expect(app.count("role:checkbox")).toBe(2);

  // 再点一次改回原状态 → 覆盖项清除为 {}
  await app.press("role:checkbox >> nth=0", { position: { x: 6, y: 6 } });
  await app.wait(80);
  expect(app.storage()["superbot.taskChecks.v1.adoption-test-task"]).toBe("{}");

  // 3. 代码块动作：自定义动作图标独立于内置复制按钮存在，点击后把代码装进派活草稿并点名鲁班
  expect(app.count("id:md-sample-code-coder")).toBe(2);
  await app.press("id:md-sample-code-coder >> nth=1");
  const texts = app.texts();
  expect(texts.some((t) => t.includes("const x = 1;") && t.includes("修改要求："))).toBe(true);
  expect(texts).toContain("coder");
  expect(texts.some((t) => t.includes("代码已放进派活框，并点名鲁班"))).toBe(true);
});

test("Toaster：主/次动作按钮执行回调后关闭通知，updateToast 原位更新文案与动作", async () => {
  const app = await open("./adoption-harness-app.tsx", { platform: "macos", width: 800, height: 900 });
  await app.waitFor("id:btn-toast-show");

  await app.press("id:btn-toast-show");
  await app.waitFor("text:初始通知标题");
  await app.press("id:toast-action-demo-toast");
  await app.waitUntil(() => app.texts().some((t) => t === "acted-undo"));
  await app.wait(350);
  expect(app.shows("text:初始通知标题")).toBe(false);

  await app.press("id:btn-toast-show");
  await app.waitFor("text:初始通知标题");
  await app.press("id:btn-toast-update");
  await app.waitFor("text:更新后的标题");
  expect(app.shows("id:toast-action-demo-toast")).toBe(true);
});

test("ImagePreviewDialog：放大/缩小/适应窗口按钮更新缩放百分比，关闭按钮收起弹窗", async () => {
  const app = await open("./adoption-harness-app.tsx", { platform: "macos", width: 960, height: 900 });
  await app.waitFor("id:btn-open-img");
  await app.press("id:btn-open-img");
  await app.waitFor("id:image-zoom-pct");
  expect(app.texts("id:image-zoom-pct").join("")).toBe("100%");

  await app.press("id:image-zoom-in");
  expect(app.texts("id:image-zoom-pct").join("")).toBe("125%");
  await app.press("id:image-zoom-out");
  expect(app.texts("id:image-zoom-pct").join("")).toBe("100%");

  await app.press("id:image-zoom-in");
  await app.press("id:image-zoom-reset");
  expect(app.texts("id:image-zoom-pct").join("")).toBe("100%");

  await app.press("id:image-viewer-close");
  await app.wait(300);
  expect(app.shows("id:image-zoom-pct")).toBe(false);
});

test("主派活框 @ 联想：输入 @ 弹出专员候选、方向键切换、回车填入而不直接派活、点击候选填入", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await desktop(routes);
  await app.waitFor("id:dispatch");
  const countDispatch = () => app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/dispatch")).length;
  const dispatchCallsBefore = countDispatch();

  await app.type("id:dispatch", "@");
  await app.waitFor("id:composer-mention-menu");
  expect(app.shows("id:composer-mention-coder")).toBe(true);

  // 按一次向下键切到第二位候选，回车填入该候选而不派活
  await app.keyboard.press("down");
  await app.submit("id:dispatch");
  await app.wait(60);
  const filled = app.value("id:dispatch") ?? "";
  expect(filled.startsWith("@")).toBe(true);
  expect(filled.endsWith(" ")).toBe(true);
  expect(app.shows("id:composer-mention-menu")).toBe(false);
  expect(countDispatch()).toBe(dispatchCallsBefore);

  // 清空后重新触发 @，点击鲁班候选填入 @鲁班
  await app.clear("id:dispatch");
  await app.wait(50);
  await app.type("id:dispatch", "@");
  await app.waitFor("id:composer-mention-coder");
  await app.press("id:composer-mention-coder");
  await app.wait(60);
  expect(app.value("id:dispatch")).toBe("@鲁班 ");
});

test("详情页头部随滚动收起：紧凑标题常驻顶栏不动、正文向下滚动，滚回顶部后归位（透明度由原生 scrollValue 驱动）", async () => {
  const rec = {
    ...doneRecord(),
    result: {
      finalText: Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段：用于撑高详情滚动区，验证顶栏随滚动收起与紧凑标题淡入。`).join("\n\n"),
      trace: { spans: [] },
    },
  } as unknown as FakeRecord;
  const { routes } = fakeSuperdesk({ records: [rec] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_done");
  await app.press("id:task-task_done");
  await app.waitFor("id:result-section");
  await app.waitFor("id:detail-compact-title");

  const barY = app.layout("id:detail-compact-title")!.y;
  const firstParaY = app.layout("text:第 1 段：用于撑高详情滚动区，验证顶栏随滚动收起与紧凑标题淡入。")!.y;

  await app.scroll("id:detail-scroll", 220);
  await app.wait(150);
  // 顶栏里的紧凑标题不随内容滚走，正文段落真实向上滚走
  expect(app.layout("id:detail-compact-title")!.y).toBeCloseTo(barY, 0);
  const scrolledParaY = app.layout("text:第 1 段：用于撑高详情滚动区，验证顶栏随滚动收起与紧凑标题淡入。")?.y;
  if (scrolledParaY !== undefined) expect(scrolledParaY).toBeLessThan(firstParaY - 100);

  await app.scroll("id:detail-scroll", -400);
  await app.wait(150);
  expect(app.layout("id:detail-compact-title")!.y).toBeCloseTo(barY, 0);
  expect(app.texts("id:detail-compact-title").join("")).toContain("帮我打开邮件");
});
