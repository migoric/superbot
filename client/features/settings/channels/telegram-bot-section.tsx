/**
 * Telegram「Bot Token」模式面板：粘贴 @BotFather 的 Token 即可接入，带绑定口令、内联按钮审批与测试连接。
 */
import { Text, View } from "nsh";
import { Input } from "nsh/base";
import { SettingRow, SettingsButton as Button, SettingsSwitch } from "../shared";
import { MONO } from "../../../ui/foundation/type";
import {
  telegramBotBusy,
  telegramBotDirty,
  telegramBotEnabled,
  telegramBotMsg,
  telegramBotMsgOk,
  telegramBotNotify,
  telegramBotProxyInput,
  telegramBotSaving,
  telegramBotStreaming,
  telegramBotTesting,
  telegramBotTokenInput,
  telegramBotView,
  patchTelegramBotDraft,
  rotateTelegramBotBindCode,
  saveTelegramBotSettings,
  testTelegramBotToken,
  toggleTelegramBotEnabled,
  unbindTelegramBotUser,
} from "../../state/channels/telegram-bot";

const BOT_STATE_TEXT: Record<string, string> = {
  disabled: "未启用",
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  error: "连接失败",
  stopped: "已停止",
};

export function TelegramBotSection() {
  const stateLabel = () => BOT_STATE_TEXT[telegramBotView()?.state ?? "disabled"] ?? "未启用";
  const stateColor = () => (telegramBotView()?.state === "connected" ? "text-done" : telegramBotView()?.state === "error" ? "text-destructive" : "text-muted-foreground");

  return (
    <View testID="telegram-bot-section">
      <SettingRow
        label="Telegram 机器人"
        tip="在 Telegram 搜官方 @BotFather 发 /newbot 拿到 Bot Token 填入即可。机器人只在私聊窗口与你对话（点「开始」后发送绑定口令即可授权），不支持进入个人收藏夹"
        ctrl={
          <>
            <Text testID="telegram-bot-state-label" class={`text-caption ${stateColor()}`}>{stateLabel()}</Text>
            <SettingsSwitch
              testID="telegram-bot-enabled"
              accessibilityLabel="启用 Telegram 机器人"
              checked={telegramBotEnabled()}
              disabled={telegramBotSaving()}
              onChange={() => void toggleTelegramBotEnabled()}
            />
          </>
        }
      />

      <View class="gap-2 border-t border-border/40 bg-secondary/20 px-3.5 py-2.5">
        <Text class="text-caption text-muted-foreground">Bot Token（留空不修改）</Text>
        <Input
          testID="telegram-bot-token"
          masked
          value={telegramBotTokenInput()}
          onChange={({ value }) => patchTelegramBotDraft({ token: value })}
          placeholder={telegramBotView()?.hasToken ? `已保存 ${telegramBotView()?.botTokenPreview}` : "123456789:AAH...（粘贴 @BotFather 给的 Token）"}
          autoComplete="off"
          class="rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-small text-foreground"
        />
      </View>

      <SettingRow
        label="绑定本人账号"
        tip="在 Telegram 里私聊你的机器人点「开始」，然后发送 /bind 口令 完成绑定；群聊消息和未绑定用户一律忽略，陌生人点审批按钮也无效"
        ctrl={
          <View class="flex-row items-center gap-2">
            <Text class="text-caption text-muted-foreground">已绑 {telegramBotView()?.boundCount ?? 0} 人</Text>
            <View class="rounded bg-secondary/70 px-2 py-0.5">
              <Text testID="telegram-bot-bind-code" class="text-small font-semibold tracking-wider text-foreground" style={{ fontFamily: MONO }}>{telegramBotView()?.bindCode ?? "------"}</Text>
            </View>
            <Button testID="telegram-bot-rotate-bind" label="换口令" variant="ghost" size="xs" disabled={telegramBotBusy()} onPress={() => void rotateTelegramBotBindCode()} />
          </View>
        }
      />

      <If when={(telegramBotView()?.allowedUserIds.length ?? 0) > 0}>
        <View class="flex-row flex-wrap items-center gap-2 border-t border-border/40 px-3.5 py-2">
          <Each of={telegramBotView()?.allowedUserIds ?? []} key={(x) => x}>
            {(id) => (
              <View class="flex-row items-center gap-1.5 rounded-md bg-secondary/40 px-2 py-1">
                <Text class="text-caption text-muted-foreground">ID …{id().slice(-5)}</Text>
                <Button testID={`telegram-bot-unbind-${id()}`} label="解绑" variant="ghost" size="xs" onPress={() => void unbindTelegramBotUser(id())} />
              </View>
            )}
          </Each>
        </View>
      </If>

      <SettingRow
        label="审批按钮与结果推送"
        tip="任务等你拍板时发带「批准执行 / 拒绝本次操作」按钮的消息，点一下原地更新状态；从 Telegram 派出的活跑完把结果推回私聊"
        ctrl={
          <SettingsSwitch
            testID="telegram-bot-notify-enabled"
            accessibilityLabel="Telegram 机器人审批按钮与结果推送"
            checked={telegramBotNotify()}
            onChange={() => patchTelegramBotDraft({ notifyEnabled: !telegramBotNotify() })}
          />
        }
      />

      <SettingRow
        label="流式草稿与停止按钮"
        tip="派活后在 Telegram 里原地流式显示正在生成的内容（Thinking 占位 → 逐段打字 → 正式成稿），草稿上的「停止」按钮可直接取消任务；旧版自建服务端不支持时会自动退回普通消息编辑"
        ctrl={
          <SettingsSwitch
            testID="telegram-bot-streaming-enabled"
            accessibilityLabel="Telegram 机器人流式草稿"
            checked={telegramBotStreaming()}
            onChange={() => patchTelegramBotDraft({ streamingEnabled: !telegramBotStreaming() })}
          />
        }
      />

      <SettingRow
        label="网络代理"
        tip="留空自动检测系统代理；支持 socks5:// 和 http://（CONNECT）代理，也可填 off 强制直连。当前网络直连不通 api.telegram.org 时需开启代理才能连上"
        ctrl={
          <Input
            testID="telegram-bot-proxy"
            value={telegramBotProxyInput()}
            onChange={({ value }) => patchTelegramBotDraft({ proxyUrl: value })}
            placeholder="自动 / socks5:// / http:// / off"
            autoComplete="off"
            class="w-[220px] rounded-md border border-border/60 bg-background px-2.5 py-1 text-small text-foreground"
          />
        }
      />

      <If when={Boolean(telegramBotView()?.proxyNotice && telegramBotView()?.state !== "connected")}>
        <View class="border-t border-border/40 px-3.5 py-1.5">
          <Text class="text-caption text-muted-foreground leading-snug">{telegramBotView()?.proxyNotice}</Text>
        </View>
      </If>

      <If when={Boolean(telegramBotView()?.detail && telegramBotView()?.state === "error")}>
        <View class="border-t border-border/40 px-3.5 py-1.5">
          <Text testID="telegram-bot-error-detail" class="text-caption text-destructive">{telegramBotView()?.detail}</Text>
        </View>
      </If>

      <View class="flex-row items-center justify-end gap-2 border-t border-border/40 px-3.5 py-2">
        {telegramBotDirty() ? <Text class="text-caption text-muted-foreground">未保存</Text> : null}
        <Button testID="telegram-bot-test" label={telegramBotTesting() ? "测试中…" : "测试连接"} variant="secondary" size="sm" disabled={telegramBotTesting()} onPress={() => void testTelegramBotToken()} />
        <Button variant="primary" testID="telegram-bot-save" label={telegramBotSaving() ? "保存中…" : "保存并连接"} size="sm" disabled={telegramBotSaving()} onPress={() => void saveTelegramBotSettings({ enabled: true })} />
      </View>

      <If when={telegramBotMsg() !== null}>
        <View class="border-t border-border/40 px-3.5 py-2">
          <Text testID="telegram-bot-message" class={`text-caption leading-snug ${telegramBotMsgOk() ? "text-done" : "text-destructive"}`}>{telegramBotMsg() ?? ""}</Text>
        </View>
      </If>
    </View>
  );
}
