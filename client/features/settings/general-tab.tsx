import { Clipboard, Notifications, Text, View, effect, keymap, openUrl, signal } from "nsh";
import { Input, Switch } from "nsh/base";
import { shellInfo } from "nsh/updater";
import { autoCheckUpdates, checkManualUpdate, setAutoCheckUpdates, updateState } from "../update/update-controller";
import { edgeEnabled, setEdgeEnabled } from "../edge/edge-state";
import { API_BASE, API_KEY, DEFAULT_API_BASE, fetchLanPairing, fetchRemoteAccess, isValidApiBase, probeBackend, setApiBase, setApiKey, updateRemoteAccess, type RemoteAccessDto } from "../core/api";
import { formatPairingText, parsePairingText } from "../core/pairing";
import { saveVerifiedConnection } from "../core/connection-profile";
import { refreshCollabState } from "../state/collab";
import { remoteNotify, remoteNotifyDirty, remoteNotifyError, remoteNotifySaving, remotePushTestOk, remotePushTestResult, remotePushTesting, saveRemoteNotify, setRemoteDraft, testRemotePush, toggleRemoteNotifyEnabled } from "../state/remote-push";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere";
import { Button } from "../../ui/button";
import { Kbd } from "../../ui/kbd";
import { MONO } from "../../ui/foundation/type";
import { sendTestNotification, settingsHydrated, type TestNotificationResult, authError, closeSettings, connection, isCollabOwner, notificationPrefs, notificationPrefsError, notificationPrefsSaving, openGovernance, refresh, resetRefreshCaches, setNotificationEnabled, setNotificationScope, settingsOpen } from "../state/store";
import { FIELD, ChoiceChip } from "./shared";

const SHORTCUTS: Array<{ label: string; keys: string }> = [
  { label: "快捷派活", keys: keymap.label("shift+mod+space") },
  { label: "命令面板", keys: keymap.label("mod+k") },
  { label: "打开设置", keys: keymap.label("mod+,") },
  { label: "聚焦派活框", keys: keymap.label("mod+shift+k") },
  { label: "搜索任务", keys: keymap.label("mod+f") },
  { label: "筛选全部 / 待批 / 进行 / 结束", keys: `${keymap.label("mod+1")}–4` },
  { label: "批准当前任务", keys: keymap.label("mod+enter") },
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
  const currentBase = signal(API_BASE);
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
            currentBase.set(API_BASE);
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
      currentBase.set(API_BASE);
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

  return (
    <View class="gap-3.5 px-6 py-4">
      <View class="gap-2.5 rounded-[20px] border border-border/60 bg-card p-4" style={{ boxShadow: SHADOW_CARD }}>
        <Text class="text-body font-semibold text-foreground">服务连接</Text>
        <View class="flex-row items-center gap-2.5 border-b border-border/50 pb-2.5">
          <Text class="w-24 text-small text-muted-foreground">本地服务</Text>
          <View class={`size-2 rounded-full ${connection() === "online" ? "bg-done" : connection() === "offline" ? "bg-failed" : "bg-faint"}`} />
          <Text class="text-small font-medium text-foreground">{statusText()}</Text>
          <View class="flex-1" />
          <Button
            testID="settings-reconnect"
            label={syncing() ? "重连中…" : "重新连接"}
            variant="secondary"
            size="sm"
            disabled={syncing()}
            onPress={() => {
              syncing.set(true);
              void refresh().finally(() => syncing.set(false));
            }}
          />
        </View>
        <View class="flex-row items-center gap-2.5">
          <Text class="w-24 shrink-0 text-small text-muted-foreground">接口地址</Text>
          <Text testID="settings-api-base" class="min-w-0 flex-1 truncate text-caption text-muted-foreground" style={{ fontFamily: MONO }}>
            {currentBase()}
          </Text>
        </View>
        <View class="gap-1.5 rounded-xl bg-background/50 px-3 py-2">
          <View class="flex-row items-center gap-2">
            <View class="min-w-0 flex-1">
              <Input
                testID="settings-api-base-input"
                value={apiBaseDraft()}
                onChange={({ value }) => apiBaseDraft.set(value)}
                placeholder="http://127.0.0.1:8788 或局域网 IP"
                class={FIELD}
              />
            </View>
            <View class="shrink-0 flex-row items-center gap-1.5">
              <Button
                testID="settings-api-base-save"
                label={apiBaseSaving() ? "连接中…" : "保存并重连"}
                size="sm"
                disabled={apiBaseSaving()}
                onPress={() => void applyApiBase(apiBaseDraft())}
              />
              <Button
                testID="settings-api-base-reset"
                label="恢复默认"
                variant="ghost"
                size="sm"
                disabled={apiBaseSaving()}
                onPress={() => void applyApiBase(null)}
              />
            </View>
          </View>
          <Text class={`text-caption leading-snug ${apiBaseMsg() !== null && !apiBaseMsgOk() ? "text-destructive" : "text-faint"}`}>
            {apiBaseMsg() ?? "保存前会先真实探测目标服务，连不上不会写入配置；手机/局域网连接需配合下方访问密钥。"}
          </Text>
          <If when={isCollabOwner()}>
          <View class="gap-2 border-t border-border/50 pt-2.5" testID="settings-lan-card">
            <View class="flex-row items-center gap-2">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-small font-medium text-foreground">手机局域网配对</Text>
                <Text class="text-caption text-muted-foreground">
                  {lanAccess()?.enabled ? "已开放局域网访问，所有请求都要求配对密钥" : "默认仅本机回环可访问，开启后才会监听局域网"}
                </Text>
              </View>
              <Button
                testID="settings-lan-toggle"
                label={lanBusy() ? "切换中…" : lanAccess()?.enabled ? "关闭局域网" : "开启局域网"}
                variant={lanAccess()?.enabled ? "secondary" : "primary"}
                size="sm"
                disabled={lanBusy() || lanAccess() === null}
                onPress={() => void setLanEnabled(!lanAccess()?.enabled)}
              />
            </View>
            <View class="flex-row items-center gap-2">
              <Text testID="settings-lan-hint" class="min-w-0 flex-1 truncate text-caption text-muted-foreground" style={{ fontFamily: MONO }}>
                {lanAccess()?.urls?.[0] ?? lanAccess()?.bonjourUrl ?? "开启后自动检测本机局域网地址"}
              </Text>
              <Button
                testID="settings-lan-fill"
                label="填入"
                variant="ghost"
                size="sm"
                onPress={() => apiBaseDraft.set(lanAccess()?.urls?.[0] ?? lanAccess()?.bonjourUrl ?? apiBaseDraft())}
              />
              <Button testID="settings-lan-copy" label="复制配对" variant="ghost" size="sm" onPress={copyLanAddress} />
            </View>
            <If when={lanAccess()?.enabled}>
              <View class="flex-row items-center gap-2">
                <Text class="min-w-0 flex-1 text-caption text-faint">密钥只保存在本机，接口仅回显 {lanAccess()?.preview ?? ""}；外网建议使用 Tailscale，不要直接暴露公网端口。</Text>
                <Button testID="settings-lan-rotate" label="轮换密钥" variant="ghost" size="sm" disabled={lanBusy()} onPress={() => void setLanEnabled(true, true)} />
              </View>
            </If>
            <If when={lanMsg() !== null}>
              <Text testID="settings-lan-message" class="text-caption leading-snug text-muted-foreground">{lanMsg() ?? ""}</Text>
            </If>
          </View>
          </If>
        </View>
        <View class="gap-1.5 rounded-xl bg-background/50 px-3 py-2">
          <View class="flex-row items-center gap-2">
            <Text class="w-24 shrink-0 text-small text-muted-foreground">访问密钥</Text>
            <View class="min-w-0 flex-1">
              <Input
                testID="settings-api-key-input"
                value={apiKeyDraft()}
                onChange={({ value }) => apiKeyDraft.set(value)}
                placeholder="可选：后端配置 API_KEY 后在此填写"
                autoComplete="off"
                class={FIELD}
              />
            </View>
            <View class="shrink-0 flex-row items-center gap-1.5">
              <Button
                testID="settings-api-key-save"
                label={apiKeySaving() ? "验证中…" : "验证并保存"}
                size="sm"
                variant="secondary"
                disabled={apiKeySaving()}
                onPress={() => void applyApiKey(false)}
              />
              <Button
                testID="settings-api-key-clear"
                label="清除"
                variant="ghost"
                size="sm"
                disabled={apiKeySaving()}
                onPress={() => void applyApiKey(true)}
              />
            </View>
          </View>
          <Text class={`text-caption leading-snug ${apiKeyMsg() !== null && !apiKeyMsgOk() ? "text-destructive" : "text-faint"}`}>
            {apiKeyMsg() ?? "手机或远程客户端的接口地址和访问密钥必须与这台 Mac 的局域网配对设置一致；也可直接粘贴负责人发给你的成员令牌（sbt_…）。"}
          </Text>
          <If when={authError() !== null}>
            <Text testID="settings-auth-error-hint" class="text-caption leading-snug text-destructive">{`当前凭据未通过验证：${authError() ?? ""}。可重新填写成员令牌或访问密钥。`}</Text>
          </If>
          <View class="flex-row items-center justify-between pt-0.5">
            <Text class="text-caption text-faint">收到负责人发的整段「邀请配对串」？不用拆开抄地址和令牌</Text>
            <Button
              testID="settings-pair-paste"
              label={apiKeySaving() ? "连接中…" : "粘贴邀请配对串"}
              variant="secondary"
              size="xs"
              disabled={apiKeySaving()}
              onPress={() => void pastePairingString()}
            />
          </View>
        </View>
        <View class="gap-2.5 border-t border-border/50 pt-2.5" testID="settings-update-card">
          <View class="flex-row items-center gap-2">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-small font-medium text-foreground">应用更新</Text>
              <Text class="text-caption text-muted-foreground">当前版本 {shellInfo().version ?? "开发运行"} · 公开更新源 migoric.github.io，Ed25519 签名与哈希校验、断点续传</Text>
            </View>
            <Button
              testID="settings-update-check"
              label={updateChecking() ? "检查中…" : "检查更新"}
              variant="secondary"
              size="sm"
              disabled={updateChecking()}
              onPress={() => void checkAppUpdate()}
            />
          </View>
          <View class="flex-row items-center gap-3 rounded-xl bg-background/50 px-3 py-2">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-caption font-medium text-foreground">自动检查更新</Text>
              <Text class="text-caption text-muted-foreground">启动后及每 24 小时后台静默检查，发现新版本用中文面板提醒，可跳过指定版本</Text>
            </View>
            <Switch
              testID="settings-auto-update-switch"
              accessibilityLabel="自动检查更新开关"
              checked={autoCheckUpdates()}
              onChange={() => void setAutoCheckUpdates(!autoCheckUpdates())}
              class="shrink-0"
              trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
              thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
              thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }}
            />
          </View>
          <If when={updateMessage() !== null}>
            <Text testID="settings-update-message" class="text-caption text-muted-foreground">{updateMessage() ?? ""}</Text>
          </If>
          <View class="flex-row items-center gap-3 rounded-xl bg-background/50 px-3 py-2">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-caption font-medium text-foreground">右缘常驻助手</Text>
              <Text class="text-caption text-muted-foreground">在屏幕右缘挂一颗窄胶囊显示在飞与待批数，点开即可派活、在悬浮卡里直接拍板，不开主窗口</Text>
            </View>
            <Switch
              testID="settings-edge-companion-switch"
              accessibilityLabel="右缘常驻助手开关"
              checked={edgeEnabled()}
              onChange={() => void setEdgeEnabled(!edgeEnabled())}
              class="shrink-0"
              trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
              thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
              thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }}
            />
          </View>
          <If when={updateState().phase === "ready" && updateState().notice !== null}>
            <Text testID="settings-update-armed-note" class="text-caption text-signal">{updateState().notice ?? ""}</Text>
          </If>
        </View>
        <View class="flex-row items-center border-t border-border/50 pt-2.5">
          <Text class="min-w-0 flex-1 text-caption text-muted-foreground">审批放权、长期规矩与执行记录都在「治理」页里管理</Text>
          <Button
            testID="settings-open-governance"
            label="打开治理页"
            variant="ghost"
            size="sm"
            onPress={() => {
              closeSettings();
              openGovernance();
            }}
          />
        </View>
      </View>

      <View class="gap-3 rounded-[20px] border border-border/60 bg-card p-4" style={{ boxShadow: SHADOW_CARD }} testID="settings-notif-card">
        <View class="flex-row items-center gap-3">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-body font-semibold text-foreground">系统通知</Text>
            <Text class="text-caption text-muted-foreground">横幅提醒偏好自动保存，重开 App 沿用</Text>
          </View>
          <Text class={`text-caption ${notificationPrefsError() !== null ? "font-medium text-destructive" : "text-faint"}`}>
            {notificationPrefsSaving() ? "保存中…" : notificationPrefsError() !== null ? "保存失败" : settingsHydrated() ? "已自动保存" : "读取中…"}
          </Text>
        </View>

        <View class="flex-row items-center gap-3 rounded-xl bg-background/50 px-3 py-2.5">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-small font-medium text-foreground">应用内桌面横幅</Text>
            <Text class="text-caption text-muted-foreground">关闭后不再弹横幅，不影响任务执行与图标待批角标</Text>
          </View>
          <Switch
            testID="settings-notif-enabled"
            accessibilityLabel="应用内桌面横幅开关"
            checked={notificationPrefs().enabled}
            onChange={() => setNotificationEnabled(!notificationPrefs().enabled)}
            class="shrink-0"
            trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
            thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
            thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }}
          />
        </View>

        <View class={`gap-2 px-1 ${notificationPrefs().enabled ? "" : "opacity-45"}`}>
          <Text class="text-small font-medium text-foreground">提醒范围</Text>
          <View class="flex-row flex-wrap items-center gap-2">
            <ChoiceChip testID="notif-scope-all" label="待批准与完成" on={notificationPrefs().scope === "all"} onPress={() => setNotificationScope("all")} />
            <ChoiceChip testID="notif-scope-approval" label="仅待批准" on={notificationPrefs().scope === "approval"} onPress={() => setNotificationScope("approval")} />
            <ChoiceChip testID="notif-scope-attention" label="待批准与失败" on={notificationPrefs().scope === "attention"} onPress={() => setNotificationScope("attention")} />
          </View>
        </View>

        <View class="flex-row items-center gap-2 border-t border-border/50 pt-2.5">
          <Text class="min-w-0 flex-1 text-caption text-muted-foreground">macOS 系统权限：{permLabel()}</Text>
          <Button
            testID="settings-notif-test"
            label={testState() === "sending" ? "发送中…" : "测试通知"}
            variant="primary"
            size="sm"
            disabled={testState() === "sending"}
            onPress={() => {
              testState.set("sending");
              void sendTestNotification().then((r) => {
                testState.set(r);
                void refreshNotif();
              });
            }}
          />
          <If when={notifPerm() === "default"}>
            <Button
              testID="settings-notif-request"
              label="授权通知"
              variant="secondary"
              size="sm"
              onPress={() => {
                void Notifications.requestPermission().then(() => refreshNotif()).catch(() => {});
              }}
            />
          </If>
          <If when={notifPerm() === "denied" || notifPerm() === "granted"}>
            <Button
              testID="settings-notif-open"
              label={notifPerm() === "granted" ? "系统通知设置" : "去系统设置开启"}
              variant="secondary"
              size="sm"
              onPress={() => {
                void openUrl("x-apple.systempreferences:com.apple.preference.notifications").catch(() => {});
              }}
            />
          </If>
        </View>
        <If when={testState() !== ""}>
          <Text testID="notif-test-feedback" class={`text-caption leading-snug ${testState() === "sent" || testState() === "sending" ? "text-signal-ink" : "text-muted-foreground"}`}>
            {testFeedback()}
          </Text>
        </If>
        <If when={notificationPrefsError() !== null}>
          <Text testID="notification-prefs-error" class="text-caption text-destructive">{notificationPrefsError() ?? ""}</Text>
        </If>
      </View>

      <View class="gap-3 rounded-[20px] border border-border/60 bg-card p-4" style={{ boxShadow: SHADOW_CARD }} testID="settings-remote-notify-card">
        <View class="flex-row items-center gap-3">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-body font-semibold text-foreground">远程推送（离开 Mac 也能收到）</Text>
            <Text class="text-caption text-muted-foreground">由后端直接发 HTTP 到手机，关掉 SuperBot 窗口也有效</Text>
          </View>
          <Text class={`text-caption ${remoteNotifyError() !== null ? "font-medium text-destructive" : "text-faint"}`}>
            {remoteNotifySaving() ? "保存中…" : remoteNotifyError() !== null ? "保存失败" : remoteNotifyDirty() ? "有未保存修改" : "已保存到本机后端"}
          </Text>
        </View>

        <View class="flex-row items-center gap-3 rounded-xl bg-background/50 px-3 py-2.5">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-small font-medium text-foreground">启用远程推送</Text>
            <Text class="text-caption text-muted-foreground">手机装好 Bark（iPhone）或建好企业微信群机器人，把地址粘到下面即可</Text>
          </View>
          <Switch
            testID="remote-notify-enabled"
            accessibilityLabel="启用远程推送开关"
            checked={remoteNotify().enabled}
            onChange={() => void toggleRemoteNotifyEnabled(!remoteNotify().enabled)}
            class="shrink-0"
            trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
            thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
            thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }}
          />
        </View>

        <View class={`gap-2 ${remoteNotify().enabled ? "" : "opacity-60"}`}>
          <Input
            testID="remote-bark-input"
            value={remoteNotify().barkUrl}
            onChange={({ value }) => setRemoteDraft({ barkUrl: value })}
            placeholder="Bark 地址：https://api.day.app/你的key"
            class={FIELD}
          />
          <Input
            testID="remote-wechat-input"
            value={remoteNotify().wechatWebhook}
            onChange={({ value }) => setRemoteDraft({ wechatWebhook: value })}
            placeholder="企业微信群机器人 Webhook（可选）"
            class={FIELD}
          />
          <Input
            testID="remote-webhook-input"
            value={remoteNotify().webhookUrl}
            onChange={({ value }) => setRemoteDraft({ webhookUrl: value })}
            placeholder="通用 Webhook URL，POST JSON（可选）"
            class={FIELD}
          />
        </View>

        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="mr-1 text-small text-muted-foreground">推送时机</Text>
          <ChoiceChip
            testID="remote-events-attention"
            label="L2 仅待批准与失败"
            on={remoteNotify().events === "attention"}
            onPress={() => setRemoteDraft({ events: "attention" })}
          />
          <ChoiceChip
            testID="remote-events-all"
            label="L2 含完成也推"
            on={remoteNotify().events === "all"}
            onPress={() => setRemoteDraft({ events: "all" })}
          />
        </View>
        <Text class="text-caption leading-snug text-faint">
          三级门控：L0 静默任务仅常规完成只归档不打扰（待审批与失败仍会走 L2 提醒，避免漏拍板）；L1 常规完成只更新看板（按上方应用内通知范围提醒）；L2 才发 Bark/企微/Webhook。推送统一为 ≤450 字结论先行的短汇报。锁屏/后台提醒依赖 Bark（苹果推送通道）或企业微信通知权限，并非手机 App 自建常驻后台服务。
        </Text>

        <View class="flex-row items-center gap-2 border-t border-border/50 pt-2.5">
          <Text class="min-w-0 flex-1 text-caption leading-snug text-faint">「测试推送」用当前草稿真实发一条，不用先保存</Text>
          <Button
            testID="remote-notify-test"
            label={remotePushTesting() ? "发送中…" : "发送测试推送"}
            variant="secondary"
            size="sm"
            disabled={remotePushTesting()}
            onPress={() => void testRemotePush(remoteNotify())}
          />
          <Button
            testID="remote-notify-save"
            label={remoteNotifySaving() ? "保存中…" : "保存推送配置"}
            size="sm"
            disabled={remoteNotifySaving()}
            onPress={() => void saveRemoteNotify(remoteNotify())}
          />
        </View>

        <If when={remotePushTestResult() !== null}>
          <Text testID="remote-test-feedback" class={`text-caption leading-snug ${remotePushTestOk() ? "text-done" : "text-destructive"}`}>
            {remotePushTestResult() ?? ""}
          </Text>
        </If>
        <If when={remoteNotifyError() !== null}>
          <Text testID="remote-notify-error" class="text-caption text-destructive">{remoteNotifyError() ?? ""}</Text>
        </If>
      </View>

      <View class="gap-2.5 rounded-[20px] border border-border/60 bg-card p-4" style={{ boxShadow: SHADOW_CARD }}>
        <Text class="text-body font-semibold text-foreground">键盘快捷键</Text>
        <View class="flex-row flex-wrap gap-x-4 gap-y-1.5">
          <Each of={SHORTCUTS} key={(s) => s.label}>
            {(s) => (
              <View class="w-[232px] flex-row items-center gap-2 py-0">
                <Text class="min-w-0 flex-1 truncate text-small text-muted-foreground">{s().label}</Text>
                <Kbd label={s().keys} />
              </View>
            )}
          </Each>
        </View>
      </View>
    </View>
  );
}
