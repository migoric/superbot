import { Scroll, Text, View, safeArea, windowSize } from "nsh";
import { AlertDialog, Button as BaseButton } from "nsh/base";
import { BotAvatar } from "../../ui/brand/avatar";
import { Icon } from "../../ui/icon";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere";
import { hapticSelection } from "../../ui/foundation/native";
import {
  botFormOpen,
  bots,
  marketOpen,
  openBotForm,
  openMarket,
  removeAutomation,
  tasks,
} from "../state/store";
import { phoneBotProfileId } from "./model/phone-state";
import { PhoneBotFormPage, PhoneBotMarketPage, PhoneBotProfilePage } from "./pages/phone-bot-pages";

export { PhoneAutomationsPage } from "./pages/phone-auto-pages";

/** 专员网格列数纯函数：手机/外屏 2 列、内屏竖屏 3 列、内屏横屏宽屏 4 列（替代写死 w-[46%] 两列） */
export function botsGridColumns(availableWidth: number): number {
  if (availableWidth < 540) return 2;
  if (availableWidth < 760) return 3;
  return 4;
}

const SWITCH_TRACK = "h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary";
const SWITCH_THUMB = "size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]";

/** 原生底部操作确认（UIAlertController actionSheet）：删除定时任务二次确认 */
export async function confirmRemoveAutomation(a: { id: string; title: string }): Promise<boolean> {
  const res = await AlertDialog.show({
    title: "删除这条定时任务？",
    description: a.title,
    presentation: "actionSheet",
    actions: [
      { id: "delete", label: "删除", role: "destructive" },
      { id: "cancel", label: "取消", role: "cancel" },
    ],
  }).catch(() => ({ action: null }));
  if (res.action !== "delete") return false;
  await removeAutomation(a.id);
  return true;
}

/** 自动化开关样式常量（保留给引用方） */
export const AUTOMATION_SWITCH_CLASSES = { track: SWITCH_TRACK, thumb: SWITCH_THUMB };

function PhoneBotsGrid() {
  const availW = () => Math.max(280, windowSize().width - safeArea().left - safeArea().right);
  const cols = () => botsGridColumns(availW());
  const cardW = () => Math.floor((availW() - 32 - (cols() - 1) * 12) / cols());
  const activeFor = (id: string) =>
    tasks().filter((t) => !t.archived && t.botId === id && (t.state === "running" || t.state === "needs_approval")).length;

  return (
    <View class="flex-1 bg-transparent">
      <Scroll class="flex-1">
        <View class="pb-4">
          <View class="flex-row items-end justify-between px-5 pt-3 pb-3">
            <View>
              <Text class="text-[28px] font-bold tracking-tight text-foreground">专员</Text>
              <Text class="mt-1 text-caption text-muted-foreground">点卡片看档案、规矩与派活</Text>
            </View>
            <View class="flex-row items-center gap-2">
              <BaseButton
                testID="phone-bot-market"
                onPress={() => openMarket()}
                class="h-9 flex-row items-center justify-center gap-1 rounded-full bg-secondary/80 px-3"
              >
                <Icon name="store" class="size-3.5 tint-primary" />
                <Text class="text-caption font-semibold text-foreground">市场</Text>
              </BaseButton>
              <BaseButton
                testID="phone-bot-create"
                onPress={() => openBotForm()}
                class="size-9 items-center justify-center rounded-full bg-primary"
                accessibilityLabel="新建专员"
              >
                <Icon name="plus" class="size-5 tint-primary-foreground" />
              </BaseButton>
            </View>
          </View>

          <View class="flex-row flex-wrap gap-3 px-4">
            <Each of={bots()} key={(b) => b.id}>
              {(b) => (
                <BaseButton
                  testID={`phone-bots-card-${b().id}`}
                  onPress={() => {
                    hapticSelection();
                    phoneBotProfileId.set(b().id);
                  }}
                  class="flex-col items-start justify-start gap-2.5 rounded-[20px] border border-border/50 bg-card p-3.5"
                  style={{ width: cardW(), boxShadow: SHADOW_CARD }}
                >
                  <View class="min-h-[40px] w-full flex-row items-start justify-between">
                    <BotAvatar botId={b().id} name={b().name} hue={b().hue} mood={activeFor(b().id) > 0 ? "working" : "idle"} size="md" />
                    <If when={activeFor(b().id) > 0}>
                      <View class="rounded-full bg-primary/10 px-2 py-0.5">
                        <Text class="text-[10px] font-semibold text-primary">{`${activeFor(b().id)} 在跑`}</Text>
                      </View>
                    </If>
                  </View>
                  <View class="gap-0.5">
                    <Text class="text-body font-semibold text-foreground">{b().name}</Text>
                    <Text class="text-caption text-muted-foreground line-clamp-1">{b().role}</Text>
                    <If when={(b().rules?.length ?? 0) > 0}>
                      <Text class="mt-0.5 text-[11px] text-faint">{`${b().rules?.length ?? 0} 条长期规矩`}</Text>
                    </If>
                  </View>
                </BaseButton>
              )}
            </Each>
          </View>
        </View>
      </Scroll>
    </View>
  );
}

/** 专员一级页：网格 + 下钻档案 / 新建编辑表单 / 助手市场（复用 store 的 botFormOpen / marketOpen） */
export function PhoneBotsPage() {
  return (
    <If when={marketOpen()} else={
      <If when={botFormOpen()} else={
        <If when={phoneBotProfileId() !== null} else={<PhoneBotsGrid />}>
          <PhoneBotProfilePage />
        </If>
      }>
        <PhoneBotFormPage />
      </If>
    }>
      <PhoneBotMarketPage />
    </If>
  );
}
