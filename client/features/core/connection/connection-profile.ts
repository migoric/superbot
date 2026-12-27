/**
 * 连接配置保存共享流程（桌面设置「通用」与手机「连接 Mac 服务」共用）：
 * 先真实探测目标服务与密钥，验证通过后才写入本机存储；同一台服务只改密钥时保留当前协作空间，换服务器地址才重置空间。
 */
import { API_BASE, DEFAULT_API_BASE, probeBackend, setApiBase, setApiKey } from "../api/client";

export async function saveVerifiedConnection(
  input: { base: string | null; key: string; saveKey?: boolean },
  hooks?: { onSaved?: () => Promise<void> | void },
): Promise<{ ok: boolean; error?: string; probeError?: string; base: string }> {
  const target = input.base === null ? DEFAULT_API_BASE : input.base.trim().replace(/\/+$/, "");
  const secret = input.key.trim();
  const sameBase = target === API_BASE.trim().replace(/\/+$/, "");

  const probe = await probeBackend(target, secret);
  if (!probe.ok && input.base !== null) {
    return { ok: false, error: probe.error ?? "目标服务不可达", base: API_BASE };
  }

  // setApiKey 默认会重置 ACTIVE_SPACE_ID：同一服务仅换密钥/重连时传 preserveSpace 保留用户当前空间；
  // 成员令牌（sbt_）绑定服务端所属空间，不沿用本机先前手动选择的空间头。
  if (input.saveKey !== false) await setApiKey(secret || null, { preserveSpace: sameBase && !secret.startsWith("sbt_") });
  await setApiBase(input.base);
  await hooks?.onSaved?.();
  return { ok: true, probeError: probe.ok ? undefined : probe.error, base: API_BASE };
}
