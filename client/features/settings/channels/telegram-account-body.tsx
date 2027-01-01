/**
 * 通用设置里的「Telegram」通道卡片：
 * - MTProto 个人账号扫码登录（tg://login 二维码），手机 Telegram「设置 → 设备 → 扫描二维码」授权；
 * - 只在「收藏夹（Saved Messages）」收发指令与结果，绝不读取/回复私聊与群聊；
 * - 支持两步验证（2FA）密码输入、密码错误自动重提示、自定义 API 凭据（默认内置桌面端凭据免填写）；
 * - Session String 与密码不回显，退出登录二次确认并注销远端设备授权。
 */
import { Canvas, Text, View, effect } from "nsh";
import { Input } from "nsh/base";
import { SettingRow, SettingsButton as Button, SettingsSwitch } from "../shared";
import { MONO } from "../../../ui/foundation/type";
import { settingsOpen } from "../../state/store";
import {
  telegramAdvancedOpen,
  telegramBusyExtra,
  telegramCustomApiHashInput,
  telegramCustomApiId,
  telegramDirty,
  telegramEnabled,
  telegramLogoutConfirm,
  telegramMsg,
  telegramMsgOk,
  telegramNotify,
  telegramPasswordInput,
  telegramPasswordSubmitting,
  telegramProxyUrl,
  telegramQrOpen,
  telegramQrStarting,
  telegramSaving,
  telegramView,
  cancelTelegramQrScan,
  closeTelegramQrPanel,
  loadTelegramSettings,
  patchTelegramCredentialsDraft,
  patchTelegramCustomHash,
  patchTelegramDraft,
  patchTelegramProxyDraft,
  requestTelegramLogout,
  resetTelegramCredentialsToDefault,
  saveTelegramSettings,
  startTelegramQrScan,
  stopTelegramQrPolling,
  submitTelegramTwoFa,
  toggleTelegramEnabled,
} from "../../state/channels/telegram";

const STATE_TEXT: Record<string, string> = {
  disabled: "未启用",
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  error: "连接失败",
  stopped: "已停止",
};

export function TelegramAccountBody() {
  effect(() => {
    if (settingsOpen()) void loadTelegramSettings();
    else stopTelegramQrPolling(true);
  });

  const qrStatus = () => telegramView()?.qr.status ?? "idle";
  const stateLabel = () => {
    if (telegramView()?.hasSession && qrStatus() === "password") return "待输密码";
    if (!telegramView()?.hasSession && (qrStatus() === "waiting" || qrStatus() === "connecting")) return "待扫码";
    return STATE_TEXT[telegramView()?.state ?? "disabled"] ?? "未启用";
  };
  const stateColor = () => (telegramView()?.state === "connected" ? "text-done" : telegramView()?.state === "error" ? "text-destructive" : "text-muted-foreground");

  return (
      <View testID="telegram-account-body">
        <SettingRow
          divider={false}
          label="Telegram 助手"
          tip="MTProto 个人账号模式：用手机 Telegram 扫码授权这台 Mac。只在「收藏夹（Saved Messages）」与你对话，不读取、也不回复你的任何其他私聊或群聊"
          ctrl={
            <>
              <Text testID="telegram-state-label" class={`text-caption ${stateColor()}`}>{stateLabel()}</Text>
              <SettingsSwitch
                testID="telegram-enabled"
                accessibilityLabel="启用 Telegram 助手"
                checked={telegramEnabled()}
                disabled={telegramSaving()}
                onChange={() => void toggleTelegramEnabled()}
              />
            </>
          }
        />

        <If when={Boolean(telegramView()?.hasSession && !telegramQrOpen())}>
          <SettingRow
            label="已授权账号"
            ctrl={
              <View class="flex-row items-center gap-2.5">
                <Text testID="telegram-account-label" class="text-small font-medium text-foreground">{telegramView()?.accountLabel ?? ""}</Text>
                <If when={Boolean(telegramView()?.accountUsername || telegramView()?.accountPhoneTail)}>
                  <Text class="text-caption text-muted-foreground">{telegramView()?.accountUsername || telegramView()?.accountPhoneTail}</Text>
                </If>
                <Button
                  testID="telegram-logout"
                  label={telegramLogoutConfirm() ? "确认退出并注销？" : "退出登录"}
                  variant={telegramLogoutConfirm() ? "danger" : "ghost"}
                  size="xs"
                  disabled={telegramBusyExtra()}
                  onPress={() => void requestTelegramLogout()}
                />
              </View>
            }
          />
        </If>

        <SettingRow
          label={telegramView()?.hasSession ? "重新扫码授权" : "扫码登录"}
          tip="用手机 Telegram 扫码登录（路径：设置 → 设备 → 扫描二维码）。Telegram 没有 Bot 扫码创建接口，这里走的是与官方桌面端一致的账号授权协议"
          ctrl={
            <Button
              testID="telegram-qr-start"
              label={telegramQrStarting() ? "正在生成…" : telegramView()?.hasSession ? "重新扫码登录" : "扫码登录"}
              variant="secondary"
              size="sm"
              disabled={telegramQrStarting()}
              onPress={() => void startTelegramQrScan()}
            />
          }
        />

        <If when={telegramQrOpen()}>
          <View testID="telegram-qr-panel" class="items-center gap-2.5 border-t border-border/40 bg-secondary/20 px-3.5 py-4">
            <If when={qrStatus() === "waiting" || qrStatus() === "connecting"}>
              <If when={telegramView()?.qr.matrix.length ? true : false}>
                <View class="rounded-md p-2" style={{ backgroundColor: "#ffffff" }}>
                  <Canvas
                    testID="telegram-qr-canvas"
                    style={{ width: 176, height: 176 }}
                    draw={(cx, size) => {
                      const matrix = telegramView()?.qr.matrix ?? [];
                      const n = matrix.length;
                      if (!n) return;
                      cx.fillStyle = "#ffffff";
                      cx.fillRect(0, 0, size.width, size.height);
                      cx.fillStyle = "#111111";
                      const cell = size.width / (n + 8);
                      for (let r = 0; r < n; r++) {
                        const row = matrix[r]!;
                        let c = 0;
                        while (c < n) {
                          if (row[c] !== "1") { c += 1; continue; }
                          let end = c + 1;
                          while (end < n && row[end] === "1") end += 1;
                          cx.fillRect((c + 4) * cell, (r + 4) * cell, (end - c) * cell, cell);
                          c = end;
                        }
                      }
                    }}
                  />
                </View>
              </If>
              <Text testID="telegram-qr-waiting" class="text-small font-medium text-foreground">{telegramView()?.qr.message || "正在生成二维码…"}</Text>
              <Text class="text-caption text-muted-foreground">手机 Telegram → 设置 → 设备 → 扫描二维码</Text>
              <Button testID="telegram-qr-cancel" label="取消" variant="ghost" size="xs" onPress={() => void cancelTelegramQrScan()} />
            </If>

            <If when={qrStatus() === "password"}>
              <Text testID="telegram-qr-password-title" class="text-small font-medium text-foreground">该账号已开启两步验证</Text>
              <If when={telegramView()?.qr.passwordHint ? true : false}>
                <Text class="text-caption text-muted-foreground">密码提示：{telegramView()?.qr.passwordHint}</Text>
              </If>
              <View class="w-full max-w-[300px] gap-2">
                <Input
                  testID="telegram-qr-password"
                  masked
                  value={telegramPasswordInput()}
                  onChange={({ value }) => telegramPasswordInput.set(value)}
                  placeholder="输入 Telegram 两步验证密码"
                  autoComplete="off"
                  class="rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-small text-foreground"
                />
                <Text testID="telegram-qr-password-msg" class={`text-caption leading-snug ${(telegramView()?.qr.message ?? "").includes("不正确") ? "text-destructive" : "text-muted-foreground"}`}>
                  {telegramView()?.qr.message ?? ""}
                </Text>
              </View>
              <View class="flex-row items-center gap-2">
                <Button variant="primary"
                  testID="telegram-qr-password-submit"
                  label={telegramPasswordSubmitting() ? "校验中…" : "确认登录"}
                  size="sm"
                  disabled={!telegramPasswordInput().trim() || telegramPasswordSubmitting()}
                  onPress={() => void submitTelegramTwoFa()}
                />
                <Button testID="telegram-qr-cancel" label="取消" variant="ghost" size="sm" onPress={() => void cancelTelegramQrScan()} />
              </View>
            </If>

            <If when={qrStatus() === "connected"}>
              <Text testID="telegram-qr-connected" class="text-small font-medium text-done">已连接 Telegram（{telegramView()?.accountLabel}）</Text>
              <Button testID="telegram-qr-done" label="完成" variant="secondary" size="sm" onPress={closeTelegramQrPanel} />
            </If>

            <If when={qrStatus() !== "waiting" && qrStatus() !== "connecting" && qrStatus() !== "password" && qrStatus() !== "connected"}>
              <Text testID="telegram-qr-status-msg" class="text-small text-muted-foreground">{telegramView()?.qr.message || "扫码未完成"}</Text>
              <View class="flex-row items-center gap-2">
                <Button testID="telegram-qr-retry" label="重新生成二维码" variant="secondary" size="sm" onPress={() => void startTelegramQrScan()} />
                <Button testID="telegram-qr-close" label="关闭" variant="ghost" size="sm" onPress={closeTelegramQrPanel} />
              </View>
            </If>
          </View>
        </If>

        <SettingRow
          label="审批提醒与结果推送"
          tip="任务等你拍板时发提醒到收藏夹（直接回复该消息写「批准」或「拒绝」即可拍板）；从 Telegram 派出的任务跑完也会把结果推回收藏夹"
          ctrl={
            <SettingsSwitch
              testID="telegram-notify-enabled"
              accessibilityLabel="Telegram 审批提醒与结果推送"
              checked={telegramNotify()}
              onChange={() => { patchTelegramDraft({ notifyEnabled: !telegramNotify() }); }}
            />
          }
        />

        <SettingRow
          label="收藏夹指令"
          tip="在手机 Telegram「收藏夹（Saved Messages）」里直接发文字即可派活；/status 查状态；/approve 任务号 或 /reject 任务号 处理审批"
          ctrl={<Text class="text-caption text-muted-foreground" style={{ fontFamily: MONO }}>/status · /approve · /reject</Text>}
        />

        <SettingRow
          label="自定义 API 凭据"
          tip="默认已内置桌面端公开凭据，扫码即用；若遇到 API 限制，可在 my.telegram.org 申请个人 api_id / api_hash 后在此覆盖（切换凭据后需重新扫码）"
          ctrl={
            <Button
              testID="telegram-custom-toggle"
              label={telegramAdvancedOpen() ? "收起" : telegramView()?.usingCustomCredentials ? "已自定义 · 编辑" : "设置"}
              variant="ghost"
              size="xs"
              onPress={() => telegramAdvancedOpen.set(!telegramAdvancedOpen())}
            />
          }
        />

        <If when={telegramAdvancedOpen()}>
          <View class="gap-2 border-t border-border/40 bg-secondary/20 px-3.5 py-2.5">
            <View class="flex-row items-center gap-2">
              <Text class="w-20 text-caption text-muted-foreground">api_id</Text>
              <Input
                testID="telegram-custom-api-id"
                value={telegramCustomApiId()}
                onChange={({ value }) => patchTelegramCredentialsDraft(value.replace(/[^0-9]/g, ""))}
                placeholder="默认 2040（留空使用内置）"
                autoComplete="off"
                class="flex-1 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-small text-foreground"
              />
            </View>
            <View class="flex-row items-center gap-2">
              <Text class="w-20 text-caption text-muted-foreground">api_hash</Text>
              <Input
                testID="telegram-custom-api-hash"
                masked
                value={telegramCustomApiHashInput()}
                onChange={({ value }) => patchTelegramCustomHash(value)}
                placeholder={telegramView()?.hasCustomApiHash ? `已保存 ${telegramView()?.customApiHashPreview}（留空保持不变）` : "粘贴自定义 api_hash"}
                autoComplete="off"
                class="flex-1 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-small text-foreground"
              />
            </View>
            <View class="flex-row justify-end">
              <Button testID="telegram-reset-credentials" label="恢复内置默认凭据" variant="ghost" size="xs" disabled={telegramSaving()} onPress={() => void resetTelegramCredentialsToDefault()} />
            </View>
          </View>
        </If>

        <SettingRow
          label="网络代理"
          tip="默认留空自动使用 macOS 系统 SOCKS 代理（仅当端口正在监听时）；填 off 强制直连，或填 socks5://127.0.0.1:10808 指定代理。直连不通的网络环境需开启你的代理软件才能扫码登录"
          ctrl={
            <Input
              testID="telegram-proxy-url"
              value={telegramProxyUrl()}
              onChange={({ value }) => patchTelegramProxyDraft(value)}
              placeholder="自动 / socks5://127.0.0.1:10808 / off"
              autoComplete="off"
              class="w-[220px] rounded-md border border-border/60 bg-background px-2.5 py-1 text-small text-foreground"
            />
          }
        />

        <If when={Boolean(telegramView()?.proxyNotice && telegramView()?.state !== "connected")}>
          <View class="border-t border-border/40 px-3.5 py-1.5">
            <Text testID="telegram-proxy-notice" class="text-caption text-muted-foreground leading-snug">{telegramView()?.proxyNotice}</Text>
          </View>
        </If>

        <If when={Boolean(telegramView()?.state === "error" && telegramView()?.detail)}>
          <View class="border-t border-border/40 px-3.5 py-1.5">
            <Text class="text-caption text-destructive">{telegramView()?.detail}</Text>
          </View>
        </If>

        <View class="flex-row items-center justify-end gap-2 border-t border-border/40 px-3.5 py-2">
          {telegramDirty() ? <Text class="text-caption text-muted-foreground">未保存</Text> : null}
          <Button variant="primary" testID="telegram-save" label={telegramSaving() ? "保存中…" : "保存配置"} size="sm" disabled={telegramSaving()} onPress={() => void saveTelegramSettings()} />
        </View>

        <If when={telegramMsg() !== null}>
          <View class="border-t border-border/40 px-3.5 py-2">
            <Text testID="telegram-message" class={`text-caption leading-snug ${telegramMsgOk() ? "text-done" : "text-destructive"}`}>{telegramMsg() ?? ""}</Text>
          </View>
        </If>
      </View>
  );
}
