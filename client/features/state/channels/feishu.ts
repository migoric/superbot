/**
 * 飞书长连接设置前端状态：草稿与已保存配置分离（App Secret 不回显明文，留空表示不改）。
 */
import { signal } from "nsh";
import {
  fetchFeishuQr,
  fetchFeishuSettings,
  patchFeishuSettings,
  postFeishuBindCodeRotate,
  postFeishuConnectionTest,
  postFeishuQrCancel,
  postFeishuQrStart,
  postFeishuUnbind,
  type FeishuQrStatusDto,
  type FeishuSettingsDto,
  type FeishuSettingsPatch,
} from "../../core/api/client";

export const feishuView = signal<FeishuSettingsDto | null>(null);
export const feishuEnabled = signal(false);
export const feishuDomain = signal<"feishu" | "lark">("feishu");
export const feishuNotify = signal(true);
export const feishuAppId = signal("");
export const feishuSecretInput = signal("");
export const feishuDirty = signal(false);
export const feishuSaving = signal(false);
export const feishuTesting = signal(false);
export const feishuBusyExtra = signal(false);
export const feishuMsg = signal<string | null>(null);
export const feishuMsgOk = signal(true);

function messageOf(e: unknown): string {
  return e instanceof Error && e.message ? e.message : String(e);
}

export function applyFeishuView(v: FeishuSettingsDto): void {
  feishuView.set(v);
  feishuEnabled.set(v.enabled);
  feishuDomain.set(v.domain);
  feishuNotify.set(v.notifyEnabled);
  feishuAppId.set(v.appId);
  feishuSecretInput.set("");
  feishuDirty.set(false);
}

export async function loadFeishuSettings(): Promise<void> {
  try {
    const v = await fetchFeishuSettings();
    applyFeishuView(v);
  } catch {
    // 后端版本较旧或尚未连通时静默保留空表单，不污染设置页其它卡片
  }
}

export function patchFeishuDraft(p: Partial<{ enabled: boolean; domain: "feishu" | "lark"; notifyEnabled: boolean; appId: string }>): void {
  if (p.enabled !== undefined) feishuEnabled.set(p.enabled);
  if (p.domain !== undefined) feishuDomain.set(p.domain);
  if (p.notifyEnabled !== undefined) feishuNotify.set(p.notifyEnabled);
  if (p.appId !== undefined) feishuAppId.set(p.appId);
  feishuDirty.set(true);
}

function currentPatch(extra?: Partial<FeishuSettingsPatch>): FeishuSettingsPatch {
  return {
    enabled: feishuEnabled(),
    domain: feishuDomain(),
    notifyEnabled: feishuNotify(),
    appId: feishuAppId().trim(),
    ...(feishuSecretInput().trim() ? { appSecret: feishuSecretInput().trim() } : {}),
    ...extra,
  };
}

export async function saveFeishuSettings(extra?: Partial<FeishuSettingsPatch>): Promise<boolean> {
  if (feishuSaving()) return false;
  feishuSaving.set(true);
  feishuMsg.set(null);
  try {
    const v = await patchFeishuSettings(currentPatch(extra));
    applyFeishuView(v);
    feishuMsgOk.set(true);
    feishuMsg.set(v.enabled && v.appId && v.hasSecret ? "已保存，正在按新配置建立飞书长连接" : "配置已保存");
    // 拉取一次最新连接状态（restart 在 PATCH 内已 await）
    return true;
  } catch (e) {
    feishuMsgOk.set(false);
    feishuMsg.set(messageOf(e));
    return false;
  } finally {
    feishuSaving.set(false);
  }
}

export async function testFeishuDraft(): Promise<void> {
  if (feishuTesting()) return;
  feishuTesting.set(true);
  feishuMsg.set(null);
  try {
    const r = await postFeishuConnectionTest({
      appId: feishuAppId().trim(),
      domain: feishuDomain(),
      ...(feishuSecretInput().trim() ? { appSecret: feishuSecretInput().trim() } : {}),
    });
    feishuMsgOk.set(r.ok);
    feishuMsg.set(r.ok ? `连接测试通过：已找到机器人「${r.botName ?? "未命名"}」（记得开启长连接事件并发布版本）` : `连接测试未通过：${r.error ?? "未知原因"}`);
  } catch (e) {
    feishuMsgOk.set(false);
    feishuMsg.set(messageOf(e));
  } finally {
    feishuTesting.set(false);
  }
}

export async function rotateFeishuBindCode(): Promise<void> {
  if (feishuBusyExtra()) return;
  feishuBusyExtra.set(true);
  try {
    const v = await postFeishuBindCodeRotate();
    applyFeishuView(v);
    feishuMsgOk.set(true);
    feishuMsg.set(`已生成新绑定口令：${v.bindCode}（旧口令立即失效，已绑定账号不受影响）`);
  } catch (e) {
    feishuMsgOk.set(false);
    feishuMsg.set(messageOf(e));
  } finally {
    feishuBusyExtra.set(false);
  }
}

export async function unbindFeishuAccount(openId: string): Promise<void> {
  if (feishuBusyExtra()) return;
  feishuBusyExtra.set(true);
  try {
    const v = await postFeishuUnbind(openId);
    applyFeishuView(v);
    feishuMsgOk.set(true);
    feishuMsg.set("已解除该飞书账号的授权绑定");
  } catch (e) {
    feishuMsgOk.set(false);
    feishuMsg.set(messageOf(e));
  } finally {
    feishuBusyExtra.set(false);
  }
}

// ---------------------------------------------------------------- 扫码一键创建与接入

export const feishuQrOpen = signal(false);
export const feishuQrStarting = signal(false);
export const feishuQr = signal<FeishuQrStatusDto>({
  sessionId: null,
  status: "idle",
  url: "",
  matrix: [],
  expireAt: 0,
  message: "",
  appId: "",
});

let qrPollTimer: ReturnType<typeof setTimeout> | null = null;

function clearFeishuQrTimer(): void {
  if (qrPollTimer !== null) {
    clearTimeout(qrPollTimer);
    qrPollTimer = null;
  }
}

/** 设置页关闭时停止本地轮询并收起二维码面板（不中止后台正在完成的扫码，避免半途状态丢失）。 */
export function stopFeishuQrPolling(): void {
  clearFeishuQrTimer();
  feishuQrOpen.set(false);
}

function scheduleFeishuQrPoll(): void {
  clearFeishuQrTimer();
  qrPollTimer = setTimeout(() => {
    qrPollTimer = null;
    void (async () => {
      if (!feishuQrOpen()) return;
      try {
        const q = await fetchFeishuQr();
        feishuQr.set(q);
        if (q.status === "waiting") {
          scheduleFeishuQrPoll();
          return;
        }
        if (q.status === "connected") {
          await loadFeishuSettings();
          feishuMsgOk.set(true);
          feishuMsg.set("飞书接入成功：凭据已自动保存，你的飞书账号也已加入授权白名单，去飞书私聊机器人发消息即可派活");
        } else if (q.message) {
          feishuMsgOk.set(false);
          feishuMsg.set(q.message);
        }
      } catch {
        if (feishuQrOpen()) scheduleFeishuQrPoll();
      }
    })();
  }, 1500);
}

export async function startFeishuQrScan(): Promise<void> {
  if (feishuQrStarting()) return;
  clearFeishuQrTimer();
  feishuQrOpen.set(true);
  feishuQrStarting.set(true);
  feishuMsg.set(null);
  try {
    const q = await postFeishuQrStart();
    feishuQr.set(q);
    if (q.status === "waiting") {
      scheduleFeishuQrPoll();
    } else if (q.message && q.status !== "idle") {
      feishuMsgOk.set(q.status === "connected");
      feishuMsg.set(q.message);
    }
  } catch (e) {
    feishuQr.set({ ...feishuQr(), status: "error", matrix: [], url: "", message: messageOf(e) });
    feishuMsgOk.set(false);
    feishuMsg.set(messageOf(e));
  } finally {
    feishuQrStarting.set(false);
  }
}

export async function cancelFeishuQrScan(): Promise<void> {
  clearFeishuQrTimer();
  try {
    const q = await postFeishuQrCancel();
    feishuQr.set(q);
  } catch {
    // 取消失败也直接收起面板，避免卡住用户
  }
  feishuQrOpen.set(false);
}

export function closeFeishuQrPanel(): void {
  clearFeishuQrTimer();
  feishuQrOpen.set(false);
}
