import { expect, test } from "nsh/test";
import {
  BUNDLED_INFO_SCRIPT,
  BUNDLED_INSTALL_SCRIPT,
  LEGACY_WAKE_SCRIPT,
  autoEnsureLocalBackend,
  decideBackendAction,
  isLocalLoopbackBase,
  localBackendMessage,
  localBackendPhase,
  summarizeCommandError,
  wakeLocalBackend,
  type LocalBackendDeps,
} from "../features/core/connection/local-backend";

function fakeDeps(overrides: Partial<LocalBackendDeps> = {}) {
  const calls: string[] = [];
  const deps: LocalBackendDeps = {
    isDevelopment: false,
    os: "macos",
    getApiBase: () => "http://127.0.0.1:8788",
    hydrateApiBase: async () => undefined,
    probeHealth: async () => null,
    runSh: async (script) => {
      if (script === BUNDLED_INFO_SCRIPT) return { code: 0, stdout: JSON.stringify({ buildId: "b-1" }), stderr: "" };
      if (script === BUNDLED_INSTALL_SCRIPT) calls.push("install");
      if (script === LEGACY_WAKE_SCRIPT) calls.push("legacy");
      return { code: 0, stdout: "", stderr: "" };
    },
    onReady: async () => {
      calls.push("ready");
    },
    sleep: async () => undefined,
    ...overrides,
  };
  return { deps, calls };
}

test("isLocalLoopbackBase 只放行 http 本机回环 8788", () => {
  expect(isLocalLoopbackBase("http://127.0.0.1:8788")).toBe(true);
  expect(isLocalLoopbackBase("http://localhost:8788/")).toBe(true);
  expect(isLocalLoopbackBase("http://127.0.0.1:3000")).toBe(false);
  expect(isLocalLoopbackBase("https://192.168.31.116:8788")).toBe(false);
  expect(isLocalLoopbackBase("not a url")).toBe(false);
});

test("decideBackendAction 仅在构建号一致且健康时跳过", () => {
  expect(decideBackendAction({ ok: true, runtimeBuild: "b-1" }, "b-1")).toBe("skip");
  expect(decideBackendAction({ ok: true, runtimeBuild: null }, "b-1")).toBe("install");
  expect(decideBackendAction({ ok: true, runtimeBuild: "old" }, "b-1")).toBe("install");
  expect(decideBackendAction(null, "b-1")).toBe("install");
  expect(decideBackendAction({ ok: true }, null)).toBe("none");
});

test("summarizeCommandError 截断并取末尾关键行", () => {
  expect(summarizeCommandError("line1\nError: missing node_modules\n", "")).toBe("line1；Error: missing node_modules");
  expect(summarizeCommandError("", "")).toBe("未知错误");
});

test("开发模式、非 macOS、远程地址均跳过自动安装", async () => {
  const dev = fakeDeps({ isDevelopment: true });
  await autoEnsureLocalBackend(dev.deps);
  expect(localBackendPhase()).toBe("skipped");
  expect(dev.calls).toEqual([]);

  const ios = fakeDeps({ os: "ios" });
  await autoEnsureLocalBackend(ios.deps);
  expect(localBackendPhase()).toBe("skipped");
  expect(ios.calls).toEqual([]);

  const remote = fakeDeps({ getApiBase: () => "http://192.168.31.116:8788" });
  await autoEnsureLocalBackend(remote.deps);
  expect(localBackendPhase()).toBe("skipped");
  expect(remote.calls).toEqual([]);
});

test("后端健康且构建号一致时不跑安装器", async () => {
  let installed = false;
  const { deps, calls } = fakeDeps({
    probeHealth: async () => ({ ok: true, runtimeBuild: "b-1" }),
    runSh: async (script) => {
      if (script === BUNDLED_INFO_SCRIPT) return { code: 0, stdout: '{"buildId":"b-1"}', stderr: "" };
      installed = true;
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const res = await autoEnsureLocalBackend(deps);
  expect(res.action).toBe("up-to-date");
  expect(installed).toBe(false);
  expect(localBackendPhase()).toBe("ready");
  expect(calls).toEqual([]);
});

test("后端离线时自动离线安装并轮询恢复在线", async () => {
  let probes = 0;
  const { deps, calls } = fakeDeps({
    probeHealth: async () => {
      probes += 1;
      return probes >= 3 ? { ok: true, runtimeBuild: "b-1" } : null;
    },
  });
  const res = await autoEnsureLocalBackend(deps);
  expect(res.action).toBe("installed");
  expect(localBackendPhase()).toBe("ready");
  expect(localBackendMessage()).toBe(null);
  expect(calls).toEqual(["install", "ready"]);
});

test("后端在线但构建号落后时自动热更新", async () => {
  let installed = false;
  const { deps, calls } = fakeDeps({
    probeHealth: async () => ({ ok: true, runtimeBuild: installed ? "b-1" : "b-0" }),
    runSh: async (script) => {
      if (script === BUNDLED_INFO_SCRIPT) return { code: 0, stdout: '{"buildId":"b-1"}', stderr: "" };
      if (script === BUNDLED_INSTALL_SCRIPT) {
        installed = true;
        calls.push("install");
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const res = await autoEnsureLocalBackend(deps);
  expect(res.action).toBe("upgraded");
  expect(installed).toBe(true);
  expect(calls).toEqual(["install", "ready"]);
});

test("手动拉起在无内置包时回退 legacy launchctl 拉起", async () => {
  let woken = false;
  const { deps, calls } = fakeDeps({
    isDevelopment: true,
    probeHealth: async () => (woken ? { ok: true } : null),
    runSh: async (script) => {
      if (script === BUNDLED_INFO_SCRIPT) return { code: 2, stdout: "", stderr: "" };
      if (script === LEGACY_WAKE_SCRIPT) {
        woken = true;
        calls.push("legacy");
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const res = await wakeLocalBackend(deps);
  expect(res.action).toBe("legacy-wake");
  expect(localBackendPhase()).toBe("ready");
  expect(calls).toEqual(["legacy", "ready"]);
});

test("安装器非零退出时进入 error 并暴露可读原因", async () => {
  const { deps } = fakeDeps({
    runSh: async (script) => {
      if (script === BUNDLED_INFO_SCRIPT) return { code: 0, stdout: '{"buildId":"b-1"}', stderr: "" };
      return { code: 1, stdout: "", stderr: "Error: 离线后端包缺少预装的 node_modules" };
    },
  });
  const res = await autoEnsureLocalBackend(deps);
  expect(res.action).toBe("failed");
  expect(localBackendPhase()).toBe("error");
  expect(localBackendMessage()).toContain("node_modules");
});

test("安装成功但健康检查持续失败时报告超时与日志路径", async () => {
  const { deps } = fakeDeps();
  const res = await autoEnsureLocalBackend(deps);
  expect(res.action).toBe("failed");
  expect(localBackendPhase()).toBe("error");
  expect(localBackendMessage()).toContain("service-error.log");
});

test("安装器成功但健康端口一直返回旧版本 runtimeBuild 时不假报热更新成功", async () => {
  const { deps } = fakeDeps({
    probeHealth: async () => ({ ok: true, runtimeBuild: "b-0" }),
    runSh: async (script) => {
      if (script === BUNDLED_INFO_SCRIPT) return { code: 0, stdout: '{"buildId":"b-1"}', stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    sleep: async () => undefined,
  });
  const res = await autoEnsureLocalBackend(deps);
  expect(res.action).toBe("failed");
  expect(localBackendPhase()).toBe("error");
  expect(localBackendMessage()).toContain("仍是旧版本引擎");
});
