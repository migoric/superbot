/**
 * 更新控制器（对标 Meditor UpdateController + SparkleUserDriver 的角色）：
 * - 用 NSH 原生 `checkForUpdate` / `downloadUpdate` / `installAndRestart` / `installOnQuit` 做底层验签、下载与原子替换；
 * - 上面套一层自定义中文状态机（跳过版本持久化、稍后提醒、下载取消、退出时安装、自动检查开关、24h 静默检查）；
 * - UpdaterBackend 可注入替换，UI 测试完全走内存模拟，不弹原生窗口、不下载真实包。
 */
import { Storage, openUrl, signal } from "nsh";
import {
  checkForUpdate,
  downloadUpdate,
  installAndRestart,
  installOnQuit,
  shellInfo,
  type AppUpdate,
  type DownloadUpdateOptions,
  type UpdateCheckOptions,
  type UpdateProgress,
} from "nsh/updater";
import {
  initialUpdateState,
  reduceUpdateState,
  shouldAutoCheckNow,
  type UpdateEvent,
  type UpdateState,
} from "./update-model";

export interface UpdaterBackend {
  checkForUpdate(options?: UpdateCheckOptions | null): Promise<AppUpdate | null>;
  downloadUpdate(onProgress?: ((progress: UpdateProgress) => void) | null, options?: DownloadUpdateOptions | null): Promise<void>;
  installAndRestart(): Promise<void>;
  installOnQuit(): Promise<void>;
  shellInfo(): { version?: string | null; build?: number | null };
  openUrl(url: string): void | Promise<unknown>;
}

const defaultBackend: UpdaterBackend = {
  checkForUpdate: (options) => checkForUpdate(options),
  downloadUpdate: (onProgress, options) => downloadUpdate(onProgress, options),
  installAndRestart: () => installAndRestart(),
  installOnQuit: () => installOnQuit(),
  shellInfo: () => shellInfo(),
  openUrl: (url) => openUrl(url),
};

let backend: UpdaterBackend = defaultBackend;

/** 测试注入点：传 partial 覆盖部分方法；传 null 恢复生产后端。 */
export function setUpdaterBackendForTests(override: Partial<UpdaterBackend> | null): void {
  backend = override ? { ...defaultBackend, ...override } : defaultBackend;
}

const KEY_AUTO_CHECK = "superbot.update.autoCheck";
const KEY_SKIPPED_VERSION = "superbot.update.skippedVersion";
const KEY_LAST_AUTO_CHECK = "superbot.update.lastAutoCheckAt";

export const updateState = signal<UpdateState>(initialUpdateState());
export const updateDialogOpen = signal(false);
export const autoCheckUpdates = signal(true);

let skippedVersion = "";
let lastAutoCheckAt = 0;
let prefsHydrated = false;
let checkSeq = 0;
let downloadAbort: AbortController | null = null;

function apply(ev: UpdateEvent): void {
  updateState.set(reduceUpdateState(updateState(), ev));
}

function shellVersion(): { version: string; build: number | null } {
  try {
    const info = backend.shellInfo();
    return { version: info.version ?? "", build: info.build ?? null };
  } catch {
    return { version: "", build: null };
  }
}

export async function hydrateUpdatePrefs(force = false): Promise<void> {
  if (prefsHydrated && !force) return;
  prefsHydrated = true;
  try {
    const v = await Storage.getItem(KEY_AUTO_CHECK);
    autoCheckUpdates.set(v !== "0");
  } catch { /* 默认开启 */ }
  try {
    skippedVersion = (await Storage.getItem(KEY_SKIPPED_VERSION)) ?? "";
  } catch {
    skippedVersion = "";
  }
  try {
    const raw = await Storage.getItem(KEY_LAST_AUTO_CHECK);
    lastAutoCheckAt = raw ? Number(raw) || 0 : 0;
  } catch {
    lastAutoCheckAt = 0;
  }
}

export async function setAutoCheckUpdates(enabled: boolean): Promise<void> {
  autoCheckUpdates.set(enabled);
  await Storage.setItem(KEY_AUTO_CHECK, enabled ? "1" : "0").catch(() => undefined);
}

export function isSkippedVersionForTests(): string {
  return skippedVersion;
}

export function getLastAutoCheckAtForTests(): number {
  return lastAutoCheckAt;
}

/** 重置内存态供测试隔离（Storage 由测试自己写） */
export function resetUpdateStateForTests(): void {
  if (downloadAbort) downloadAbort.abort();
  downloadAbort = null;
  checkSeq++;
  skippedVersion = "";
  lastAutoCheckAt = 0;
  prefsHydrated = false;
  updateState.set(initialUpdateState());
  updateDialogOpen.set(false);
  autoCheckUpdates.set(true);
}

/** 手动检查更新：立即打开面板进入检查中，任何结果都在面板给出明确反馈 */
export async function checkManualUpdate(): Promise<UpdateState> {
  if (updateState().phase === "downloading" || updateState().phase === "installing") return updateState();
  const seq = ++checkSeq;
  const sv = shellVersion();
  apply({ type: "check_started", manual: true, currentVersion: sv.version, currentBuild: sv.build });
  updateDialogOpen.set(true);
  try {
    const u = await backend.checkForUpdate({ locale: "zh-CN" });
    if (seq !== checkSeq) return updateState();
    if (!u) {
      apply({ type: "check_not_found" });
    } else {
      apply({
        type: "check_found",
        version: u.version,
        notes: u.notes ?? null,
        url: u.url,
        canInstall: u.canInstall,
        shellOnly: u.shell,
      });
    }
  } catch (e) {
    if (seq !== checkSeq) return updateState();
    apply({ type: "check_failed", message: humanUpdateError(e, "检查更新失败：无法连接更新源，请检查网络后重试") });
  }
  return updateState();
}

/**
 * 启动 / 定时静默检查（Meditor 的 24h 自动静默检查语义）：
 * - 关闭自动检查或未到周期直接不查；
 * - 已是最新 / 检查失败 / 用户跳过此版本 → 不弹窗、不打扰；
 * - 发现未跳过的新版本 → 弹出中文更新面板让用户决定。
 */
export async function checkSilentUpdate(now: number = Date.now()): Promise<"off" | "too-early" | "none" | "skipped" | "notified" | "failed"> {
  await hydrateUpdatePrefs();
  if (!shouldAutoCheckNow(autoCheckUpdates(), lastAutoCheckAt, now)) {
    return autoCheckUpdates() ? "too-early" : "off";
  }
  const sv = shellVersion();
  try {
    const u = await backend.checkForUpdate({ locale: "zh-CN" });
    lastAutoCheckAt = now;
    await Storage.setItem(KEY_LAST_AUTO_CHECK, String(now)).catch(() => undefined);
    if (!u) return "none";
    if (u.version === skippedVersion) return "skipped";
    // 如果用户正在手动操作面板则不抢占
    if (updateDialogOpen() && (updateState().phase === "downloading" || updateState().phase === "found" || updateState().phase === "ready")) {
      return "notified";
    }
    checkSeq++;
    apply({ type: "check_started", manual: false, currentVersion: sv.version, currentBuild: sv.build });
    apply({
      type: "check_found",
      version: u.version,
      notes: u.notes ?? null,
      url: u.url,
      canInstall: u.canInstall,
      shellOnly: u.shell,
    });
    updateDialogOpen.set(true);
    return "notified";
  } catch {
    return "failed";
  }
}

/** 开始下载更新包（带进度回调与可取消信号；下载失败保留 found 上下文可直接重试续传） */
export async function startUpdateDownload(): Promise<void> {
  const cur = updateState();
  if (cur.phase === "downloading" || cur.phase === "installing") return;
  if (!cur.newVersion) return;
  if (!cur.canInstall) {
    await Promise.resolve(backend.openUrl(cur.url)).catch(() => undefined);
    return;
  }
  apply({ type: "download_started" });
  updateDialogOpen.set(true);
  const ac = new AbortController();
  downloadAbort = ac;
  const myVersion = cur.newVersion;
  try {
    await backend.downloadUpdate(
      (p) => {
        if (updateState().newVersion === myVersion && updateState().phase === "downloading") {
          apply({ type: "download_progress", received: p.received, total: p.total ?? null });
        }
      },
      { signal: ac.signal },
    );
    if (downloadAbort !== ac) return;
    downloadAbort = null;
    apply({ type: "download_done" });
  } catch (e) {
    if (downloadAbort === ac) downloadAbort = null;
    const aborted = ac.signal.aborted || (e as { name?: string })?.name === "AbortError" || (e as { code?: string })?.code === "ABORT_ERR";
    if (aborted) {
      apply({ type: "download_cancelled" });
      return;
    }
    apply({
      type: "check_failed",
      message: humanUpdateError(e, "下载更新包失败：网络中断或文件校验未通过，点「重试下载」可断点续传"),
    });
  }
}

/** 取消下载并回到「发现新版本」阶段 */
export function cancelUpdateDownload(): void {
  const ac = downloadAbort;
  downloadAbort = null;
  if (ac) ac.abort();
  apply({ type: "download_cancelled" });
}

/** 跳过此版本（持久化到本地 Storage，后台静默检查不再提醒；手动检查仍可看到） */
export async function skipCurrentVersion(): Promise<void> {
  const v = updateState().newVersion;
  if (v) {
    skippedVersion = v;
    await Storage.setItem(KEY_SKIPPED_VERSION, v).catch(() => undefined);
  }
  closeUpdateDialog();
}

/** 立即安装并重启（installAndRestart 只在失败时 settle） */
export async function installUpdateAndRestart(): Promise<void> {
  if (updateState().phase !== "ready") return;
  apply({ type: "install_started" });
  try {
    await backend.installAndRestart();
  } catch (e) {
    apply({ type: "check_failed", message: humanUpdateError(e, "安装更新失败：应用保持原版本不变，可重试或稍后再试") });
  }
}

/** 下次退出时安装（解包校验立即完成，App 不退出） */
export async function installUpdateOnQuit(): Promise<void> {
  if (updateState().phase !== "ready") return;
  try {
    await backend.installOnQuit();
    apply({ type: "install_on_quit_armed" });
  } catch (e) {
    apply({ type: "check_failed", message: humanUpdateError(e, "准备退出时安装失败，请重试") });
  }
}

/** 关闭/稍后提醒：下载中关闭等价于取消下载，检查中关闭忽略迟到结果 */
export function closeUpdateDialog(): void {
  checkSeq++;
  if (downloadAbort) {
    downloadAbort.abort();
    downloadAbort = null;
  }
  updateDialogOpen.set(false);
  apply({ type: "reset" });
}

/** 应用启动后台自动检查调度（延迟启动避开首屏与后端初始化，返回清理函数） */
export function startAutoUpdateLoop(delayMs = 15_000, intervalMs = 6 * 60 * 60 * 1000): () => void {
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  void hydrateUpdatePrefs().then(() => {
    if (!alive) return;
    timer = setTimeout(() => {
      void checkSilentUpdate();
    }, delayMs);
    interval = setInterval(() => {
      void checkSilentUpdate();
    }, intervalMs);
  });
  return () => {
    alive = false;
    if (timer) clearTimeout(timer);
    if (interval) clearInterval(interval);
  };
}

function humanUpdateError(e: unknown, fallback: string): string {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  if (!msg) return fallback;
  if (/unreachable|network|timeout|timed out|fetch|ENOTFOUND|ECONN/i.test(msg)) {
    return "网络连接更新源失败（migoric.github.io 不可达或超时）。请检查网络与代理后重试。";
  }
  if (/signature|签名|public key/i.test(msg)) {
    return "更新包或清单签名校验未通过，已拒绝安装以保护本机安全。请前往 Releases 页面手动下载。";
  }
  return `${fallback}（${msg.slice(0, 160)}）`;
}
