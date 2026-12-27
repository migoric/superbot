import { signal } from "nsh";
import {
  deleteCoderCredential,
  fetchCoders,
  postCoderCredential,
} from "../../core/api/client";

import type { CoderCredentialsDto, CoderDto, CodersPayload } from "../../core/api/client";
/** 多引擎编程状态与 DeepSeek / Kimi API Key 管理（自包含切片，store.ts 兼容转出） */
export const coders = signal<CoderDto[]>([]);
/** DeepSeek / Kimi 密钥脱敏状态（服务端只回尾号，不回完整明文） */
export const coderCredentials = signal<CoderCredentialsDto | null>(null);

/** 密钥配置弹窗状态：apiKey 输入框永不预填脱敏预览，避免把 ••••1234 当真密钥提交 */
export const coderKeyDialogEngine = signal<"deepseek" | "kimi" | null>(null);
export const coderKeyInput = signal("");
export const coderKeyModel = signal("");
export const coderKeyBaseUrl = signal("");
export const coderKeySaving = signal(false);
export const coderKeyError = signal<string | null>(null);
export const coderKeyClearing = signal<string | null>(null);

export function openCoderKeyDialog(engine: "deepseek" | "kimi"): void {
  const cred = coderCredentials()?.[engine];
  coderKeyDialogEngine.set(engine);
  coderKeyInput.set("");
  coderKeyModel.set(cred?.model ?? (engine === "deepseek" ? "deepseek-chat" : "kimi-k2.5"));
  coderKeyBaseUrl.set(cred?.baseUrl ?? (engine === "deepseek" ? "https://api.deepseek.com" : ""));
  coderKeyError.set(null);
}

export function closeCoderKeyDialog(): void {
  if (coderKeySaving()) return;
  coderKeyDialogEngine.set(null);
  coderKeyInput.set("");
  coderKeyError.set(null);
}

export async function refreshCodersNow(): Promise<void> {
  const payload = await fetchCoders().catch(() => null);
  if (payload) applyCodersPayload(payload);
}

export function applyCodersPayload(payload: CodersPayload): void {
  coders.set(payload.coders);
  if (payload.credentials) coderCredentials.set(payload.credentials);
}

export async function submitCoderKey(): Promise<void> {
  const engine = coderKeyDialogEngine();
  if (!engine || coderKeySaving()) return;
  const apiKey = coderKeyInput().trim();
  const alreadySaved = coderCredentials()?.[engine]?.source === "saved";
  if (!apiKey && !alreadySaved) {
    coderKeyError.set("请粘贴 API Key 后再保存");
    return;
  }
  coderKeySaving.set(true);
  coderKeyError.set(null);
  try {
    const payload = await postCoderCredential({
      engine,
      ...(apiKey ? { apiKey } : {}),
      ...(coderKeyModel().trim() ? { model: coderKeyModel().trim() } : {}),
      ...(coderKeyBaseUrl().trim() ? { baseUrl: coderKeyBaseUrl().trim() } : {}),
    });
    applyCodersPayload(payload);
    coderKeyDialogEngine.set(null);
    coderKeyInput.set("");
  } catch (err) {
    coderKeyError.set(err instanceof Error ? err.message : String(err));
  } finally {
    coderKeySaving.set(false);
  }
}

export async function removeCoderKey(engine: "deepseek" | "kimi"): Promise<void> {
  if (coderKeyClearing()) return;
  coderKeyClearing.set(engine);
  try {
    const payload = await deleteCoderCredential(engine);
    applyCodersPayload(payload);
  } catch (err) {
    coderKeyError.set(err instanceof Error ? err.message : String(err));
  } finally {
    coderKeyClearing.set(null);
  }
}

/** 是不是编程工具调用（新工具 code_agent；claude_code 为旧任务历史 trace 兼容） */
export function coderHint(): string | null {
  const list = coders();
  if (list.length === 0) return null;
  if (list.some((x) => x.ready)) return null;
  const c = list.find((x) => x.id === "claude" && !x.ready && x.available);
  if (c && c.note && /登录|login/i.test(c.note)) return "Claude Code 未登录";
  const cx = list.find((x) => x.id === "codex" && !x.ready && x.available);
  if (cx && cx.note && /登录|login/i.test(cx.note)) return "Codex 未登录";
  return "未配置可用的编程引擎（可配 Kimi/DeepSeek Key）";
}
