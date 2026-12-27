import { appInfo, platform, signal } from "nsh";
import { API_BASE, ensureApiBaseHydrated } from "../api/client";
import { refresh, resetSpaceViewCaches } from "../../state/store";

/**
 * 桌面单包内置后端的自动引导与热更新：
 * - 正式打包的 macOS App（非 development）且接口指向本机回环地址时自动工作；
 * - 优先探测 127.0.0.1:8788/healthz，若健康且 runtimeBuild 与 App 内嵌 runtime-build.json 一致则零打扰直接就绪；
 * - 未安装、服务未启动或构建号不一致时，调用 .app/Contents/Resources/backend/install-bundled.sh
 *   离线安装 / 原子更新 ~/.superdesk/runtime（保留 data 与 env.sh），再轮询健康检查恢复在线。
 */

export type LocalBackendPhase = "idle" | "checking" | "installing" | "ready" | "skipped" | "error";

export const localBackendPhase = signal<LocalBackendPhase>("idle");
export const localBackendMessage = signal<string | null>(null);

export interface HealthInfo {
  ok?: boolean;
  runtimeBuild?: string | null;
  protocolVersion?: number;
}

export interface CommandResult {
  code?: number | null;
  stdout: string;
  stderr: string;
}

export interface LocalBackendDeps {
  isDevelopment: boolean;
  os: string;
  getApiBase: () => string;
  hydrateApiBase: () => Promise<void>;
  probeHealth: (baseUrl: string, timeoutMs: number) => Promise<HealthInfo | null>;
  runSh: (script: string, timeoutMs: number) => Promise<CommandResult>;
  onReady: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
}

export function isLocalLoopbackBase(base: string): boolean {
  try {
    const u = new URL(base);
    return (
      u.protocol === "http:" &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost") &&
      (u.port === "" || u.port === "8788")
    );
  } catch {
    return false;
  }
}

/** 决定是否需要执行内置安装器：健康且构建号一致则跳过，否则安装或热更新 */
export function decideBackendAction(
  health: HealthInfo | null,
  bundledBuildId: string | null,
): "skip" | "install" | "none" {
  if (!bundledBuildId) return "none";
  if (health?.ok === true && health.runtimeBuild === bundledBuildId) return "skip";
  return "install";
}

export function summarizeCommandError(stderr: string, stdout: string): string {
  const raw = (stderr.trim() || stdout.trim() || "未知错误").split("\n");
  const tail = raw
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-2)
    .join("；");
  return tail.length > 200 ? `${tail.slice(0, 197)}…` : tail;
}

// 通过父进程（App 主进程）可执行文件路径反推 .app/Contents/Resources/backend，支持 App 被放在任意目录或带空格路径
export const BUNDLED_INFO_SCRIPT = [
  'APP_EXE="$(ps -o comm= -p $PPID 2>/dev/null | head -n 1)"',
  'case "$APP_EXE" in *.app/Contents/MacOS/*) ;; *) exit 2 ;; esac',
  'BACKEND_DIR="$(dirname "$(dirname "$APP_EXE")")/Resources/backend"',
  '[ -f "$BACKEND_DIR/runtime-build.json" ] && [ -f "$BACKEND_DIR/install-bundled.sh" ] || exit 2',
  'cat "$BACKEND_DIR/runtime-build.json"',
].join("\n");

export const BUNDLED_INSTALL_SCRIPT = [
  'APP_EXE="$(ps -o comm= -p $PPID 2>/dev/null | head -n 1)"',
  'case "$APP_EXE" in *.app/Contents/MacOS/*) ;; *) exit 2 ;; esac',
  'BACKEND_DIR="$(dirname "$(dirname "$APP_EXE")")/Resources/backend"',
  'exec /bin/sh "$BACKEND_DIR/install-bundled.sh" install',
].join("\n");

export const LEGACY_WAKE_SCRIPT =
  'launchctl kickstart -k gui/$(id -u)/com.superbot.superdesk 2>/dev/null || launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.superbot.superdesk.plist"';

export function createDefaultLocalBackendDeps(): LocalBackendDeps {
  return {
    isDevelopment: appInfo().development,
    os: platform.os,
    getApiBase: () => API_BASE,
    hydrateApiBase: ensureApiBaseHydrated,
    probeHealth: async (baseUrl, timeoutMs) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${baseUrl}/healthz`, { signal: controller.signal });
        if (!res.ok) return null;
        return (await res.json()) as HealthInfo;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
    runSh: async (script, timeoutMs) => {
      const { run } = await import("process");
      const out = await run("/bin/sh", ["-c", script], { timeoutMs });
      return { code: out.code, stdout: out.stdout, stderr: out.stderr };
    },
    onReady: async () => {
      resetSpaceViewCaches();
      await refresh();
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export interface LocalBackendRunResult {
  action: "up-to-date" | "installed" | "upgraded" | "legacy-wake" | "skipped" | "failed";
  message?: string;
}

let inFlight: Promise<LocalBackendRunResult> | null = null;

async function runLocalBackendFlow(
  force: boolean,
  overrides?: Partial<LocalBackendDeps>,
): Promise<LocalBackendRunResult> {
  const d: LocalBackendDeps = { ...createDefaultLocalBackendDeps(), ...overrides };
  if (d.os !== "macos") {
    localBackendPhase.set("skipped");
    return { action: "skipped" };
  }
  // 自动引导只服务正式包；手动「拉起本地服务」允许开发包使用（无内置后端时回退旧 launchctl 拉起）
  if (d.isDevelopment && !force) {
    localBackendPhase.set("skipped");
    return { action: "skipped" };
  }

  await d.hydrateApiBase();
  const base = d.getApiBase().replace(/\/+$/, "");
  if (!isLocalLoopbackBase(base)) {
    localBackendPhase.set("skipped");
    return { action: "skipped" };
  }

  localBackendPhase.set("checking");
  localBackendMessage.set(null);

  const health = await d.probeHealth(base, 2500);
  const infoRes = await d.runSh(BUNDLED_INFO_SCRIPT, 10000);
  let buildId: string | null = null;
  if (infoRes.code === 0) {
    try {
      const parsed = JSON.parse(infoRes.stdout) as { buildId?: unknown };
      if (typeof parsed.buildId === "string" && parsed.buildId.length > 0) buildId = parsed.buildId;
    } catch {
      buildId = null;
    }
  }

  const decision = decideBackendAction(health, buildId);
  if (decision === "skip") {
    localBackendPhase.set("ready");
    return { action: "up-to-date" };
  }

  if (decision === "none") {
    if (!force) {
      localBackendPhase.set("skipped");
      return { action: "skipped" };
    }
    // 无内置后端的旧包 / 开发包：走原有 launchctl 拉起逻辑
    try {
      const wakeRes = await d.runSh(LEGACY_WAKE_SCRIPT, 20000);
      await d.sleep(1800);
      const after = await d.probeHealth(base, 3000);
      if (wakeRes.code === 0 || after?.ok) {
        await d.onReady();
        localBackendPhase.set("ready");
        return { action: "legacy-wake" };
      }
      const msg = "拉起失败：本机尚未安装 launchd 服务，请先安装内置后端或执行 npm run install:local。";
      localBackendPhase.set("error");
      localBackendMessage.set(msg);
      return { action: "failed", message: msg };
    } catch (e) {
      const msg = e instanceof Error ? `拉起失败：${e.message}` : "拉起失败";
      localBackendPhase.set("error");
      localBackendMessage.set(msg);
      return { action: "failed", message: msg };
    }
  }

  const wasOffline = health?.ok !== true;
  localBackendPhase.set("installing");
  localBackendMessage.set(wasOffline ? "正在安装本地引擎并注册后台服务…" : "检测到新版本内置引擎，正在热更新后端…");

  try {
    const installRes = await d.runSh(BUNDLED_INSTALL_SCRIPT, 120000);
    if (installRes.code !== 0) {
      const msg = `本地引擎安装失败：${summarizeCommandError(installRes.stderr, installRes.stdout)}`;
      localBackendPhase.set("error");
      localBackendMessage.set(msg);
      return { action: "failed", message: msg };
    }

    let sawOldBuild = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const after = await d.probeHealth(base, 2000);
      // 必须核对 runtimeBuild 与内嵌包一致：防止旧后端进程仍占用 8788 返回 ok:true 造成「假热更新」
      if (after?.ok === true && (buildId === null || after.runtimeBuild === buildId)) {
        await d.onReady();
        localBackendPhase.set("ready");
        localBackendMessage.set(null);
        return { action: wasOffline ? "installed" : "upgraded" };
      }
      if (after?.ok === true) sawOldBuild = true;
      await d.sleep(600);
    }

    const timeoutMsg = sawOldBuild
      ? `本地引擎已写入 ~/.superdesk/runtime，但 25 秒内 8788 端口仍是旧版本引擎（期望构建 ${buildId}）。旧进程可能未正常退出，请点「拉起本地服务」或查看 ~/.superdesk/logs/service-error.log。`
      : "本地引擎已写入 ~/.superdesk/runtime，但 25 秒内未通过健康检查，请查看 ~/.superdesk/logs/service-error.log 或点击重试。";
    localBackendPhase.set("error");
    localBackendMessage.set(timeoutMsg);
    return { action: "failed", message: timeoutMsg };
  } catch (e) {
    const msg = `本地引擎初始化异常：${e instanceof Error ? e.message : String(e)}`;
    localBackendPhase.set("error");
    localBackendMessage.set(msg);
    return { action: "failed", message: msg };
  }
}

function enqueue(force: boolean, overrides?: Partial<LocalBackendDeps>): Promise<LocalBackendRunResult> {
  if (inFlight) return inFlight;
  inFlight = runLocalBackendFlow(force, overrides).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** App 启动时调用：非开发版 macOS 且连接本机时自动安装 / 拉起 / 热更新本地后端 */
export function autoEnsureLocalBackend(overrides?: Partial<LocalBackendDeps>): Promise<LocalBackendRunResult> {
  return enqueue(false, overrides);
}

/** 离线横幅「拉起本地服务 / 重试初始化」按钮调用 */
export function wakeLocalBackend(overrides?: Partial<LocalBackendDeps>): Promise<LocalBackendRunResult> {
  return enqueue(true, overrides);
}
