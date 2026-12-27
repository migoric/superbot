/**
 * Telegram 扫码接入设置前端状态：草稿与已保存配置分离；session 与 2FA 密码绝不在前端回显或缓存密码。
 * 2FA 密码输入后即清输入框；二维码轮询在面板关闭或设置弹窗关闭时清理定时器。
 */
import { signal } from "nsh";
import {
  fetchTelegramSettings,
  patchTelegramSettings,
  postTelegramLogout,
  postTelegramQrCancel,
  postTelegramQrPassword,
  postTelegramQrStart,
  type TelegramSettingsDto,
  type TelegramSettingsPatch,
} from "../../core/api/client";

export const telegramView = signal<TelegramSettingsDto | null>(null);
export const telegramEnabled = signal(false);
export const telegramNotify = signal(true);
export const telegramCustomApiId = signal("");
export const telegramCustomApiHashInput = signal("");
export const telegramProxyUrl = signal("");
export const telegramDirty = signal(false);
export const telegramSaving = signal(false);
export const telegramBusyExtra = signal(false);
export const telegramMsg = signal<string | null>(null);
export const telegramMsgOk = signal(true);

export const telegramAdvancedOpen = signal(false);
export const telegramQrOpen = signal(false);
export const telegramQrStarting = signal(false);
export const telegramPasswordInput = signal("");
export const telegramPasswordSubmitting = signal(false);
export const telegramLogoutConfirm = signal(false);

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let lastPasswordAttempts = -1;
let logoutConfirmTimer: ReturnType<typeof setTimeout> | null = null;

function clearTelegramTimer(): void {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error && e.message ? e.message : String(e);
}

export function applyTelegramView(v: TelegramSettingsDto): void {
  const prevAttempts = telegramView()?.qr.passwordAttempts ?? -1;
  telegramView.set(v);
  telegramEnabled.set(v.enabled);
  telegramNotify.set(v.notifyEnabled);
  telegramCustomApiId.set(v.customApiId > 0 ? String(v.customApiId) : "");
  telegramCustomApiHashInput.set("");
  telegramProxyUrl.set(v.proxyUrl ?? "");
  telegramDirty.set(false);
  // 服务端开始新一轮密码提示时（首次进入 2FA 或密码错误后重提示）重置提交中标记与旧输入
  if (v.qr.status === "password" && v.qr.passwordAttempts !== prevAttempts && v.qr.passwordAttempts !== lastPasswordAttempts) {
    telegramPasswordSubmitting.set(false);
  }
  lastPasswordAttempts = v.qr.passwordAttempts;
  if (v.qr.status !== "password") telegramPasswordInput.set("");
}

export async function loadTelegramSettings(): Promise<void> {
  try {
    const v = await fetchTelegramSettings();
    applyTelegramView(v);
  } catch {
    // 后端版本较旧或尚未连通时静默保留空表单，不污染设置页其它卡片
  }
}

export function patchTelegramDraft(p: Partial<{ enabled: boolean; notifyEnabled: boolean }>): void {
  if (p.enabled !== undefined) telegramEnabled.set(p.enabled);
  if (p.notifyEnabled !== undefined) telegramNotify.set(p.notifyEnabled);
  telegramDirty.set(true);
}

export function patchTelegramCredentialsDraft(customApiId: string): void {
  telegramCustomApiId.set(customApiId);
  telegramDirty.set(true);
}

export function patchTelegramProxyDraft(value: string): void {
  telegramProxyUrl.set(value);
  telegramDirty.set(true);
}

export function patchTelegramCustomHash(value: string): void {
  telegramCustomApiHashInput.set(value);
  telegramDirty.set(true);
}

function currentPatch(extra?: Partial<TelegramSettingsPatch>): TelegramSettingsPatch {
  const apiIdTrim = telegramCustomApiId().trim();
  const apiIdNum = Number(apiIdTrim);
  const patch: TelegramSettingsPatch = {
    enabled: telegramEnabled(),
    notifyEnabled: telegramNotify(),
    proxyUrl: telegramProxyUrl().trim(),
    ...extra,
  };
  if (apiIdTrim && Number.isInteger(apiIdNum) && apiIdNum > 0) {
    patch.customApiId = apiIdNum;
    if (telegramCustomApiHashInput().trim()) patch.customApiHash = telegramCustomApiHashInput().trim();
  } else if (apiIdTrim === "") {
    // 未填自定义 api_id 时不改后端已有自定义凭据（除非显式点恢复默认）
  }
  return patch;
}

export async function saveTelegramSettings(extra?: Partial<TelegramSettingsPatch>): Promise<boolean> {
  if (telegramSaving()) return false;
  telegramSaving.set(true);
  telegramMsg.set(null);
  try {
    const v = await patchTelegramSettings(currentPatch(extra));
    applyTelegramView(v);
    telegramMsgOk.set(true);
    telegramMsg.set(v.enabled && v.hasSession ? "配置已保存并已连接 Telegram" : v.enabled && !v.hasSession ? "配置已保存，请先扫码登录你的 Telegram 账号" : "配置已保存");
    return true;
  } catch (e) {
    telegramMsgOk.set(false);
    telegramMsg.set(messageOf(e));
    return false;
  } finally {
    telegramSaving.set(false);
  }
}

export async function toggleTelegramEnabled(): Promise<void> {
  const next = !telegramEnabled();
  patchTelegramDraft({ enabled: next });
  if (next && !telegramView()?.hasSession) {
    telegramMsgOk.set(true);
    telegramMsg.set("请先点击「扫码登录」用手机 Telegram 授权这台 Mac");
    telegramDirty.set(false);
    telegramEnabled.set(false);
    return;
  }
  await saveTelegramSettings({ enabled: next });
}

export async function resetTelegramCredentialsToDefault(): Promise<void> {
  telegramCustomApiId.set("");
  telegramCustomApiHashInput.set("");
  await saveTelegramSettings({ resetCredentials: true });
}

export function stopTelegramQrPolling(closePanel = true): void {
  clearTelegramTimer();
  if (closePanel) {
    telegramQrOpen.set(false);
    telegramPasswordInput.set("");
    telegramPasswordSubmitting.set(false);
  }
}

function isQrActive(s: string): boolean {
  return s === "waiting" || s === "connecting" || s === "password";
}

function scheduleTelegramPoll(): void {
  clearTelegramTimer();
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void (async () => {
      if (!telegramQrOpen()) return;
      try {
        const v = await fetchTelegramSettings();
        applyTelegramView(v);
        if (isQrActive(v.qr.status)) {
          scheduleTelegramPoll();
          return;
        }
        if (v.qr.status === "connected") {
          telegramMsgOk.set(true);
          telegramMsg.set(v.qr.message || "Telegram 扫码登录成功");
        } else if (v.qr.message && v.qr.status === "error") {
          telegramMsgOk.set(false);
          telegramMsg.set(v.qr.message);
        }
      } catch {
        if (telegramQrOpen()) scheduleTelegramPoll();
      }
    })();
  }, 1500);
}

export async function startTelegramQrScan(): Promise<void> {
  if (telegramQrStarting()) return;
  clearTelegramTimer();
  telegramLogoutConfirm.set(false);
  telegramQrOpen.set(true);
  telegramQrStarting.set(true);
  telegramMsg.set(null);
  telegramPasswordInput.set("");
  telegramPasswordSubmitting.set(false);
  try {
    const v = await postTelegramQrStart();
    applyTelegramView(v);
    if (isQrActive(v.qr.status)) {
      scheduleTelegramPoll();
    } else if (v.qr.status === "connected") {
      telegramMsgOk.set(true);
      telegramMsg.set(v.qr.message || "Telegram 已连接");
    } else if (v.qr.status === "error") {
      telegramMsgOk.set(false);
      telegramMsg.set(v.qr.message || "获取二维码失败");
    }
  } catch (e) {
    telegramMsgOk.set(false);
    telegramMsg.set(messageOf(e));
  } finally {
    telegramQrStarting.set(false);
  }
}

export async function submitTelegramTwoFa(): Promise<void> {
  const pw = telegramPasswordInput().trim();
  if (!pw || telegramPasswordSubmitting()) return;
  telegramPasswordSubmitting.set(true);
  telegramMsg.set(null);
  try {
    const v = await postTelegramQrPassword(pw);
    // 无论后端返回什么状态，输入框里的明文密码立即清掉
    telegramPasswordInput.set("");
    applyTelegramView(v);
    if (v.qr.status === "connected") {
      telegramPasswordSubmitting.set(false);
      telegramMsgOk.set(true);
      telegramMsg.set(v.qr.message || "Telegram 扫码登录成功");
    } else if (isQrActive(v.qr.status)) {
      scheduleTelegramPoll();
    } else if (v.qr.status === "error") {
      telegramPasswordSubmitting.set(false);
      telegramMsgOk.set(false);
      telegramMsg.set(v.qr.message || "登录未完成");
    }
  } catch (e) {
    telegramPasswordInput.set("");
    telegramPasswordSubmitting.set(false);
    telegramMsgOk.set(false);
    telegramMsg.set(messageOf(e));
  }
}

export async function cancelTelegramQrScan(): Promise<void> {
  clearTelegramTimer();
  try {
    const v = await postTelegramQrCancel();
    applyTelegramView(v);
  } catch {
    // 取消失败也直接收起面板
  }
  telegramQrOpen.set(false);
  telegramPasswordInput.set("");
  telegramPasswordSubmitting.set(false);
}

export function closeTelegramQrPanel(): void {
  stopTelegramQrPolling(true);
  telegramMsg.set(null);
}

export async function requestTelegramLogout(): Promise<void> {
  if (!telegramLogoutConfirm()) {
    telegramLogoutConfirm.set(true);
    if (logoutConfirmTimer !== null) clearTimeout(logoutConfirmTimer);
    logoutConfirmTimer = setTimeout(() => {
      telegramLogoutConfirm.set(false);
      logoutConfirmTimer = null;
    }, 4_000);
    return;
  }
  if (logoutConfirmTimer !== null) {
    clearTimeout(logoutConfirmTimer);
    logoutConfirmTimer = null;
  }
  telegramLogoutConfirm.set(false);
  if (telegramBusyExtra()) return;
  telegramBusyExtra.set(true);
  try {
    stopTelegramQrPolling(true);
    const v = await postTelegramLogout();
    applyTelegramView(v);
    telegramMsgOk.set(true);
    telegramMsg.set("已退出 Telegram 登录并清除本机授权");
  } catch (e) {
    telegramMsgOk.set(false);
    telegramMsg.set(messageOf(e));
  } finally {
    telegramBusyExtra.set(false);
  }
}
