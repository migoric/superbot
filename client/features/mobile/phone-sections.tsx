import { Scroll, Text, View } from "nsh";
import { Button as BaseButton, Switch } from "nsh/base";
import { BotAvatar } from "../../ui/avatar";
import { BrandMark } from "../../ui/brand";
import { Icon } from "../../ui/icon";
import { SHADOW_CARD, surfaceAtmosphere } from "../../ui/foundation/atmosphere";
import { hapticSelection } from "../../ui/foundation/native";
import {
  automations,
  bots,
  detailOpen,
  removeAutomation,
  runAutomationNow,
  setTargetBot,
  tasks,
  toggleAutomation,
} from "../state/store";
import { openPhoneDispatch } from "./phone-state";

/** 专员一级页（底部 Dock「专员」入口）：玩偶网格卡，点卡片直接点名派活 */
export function PhoneBotsPage() {
  const activeFor = (id: string) =>
    tasks().filter((t) => !t.archived && (t.botId === id) && (t.state === "running" || t.state === "needs_approval")).length;

  return (
    <View class="flex-1 bg-background" style={{ backgroundImage: surfaceAtmosphere() }}>
      <Scroll class="flex-1">
        <View class="pb-3">
        <View class="flex-row items-center gap-2 px-4 pt-1">
          <BrandMark tone="adaptive" size={26} />
          <Text class="text-small font-semibold text-foreground">我的专员团队</Text>
          <View class="flex-1" />
          <Text class="text-xs text-muted-foreground">{`${bots().length} 位专员`}</Text>
        </View>
        <View class="px-5 pt-3 pb-3">
          <Text class="text-[28px] font-bold tracking-tight text-foreground">专员</Text>
          <Text class="mt-1 text-xs text-muted-foreground">点卡片即可点名派活，或先点选多个专员组队</Text>
        </View>

        <View class="flex-row flex-wrap gap-3 px-4">
          <Each of={bots()} key={(b) => b.id}>
            {(b) => (
              <BaseButton
                testID={`phone-bots-card-${b().id}`}
                onPress={() => {
                  hapticSelection();
                  setTargetBot(b().id);
                  detailOpen.set(false);
                  openPhoneDispatch("fan");
                }}
                class="w-[46%] flex-1 flex-col items-start justify-start gap-2.5 rounded-[22px] border border-border/60 bg-card p-3.5"
                style={{ boxShadow: SHADOW_CARD, minWidth: "45%" }}
              >
                <View class="w-full flex-row items-center justify-between">
                  <BotAvatar botId={b().id} name={b().name} hue={b().hue} mood={activeFor(b().id) > 0 ? "working" : "idle"} size="md" />
                  <If when={activeFor(b().id) > 0}>
                    <View class="rounded-full bg-primary/10 px-2 py-0.5">
                      <Text class="text-[10px] font-semibold text-primary">{`${activeFor(b().id)} 在跑`}</Text>
                    </View>
                  </If>
                </View>
                <View>
                  <Text class="text-body font-bold text-foreground">{b().name}</Text>
                  <Text class="text-caption text-muted-foreground">{b().role}</Text>
                </View>
                <View class="w-full flex-row items-center justify-between border-t border-border/50 pt-2">
                  <Text class="text-caption text-faint">{`规矩 ${b().rules?.length ?? 0}`}</Text>
                  <Text class="text-caption font-semibold text-primary">派活 ›</Text>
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

/** 自动化一级页（底部 Dock「自动化」入口）：定时任务卡片与启停/执行操作 */
export function PhoneAutomationsPage() {
  return (
    <View class="flex-1 bg-background" style={{ backgroundImage: surfaceAtmosphere() }}>
      <Scroll class="flex-1">
        <View class="pb-3">
        <View class="flex-row items-center gap-2 px-4 pt-1">
          <BrandMark tone="adaptive" size={26} />
          <Text class="text-small font-semibold text-foreground">到点自动开工</Text>
          <View class="flex-1" />
          <Icon name="calendar" class="size-4 tint-primary" />
        </View>
        <View class="px-5 pt-3 pb-3">
          <Text class="text-[28px] font-bold tracking-tight text-foreground">自动化</Text>
          <Text class="mt-1 text-xs text-muted-foreground">在工作台说「每天早上 9 点……」即可新建定时任务</Text>
        </View>

        <View class="gap-2.5 px-4">
          <If when={automations().length === 0}>
            <View class="items-center gap-2 rounded-2xl border border-border/50 bg-card px-4 py-10">
              <Text class="text-body font-medium text-foreground">还没有定时任务</Text>
              <Text class="text-center text-small text-muted-foreground">点下方「+」说一句「每天早上 9 点汇总工作区改动」试试</Text>
            </View>
          </If>
          <Each of={automations()} key={(a) => a.id}>
            {(a) => (
              <View class="gap-2.5 rounded-[20px] border border-border/60 bg-card p-3.5" style={{ boxShadow: SHADOW_CARD }}>
                <View class="flex-row items-center gap-3">
                  <View class="size-9 items-center justify-center rounded-xl bg-primary/10">
                    <Icon name="clock" class="size-4 tint-primary" />
                  </View>
                  <View class="min-w-0 flex-1">
                    <Text class="text-body font-semibold text-foreground">{a().title}</Text>
                    <Text class="text-caption text-muted-foreground">{`${a().human} · ${a().enabled ? "启用中" : "已暂停"}`}</Text>
                  </View>
                  <Switch
                    testID={`phone-auto-toggle-${a().id}`}
                    checked={a().enabled}
                    accessibilityLabel={a().enabled ? "暂停" : "启用"}
                    onChange={(e) => void toggleAutomation(a().id, e.checked)}
                    trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
                    thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
                  />
                </View>
                <View class="flex-row items-center justify-between border-t border-border/50 pt-2">
                  <Text class={`text-caption ${a().lastStatus === "failed" ? "text-destructive" : "text-faint"}`}>
                    {a().lastRunAt === null ? "还没跑过" : a().lastStatus === "failed" ? "上次运行失败" : "上次运行成功"}
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <BaseButton
                      onPress={() => void runAutomationNow(a().id)}
                      class="flex-row h-7 items-center justify-center rounded-lg bg-secondary px-2.5"
                    >
                      <Text class="text-caption font-medium text-foreground">立即跑一次</Text>
                    </BaseButton>
                    <BaseButton
                      onPress={() => void removeAutomation(a().id)}
                      class="flex-row h-7 items-center justify-center rounded-lg px-2"
                    >
                      <Text class="text-caption font-medium text-destructive">删除</Text>
                    </BaseButton>
                  </View>
                </View>
              </View>
            )}
          </Each>
        </View>
        </View>
      </Scroll>
    </View>
  );
}
