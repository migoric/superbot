import { expect, open, test } from "nsh/test";
import { BASE, doneRecord, fakeSuperdesk, phone } from "./harness";
import { durationLabel, metaLine, stepDisplayLabel } from "../features/mobile/phone-list";
import { botsGridColumns } from "../features/mobile/phone-sections";
import type { Task } from "../features/state/store";

const SE_SA = { top: 20, right: 0, bottom: 0, left: 0 };
const COVER_SA = { top: 0, right: 84, bottom: 34, left: 0 };

function sampleTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "t_fmt",
    title: "整理周报",
    state: "done",
    botId: "writer",
    createdAt: Date.now() - 10 * 60_000,
    finishedAt: Date.now() - 9 * 60_000,
    tokens: 1_270_005,
    cost: 0.4658,
    steps: [],
    pending: [],
    resultText: "已完成",
    archived: false,
    ...overrides,
  } as unknown as Task;
}

test("移动纯模型：专员网格列数随屏宽 2/3/4 自适应，列表副标题去掉 token 与美元监控数据", () => {
  expect(botsGridColumns(375)).toBe(2);
  expect(botsGridColumns(382)).toBe(2);
  expect(botsGridColumns(669)).toBe(3);
  expect(botsGridColumns(867)).toBe(4);

  const line = metaLine(sampleTask());
  expect(line).not.toContain("tok");
  expect(line).not.toContain("$");
  expect(line).toBe("1 分钟");
  expect(durationLabel(sampleTask({ createdAt: Date.now() - 45_000, finishedAt: Date.now() }))).toBe("45 秒");
  expect(stepDisplayLabel("fetch_webpage")).toBe("读取网页");
  expect(stepDisplayLabel("读取当前界面")).toBe("读取当前界面");
});

test("详情结果优先：已完成任务首屏展示交付结果、步骤默认收起，点击步骤标题展开明细", async () => {
  const { routes } = fakeSuperdesk({ records: [doneRecord()] });
  const app = await phone(routes);
  await app.waitFor("id:phone-task-task_done");
  await app.press("id:phone-task-task_done");
  await app.waitFor("id:phone-back");

  expect(app.shows("text:已在 Mac 上完成操作。")).toBe(true);
  expect(app.shows("text:读取当前界面")).toBe(false);
  const exportBtn = app.layout("id:phone-export-markdown")!;
  const stepsToggle = app.layout("id:phone-steps-toggle")!;
  expect(exportBtn.y).toBeLessThan(stepsToggle.y);

  await app.press("id:phone-steps-toggle");
  expect(app.shows("text:读取当前界面")).toBe(true);
});

test("多机型宽度适配：窄屏 iPhone SE（375pt）与 Duo 外屏侧 Tab 下分段筛选与列表均不溢出屏幕", async () => {
  // 375pt 窄屏普通 iPhone（底部 Dock 模式）
  const { routes } = fakeSuperdesk();
  const se = await open("../App.tsx", { platform: "ios", width: 375, height: 667, safeArea: SE_SA, network: routes as any });
  await se.waitFor("id:phone-tab-done");
  const tabEnd = se.layout("id:phone-tab-done")!;
  expect(tabEnd.x + tabEnd.width).toBeLessThanOrEqual(375 - 16);
  const masterSE = se.layout("id:phone-master-pane")!;
  expect(masterSE.x + masterSE.width).toBeLessThanOrEqual(375);

  // Duo 外屏 466pt（扣 84 右侧走廊后 382pt 主内容宽）
  const duo = await open("../App.tsx", {
    platform: "ios", width: 466, height: 678, safeArea: COVER_SA,
    reservedRegions: [{ kind: "occlusion", bounds: { origin: { x: 382, y: 0 }, size: { width: 84, height: 174 } } }] as any,
    network: routes as any,
  });
  await duo.waitFor("id:phone-side-rail");
  const tabEndDuo = duo.layout("id:phone-tab-done")!;
  expect(tabEndDuo.x + tabEndDuo.width).toBeLessThanOrEqual(382);
  // 派活输入框与分段筛选一样不跨右走廊
  await duo.press("id:phone-dock-plus");
  await duo.waitFor("id:dispatch");
  const input = duo.layout("id:dispatch")!;
  expect(input.x + input.width).toBeLessThanOrEqual(382);
});

test("自动化一级页：操作收进原生 … 菜单，菜单内「立即跑一次」可触发运行并跳回工作台", async () => {
  const { routes } = fakeSuperdesk({
    automations: [
      {
        id: "auto_menu",
        title: "晨报汇总",
        botId: null,
        schedule: { freq: "daily", hour: 9, minute: 0 },
        human: "每天 09:00",
        enabled: true,
        createdAt: 1,
        lastRunAt: null,
        lastTaskId: null,
        nextRunAt: Date.now() + 3600_000,
      },
    ],
  });
  const app = await phone(routes);
  await app.waitFor("id:phone-nav-automations");
  await app.press("id:phone-nav-automations");
  await app.waitFor("id:phone-auto-menu-auto_menu");
  // 行内不再裸放删除按钮（收进系统菜单）
  expect(app.shows("id:phone-auto-del-auto_menu")).toBe(false);

  await app.press("id:phone-auto-menu-auto_menu");
  await app.press("id:phone-auto-menu-run-auto_menu");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.includes("/automations/auto_menu")));
  // 运行后自动切回工作台 Tab
  await app.waitFor("id:phone-tab-all");

  // 菜单内删除走原生二次确认后才发 DELETE
  await app.press("id:phone-nav-automations");
  await app.waitFor("id:phone-auto-menu-auto_menu");
  app.onDialog((d) => (d.buttons.includes("删除") ? "删除" : null));
  await app.press("id:phone-auto-menu-auto_menu");
  await app.press("id:phone-auto-menu-del-auto_menu");
  await app.waitUntil(() => app.requests().some((r) => r.method === "DELETE" && r.url.endsWith("/automations/auto_menu")));
});
