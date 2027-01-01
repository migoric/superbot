import { Clipboard, Notifications, Text, View, effect, keymap, openUrl, signal } from "nsh";
import { Input } from "nsh/base";
import { shellInfo } from "nsh/updater";
import { autoCheckUpdates, checkManualUpdate, setAutoCheckUpdates, updateState } from "../../update/update-controller";
import { edgeEnabled, setEdgeEnabled } from "../../edge/edge-state";
import { API_BASE, API_KEY, DEFAULT_API_BASE, fetchLanPairing, fetchRemoteAccess, isValidApiBase, probeBackend, setApiBase, setApiKey, updateRemoteAccess, type RemoteAccessDto } from "../../core/api/client";
import { formatPairingText, parsePairingText } from "../../core/connection/pairing";
import { saveVerifiedConnection } from "../../core/connection/connection-profile";
import { refreshCollabState } from "../../state/collab";
import { remoteNotify, remoteNotifyDirty, remoteNotifyError, remoteNotifySaving, remotePushTestOk, remotePushTestResult, remotePushTesting, saveRemoteNotify, setRemoteDraft, testRemotePush, toggleRemoteNotifyEnabled } from "../../state/settings/remote-push";
import { GroupSection, ROW_INPUT, SettingRow, SettingsButton as Button, SettingsSwitch, Segmented, FIELD } from "../shared";
import { Kbd } from "../../../ui/controls/kbd";
import { FeishuCard } from "../channels/feishu-card";
import { TelegramCard } from "../channels/telegram-card";
import { MONO } from "../../../ui/foundation/type";
import { sendTestNotification, settingsHydrated, type TestNotificationResult, authError, closeSettings, connection, isCollabOwner, notificationPrefs, notificationPrefsError, notificationPrefsSaving, openGovernance, refresh, resetRefreshCaches, setNotificationEnabled, setNotificationScope, settingsOpen } from "../../state/store";

const SHORTCUTS: Array<{ label: string; keys: string }> = [
  { label: "快捷派活", keys: keymap.label("shift+mod+space") },
  { label: "命令面板", keys: keymap.label("mod+k") },
  { label: "打开设置", keys: keymap.label("mod+,") },
  { label: "聚焦派活框", keys: keymap.label("mod+shift+k") },
  { label: "搜索任务", keys: keymap.label("mod+f") },
  { label: "筛选全部 / 待批 / 进行 / 结束", keys: `${keymap.label("mod+1")}–4` },
  { label: "切换五个主页面", keys: `${keymap.label("alt+1")}–5` },
  { label: "上一项 / 下一项任务", keys: `${keymap.label("alt+up")} / ${keymap.label("alt+down")}` },
  { label: "返回上一处 / 收起详情", keys: keymap.label("mod+[") },
  { label: "批准当前任务（含此刻）", keys: keymap.label("mod+enter") },
  { label: "拒绝当前任务", keys: keymap.label("mod+backspace") },
];

export function GeneralTab() {
  const notifPerm = signal("unknown");
  const syncing = signal(false);
  const testState = signal<"" | "sending" | TestNotificationResult>("");
  const apiBaseDraft = signal(API_BASE);
  const apiBaseSaving = signal(false);
  const apiBaseMsg = signal<string | null>(null);
  const apiBaseMsgOk = signal(false);
  const apiKeyDraft = signal(API_KEY);
  const apiKeySaving = signal(false);
  const apiKeyMsg = signal<string | null>(null);
  const apiKeyMsgOk = signal(false);
  const lanAccess = signal<RemoteAccessDto | null>(null);
  const lanBusy = signal(false);
  const lanMsg = signal<string | null>(null);
  const lanIssuedKey = signal("");
  const updateChecking = signal(false);
  const updateMessage = signal<string | null>(null);
  const shortcutsOpen = signal(false);

  const checkAppUpdate = async () => {
    if (updateChecking()) return;
    updateChecking.set(true);
    updateMessage.set("正在连接公开更新源检查新版本…");
    try {
      const result = await checkManualUpdate();
      const p = result.phase;
      if (p === "found") updateMessage.set(`发现新版本 ${result.newVersion}，已在更新面板中展示更新日志与安装选项。`);
      else if (p === "notFound") updateMessage.set(`当前已是最新版本（${result.currentVersion || shellInfo().version || "当前版本"}）。`);
      else if (p === "failed") updateMessage.set(`更新检查未成功：${result.errorMessage ?? "请稍后重试"}`);
      else updateMessage.set("更新面板已打开，可在面板中查看进度或稍后提醒。");
    } catch {
      updateMessage.set("更新检查暂时不可用，请确认网络可访问公开更新源 migoric.github.io。");
    } finally {
      updateChecking.set(false);
    }
  };

  const loadLanAccess = async () => {
    try {
      lanAccess.set(await fetchRemoteAccess());
    } catch {
      // 旧版本后端没有该接口时保留手动地址提示
    }
  };

  const setLanEnabled = async (enabled: boolean, rotateKey = false) => {
    if (lanBusy()) return;
    lanBusy.set(true);
    lanMsg.set(null);
    try {
      const result = await updateRemoteAccess({ enabled, ...(rotateKey ? { rotateKey } : {}) });
      lanAccess.set(result.remoteAccess);
      if (result.apiKey) {
        lanIssuedKey.set(result.apiKey);
        await setApiKey(result.apiKey);
        apiKeyDraft.set(result.apiKey);
      }
      if (!enabled) {
        await setApiKey(null);
        apiKeyDraft.set("");
        lanIssuedKey.set("");
      }
      resetRefreshCaches();
      setTimeout(() => void refresh(), 650);
      lanMsg.set(
        enabled
          ? "局域网配对已开启并自动保存访问密钥，监听切换约需 1 秒；手机在同一 Wi-Fi 填下方地址和访问密钥。"
          : "已关闭局域网监听并清除本机访问密钥，服务恢复为本机回环访问。",
      );
    } catch (e) {
      lanMsg.set(e instanceof Error ? e.message : "切换局域网配对失败");
    } finally {
      lanBusy.set(false);
    }
  };

  const applyApiBase = async (value: string | null) => {
    if (apiBaseSaving()) return;
    if (value !== null && !isValidApiBase(value)) {
      apiBaseMsgOk.set(false);
      apiBaseMsg.set("接口地址格式不对：请填 http:// 或 https:// 开头的完整地址，例如 http://192.168.1.20:8788");
      return;
    }
    apiBaseSaving.set(true);
    apiBaseMsg.set(null);
    try {
      const result = await saveVerifiedConnection(
        { base: value, key: API_KEY.trim(), saveKey: false },
        {
          onSaved: async () => {
            apiBaseDraft.set(API_BASE);
            resetRefreshCaches();
            await refresh();
          },
        },
      );
      if (!result.ok) {
        apiBaseMsgOk.set(false);
        apiBaseMsg.set(`未保存（探测未通过）：${result.error ?? "目标服务不可达"}`);
        return;
      }
      apiBaseMsgOk.set(!result.probeError);
      if (value === null) {
        apiBaseMsg.set(
          !result.probeError
            ? "已恢复默认本机地址并立即重连。"
            : `已恢复默认本机地址，但默认服务暂未响应：${result.probeError ?? "请点「重新连接」重试"}`,
        );
      } else {
        apiBaseMsg.set(`已验证连通并记住新地址：${API_BASE}`);
      }
    } catch (e) {
      apiBaseMsgOk.set(false);
      apiBaseMsg.set(e instanceof Error ? e.message : "保存接口地址失败");
    } finally {
      apiBaseSaving.set(false);
    }
  };

  const applyApiKey = async (clear = false) => {
    if (apiKeySaving()) return;
    const next = clear ? "" : apiKeyDraft().trim();
    apiKeySaving.set(true);
    apiKeyMsg.set(null);
    try {
      if (clear) {
        // 清除本地密钥始终允许（避免服务端仍要求密钥时把用户锁死在本页），清除后用无密钥探测如实反馈
        await setApiKey(null);
        apiKeyDraft.set("");
        resetRefreshCaches();
        const probe = await probeBackend(API_BASE, "");
        await refresh();
        apiKeyMsgOk.set(probe.ok);
        apiKeyMsg.set(
          probe.ok
            ? "已清除访问密钥，恢复本机免密钥直连。"
            : "已清除本机访问密钥；当前服务仍要求密钥，请重新填写有效密钥。",
        );
        return;
      }
      const result = await saveVerifiedConnection(
        { base: API_BASE, key: next, saveKey: true },
        {
          onSaved: async () => {
            resetRefreshCaches();
            await refresh();
          },
        },
      );
      if (!result.ok) {
        apiKeyMsgOk.set(false);
        apiKeyMsg.set(`未保存密钥（验证未通过）：${result.error ?? "连接失败"}`);
        return;
      }
      apiKeyDraft.set(next);
      apiKeyMsgOk.set(true);
      apiKeyMsg.set("访问密钥已验证并保存，后续请求会自动携带 x-api-key。");
    } catch (e) {
      apiKeyMsgOk.set(false);
      apiKeyMsg.set(e instanceof Error ? e.message : "保存访问密钥失败");
    } finally {
      apiKeySaving.set(false);
    }
  };

  const pastePairingString = async () => {
    if (apiKeySaving()) return;
    const clip = await Clipboard.readText().catch(() => "");
    const parsed = parsePairingText(clip);
    if (!parsed || !parsed.key) {
      apiKeyMsgOk.set(false);
      apiKeyMsg.set("剪贴板里没识别到完整的配对串：请让负责人点「复制邀请信息」或「复制配对」后把整段文字发给你。");
      return;
    }
    apiKeySaving.set(true);
    apiKeyMsg.set(null);
    try {
      const result = await saveVerifiedConnection(
        { base: parsed.base, key: parsed.key },
        {
          onSaved: async () => {
            resetRefreshCaches();
            await refreshCollabState();
            await refresh();
          },
        },
      );
      if (!result.ok) {
        apiKeyMsgOk.set(false);
        apiKeyMsg.set(`未连接（探测未通过）：${result.error ?? "目标服务不可达"}`);
        return;
      }
      apiBaseDraft.set(API_BASE);
      apiKeyDraft.set(parsed.key);
      apiKeyMsgOk.set(true);
      apiKeyMsg.set(parsed.key.startsWith("sbt_") ? "已识别成员邀请配对串，按你的角色加入对应空间。" : "已从配对串自动填入地址与密钥并完成连接。");
    } catch (e) {
      apiKeyMsgOk.set(false);
      apiKeyMsg.set(e instanceof Error ? e.message : "配对连接失败");
    } finally {
      apiKeySaving.set(false);
    }
  };

  const copyLanAddress = () => {
    const fallbackUrl = lanAccess()?.urls?.[0] ?? lanAccess()?.bonjourUrl ?? apiBaseDraft();
    void (async () => {
      let url = fallbackUrl;
      let fullKey = lanIssuedKey();
      try {
        const pair = await fetchLanPairing();
        lanAccess.set(pair.remoteAccess);
        url = pair.remoteAccess.urls?.[0] ?? pair.remoteAccess.bonjourUrl ?? fallbackUrl;
        if (pair.apiKey) fullKey = pair.apiKey;
      } catch {
        // 旧后端不支持回环读取完整密钥时退化为已保存的本次密钥或仅地址
      }
      const text = formatPairingText(url, fullKey);
      try {
        await Clipboard.writeText(text);
        apiBaseMsgOk.set(true);
        apiBaseMsg.set(
          fullKey
            ? "已复制完整配对信息（地址+密钥），在手机上打开「连接 Mac 服务」点「粘贴配对信息」即可自动填入并连接。"
            : `已复制地址：${url}；访问密钥请从手机连接页手动输入。`,
        );
      } catch {
        apiBaseMsgOk.set(false);
        apiBaseMsg.set(`复制到剪贴板失败，可手动填入：${url}`);
      }
    })();
  };

  const testFeedback = () => {
    switch (testState()) {
      case "sending":
        return "正在发送测试横幅…";
      case "sent":
        return "已发出测试横幅，请留意屏幕右上角（若被专注模式收纳，可在系统通知中心查看）。";
      case "denied":
        return "系统通知权限未开启，测试横幅发不出来；点右侧按钮开启后再试。";
      case "unsupported":
        return "当前运行环境不支持系统横幅通知。";
      case "failed":
        return "测试横幅发送失败，请确认应用已签名安装后重试。";
      default:
        return "";
    }
  };

  const refreshNotif = async () => {
    try {
      notifPerm.set(await Notifications.permission());
    } catch {
      notifPerm.set("unsupported");
    }
  };
  effect(() => {
    if (settingsOpen()) {
      void refreshNotif();
      if (isCollabOwner()) void loadLanAccess();
    }
  });

  const statusText = () =>
    connection() === "online" ? "已连接" : connection() === "offline" ? "未连接" : "连接中…";
  const permLabel = () => {
    switch (notifPerm()) {
      case "granted":
        return "已授权";
      case "denied":
        return "已在系统设置关闭";
      case "default":
        return "尚未决定";
      case "unsupported":
        return "当前环境不支持系统通知";
      default:
        return "读取中…";
    }
  };

  const lanSwitchRow = (
    <View testID="settings-lan-card">
      <SettingRow
        label="允许局域网设备连接"
        tip="开启后同一 Wi-Fi 下的手机可发现并连接这台 Mac；外网建议走 Tailscale"
        ctrl={
          <SettingsSwitch
            testID="settings-lan-toggle"
            accessibilityLabel="允许局域网设备连接开关"
            checked={lanAccess()?.enabled ?? false}
            disabled={lanBusy() || lanAccess() === null}
            onChange={() => void setLanEnabled(!lanAccess()?.enabled)}
          />
        }
      />
      <If when={lanAccess()?.enabled}>
        <SettingRow
          label="配对地址"
          ctrl={
            <>
              <Text testID="settings-lan-hint" class="max-w-[210px] truncate text-small text-foreground" style={{ fontFamily: MONO }}>
                {lanAccess()?.urls?.[0] ?? lanAccess()?.bonjourUrl ?? apiBaseDraft()}
              </Text>
              <Button testID="settings-lan-fill" label="填入上方" variant="ghost" size="sm" onPress={() => apiBaseDraft.set(lanAccess()?.urls?.[0] ?? lanAccess()?.bonjourUrl ?? apiBaseDraft())} />
              <Button testID="settings-lan-copy" label="复制配对" variant="secondary" size="sm" onPress={copyLanAddress} />
              <Button testID="settings-lan-rotate" label="轮换密钥" variant="ghost" size="sm" disabled={lanBusy()} onPress={() => void setLanEnabled(true, true)} />
            </>
          }
        />
      </If>
      <If when={lanMsg() !== null}>
        <View class="border-t border-border/40 px-3.5 py-2">
          <Text testID="settings-lan-message" class="text-caption leading-snug text-muted-foreground">{lanMsg() ?? ""}</Text>
        </View>
      </If>
    </View>
  );

  return (
    <View class="gap-3.5 px-5 py-4">
      <GroupSection title="服务与设备连接" cardTestID="settings-general-first-card">
        <View class="min-h-[38px] flex-row items-center justify-between gap-3 px-3.5 py-2">
          <View class="min-w-0 flex-1 gap-0.5">
            <View class="flex-row items-center gap-1.5">
              <Text class="text-small text-foreground">接口地址</Text>
              <View class={`size-1.5 rounded-full ${connection() === "online" ? "bg-done" : connection() === "offline" ? "bg-failed" : "bg-faint"}`} />
              <Text class={`text-caption ${connection() === "online" ? "text-done" : "text-muted-foreground"}`}>{statusText()}</Text>
            </View>
          </View>
          <View class="shrink-0 flex-row items-center gap-1.5">
            <Input
              testID="settings-api-base-input"
              value={apiBaseDraft()}
              onChange={({ value }) => apiBaseDraft.set(value)}
              placeholder="http://127.0.0.1:8788"
              class={`${ROW_INPUT} w-[205px]`}
              style={{ fontFamily: MONO }}
            />
            <Button testID="settings-api-base-save" label={apiBaseSaving() ? "连接中…" : "保存"} variant="secondary" size="sm" disabled={apiBaseSaving()} onPress={() => void applyApiBase(apiBaseDraft())} />
            <Button testID="settings-reconnect" label={syncing() ? "…" : "重连"} variant="ghost" size="sm" disabled={syncing()} onPress={() => { syncing.set(true); void refresh().finally(() => syncing.set(false)); }} />
            <Button testID="settings-api-base-reset" label="默认" variant="ghost" size="sm" disabled={apiBaseSaving()} onPress={() => void applyApiBase(null)} />
          </View>
        </View>
        <If when={apiBaseMsg() !== null}>
          <View class="border-t border-border/40 px-3.5 py-1.5">
            <Text class={`text-caption ${apiBaseMsgOk() ? "text-muted-foreground" : "text-destructive"}`}>{apiBaseMsg()}</Text>
          </View>
        </If>
        <SettingRow
          label="访问密钥"
          tip="支持负责人访问密钥或 sbt_ 开头的成员令牌；也可直接粘贴邀请配对串"
          ctrl={
            <>
              <Input
                testID="settings-api-key-input"
                masked
                value={apiKeyDraft()}
                onChange={({ value }) => apiKeyDraft.set(value)}
                placeholder="负责人密钥或 sbt_ 成员令牌"
                autoComplete="off"
                class={`${ROW_INPUT} w-[190px]`}
              />
              <Button testID="settings-api-key-save" label={apiKeySaving() ? "验证中…" : "验证"} variant="secondary" size="sm" disabled={apiKeySaving()} onPress={() => void applyApiKey(false)} />
              <Button testID="settings-api-key-clear" label="清除" variant="ghost" size="sm" disabled={apiKeySaving()} onPress={() => void applyApiKey(true)} />
              <Button testID="settings-pair-paste" label="粘贴配对" variant="ghost" size="sm" disabled={apiKeySaving()} onPress={() => void pastePairingString()} />
            </>
          }
        />
        <If when={apiKeyMsg() !== null}>
          <View class="border-t border-border/40 px-3.5 py-1.5">
            <Text class={`text-caption leading-snug ${apiKeyMsgOk() ? "text-muted-foreground" : "text-destructive"}`}>{apiKeyMsg()}</Text>
          </View>
        </If>
        <If when={authError() !== null}>
          <View class="border-t border-border/40 px-3.5 py-1.5">
            <Text testID="settings-auth-error-hint" class="text-caption leading-snug text-destructive">{`当前凭据未通过验证：${authError() ?? ""}。可重新填写成员令牌或访问密钥。`}</Text>
          </View>
        </If>
        <If when={isCollabOwner()}>{lanSwitchRow}</If>
      </GroupSection>

      <GroupSection
        title="通知与推送"
        cardTestID="settings-notif-card"
        action={
          <Text class={`text-caption ${notificationPrefsError() !== null ? "text-destructive" : "text-muted-foreground"}`}>
            {notificationPrefsSaving() ? "保存中…" : notificationPrefsError() !== null ? "保存失败" : settingsHydrated() ? "已自动保存" : "读取中…"}
          </Text>
        }
      >
        <SettingRow
          divider={false}
          label="桌面横幅提醒"
          sub={`macOS 系统权限：${permLabel()}`}
          ctrl={
            <>
              <SettingsSwitch testID="settings-notif-enabled" accessibilityLabel="应用内桌面横幅开关" checked={notificationPrefs().enabled} onChange={() => setNotificationEnabled(!notificationPrefs().enabled)} />
              <Button
                testID="settings-notif-test"
                label={testState() === "sending" ? "发送中…" : "测试"}
                variant="secondary"
                size="sm"
                disabled={testState() === "sending"}
                onPress={() => {
                  testState.set("sending");
                  void sendTestNotification().then((r) => { testState.set(r); void refreshNotif(); });
                }}
              />
              <If when={notifPerm() === "default"}>
                <Button testID="settings-notif-request" label="授权通知" variant="secondary" size="sm" onPress={() => { void Notifications.requestPermission().then(() => refreshNotif()).catch(() => {}); }} />
              </If>
              <If when={notifPerm() === "denied"}>
                <Button testID="settings-notif-open" label="去系统设置开启" variant="secondary" size="sm" onPress={() => { void openUrl("x-apple.systempreferences:com.apple.preference.notifications").catch(() => {}); }} />
              </If>
              <If when={notifPerm() === "granted"}>
                <Button testID="settings-notif-open" label="系统通知设置" variant="ghost" size="sm" onPress={() => { void openUrl("x-apple.systempreferences:com.apple.preference.notifications").catch(() => {}); }} />
              </If>
            </>
          }
        />
        <If when={testState() !== ""}>
          <View class="border-t border-border/40 px-3.5 py-1.5">
            <Text testID="notif-test-feedback" class={`text-caption leading-snug ${testState() === "sent" || testState() === "sending" ? "text-signal-ink" : "text-muted-foreground"}`}>{testFeedback()}</Text>
          </View>
        </If>
        <SettingRow
          label="提醒范围"
          ctrl={
            <Segmented
              items={[
                { id: "all", label: "待批准与完成", testID: "notif-scope-all" },
                { id: "approval", label: "仅待批准", testID: "notif-scope-approval" },
                { id: "attention", label: "待批准与失败", testID: "notif-scope-attention" },
              ]}
              selected={notificationPrefs().scope}
              disabled={!notificationPrefs().enabled}
              onSelect={(id) => setNotificationScope(id as "all" | "approval" | "attention")}
            />
          }
        />
        <View testID="settings-remote-notify-card">
          <SettingRow
            label="远程推送"
            tip="支持 Bark、企业微信群机器人或通用 Webhook，关闭窗口后也能收到；开启后在此展开地址与推送时机"
            ctrl={
              <>
                {remoteNotifySaving() || remoteNotifyDirty() ? (
                  <Text class="text-caption text-muted-foreground">{remoteNotifySaving() ? "保存中…" : "未保存"}</Text>
                ) : null}
                <SettingsSwitch
                  testID="remote-notify-enabled"
                  accessibilityLabel="启用远程推送开关"
                  checked={remoteNotify().enabled}
                  onChange={() => void toggleRemoteNotifyEnabled(!remoteNotify().enabled)}
                />
              </>
            }
          />
          <If when={remoteNotify().enabled}>
            <View class="gap-2 border-t border-border/40 bg-secondary/20 px-3.5 py-2.5">
              <Input testID="remote-bark-input" value={remoteNotify().barkUrl} onChange={({ value }) => setRemoteDraft({ barkUrl: value })} placeholder="Bark 地址：https://api.day.app/你的key" class={FIELD} />
              <Input testID="remote-wechat-input" value={remoteNotify().wechatWebhook} onChange={({ value }) => setRemoteDraft({ wechatWebhook: value })} placeholder="企业微信群机器人 Webhook（可选）" class={FIELD} />
              <Input testID="remote-webhook-input" value={remoteNotify().webhookUrl} onChange={({ value }) => setRemoteDraft({ webhookUrl: value })} placeholder="通用 Webhook URL，POST JSON（可选）" class={FIELD} />
            </View>
            <SettingRow
              label="推送时机"
              ctrl={
                <Segmented
                  items={[
                    { id: "attention", label: "仅待批准与失败", testID: "remote-events-attention" },
                    { id: "all", label: "包含任务完成", testID: "remote-events-all" },
                  ]}
                  selected={remoteNotify().events}
                  onSelect={(id) => setRemoteDraft({ events: id as "attention" | "all" })}
                />
              }
            />
            <View class="flex-row items-center justify-end gap-2 border-t border-border/40 px-3.5 py-2">
              <Button testID="remote-notify-test" label={remotePushTesting() ? "发送中…" : "发送测试推送"} variant="secondary" size="sm" disabled={remotePushTesting()} onPress={() => void testRemotePush(remoteNotify())} />
              <Button variant="primary" testID="remote-notify-save" label={remoteNotifySaving() ? "保存中…" : "保存推送配置"} size="sm" disabled={remoteNotifySaving()} onPress={() => void saveRemoteNotify(remoteNotify())} />
            </View>
          </If>
          <If when={remotePushTestResult() !== null}>
            <View class="border-t border-border/40 px-3.5 py-2">
              <Text testID="remote-test-feedback" class={`text-caption leading-snug ${remotePushTestOk() ? "text-done" : "text-destructive"}`}>{remotePushTestResult() ?? ""}</Text>
            </View>
          </If>
          <If when={remoteNotifyError() !== null || notificationPrefsError() !== null}>
            <View class="border-t border-border/40 px-3.5 py-2">
              <If when={remoteNotifyError() !== null}>
                <Text testID="remote-notify-error" class="text-caption text-destructive">{remoteNotifyError() ?? ""}</Text>
              </If>
              <If when={notificationPrefsError() !== null}>
                <Text testID="notification-prefs-error" class="text-caption text-destructive">{notificationPrefsError() ?? ""}</Text>
              </If>
            </View>
          </If>
        </View>
      </GroupSection>

      <FeishuCard />

      <TelegramCard />

      <GroupSection title="通用">
        <SettingRow
          divider={false}
          label="右缘常驻助手"
          ctrl={<SettingsSwitch testID="settings-edge-companion-switch" accessibilityLabel="右缘常驻助手开关" checked={edgeEnabled()} onChange={() => void setEdgeEnabled(!edgeEnabled())} />}
        />
        <SettingRow
          label="权限放权与审批规则"
          ctrl={
            <>
              <Button testID="settings-open-governance" label="打开治理页" variant="ghost" size="sm" onPress={() => { closeSettings(); openGovernance(); }} />
            </>
          }
        />
        <SettingRow
          label="自动检查更新"
          titleSuffix={<Text class="text-caption text-muted-foreground">v{shellInfo().version || "0.0.11"}</Text>}
          ctrl={
            <>
              <Button testID="settings-update-check" label={updateChecking() ? "检查中…" : "检查更新…"} variant="secondary" size="sm" disabled={updateChecking()} onPress={() => void checkAppUpdate()} />
              <SettingsSwitch testID="settings-auto-update-switch" accessibilityLabel="自动检查更新开关" checked={autoCheckUpdates()} onChange={() => void setAutoCheckUpdates(!autoCheckUpdates())} />
            </>
          }
        />
        <If when={updateMessage() !== null}>
          <View class="border-t border-border/40 px-3.5 py-1.5">
            <Text testID="settings-update-message" class="text-caption leading-snug text-muted-foreground">{updateMessage() ?? ""}</Text>
          </View>
        </If>
        <If when={updateState().phase === "ready" && updateState().notice !== null}>
          <View class="border-t border-border/40 px-3.5 py-1.5">
            <Text testID="settings-update-armed-note" class="text-caption text-signal">{updateState().notice ?? ""}</Text>
          </View>
        </If>
        <SettingRow
          label="键盘快捷键"
          ctrl={
            <Button testID="settings-shortcuts-toggle" label={shortcutsOpen() ? "收起" : "查看快捷键…"} variant="secondary" size="sm" onPress={() => shortcutsOpen.set(!shortcutsOpen())} />
          }
        />
        <If when={shortcutsOpen()}>
          <View class="flex-row flex-wrap gap-x-5 gap-y-2 border-t border-border/40 bg-secondary/20 px-3.5 py-2.5">
            <Each of={SHORTCUTS} key={(s) => s.label}>
              {(s) => (
                <View class="w-[270px] flex-row items-center justify-between gap-2 py-0.5">
                  <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">{s().label}</Text>
                  <Kbd label={s().keys} />
                </View>
              )}
            </Each>
          </View>
        </If>
      </GroupSection>
    </View>
  );
}
