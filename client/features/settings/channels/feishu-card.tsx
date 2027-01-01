/**
 * 通用设置里的「飞书」通道卡片：
 * - 扫码一键创建：飞书官方 Device Flow，扫码自动建应用（预置权限/事件）+ 自动回填凭据 + 自动绑定扫码人；
 * - 长连接模式（本地主动连飞书，免公网 IP/域名/内网穿透）；
 * - App Secret 掩码不回显；保留手动填写作为兜底。
 */
import { Canvas, Text, View, effect, openUrl } from "nsh";
import { Input } from "nsh/base";
import { GroupSection, Segmented, SettingRow, SettingsButton as Button, SettingsSwitch } from "../shared";
import { MONO } from "../../../ui/foundation/type";
import { settingsOpen } from "../../state/store";
import {
  feishuAppId,
  feishuDirty,
  feishuDomain,
  feishuEnabled,
  feishuMsg,
  feishuMsgOk,
  feishuNotify,
  feishuQr,
  feishuQrOpen,
  feishuQrStarting,
  feishuSaving,
  feishuSecretInput,
  feishuTesting,
  feishuView,
  cancelFeishuQrScan,
  closeFeishuQrPanel,
  loadFeishuSettings,
  patchFeishuDraft,
  rotateFeishuBindCode,
  saveFeishuSettings,
  startFeishuQrScan,
  stopFeishuQrPolling,
  testFeishuDraft,
  unbindFeishuAccount,
  feishuBusyExtra,
} from "../../state/channels/feishu";

const STATE_TEXT: Record<string, string> = {
  disabled: "未启用",
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  error: "连接失败",
  stopped: "已停止",
};

export function FeishuCard() {
  effect(() => {
    if (settingsOpen()) void loadFeishuSettings();
    else stopFeishuQrPolling();
  });

  const stateLabel = () => STATE_TEXT[feishuView()?.state ?? (feishuEnabled() ? "connecting" : "disabled")] ?? "未启用";
  const stateColor = () => (feishuView()?.state === "connected" ? "text-done" : feishuView()?.state === "error" ? "text-destructive" : "text-muted-foreground");

  return (
    <GroupSection title="飞书">
      <View testID="settings-feishu-card">
        <SettingRow
          divider={false}
          label="飞书机器人"
          tip="长连接模式：Mac 主动连飞书，免公网 IP/域名/内网穿透。扫码自动创建应用并完成权限、长连接事件与回调预置"
          ctrl={
            <>
              <Text testID="feishu-state-label" class={`text-caption ${stateColor()}`}>{stateLabel()}</Text>
              <SettingsSwitch
                testID="feishu-enabled"
                accessibilityLabel="启用飞书机器人"
                checked={feishuEnabled()}
                disabled={feishuSaving()}
                onChange={() => void saveFeishuSettings({ enabled: !feishuEnabled() })}
              />
            </>
          }
        />

        <SettingRow
          label="扫码一键接入"
          tip="用手机飞书扫码确认即可自动创建机器人（预置权限与事件回调）、填入凭证并把你自己加入授权白名单，无需手动进后台配置"
          ctrl={
            <Button testID="feishu-qr-start" label={feishuQrStarting() ? "正在生成…" : feishuView()?.appId ? "扫码换绑 / 新建" : "扫码一键创建"} variant="secondary" size="sm" disabled={feishuQrStarting()} onPress={() => void startFeishuQrScan()} />
          }
        />

        <If when={feishuQrOpen()}>
          <View testID="feishu-qr-panel" class="items-center gap-2.5 border-t border-border/40 bg-secondary/20 px-3.5 py-4">
            <If when={feishuQr().status === "waiting" && feishuQr().matrix.length > 0}>
              <View class="rounded-md p-2" style={{ backgroundColor: "#ffffff" }}>
                <Canvas
                  testID="feishu-qr-canvas"
                  style={{ width: 176, height: 176 }}
                  draw={(cx, size) => {
                    const matrix = feishuQr().matrix;
                    const n = matrix.length;
                    if (!n) return;
                    // 固定白底黑块 + 4 模块静区，保证深色主题下也能被飞书识别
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
              <Text testID="feishu-qr-waiting" class="text-small font-medium text-foreground">请用手机飞书扫码并确认创建</Text>
              <View class="flex-row items-center gap-2">
                <Button testID="feishu-qr-browser" label="在浏览器打开" variant="ghost" size="xs" onPress={() => {
                  const u = feishuQr().url;
                  if (u.startsWith("https://")) void openUrl(u).catch(() => {});
                }} />
                <Button testID="feishu-qr-cancel" label="取消" variant="ghost" size="xs" onPress={() => void cancelFeishuQrScan()} />
              </View>
            </If>

            <If when={feishuQr().status === "connected"}>
              <Text testID="feishu-qr-connected" class="text-small font-medium text-done">已连接飞书并绑定本人账号</Text>
              <Button testID="feishu-qr-done" label="完成" variant="secondary" size="sm" onPress={closeFeishuQrPanel} />
            </If>

            <If when={feishuQr().status !== "waiting" && feishuQr().status !== "connected" && feishuQr().status !== "idle"}>
              <Text testID="feishu-qr-status-msg" class="text-small text-muted-foreground">{feishuQr().message || "扫码未完成"}</Text>
              <View class="flex-row items-center gap-2">
                <Button testID="feishu-qr-retry" label="重新生成二维码" variant="secondary" size="sm" onPress={() => void startFeishuQrScan()} />
                <Button testID="feishu-qr-close" label="关闭" variant="ghost" size="sm" onPress={closeFeishuQrPanel} />
              </View>
            </If>
          </View>
        </If>

        <View class="gap-2 border-t border-border/40 bg-secondary/20 px-3.5 py-2.5">
          <Text class="text-caption text-muted-foreground">手动填写凭证</Text>
          <View class="flex-row items-center gap-2">
            <Text class="w-20 text-caption text-muted-foreground">App ID</Text>
            <Input
              testID="feishu-app-id"
              value={feishuAppId()}
              onChange={({ value }) => patchFeishuDraft({ appId: value })}
              placeholder="cli_ 开头的 App ID"
              autoComplete="off"
              class="flex-1 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-small text-foreground"
            />
          </View>
          <View class="flex-row items-center gap-2">
            <Text class="w-20 text-caption text-muted-foreground">App Secret</Text>
            <Input
              testID="feishu-app-secret"
              masked
              value={feishuSecretInput()}
              onChange={({ value }) => { feishuSecretInput.set(value); feishuDirty.set(true); }}
              placeholder={feishuView()?.hasSecret ? `已保存 ${feishuView()?.appSecretPreview}（留空保持不变）` : "粘贴 App Secret"}
              autoComplete="off"
              class="flex-1 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-small text-foreground"
            />
          </View>
        </View>

        <SettingRow
          label="平台"
          ctrl={
            <Segmented
              items={[
                { id: "feishu", label: "飞书", testID: "feishu-domain-feishu" },
                { id: "lark", label: "Lark 海外版", testID: "feishu-domain-lark" },
              ]}
              selected={feishuDomain()}
              onSelect={(id) => patchFeishuDraft({ domain: id as "feishu" | "lark" })}
            />
          }
        />

        <SettingRow
          label="审批卡片与结果推送"
          tip="任务等你拍板时发交互卡片到飞书；从飞书派出的活跑完也会推回结果"
          ctrl={
            <SettingsSwitch
              testID="feishu-notify-enabled"
              accessibilityLabel="飞书审批与结果推送"
              checked={feishuNotify()}
              onChange={() => patchFeishuDraft({ notifyEnabled: !feishuNotify() })}
            />
          }
        />

        <SettingRow
          label="绑定本人飞书"
          tip="在飞书里私聊你的机器人，发送 /bind 口令 即可绑定；群聊中发绑定口令无效，陌生人消息与按钮一律拒绝"
          ctrl={
            <View class="flex-row items-center gap-2">
              <Text class="text-caption text-muted-foreground">已绑 {feishuView()?.boundCount ?? 0} 人</Text>
              <View class="rounded bg-secondary/70 px-2 py-0.5">
                <Text testID="feishu-bind-code" class="text-small font-semibold tracking-wider text-foreground" style={{ fontFamily: MONO }}>{feishuView()?.bindCode ?? "------"}</Text>
              </View>
              <Button testID="feishu-rotate-bind" label="换口令" variant="ghost" size="xs" disabled={feishuBusyExtra()} onPress={() => void rotateFeishuBindCode()} />
            </View>
          }
        />

        <If when={(feishuView()?.allowedOpenIds.length ?? 0) > 0}>
          <View class="flex-row flex-wrap items-center gap-2 border-t border-border/40 px-3.5 py-2">
            <Each of={feishuView()?.allowedOpenIds ?? []} key={(x) => x}>
              {(id) => (
                <View class="flex-row items-center gap-1.5 rounded-md bg-secondary/40 px-2 py-1">
                  <Text class="text-caption text-muted-foreground">…{id().slice(-6)}</Text>
                  <Button testID={`feishu-unbind-${id()}`} label="解绑" variant="ghost" size="xs" onPress={() => void unbindFeishuAccount(id())} />
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={(feishuView()?.detail ?? "") !== "" && feishuView()?.state !== "connected"}>
          <View class="border-t border-border/40 px-3.5 py-1.5">
            <Text class="text-caption text-muted-foreground">{feishuView()?.detail}</Text>
          </View>
        </If>

        <View class="flex-row items-center justify-end gap-2 border-t border-border/40 px-3.5 py-2">
          {feishuDirty() ? <Text class="text-caption text-muted-foreground">未保存</Text> : null}
          <Button testID="feishu-test" label={feishuTesting() ? "测试中…" : "测试连接"} variant="secondary" size="sm" disabled={feishuTesting()} onPress={() => void testFeishuDraft()} />
          <Button variant="primary" testID="feishu-save" label={feishuSaving() ? "保存中…" : "保存并连接"} size="sm" disabled={feishuSaving()} onPress={() => void saveFeishuSettings()} />
        </View>

        <If when={feishuMsg() !== null}>
          <View class="border-t border-border/40 px-3.5 py-2">
            <Text testID="feishu-message" class={`text-caption leading-snug ${feishuMsgOk() ? "text-done" : "text-destructive"}`}>{feishuMsg() ?? ""}</Text>
          </View>
        </If>
      </View>
    </GroupSection>
  );
}
