import { expect, test } from "nsh/test";
import { BASE, fakeSuperdesk, doneRecord, desktop, type FakeRecord } from "./harness";
import { appendInlineQuote, draft, quoteIntoComposer, registerFollowupQuoteSink, taskMood, view } from "../features/state/store";

function runningRecord(id: string, title: string): FakeRecord {
  return {
    taskId: id,
    status: "running",
    createdAt: Date.now() - 12_000,
    startedAt: Date.now() - 12_000,
    spec: { messages: [{ role: "user", content: title }] },
  } as unknown as FakeRecord;
}

test("详情页信息流：运行中实时展示思考过程与流式成稿，支持折叠思考，且结果优先于协作卡", async () => {
  const { routes } = fakeSuperdesk({ records: [runningRecord("task_ls_live", "对比今年旗舰大模型推理能力")] });
  const r = routes as Record<string, unknown>;
  const prevGet = r[`GET ${BASE}/tasks/*`] as (req: unknown) => unknown;
  let polls = 0;
  r[`GET ${BASE}/tasks/*`] = (req: { url?: string }) => {
    const url = String(req?.url ?? "");
    if (url.includes("/live-stream")) {
      polls += 1;
      return {
        body: {
          active: true,
          phase: polls === 1 ? "writing" : "tool",
          streamText: polls === 1 ? "## 核心结论\n\n模型 A 在**推理基准**上领先。" : "## 核心结论\n\n模型 A 在**推理基准**上领先，适合复杂代码任务。",
          thinking: [
            { id: "th_1", source: "主专员", text: "先确认用户要对比的维度：推理、代码、长上下文。", at: Date.now() },
            { id: "th_2", source: "主专员", text: "优先引用公开基准分数，避免主观形容词堆砌。", at: Date.now() + 1 },
            { id: "th_3", source: "主专员", text: "最后交叉核对上下文窗口参数。" + "细节校验。".repeat(160), at: Date.now() + 2 },
          ],
          updatedAt: Date.now(),
        },
      };
    }
    return prevGet(req);
  };

  const app = await desktop(routes);
  await app.waitFor("id:task-task_ls_live");
  await app.press("id:task-task_ls_live");

  await app.waitFor("id:live-thinking-card");
  await app.waitFor("id:live-answer-card");
  await app.waitUntil(() => app.layout("id:live-thinking-tail-th_3") !== undefined);
  expect(Math.round(app.layout("id:live-thinking-tail-th_3")!.height)).toBe(120);
  expect(Math.round(app.layout("id:live-answer-scroll")!.height)).toBe(280);
  expect(app.texts()).toContain("思考过程");
  // 默认只展示最近 2 段思考（经平滑缓冲逐步吐出），避免长推理把正文挤出屏幕
  await app.waitUntil(() => app.texts().includes("优先引用公开基准分数，避免主观形容词堆砌。"));
  expect(app.texts()).not.toContain("先确认用户要对比的维度：推理、代码、长上下文。");
  await app.waitUntil(() => app.texts().some((t) => t.includes("适合复杂代码任务")));

  // 展开全部 3 段后可读到最早一段思考
  await app.waitFor("id:live-thinking-more");
  await app.press("id:live-thinking-more");
  await app.waitUntil(() => app.texts().some((t) => t.includes("先确认用户要对比的维度")));
  expect(Math.round(app.layout("id:live-thinking-tail-th_3")!.height)).toBe(120);

  // 思考折叠后正文不再展示
  await app.press("id:live-thinking-toggle");
  await app.waitUntil(() => !app.texts().some((t) => t.includes("优先引用公开基准分数")));

  // 至少发生第二次轮询并拿到更新后的流式文本
  await app.waitUntil(() => polls >= 2);

  // 层级顺序：正在生成卡片在协作卡之前
  const liveBox = app.layout("id:live-answer-card");
  const collabBox = app.layout("id:task-collab-card");
  if (liveBox && collabBox) expect(liveBox.y).toBeLessThan(collabBox.y);
});

test("详情页层级：已完成任务的结果区位于执行轨迹与协作卡上方，实时接口不可用时安静降级", async () => {
  const rec = { ...doneRecord(), result: { finalText: "已完成：三款方案对比完毕，推荐方案 B。", trace: { spans: [] } } } as unknown as FakeRecord;
  const { routes } = fakeSuperdesk({ records: [rec] });
  const app = await desktop(routes);
  await app.waitFor("id:task-task_done");
  await app.press("id:task-task_done");
  await app.waitFor("id:result-section");
  expect(app.shows("id:live-thinking-card")).toBe(false);
  expect(app.shows("id:live-answer-card")).toBe(false);

  const resultBox = app.layout("id:result-section");
  const collabBox = app.layout("id:task-collab-card");
  if (resultBox && collabBox) expect(resultBox.y).toBeLessThan(collabBox.y);
});

test("正文内联胶囊：@真实专员与匹配的 SB 短编号渲染为独立行内节点，未知 @ 词回退纯文本", async () => {
  const main = doneRecord();
  main.taskId = "task_ab12cd";
  main.result = { ...main.result, finalText: "润色交给 @信雅，顺带看看 SB-CD34，以及 @不存在的角色 保持原文。" } as FakeRecord["result"];
  const ref = doneRecord();
  ref.taskId = "task_cd34ef";
  ref.result = { ...ref.result, finalText: "另一个任务的结果。" } as FakeRecord["result"];
  const { routes } = fakeSuperdesk({ records: [main, ref] });
  const app = await desktop(routes);
  await app.waitFor("id:result-markdown");

  // 命中的专员与已加载任务编号被拆成独立行内胶囊节点；未命中的 @ 词保留在整段文本里
  expect(app.texts()).toContain("@信雅");
  expect(app.texts()).toContain("SB-CD34");
  expect(app.texts().some((t) => t.includes("@不存在的角色"))).toBe(true);
});

test("详情正文接入 TextView 原生搜索高亮：工具栏搜索词命中多处时可切换上一处/下一处", async () => {
  const rec = doneRecord();
  rec.taskId = "task_search_hi";
  rec.result = { ...rec.result, finalText: "第一次优化方案，随后是细节。第二次优化对比，最后是第三次优化收尾。" } as FakeRecord["result"];
  const { routes } = fakeSuperdesk({ records: [rec] });
  const app = await desktop(routes);
  await app.waitFor("id:result-markdown");
  await app.type("id:search", "优化");
  await app.waitFor("id:result-markdown-search-count");
  await app.waitFor("text:1 / 3 处命中");
  await app.press("id:result-markdown-search-next");
  await app.waitFor("text:2 / 3 处命中");
  await app.press("id:result-markdown-search-prev");
  await app.waitFor("text:1 / 3 处命中");
});

test("头像状态按任务隔离：已完成/失败/取消/待批/在跑互不串扰，也不被同 bot 其他在跑任务影响", () => {
  expect(taskMood({ state: "running" })).toBe("working");
  expect(taskMood({ state: "queued" })).toBe("working");
  expect(taskMood({ state: "needs_approval" })).toBe("waiting");
  expect(taskMood({ state: "failed" })).toBe("failed");
  expect(taskMood({ state: "failed", cancelled: true })).toBe("idle");
  expect(taskMood({ state: "done" })).toBe("idle");
});

test("引用追问：选段整理为内联引用；优先填详情页追问框，无追问框时兜底进派活草稿", () => {
  expect(appendInlineQuote("", "第一行\n第二行")).toBe("关于「第一行 第二行」：");
  expect(appendInlineQuote("  继续分析：", "结论 A")).toBe("继续分析： 关于「结论 A」：");

  const prevDraft = draft();
  const prevView = view();
  let off: (() => void) | null = null;
  try {
    // 有详情页「接着交代」挂载时：填进追问框，不动全局草稿
    let got = "";
    off = registerFollowupQuoteSink((q) => { got = q; });
    quoteIntoComposer("详情里的选段");
    expect(got).toBe("详情里的选段");
    off();
    off = null;

    // 无追问框时兜底进全局草稿并切到任务视图
    draft.set("补充问题：");
    quoteIntoComposer("选中的回复片段");
    expect(draft()).toBe("补充问题： 关于「选中的回复片段」：");
    expect(view()).toBe("tasks");
  } finally {
    if (off) off();
    draft.set(prevDraft);
    view.set(prevView);
  }
});

test("任务窄列表紧凑派活条：保留快捷输入与图标入口，⌘ 按钮一键拉起快捷派活弹层", async () => {
  const { routes } = fakeSuperdesk({ records: [] });
  const app = await desktop(routes);
  await app.waitFor("id:dispatch");
  expect(app.shows("id:composer-attach")).toBe(true);
  expect(app.shows("id:composer-deliberate")).toBe(true);
  await app.press("id:composer-open-quick");
  await app.waitFor("id:quick-close");
});
