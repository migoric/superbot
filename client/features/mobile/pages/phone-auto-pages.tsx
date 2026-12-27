import { Scroll, Text, View } from "nsh";
import { AlertDialog, Button as BaseButton, Input, Menu, MenuItem, Switch } from "nsh/base";
import { Icon } from "../../../ui/icon";
import { SHADOW_CARD } from "../../../ui/foundation/atmosphere";
import {
  autoEditingId,
  autoFormOpen,
  autoPrecheckType,
  autoPrecheckValue,
  autoStructBotId,
  autoStructPreset,
  autoStructRunAtText,
  autoStructTime,
  autoStructTitle,
  autoStructWeekday,
  automationError,
  automationSaving,
  automations,
  bots,
  openAutomationEditor,
  removeAutomation,
  runAutomationNow,
  saveAutomationStructured,
  toggleAutomation,
  detailOpen,
  type AutoPreset,
} from "../../state/store";
import { phoneSection, phoneAutoTab } from "../model/phone-state";
import { PhoneWebhooksPanel } from "./phone-webhooks";

const SWITCH_TRACK = "h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary";
const SWITCH_THUMB = "size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]";

const PRESETS: Array<{ id: AutoPreset; label: string }> = [
  { id: "daily", label: "每天" },
  { id: "workdays", label: "工作日" },
  { id: "weekly", label: "每周" },
  { id: "hourly", label: "每小时" },
  { id: "every30", label: "每半小时" },
  { id: "once", label: "单次" },
];

const WEEKDAYS = [
  { d: 1, label: "一" },
  { d: 2, label: "二" },
  { d: 3, label: "三" },
  { d: 4, label: "四" },
  { d: 5, label: "五" },
  { d: 6, label: "六" },
  { d: 0, label: "日" },
];

export async function confirmRemoveAutomationMobile(a: { id: string; title: string }): Promise<boolean> {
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

function PhoneAutomationEditor() {
  return (
    <Scroll class="flex-1">
      <View class="gap-3 px-4 pb-8 pt-2" testID="phone-auto-form">
        <View class="flex-row items-center justify-between">
          <Text class="text-body font-bold text-foreground">{autoEditingId() ? "编辑定时任务" : "新建定时任务"}</Text>
          <BaseButton testID="phone-auto-form-cancel" onPress={() => autoFormOpen.set(false)} class="h-10 items-center justify-center rounded-xl bg-secondary px-3">
            <Text class="text-caption font-medium text-foreground">取消</Text>
          </BaseButton>
        </View>

        <View class="gap-3 rounded-[20px] border border-border/50 bg-card p-3.5">
          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">要定时执行的指令</Text>
            <Input
              testID="phone-auto-title-input"
              value={autoStructTitle()}
              onChange={({ value }) => autoStructTitle.set(value)}
              placeholder="例如：汇总工作区昨日改动，给出风险点"
              class="h-11 rounded-xl border border-border/60 bg-background/60 px-3 text-small text-foreground placeholder:text-faint"
            />
          </View>

          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">执行专员</Text>
            <View class="flex-row flex-wrap gap-1.5">
              <BaseButton
                testID="phone-auto-bot-auto"
                onPress={() => autoStructBotId.set(null)}
                class={`h-8 items-center justify-center rounded-full px-3 ${autoStructBotId() === null ? "bg-primary" : "bg-secondary"}`}
              >
                <Text class={`text-caption ${autoStructBotId() === null ? "text-primary-foreground" : "text-foreground"}`}>自动分工</Text>
              </BaseButton>
              <Each of={bots().filter((b) => b.id !== "assistant")} key={(b) => b.id}>
                {(b) => (
                  <BaseButton
                    testID={`phone-auto-bot-${b().id}`}
                    onPress={() => autoStructBotId.set(b().id)}
                    class={`h-8 items-center justify-center rounded-full px-3 ${autoStructBotId() === b().id ? "bg-primary" : "bg-secondary"}`}
                  >
                    <Text class={`text-caption ${autoStructBotId() === b().id ? "text-primary-foreground" : "text-foreground"}`}>{b().name}</Text>
                  </BaseButton>
                )}
              </Each>
            </View>
          </View>

          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">周期</Text>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={PRESETS} key={(p) => p.id}>
                {(p) => (
                  <BaseButton
                    testID={`phone-auto-preset-${p().id}`}
                    onPress={() => autoStructPreset.set(p().id)}
                    class={`h-8 items-center justify-center rounded-full px-3 ${autoStructPreset() === p().id ? "bg-primary" : "bg-secondary"}`}
                  >
                    <Text class={`text-caption ${autoStructPreset() === p().id ? "text-primary-foreground" : "text-foreground"}`}>{p().label}</Text>
                  </BaseButton>
                )}
              </Each>
            </View>
          </View>

          <If when={autoStructPreset() === "daily" || autoStructPreset() === "workdays" || autoStructPreset() === "weekly"}>
            <View class="gap-1.5">
              <Text class="text-caption text-muted-foreground">执行时间（24 小时制 HH:mm）</Text>
              <Input
                testID="phone-auto-time-input"
                value={autoStructTime()}
                onChange={({ value }) => autoStructTime.set(value)}
                placeholder="09:00"
                class="h-11 rounded-xl border border-border/60 bg-background/60 px-3 font-mono text-small text-foreground"
              />
            </View>
          </If>

          <If when={autoStructPreset() === "weekly"}>
            <View class="flex-row gap-1.5">
              <Each of={WEEKDAYS} key={(w) => w.d}>
                {(w) => (
                  <BaseButton
                    testID={`phone-auto-weekday-${w().d}`}
                    onPress={() => autoStructWeekday.set(w().d)}
                    class={`h-10 flex-1 items-center justify-center rounded-lg ${autoStructWeekday() === w().d ? "bg-primary" : "bg-secondary"}`}
                  >
                    <Text class={`text-caption font-medium ${autoStructWeekday() === w().d ? "text-primary-foreground" : "text-foreground"}`}>{w().label}</Text>
                  </BaseButton>
                )}
              </Each>
            </View>
          </If>

          <If when={autoStructPreset() === "once"}>
            <View class="gap-1.5">
              <Text class="text-caption text-muted-foreground">单次执行时间</Text>
              <Input
                testID="phone-auto-runat-input"
                value={autoStructRunAtText()}
                onChange={({ value }) => autoStructRunAtText.set(value)}
                placeholder="2026-12-26 18:00"
                class="h-11 rounded-xl border border-border/60 bg-background/60 px-3 font-mono text-small text-foreground"
              />
            </View>
          </If>

          <View class="gap-1.5 border-t border-border/40 pt-2.5">
            <Text class="text-caption text-muted-foreground">条件预检（不满足就不打扰你）</Text>
            <View class="flex-row gap-1.5">
              <Each of={[{ id: "none" as const, label: "无预检" }, { id: "command" as const, label: "命令检查" }, { id: "url_change" as const, label: "网页有变化" }]} key={(p) => p.id}>
                {(p) => (
                  <BaseButton
                    testID={`phone-auto-precheck-${p().id}`}
                    onPress={() => autoPrecheckType.set(p().id)}
                    class={`h-8 items-center justify-center rounded-full px-3 ${autoPrecheckType() === p().id ? "bg-primary" : "bg-secondary"}`}
                  >
                    <Text class={`text-caption ${autoPrecheckType() === p().id ? "text-primary-foreground" : "text-foreground"}`}>{p().label}</Text>
                  </BaseButton>
                )}
              </Each>
            </View>
            <If when={autoPrecheckType() !== "none"}>
              <Input
                testID="phone-auto-precheck-input"
                value={autoPrecheckValue()}
                onChange={({ value }) => autoPrecheckValue.set(value)}
                placeholder={autoPrecheckType() === "command" ? "例如：git status --porcelain" : "https://example.com/changelog"}
                class="h-11 rounded-xl border border-border/60 bg-background/60 px-3 font-mono text-xs text-foreground"
              />
            </If>
          </View>
        </View>

        <If when={automationError() !== null}>
          <Text testID="phone-auto-form-error" class="text-caption text-destructive">{automationError()}</Text>
        </If>
        <BaseButton
          testID="phone-auto-save"
          disabled={automationSaving()}
          onPress={() => void saveAutomationStructured()}
          class="h-12 w-full items-center justify-center rounded-2xl bg-primary"
        >
          <Text class="text-body font-semibold text-primary-foreground">{automationSaving() ? "保存中…" : "保存定时任务"}</Text>
        </BaseButton>
      </View>
    </Scroll>
  );
}

function ScheduleList() {
  const runNow = async (id: string) => {
    await runAutomationNow(id);
    phoneSection.set("tasks");
    detailOpen.set(false);
  };
  return (
    <Scroll class="flex-1">
      <View class="pb-4">
        <If when={automations().length === 0}>
          <View class="mx-4 items-center gap-2.5 rounded-[20px] border border-border/40 bg-card px-5 py-10">
            <View class="size-11 items-center justify-center rounded-full bg-primary/10">
              <Icon name="clock" class="size-5 tint-primary" />
            </View>
            <Text class="text-body font-semibold text-foreground">还没有定时任务</Text>
            <Text class="text-center text-small leading-relaxed text-muted-foreground">点右上角「+」按表单建，或直接说「每天早上 9 点汇总工作区改动」。</Text>
          </View>
        </If>

        <View class="gap-2.5 px-4">
          <Each of={automations()} key={(a) => a.id}>
            {(a) => (
              <View
                class="flex-row items-center gap-2 rounded-[20px] border border-border/50 bg-card py-3 pl-3.5 pr-2.5"
                style={{ boxShadow: SHADOW_CARD }}
              >
                <BaseButton
                  testID={`phone-auto-open-edit-${a().id}`}
                  onPress={() => openAutomationEditor(a())}
                  class="min-w-0 flex-1 flex-col items-start justify-center gap-1 bg-transparent"
                >
                  <Text class="w-full text-left text-body font-semibold text-foreground line-clamp-1">{a().title}</Text>
                  <Text class={`w-full text-left text-caption ${a().lastStatus === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
                    {`${a().human}${a().lastStatus === "failed" ? " · 上次运行失败" : ""}`}
                  </Text>
                </BaseButton>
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
                    testID={`phone-auto-menu-edit-${a().id}`}
                    onSelect={() => openAutomationEditor(a())}
                    class="min-h-[44px] flex-row items-center gap-2.5 rounded-xl px-3 text-small text-foreground active:bg-secondary"
                  >
                    <Icon name="pencil" class="size-4 tint-primary" />
                    <Text class="text-small text-foreground">编辑任务</Text>
                  </MenuItem>
                  <MenuItem
                    testID={`phone-auto-menu-run-${a().id}`}
                    onSelect={() => void runNow(a().id)}
                    class="min-h-[44px] flex-row items-center gap-2.5 rounded-xl px-3 text-small text-foreground active:bg-secondary"
                  >
                    <Icon name="activity" class="size-4 tint-primary" />
                    <Text class="text-small text-foreground">立即跑一次</Text>
                  </MenuItem>
                  <MenuItem
                    testID={`phone-auto-menu-del-${a().id}`}
                    destructive
                    onSelect={() => void confirmRemoveAutomationMobile(a())}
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
  );
}

/** 自动化一级页：顶部 定时 / Webhook 分段 + 右上「+」新建结构化定时表单；原列表 testID 全部保留 */
export function PhoneAutomationsPage() {
  return (
    <View class="flex-1 bg-transparent">
      <View class="flex-row items-end justify-between px-5 pt-3 pb-3">
        <View class="gap-1">
          <Text class="text-[28px] font-bold tracking-tight text-foreground">自动化</Text>
          <Text class="text-caption text-muted-foreground">到点自动开工，或让外部事件触发</Text>
        </View>
        <If when={phoneAutoTab() === "schedule"}>
          <BaseButton
            testID="phone-auto-create"
            accessibilityLabel="新建定时任务"
            onPress={() => openAutomationEditor()}
            class="size-10 items-center justify-center rounded-full bg-primary"
          >
            <Icon name="plus" class="size-5 tint-primary-foreground" />
          </BaseButton>
        </If>
      </View>
      <View class="mx-4 mb-2 flex-row rounded-full bg-secondary/80 p-1">
        <BaseButton
          testID="phone-auto-seg-schedule"
          onPress={() => phoneAutoTab.set("schedule")}
          class={`h-8 flex-1 items-center justify-center rounded-full ${phoneAutoTab() === "schedule" ? "bg-card" : ""}`}
        >
          <Text class={`text-xs font-semibold ${phoneAutoTab() === "schedule" ? "text-foreground" : "text-muted-foreground"}`}>定时任务</Text>
        </BaseButton>
        <BaseButton
          testID="phone-auto-seg-webhook"
          onPress={() => phoneAutoTab.set("webhook")}
          class={`h-8 flex-1 items-center justify-center rounded-full ${phoneAutoTab() === "webhook" ? "bg-card" : ""}`}
        >
          <Text class={`text-xs font-semibold ${phoneAutoTab() === "webhook" ? "text-foreground" : "text-muted-foreground"}`}>Webhook</Text>
        </BaseButton>
      </View>
      <If when={phoneAutoTab() === "webhook"} else={
        <If when={autoFormOpen()} else={<ScheduleList />}>
          <PhoneAutomationEditor />
        </If>
      }>
        <Scroll class="flex-1">
          <PhoneWebhooksPanel />
        </Scroll>
      </If>
    </View>
  );
}
