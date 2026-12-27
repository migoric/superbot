/**
 * 手机配对信息的纯函数序列化与解析（零依赖、零副作用，方便单测）。
 * 桌面「复制配对」统一产出 formatPairingText 格式，手机「粘贴配对信息」兼容：
 * 1. 桌面标准格式：`http://192.168.31.116:8788（访问密钥：sbp_xxx）`
 * 2. 配对深链：`superbot://pair?url=...&key=...`（也兼容 base/apiBase、apiKey 参数名）
 * 3. JSON：`{"url":"...","key":"..."}` 或 `{"base":"...","apiKey":"..."}`
 * 4. 空格/换行分隔的地址与密钥：`http://... sbp_...`
 */

export function formatPairingText(base: string, key?: string | null): string {
  const cleanBase = base.trim().replace(/\/+$/, "");
  const cleanKey = (key ?? "").trim();
  return cleanKey ? `${cleanBase}（访问密钥：${cleanKey}）` : cleanBase;
}

/** 成员邀请配对串：把 Mac 局域网地址与 sbt_ 成员令牌打包成一段文本，对方一键粘贴即入所属空间 */
export function formatMemberInviteText(input: { base: string; token: string; spaceName?: string; roleLabel?: string }): string {
  const cleanBase = input.base.trim().replace(/\/+$/, "");
  const pair = formatPairingText(cleanBase, input.token.trim());
  const spaceLabel = (input.spaceName ?? "协作空间").trim() || "协作空间";
  const roleSuffix = input.roleLabel ? `（角色：${input.roleLabel}）` : "";
  return `${cleanBase ? "" : "（尚未开启局域网共享，请让负责人先开启后重发）"}【SuperBot 协作邀请】加入「${spaceLabel}」${roleSuffix}\n${pair}\n在 SuperBot 手机「管理 → 连接」或桌面「设置 → 通用」粘贴这段邀请即可自动接入空间。`;
}

function validBase(url: string): boolean {
  const u = url.trim().replace(/\/+$/, "");
  return /^https?:\/\/[^\s（）()]+/.test(u);
}

function cleanExtractedBase(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

export function parsePairingText(raw: string): { base: string; key: string } | null {
  const text = raw.trim();
  if (!text) return null;

  // 2. 深链
  if (/^superbot:\/\/pair/i.test(text)) {
    const qIdx = text.indexOf("?");
    const query = qIdx >= 0 ? text.slice(qIdx + 1) : "";
    const params = new Map<string, string>();
    for (const pair of query.split("&")) {
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      try {
        params.set(pair.slice(0, eq), decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, " ")));
      } catch {
        params.set(pair.slice(0, eq), pair.slice(eq + 1));
      }
    }
    const base = params.get("url") ?? params.get("base") ?? params.get("apiBase") ?? "";
    if (!validBase(base)) return null;
    return { base: cleanExtractedBase(base), key: (params.get("key") ?? params.get("apiKey") ?? "").trim() };
  }

  // 3. JSON
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const base = [obj.url, obj.base, obj.apiBase].find((x): x is string => typeof x === "string") ?? "";
      const keyVal = [obj.key, obj.apiKey].find((x): x is string => typeof x === "string") ?? "";
      if (validBase(base)) return { base: cleanExtractedBase(base), key: keyVal.trim() };
    } catch {
      // 继续走文本匹配
    }
  }

  // 1 / 4. 从任意文本里先提取 http(s) 地址（排除端口冒号歧义），再提取密钥
  const urlMatch = text.match(/https?:\/\/[A-Za-z0-9._~%+\-[\]]+(?::\d{1,5})?(?:\/[^\s（）()，,]*)?/);
  if (!urlMatch) return null;
  const base = cleanExtractedBase(urlMatch[0]);
  if (!validBase(base)) return null;

  let key = "";
  const cnLabel = text.match(/(?:访问密钥|成员令牌)(?:（[^）]*）|\([^)]*\))?\s*[：:]\s*([^\s（）()，,]+)/);
  const sbKey = text.match(/\b(?:sbp|sbt)_[A-Za-z0-9_\-]{6,}\b/);
  if (cnLabel?.[1]) key = cnLabel[1].replace(/[）)]+$/, "");
  else if (sbKey?.[0]) key = sbKey[0];

  return { base, key: key.trim() };
}
