import { Scroll, Text, View, safeArea, windowSize } from "nsh";
import { AlertDialog, Button as BaseButton, Menu, MenuItem, Switch } from "nsh/base";
import { BotAvatar } from "../../ui/avatar";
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
import { openPhoneDispatch, phoneSection } from "./phone-state";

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

/** 跑一次定时任务后跳到工作台查看刚起的新任务 */
export async function runAutomationAndOpen(aId: string): Promise<void> {
  await runAutomationNow(aId);
  phoneSection.set("tasks");
  detailOpen.set(false);
}

/** 专员一级页：紧凑玩偶网格（去分割线 Footer 与「规矩 0 / 派活 ›」），列数随屏宽自适应 */
export function PhoneBotsPage() {
  const availW = () => Math.max(280, windowSize().width - safeArea().left - safeArea().right);
  const cols = () => botsGridColumns(availW());
  const cardW = () => Math.floor((availW() - 32 - (cols() - 1) * 12) / cols());
  const activeFor = (id: string) =>
    tasks().filter((t) => !t.archived && t.botId === id && (t.state === "running" || t.state === "needs_approval")).length;

  return (
    <View class="flex-1 bg-background" style={{ backgroundImage: surfaceAtmosphere() }}>
      <Scroll class="flex-1">
        <View class="pb-4">
          <View class="flex-row items-end justify-between px-5 pt-2 pb-3">
            <View>
              <Text class="text-[28px] font-bold tracking-tight text-foreground">专员</Text>
              <Text class="mt-1 text-caption text-muted-foreground">点卡片直接点名派活</Text>
            </View>
            <Text class="text-caption text-muted-foreground">{`${bots().length} 位`}</Text>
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

/** 自动化一级页：列表行内只保留标题、周期、Switch 与原生 … 菜单（运行/删除收进菜单并二次确认） */
export function PhoneAutomationsPage() {
  return (
    <View class="flex-1 bg-background" style={{ backgroundImage: surfaceAtmosphere() }}>
      <Scroll class="flex-1">
        <View class="pb-4">
          <View class="flex-row items-end justify-between px-5 pt-2 pb-3">
            <Text class="text-[28px] font-bold tracking-tight text-foreground">自动化</Text>
            <If when={automations().length > 0}>
              <Text class="text-caption text-muted-foreground">{`${automations().filter((a) => a.enabled).length} 个启用`}</Text>
            </If>
          </View>

          <If when={automations().length === 0}>
            <View class="mx-4 items-center gap-2.5 rounded-[20px] border border-border/40 bg-card px-5 py-10">
              <View class="size-11 items-center justify-center rounded-full bg-primary/10">
                <Icon name="clock" class="size-5 tint-primary" />
              </View>
              <Text class="text-body font-semibold text-foreground">还没有定时任务</Text>
              <Text class="text-center text-small leading-relaxed text-muted-foreground">点「+」说一句「每天早上 9 点汇总工作区改动」，就会每天到点自动开工</Text>
            </View>
          </If>

          <View class="gap-2.5 px-4">
            <Each of={automations()} key={(a) => a.id}>
              {(a) => (
                <View
                  class="flex-row items-center gap-2 rounded-[20px] border border-border/50 bg-card py-3 pl-3.5 pr-2.5"
                  style={{ boxShadow: SHADOW_CARD }}
                >
                  <View class="min-w-0 flex-1 gap-1">
                    <Text class="text-body font-semibold text-foreground line-clamp-1">{a().title}</Text>
                    <Text class={`text-caption ${a().lastStatus === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
                      {`${a().human}${a().lastStatus === "failed" ? " · 上次运行失败" : ""}`}
                    </Text>
                  </View>
                  <Menu
                    presentation="auto"
                    placement="bottom"
                    align="end"
                    offset={4}
                    popupClass="min-w-[200px] rounded-2xl border border-border/60 bg-popover p-1.5 shadow-xl"
                    trigger={
                      <BaseButton
                        testID={`phone-auto-menu-${a().id}`}
                        accessibilityLabel={`定时任务操作 ${a().title}`}
                        class="size-11 flex-row items-center justify-center rounded-full"
                      >
                        <Icon name="breeze-more" class="size-5 tint-muted-foreground" />
                      </BaseButton>
                    }
                  >
                    <MenuItem
                      testID={`phone-auto-menu-run-${a().id}`}
                      onSelect={() => void runAutomationAndOpen(a().id)}
                      class="min-h-[44px] flex-row items-center gap-2.5 rounded-xl px-3 text-small text-foreground active:bg-secondary"
                    >
                      <Icon name="activity" class="size-4 tint-primary" />
                      <Text class="text-small text-foreground">立即跑一次</Text>
                    </MenuItem>
                    <MenuItem
                      testID={`phone-auto-menu-del-${a().id}`}
                      destructive
                      onSelect={() => void confirmRemoveAutomation(a())}
                      class="min-h-[44px] flex-row items-center gap-2.5 rounded-xl px-3 text-small active:bg-secondary"
                    >
                      <Icon name="x" class="size-4 tint-destructive" />
                      <Text class="text-small font-medium text-destructive">删除任务</Text>
                    </MenuItem>
                  </Menu>
                  <Switch
                    testID={`phone-auto-toggle-${a().id}`}
                    checked={a().enabled}
                    accessibilityLabel={a().enabled ? "暂停" : "启用"}
                    onChange={(e) => void toggleAutomation(a().id, e.checked)}
                    trackClass={SWITCH_TRACK}
                    thumbClass={SWITCH_THUMB}
                  />
                </View>
              )}
            </Each>
          </View>
        </View>
      </Scroll>
    </View>
  );
}
