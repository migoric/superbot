import { Storage } from "nsh";
import { open } from "nsh/test";
import { expect, test } from "nsh/test";
import type { AppUpdate } from "nsh/updater";
import {
  formatBytes,
  initialUpdateState,
  reduceUpdateState,
  shouldAutoCheckNow,
  updateProgressPercent,
} from "../features/update/update-model";
import {
  autoCheckUpdates,
  cancelUpdateDownload,
  checkManualUpdate,
  checkSilentUpdate,
  closeUpdateDialog,
  installUpdateAndRestart,
  installUpdateOnQuit,
  resetUpdateStateForTests,
  setAutoCheckUpdates,
  setUpdaterBackendForTests,
  skipCurrentVersion,
  startUpdateDownload,
  updateDialogOpen,
  updateState,
} from "../features/update/update-controller";

const UPDATE_PKG: AppUpdate = {
  version: "9.9.9",
  notes: "### 本次更新\n- 新增远程自动更新面板\n- 支持跳过指定版本与断点续传",
  url: "https://migoric.github.io/superbot-releases/SuperBot-9.9.9-macos-aarch64.tar.gz",
  canInstall: true,
  shell: false,
};

async function cleanupUpdate() {
  setUpdaterBackendForTests(null);
  resetUpdateStateForTests();
  await Storage.removeItem("superbot.update.autoCheck").catch(() => undefined);
  await Storage.removeItem("superbot.update.skippedVersion").catch(() => undefined);
  await Storage.removeItem("superbot.update.lastAutoCheckAt").catch(() => undefined);
}

test("更新纯模型：状态迁移、字节格式化与 24h 静默检查周期判定", async () => {
  await cleanupUpdate();
  let s = initialUpdateState("0.0.7", 7);
  s = reduceUpdateState(s, { type: "check_started", manual: true, currentVersion: "0.0.7", currentBuild: 7 });
  expect(s.phase).toBe("checking");
  s = reduceUpdateState(s, { type: "check_found", version: "0.0.8", notes: "n", url: "https://x", canInstall: true });
  expect(s.phase).toBe("found");
  s = reduceUpdateState(s, { type: "download_started" });
  s = reduceUpdateState(s, { type: "download_progress", received: 512, total: 1024 });
  expect(s.receivedBytes).toBe(512);
  s = reduceUpdateState(s, { type: "download_done" });
  expect(s.phase).toBe("ready");
  s = reduceUpdateState(s, { type: "install_on_quit_armed" });
  expect(s.notice ?? "").not.toBe("");

  expect(formatBytes(500)).toBe("500 B");
  expect(formatBytes(2048)).toBe("2.0 KB");
  expect(formatBytes(10 * 1024 * 1024)).toBe("10.0 MB");
  expect(updateProgressPercent(50, 200)).toBe(25);
  expect(updateProgressPercent(50, 0)).toBe(0);
  expect(shouldAutoCheckNow(true, 0, 24 * 3600 * 1000)).toBe(true);
  expect(shouldAutoCheckNow(true, 0, 1000)).toBe(false);
  expect(shouldAutoCheckNow(false, 0, 10 * 24 * 3600 * 1000)).toBe(false);
});

test("更新控制器：跳过此版本持久化后静默检查不再打扰，手动检查仍可见", async () => {
  await cleanupUpdate();
  try {
    let checks = 0;
    setUpdaterBackendForTests({
      checkForUpdate: async () => {
        checks++;
        return UPDATE_PKG;
      },
      shellInfo: () => ({ version: "0.0.7", build: 7 }),
    });
    const baseTime = Date.now();
    const r1 = await checkSilentUpdate(baseTime);
    expect(r1).toBe("notified");
    expect(updateDialogOpen()).toBe(true);
    expect(updateState().newVersion).toBe("9.9.9");

    await skipCurrentVersion();
    expect(updateDialogOpen()).toBe(false);
    expect(await Storage.getItem("superbot.update.skippedVersion")).toBe("9.9.9");

    const r2 = await checkSilentUpdate(baseTime + 25 * 3600 * 1000);
    expect(r2).toBe("skipped");
    expect(updateDialogOpen()).toBe(false);

    // 关闭重开（模拟重启后重新 hydrate）也保持跳过
    resetUpdateStateForTests();
    setUpdaterBackendForTests({ checkForUpdate: async () => UPDATE_PKG });
    const r3 = await checkSilentUpdate(baseTime + 50 * 3600 * 1000);
    expect(r3).toBe("skipped");

    // 手动检查即使跳过过也展示
    const m = await checkManualUpdate();
    expect(m.phase).toBe("found");
    expect(updateDialogOpen()).toBe(true);
    expect(checks >= 1).toBe(true);
  } finally {
    await cleanupUpdate();
  }
});

test("更新控制器：下载取消回到 found、下载完成可安排退出时安装、自动检查开关落盘", async () => {
  await cleanupUpdate();
  try {
    let installQuitCalled = 0;
    let allowFastDownload = false;
    setUpdaterBackendForTests({
      checkForUpdate: async () => UPDATE_PKG,
      shellInfo: () => ({ version: "0.0.7", build: 7 }),
      downloadUpdate: (onProgress, options) =>
        new Promise<void>((resolve, reject) => {
          if (allowFastDownload) {
            onProgress?.({ received: 50, total: 100 });
            onProgress?.({ received: 100, total: 100 });
            resolve();
            return;
          }
          options?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
      installOnQuit: async () => {
        installQuitCalled++;
      },
    });

    await checkManualUpdate();
    void startUpdateDownload();
    await new Promise((r) => setTimeout(r, 20));
    expect(updateState().phase).toBe("downloading");
    cancelUpdateDownload();
    await new Promise((r) => setTimeout(r, 20));
    expect(updateState().phase).toBe("found");
    expect(updateState().errorMessage).toBe(null);

    allowFastDownload = true;
    await startUpdateDownload();
    expect(updateState().phase).toBe("ready");
    expect(updateState().receivedBytes).toBe(100);
    await installUpdateOnQuit();
    expect(installQuitCalled).toBe(1);
    expect(updateState().notice ?? "").not.toBe("");

    await setAutoCheckUpdates(false);
    expect(autoCheckUpdates()).toBe(false);
    expect(await Storage.getItem("superbot.update.autoCheck")).toBe("0");
    expect(await checkSilentUpdate(Date.now() + 10 * 24 * 3600 * 1000)).toBe("off");
  } finally {
    await cleanupUpdate();
  }
});

test("桌面 UI：发现新版本弹出自定义中文面板，展示更新日志并完成下载与安装重启", async () => {
  const scenario = { mode: "found", version: "9.9.9" };
  let restarts = 0;
  const net = {
    ["GET http://127.0.0.1:8788/__test/update-scenario"]: () => ({ body: scenario }),
    ["POST http://127.0.0.1:8788/__test/update-restarted"]: () => { restarts += 1; return { body: { ok: true } }; },
  };
  const app = await open("./update-harness-app.tsx", { platform: "macos", width: 1000, height: 800, network: net });
  await app.waitFor("id:entry-check");
  await app.press("id:entry-check");
  await app.waitFor("id:update-notes");
  expect(app.texts()).toContain("发现新版本");
  expect(app.texts().some((t) => t.includes("9.9.9"))).toBe(true);
  expect(app.texts().some((t) => t.includes("远程自动更新面板"))).toBe(true);

  await app.press("id:update-install-now");
  await app.waitFor("id:update-ready-body");
  await app.press("id:update-install-restart");
  await app.waitFor("id:update-installing-body");
  expect(restarts).toBe(1);
});

test("桌面 UI：跳过此版本回关闭面板，已是最新版本时展示明确反馈", async () => {
  const scenario = { mode: "found", version: "9.9.9" };
  const net = {
    ["GET http://127.0.0.1:8788/__test/update-scenario"]: () => ({ body: scenario }),
  };
  const app = await open("./update-harness-app.tsx", { platform: "macos", width: 1000, height: 800, network: net });
  await app.waitFor("id:entry-check");
  await app.press("id:entry-check");
  await app.waitFor("id:update-skip");
  await app.press("id:update-skip");
  await app.waitFor("id:update-dialog", { state: "gone" });
  expect(app.texts()).not.toContain("发现新版本");
  // 跳过只屏蔽后台静默提醒，手动再次检查仍能看到并跳过
  await app.press("id:entry-check");
  await app.waitFor("id:update-skip");
});

test("桌面 UI：已是最新版本与检查失败均有明确面板文案与重试入口", async () => {
  const scenario = { mode: "notFound", version: "9.9.9" };
  const net = {
    ["GET http://127.0.0.1:8788/__test/update-scenario"]: () => ({ body: scenario }),
  };
  const app = await open("./update-harness-app.tsx", { platform: "macos", width: 1000, height: 800, network: net });
  await app.waitFor("id:entry-check");
  await app.press("id:entry-check");
  await app.waitFor("id:update-notfound-body");
  expect(app.texts()).toContain("当前已是最新版本");
  expect(app.texts().some((t) => t.includes("0.0.7"))).toBe(true);
  await app.press("id:update-ok");
  await app.waitFor("id:update-dialog", { state: "gone" });

  scenario.mode = "networkFail";
  await app.press("id:entry-check");
  await app.waitFor("id:update-error");
  expect(app.texts()).toContain("更新未完成");
  await app.waitFor("id:update-retry");
});
