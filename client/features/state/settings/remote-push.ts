/**
 * 远程推送（手机 Bark / 企业微信群机器人 / 通用 Webhook）的前端状态：
 * - 配置存 superdesk 的 settings.json（remoteNotify），后端进程直接发 HTTP POST，关掉 App 窗口也能收到；
 * - 「发送测试推送」直接把当前草稿发给后端，先测通再保存，不用盲改配置；
 * - 结果按渠道逐条如实展示（HTTP 状态 / 业务错误），不笼统报「已推送」。
 */
import { signal } from "nsh";
import {
  DEFAULT_REMOTE_NOTIFY,
  patchAppSettings,
  postRemoteNotifyTest,
} from "../../core/api/client";

import type { RemoteNotifyDto } from "../../core/api/client";
export const remoteNotify = signal<RemoteNotifyDto>({ ...DEFAULT_REMOTE_NOTIFY });
export const remoteNotifySaving = signal(false);
export const remoteNotifyError = signal<string | null>(null);
export const remotePushTesting = signal(false);
export const remotePushTestResult = signal<string | null>(null);
export const remotePushTestOk = signal(false);
export const remoteNotifyDirty = signal(false);

export function applyRemoteNotify(dto?: RemoteNotifyDto): void {
  remoteNotify.set({ ...DEFAULT_REMOTE_NOTIFY, ...(dto ?? {}) });
  remoteNotifyDirty.set(false);
}

/** 表单输入只先改本地草稿（标脏），由「保存推送配置」按钮一次性提交，避免每敲一个字符发 PATCH */
export function setRemoteDraft(patch: Partial<RemoteNotifyDto>): void {
  remoteNotify.set({ ...remoteNotify(), ...patch });
  remoteNotifyDirty.set(true);
}

/** 保存一份完整配置（开关或表单点保存时调用） */
export async function saveRemoteNotify(next: RemoteNotifyDto): Promise<boolean> {
  if (remoteNotifySaving()) return false;
  remoteNotifySaving.set(true);
  remoteNotifyError.set(null);
  try {
    const saved = await patchAppSettings({ remoteNotify: next });
    remoteNotify.set(saved.remoteNotify);
    remoteNotifyDirty.set(false);
    return true;
  } catch (e) {
    remoteNotifyError.set(e instanceof Error ? e.message : String(e));
    return false;
  } finally {
    remoteNotifySaving.set(false);
  }
}

/** 切换总开关：先乐观切换并立即持久化；失败回滚 */
export async function toggleRemoteNotifyEnabled(enabled: boolean): Promise<void> {
  const prev = remoteNotify();
  const next = { ...prev, enabled };
  const ok = await saveRemoteNotify(next);
  if (!ok) remoteNotify.set(prev);
}

export async function testRemotePush(draft: RemoteNotifyDto): Promise<void> {
  if (remotePushTesting()) return;
  remotePushTesting.set(true);
  remotePushTestResult.set(null);
  try {
    const r = await postRemoteNotifyTest(draft);
    if (r.results.length === 0) {
      remotePushTestOk.set(false);
      remotePushTestResult.set(r.error ?? "还没有填写任何推送地址");
      return;
    }
    const parts = r.results.map((x) => (x.ok ? `${x.label}已送达` : `${x.label}失败（${x.error ?? "请求未成功"}）`));
    remotePushTestOk.set(r.ok);
    remotePushTestResult.set(parts.join("；"));
  } catch (e) {
    remotePushTestOk.set(false);
    remotePushTestResult.set(e instanceof Error ? e.message : String(e));
  } finally {
    remotePushTesting.set(false);
  }
}
