/**
 * Telegram 设置卡片薄壳：模式切换（Bot Token 机器人 / 个人账号扫码）+ 对应子面板挂载。
 */
import { View, effect } from "nsh";
import { GroupSection, SettingRow, Segmented } from "../shared";
import { settingsOpen } from "../../state/store";
import { loadTelegramSettings, stopTelegramQrPolling } from "../../state/channels/telegram";
import { loadTelegramBotSettings, switchTelegramMode, telegramBotView } from "../../state/channels/telegram-bot";
import { TelegramBotSection } from "./telegram-bot-section";
import { TelegramAccountBody } from "./telegram-account-body";

export function TelegramCard() {
  const mode = () => telegramBotView()?.mode ?? "bot";

  effect(() => {
    if (settingsOpen()) {
      void loadTelegramBotSettings();
      void loadTelegramSettings();
    } else {
      stopTelegramQrPolling(true);
    }
  });

  const onSelectMode = (id: string) => {
    const next = id === "account" ? "account" : "bot";
    if (next === mode()) return;
    stopTelegramQrPolling(true);
    void (async () => {
      await switchTelegramMode(next);
      if (next === "account") await loadTelegramSettings();
    })();
  };

  return (
    <GroupSection title="Telegram">
      <View testID="settings-telegram-card">
        <SettingRow
          divider={false}
          label="接入方式"
          tip="默认推荐 Bot Token 模式（填 @BotFather 的 Token 即可，带按钮审批）；个人账号模式用手机扫码登录收藏夹。两种模式互斥，同一时间只跑一种"
          ctrl={
            <Segmented
              items={[
                { id: "bot", label: "Bot Token 机器人", testID: "telegram-mode-bot" },
                { id: "account", label: "个人账号扫码", testID: "telegram-mode-account" },
              ]}
              selected={mode()}
              onSelect={onSelectMode}
            />
          }
        />

        <If when={mode() === "bot"}>
          <TelegramBotSection />
        </If>

        <If when={mode() !== "bot"}>
          <TelegramAccountBody />
        </If>
      </View>
    </GroupSection>
  );
}
