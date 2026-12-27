/**
 * Telegram Bot Token 模式前端状态：草稿与已保存配置分离，Token 掩码不回显明文、留空不改；
 * 模式切换（bot / account）走后端 PATCH /settings/telegram/bot 的 mode 字段统一协调两端启停。
 */
import { signal } from "nsh";
import {
  fetchTelegramBotSettings,
  patchTelegramBotSettings,
  postTelegramBotBindCodeRotate,
  postTelegramBotTest,
  postTelegramBotUnbind,
  type TelegramBotSettingsDto,
  type TelegramBotSettingsPatch,
} from "../../core/api/client";

export const telegramBotView = signal<TelegramBotSettingsDto | null>(null);
export const telegramBotEnabled = signal(false);
export const telegramBotNotify = signal(true);
export const telegramBotStreaming = signal(true);
export const telegramBotTokenInput = signal("");
export const telegramBotProxyInput = signal("");
export const telegramBotDirty = signal(false);
export const telegramBotSaving = signal(false);
export const telegramBotTesting = signal(false);
export const telegramBotBusy = signal(false);
export const telegramBotMsg = signal<string | null>(null);
export const telegramBotMsgOk = signal(true);

function messageOf(e: unknown): string {
  return e instanceof Error && e.message ? e.message : String(e);
}

export function applyTelegramBotView(v: TelegramBotSettingsDto): void {
  telegramBotView.set(v);
  telegramBotEnabled.set(v.enabled);
  telegramBotNotify.set(v.notifyEnabled);
  telegramBotStreaming.set(v.streamingEnabled !== false);
  telegramBotProxyInput.set(v.proxyUrl ?? "");
  telegramBotTokenInput.set("");
  telegramBotDirty.set(false);
}

export async function loadTelegramBotSettings(): Promise<void> {
  try {
    const v = await fetchTelegramBotSettings();
    applyTelegramBotView(v);
  } catch {
    // 后端未就绪时静默保留表单
  }
}

export function patchTelegramBotDraft(p: Partial<{ enabled: boolean; notifyEnabled: boolean; streamingEnabled: boolean; token: string; proxyUrl: string }>): void {
  if (p.enabled !== undefined) telegramBotEnabled.set(p.enabled);
  if (p.notifyEnabled !== undefined) telegramBotNotify.set(p.notifyEnabled);
  if (p.streamingEnabled !== undefined) telegramBotStreaming.set(p.streamingEnabled);
  if (p.token !== undefined) telegramBotTokenInput.set(p.token);
  if (p.proxyUrl !== undefined) telegramBotProxyInput.set(p.proxyUrl);
  telegramBotDirty.set(true);
}

function currentBotPatch(extra?: Partial<TelegramBotSettingsPatch>): TelegramBotSettingsPatch {
  return {
    enabled: telegramBotEnabled(),
    notifyEnabled: telegramBotNotify(),
    streamingEnabled: telegramBotStreaming(),
    proxyUrl: telegramBotProxyInput().trim(),
    ...(telegramBotTokenInput().trim() ? { botToken: telegramBotTokenInput().trim() } : {}),
    ...extra,
  };
}

export async function saveTelegramBotSettings(extra?: Partial<TelegramBotSettingsPatch>): Promise<boolean> {
  if (telegramBotSaving()) return false;
  telegramBotSaving.set(true);
  telegramBotMsg.set(null);
  try {
    const v = await patchTelegramBotSettings(currentBotPatch(extra));
    applyTelegramBotView(v);
    telegramBotMsgOk.set(true);
    if (v.mode === "bot") {
      telegramBotMsg.set(v.enabled && v.state === "connected"
        ? `已连接 Telegram 机器人 ${v.botUsername || ""}，去 Telegram 私聊机器人即可派活`
        : v.enabled ? `配置已保存${v.detail ? `：${v.detail}` : ""}` : "配置已保存");
    }
    return true;
  } catch (e) {
    telegramBotMsgOk.set(false);
    telegramBotMsg.set(messageOf(e));
    return false;
  } finally {
    telegramBotSaving.set(false);
  }
}

export async function toggleTelegramBotEnabled(): Promise<void> {
  const next = !telegramBotEnabled();
  if (next && !telegramBotView()?.hasToken && !telegramBotTokenInput().trim()) {
    telegramBotMsgOk.set(true);
    telegramBotMsg.set("请先粘贴 Bot Token 并点击「保存并连接」");
    return;
  }
  patchTelegramBotDraft({ enabled: next });
  await saveTelegramBotSettings({ enabled: next });
}

export async function testTelegramBotToken(): Promise<void> {
  if (telegramBotTesting()) return;
  telegramBotTesting.set(true);
  telegramBotMsg.set(null);
  try {
    const r = await postTelegramBotTest({
      botToken: telegramBotTokenInput().trim(),
      proxyUrl: telegramBotProxyInput().trim(),
    });
    telegramBotMsgOk.set(r.ok);
    telegramBotMsg.set(r.ok ? `连接测试通过：已找到机器人 ${r.botName ?? ""}` : `连接测试未通过：${r.error ?? "未知原因"}`);
  } catch (e) {
    telegramBotMsgOk.set(false);
    telegramBotMsg.set(messageOf(e));
  } finally {
    telegramBotTesting.set(false);
  }
}

export async function rotateTelegramBotBindCode(): Promise<void> {
  if (telegramBotBusy()) return;
  telegramBotBusy.set(true);
  try {
    const v = await postTelegramBotBindCodeRotate();
    applyTelegramBotView(v);
    telegramBotMsgOk.set(true);
    telegramBotMsg.set(`已生成新绑定口令：${v.bindCode}（已绑定账号不受影响）`);
  } catch (e) {
    telegramBotMsgOk.set(false);
    telegramBotMsg.set(messageOf(e));
  } finally {
    telegramBotBusy.set(false);
  }
}

export async function unbindTelegramBotUser(userId: string): Promise<void> {
  if (telegramBotBusy()) return;
  telegramBotBusy.set(true);
  try {
    const v = await postTelegramBotUnbind(userId);
    applyTelegramBotView(v);
    telegramBotMsgOk.set(true);
    telegramBotMsg.set("已解除该 Telegram 账号的授权");
  } catch (e) {
    telegramBotMsgOk.set(false);
    telegramBotMsg.set(messageOf(e));
  } finally {
    telegramBotBusy.set(false);
  }
}

export async function switchTelegramMode(mode: "bot" | "account"): Promise<void> {
  try {
    const v = await patchTelegramBotSettings({ mode });
    applyTelegramBotView(v);
  } catch (e) {
    telegramBotMsgOk.set(false);
    telegramBotMsg.set(messageOf(e));
  }
}
