import { expect, test } from "nsh/test";
import { BASE, doneRecord, fakeSuperdesk, phone, desktop } from "./harness";
import { formatPairingText, parsePairingText } from "../features/core/connection/pairing";
import { setApiBase, setApiKey } from "../features/core/api/client";

test("配对纯模型：桌面复制格式/深链/JSON/空格组合互相兼容，非法文本返回 null", () => {
  const url = "http://192.168.31.116:8788";
  const key = "sbp_DBTqMON4W2PU0rTi3jf-NqtEbgh13lp3";
  const formatted = formatPairingText(url + "/", key);
  expect(formatted).toBe(`${url}（访问密钥：${key}）`);
  expect(parsePairingText(formatted)).toEqual({ base: url, key });

  // 半角括号 / 多段空格
  expect(parsePairingText(`我的 Mac: http://10.0.0.5:8788 (访问密钥: sbp_abcdef123456)`)).toEqual({ base: "http://10.0.0.5:8788", key: "sbp_abcdef123456" });
  // 深链
  expect(parsePairingText(`superbot://pair?url=${encodeURIComponent(url)}&key=${encodeURIComponent(key)}`)).toEqual({ base: url, key });
  // JSON
  expect(parsePairingText(JSON.stringify({ apiBase: url, apiKey: key }))).toEqual({ base: url, key });
  // 无密钥纯地址与非法输入
  expect(parsePairingText(url)).toEqual({ base: url, key: "" });
  expect(parsePairingText("")).toBeNull();
  expect(parsePairingText("随便一段没有地址的话")).toBeNull();
  expect(parsePairingText("ftp://192.168.1.2:8788")).toBeNull();
});

test("手机粘贴配对信息：自动解析桌面配对文本、探测通过才保存，无需手填地址与密钥", async () => {
  const fake = fakeSuperdesk();
  const LAN = "http://192.168.31.116:8788";
  const pairKey = "sbp_DBTqMON4W2PU0rTi3jf-NqtEbgh13lp3";
  const mirror = Object.fromEntries(Object.entries(fake.routes).map(([k, v]) => [k.split(BASE).join(LAN), v]));
  const app = await phone({ ...fake.routes, ...mirror }, formatPairingText(LAN, pairKey));
  try {
    await app.waitFor("id:phone-connection-open");
    await app.press("id:phone-connection-open");
    await app.waitFor("id:phone-pair-paste");
    await app.press("id:phone-pair-paste");
    await app.waitFor(`text:已连接 ${LAN}，地址和密钥已保存在这台手机。`);
    expect(app.storage()["superbot.apiBase"]).toBe(LAN);
    expect(app.storage()["superbot.apiKey"]).toBe(pairKey);
  } finally {
    await setApiKey(null);
    await setApiBase(BASE);
  }
});

test("手机离线横幅：未连上服务时首页给出明确原因入口，点击直达连接面板", async () => {
  const app = await phone({});
  await app.waitFor("id:phone-offline-banner");
  await app.press("id:phone-offline-banner");
  await app.waitFor("id:phone-connection-panel");
  expect(app.shows("id:phone-pair-paste")).toBe(true);
});

test("手机长期记忆闭环：展示待确认数、确认生效后不再显示待确认按钮，AI 提炼与忽略都走真实接口", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  fake.memoryEntries.push(
    { key: "pref.auto_fmt", value: "用户偏好汇报先写三行结论", tier: "semantic", origin: "inferred", source: "auto-task:t1", at: 95000, confidence: 0.7, kind: "preference", needConfirm: true, id: "m_pending_1" },
    { key: "fact.branch", value: "本仓库默认分支是 main", tier: "semantic", origin: "inferred", source: "auto-task:t2", at: 96000, confidence: 0.92, kind: "fact", needConfirm: false, id: "m_fact_1" },
  );
  const app = await phone(fake.routes);
  await app.press("id:phone-nav-manage");
  await app.waitFor("id:phone-manage-row-memory");
  await app.press("id:phone-manage-row-memory");
  await app.waitFor("id:phone-memory-add-input");

  // 初始：1 条待确认（默认在「全部」里排在最前）
  await app.waitFor(`id:phone-memory-confirm-${encodeURIComponent("pref.auto_fmt")}`);
  expect(app.texts()).toContain("待确认");
  expect(app.texts()).toContain("用户偏好汇报先写三行结论");
  expect(app.texts()).toContain("本仓库默认分支是 main");

  // 确认生效 → 调用 /memory/confirm，该条不再有待确认按钮
  await app.press(`id:phone-memory-confirm-${encodeURIComponent("pref.auto_fmt")}`);
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/memory/confirm")));
  await app.waitFor(`id:phone-memory-revoke-${encodeURIComponent("pref.auto_fmt")}`);
  expect(fake.memoryEntries.find((m) => m.key === "pref.auto_fmt")?.needConfirm).toBe(false);

  // AI 提炼 → 生成待确认候选并自动切到待确认筛选页
  await app.type("id:phone-memory-add-input", "以后分析竞品都要对比价格与交付周期");
  await app.press("id:phone-memory-learn");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/memory/learn")));
  await app.waitFor("id:phone-memory-tab-pending");
  await app.waitFor("text:以后分析竞品都要对比价格与交付周期");

  // 忽略 → 调用 /memory/reject，该条从列表移除
  await app.press(`id:phone-memory-ignore-${encodeURIComponent(fake.memoryEntries.find((m) => m.source === "ui-learn")!.key)}`);
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith("/memory/reject")));
  await app.waitFor("text:没有待确认的记忆，自动学到的内容都已处理完毕");
});

test("桌面复制配对：回环读取到完整密钥时复制标准「地址+密钥」配对串供手机粘贴", async () => {
  const fake = fakeSuperdesk({ records: [doneRecord()] });
  const pairKey = "sbp_loopback_full_key_1234567890";
  const routes = {
    ...fake.routes,
    [`POST ${BASE}/settings/remote-access/pairing-info`]: () => ({
      body: {
        remoteAccess: { enabled: true, listeningHost: "0.0.0.0", port: 8788, preview: "••••7890", urls: ["http://192.168.31.116:8788"], bonjourUrl: "http://migordeMac-Mini.local:8788" },
        apiKey: pairKey,
      },
    }),
  };
  const app = await desktop(routes);
  await app.waitFor("id:open-settings-side");
  await app.press("id:open-settings-side");
  await app.press("id:settings-tab-general");
  await app.waitFor("id:settings-lan-toggle");
  await app.press("id:settings-lan-toggle");
  await app.waitFor("id:settings-lan-copy");
  await app.press("id:settings-lan-copy");
  await app.waitUntil(() => app.clipboard() !== null && app.clipboard()!.includes("sbp_loopback_full_key_1234567890"));
  expect(app.clipboard()).toBe(formatPairingText("http://192.168.31.116:8788", pairKey));
  expect(parsePairingText(app.clipboard() ?? "")).toEqual({ base: "http://192.168.31.116:8788", key: pairKey });
});
