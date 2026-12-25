/**
 * 应用远程更新面板状态机（纯函数，不依赖 NSH 原生模块，便于单测）。
 * 参考 Meditor UpdatePanelState 的阶段划分：checking → found → downloading → ready → installing，
 * 终态/分支 notFound、failed，以及关闭重开回到 idle。
 */

export type UpdatePhase =
  | "idle"
  | "checking"
  | "found"
  | "downloading"
  | "ready"
  | "installing"
  | "notFound"
  | "failed";

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  currentBuild: number | null;
  newVersion: string;
  notes: string | null;
  url: string;
  canInstall: boolean;
  /** true 表示主要是原生壳/运行时包更新（App 代码已是新版） */
  shellOnly: boolean;
  receivedBytes: number;
  totalBytes: number | null;
  errorMessage: string | null;
  /** 用户手动触发（手动检查任何结果都有反馈；后台静默检查无更新/跳过/失败不打扰） */
  manual: boolean;
  /** 退出时安装已就绪的说明（installOnQuit 成功后展示） */
  notice: string | null;
}

export type UpdateEvent =
  | { type: "check_started"; manual: boolean; currentVersion: string; currentBuild?: number | null }
  | { type: "check_found"; version: string; notes?: string | null; url: string; canInstall: boolean; shellOnly?: boolean }
  | { type: "check_not_found" }
  | { type: "check_failed"; message: string }
  | { type: "download_started" }
  | { type: "download_progress"; received: number; total?: number | null }
  | { type: "download_done" }
  | { type: "download_cancelled" }
  | { type: "install_started" }
  | { type: "install_on_quit_armed" }
  | { type: "reset" };

export function initialUpdateState(currentVersion = "", currentBuild: number | null = null): UpdateState {
  return {
    phase: "idle",
    currentVersion,
    currentBuild,
    newVersion: "",
    notes: null,
    url: "",
    canInstall: true,
    shellOnly: false,
    receivedBytes: 0,
    totalBytes: null,
    errorMessage: null,
    manual: false,
    notice: null,
  };
}

export function reduceUpdateState(s: UpdateState, e: UpdateEvent): UpdateState {
  switch (e.type) {
    case "check_started":
      return {
        ...initialUpdateState(e.currentVersion, e.currentBuild ?? s.currentBuild),
        phase: "checking",
        manual: e.manual,
      };
    case "check_found":
      return {
        ...s,
        phase: "found",
        newVersion: e.version,
        notes: e.notes ?? null,
        url: e.url,
        canInstall: e.canInstall,
        shellOnly: e.shellOnly === true,
        receivedBytes: 0,
        totalBytes: null,
        errorMessage: null,
        notice: null,
      };
    case "check_not_found":
      return { ...s, phase: "notFound", errorMessage: null, notice: null };
    case "check_failed":
      return { ...s, phase: "failed", errorMessage: e.message || "检查更新失败，请稍后再试" };
    case "download_started":
      return { ...s, phase: "downloading", receivedBytes: 0, totalBytes: null, errorMessage: null, notice: null };
    case "download_progress":
      return { ...s, phase: "downloading", receivedBytes: Math.max(0, e.received), totalBytes: e.total ?? s.totalBytes };
    case "download_done":
      return { ...s, phase: "ready", errorMessage: null };
    case "download_cancelled":
      return { ...s, phase: s.newVersion ? "found" : "idle", errorMessage: null, receivedBytes: 0 };
    case "install_started":
      return { ...s, phase: "installing", errorMessage: null };
    case "install_on_quit_armed":
      return { ...s, phase: "ready", notice: "更新包已解包并校验通过，将在你下次退出 SuperBot 时自动安装（不自动重启）" };
    case "reset":
      return initialUpdateState(s.currentVersion, s.currentBuild);
    default:
      return s;
  }
}

export function formatBytes(bytes?: number | null): string {
  const b = typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (b < 1024) return `${Math.round(b)} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

export function updateProgressPercent(received: number, total?: number | null): number {
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((received / total) * 100)));
}

/** 判断后台静默检查是否应当触发（开启自动检查且距上次成功检查超过 24 小时） */
export function shouldAutoCheckNow(autoEnabled: boolean, lastAutoCheckAt: number, now: number, intervalMs = 24 * 60 * 60 * 1000): boolean {
  if (!autoEnabled) return false;
  return now - lastAutoCheckAt >= intervalMs;
}
