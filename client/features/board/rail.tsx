import { createMotion, platform, Text, View } from "nsh";
import { Button as BaseButton, Tab, Tabs } from "nsh/base";
import { BrandMark } from "../../ui/brand";
import { Icon, type IconName } from "../../ui/icon";
import { CSS_SPRING } from "../../ui/foundation/motion";
import { hapticSelection } from "../../ui/foundation/native";
import {
  connection,
  openAutomations,
  openGovernance,
  openHive,
  openNow,
  openPalette,
  openSettings,
  openTaskView,
  view,
  type ViewId,
} from "../state/store";

/**
 * 左侧窄栏（v33）：去掉灰盒与薄荷色块，导航直接排在暖纸侧栏上，
 * 选中项是一枚安静的纯白滑块；底部是青碧快捷派活与命令面板入口。
 */
const ITEMS: { id: ViewId; label: string; icon: IconName; testID: string; go: () => void }[] = [
  { id: "tasks", label: "任务", icon: "breeze-grid", testID: "nav-tasks-top", go: openTaskView },
  { id: "now", label: "此刻", icon: "breeze-spark", testID: "nav-now", go: openNow },
  { id: "hive", label: "专员", icon: "users", testID: "nav-hive", go: openHive },
  { id: "automations", label: "自动化", icon: "breeze-clock", testID: "nav-automations", go: openAutomations },
  { id: "governance", label: "治理", icon: "breeze-shield", testID: "nav-governance", go: openGovernance },
];

export function Rail() {
  const dotClass = () =>
    connection() === "online" ? "bg-done" : connection() === "offline" ? "bg-failed" : "bg-faint";

  return (
    <View
      class="z-10 w-[80px] shrink-0 flex-col items-center border-r border-border/60 bg-sidebar"
      macos={{ backdrop: { material: "sidebar", blending: "withinWindow", state: "followsWindowActiveState" } }}
      style={{ backgroundColor: platform.os === "macos" ? "transparent" : undefined }}
    >
      <View class="h-[50px] w-full shrink-0" desktop={{ windowDrag: true }} />

      <View class="pb-6 pt-0.5" desktop={{ windowDrag: true }}>
        <BrandMark size={44} />
      </View>

      <Tabs
        orientation="vertical"
        accessibilityLabel="主导航"
        class="w-full flex-col items-stretch gap-1 px-2.5"
        indicatorClass="inset-x-2.5 rounded-[10px] bg-selected"
      >
        <Each of={ITEMS} key={(item) => item.id}>
          {(item) => {
            const active = () => view() === item().id;
            const iconScale = createMotion({});
            return (
              <Tab
                testID={item().testID}
                selected={active()}
                onPress={() => {
                  if (!active()) hapticSelection();
                  void iconScale.play({
                    spring: { stiffness: 380, damping: 24, mass: 0.8 },
                    keyframes: [
                      { scale: 1 },
                      { scale: 1.14 },
                      { scale: 1 },
                    ],
                  });
                  item().go();
                }}
                class="h-[50px] w-full flex-col items-center justify-center gap-1 rounded-[10px] transition-transform active:scale-95"
                style={{ transitionTimingFunction: CSS_SPRING.press }}
              >
                <View style={iconScale.style}>
                  <Icon
                    name={item().icon}
                    class={`size-[19px] ${active() ? "tint-primary" : "tint-muted-foreground"}`}
                  />
                </View>
                <Text
                  class={`text-[11px] leading-4 ${
                    active() ? "font-semibold text-foreground" : "font-medium text-muted-foreground"
                  }`}
                >
                  {item().label}
                </Text>
              </Tab>
            );
          }}
        </Each>
      </Tabs>

      <View class="mt-auto flex-col items-center gap-1 pb-4">
        <BaseButton
          testID="open-palette-side"
          accessibilityLabel="命令面板"
          onPress={() => openPalette()}
          class="h-10 w-[60px] flex-col items-center justify-center gap-0.5 rounded-xl transition-colors duration-150 hover:bg-foreground/[0.05] active:scale-95"
        >
          <Icon name="breeze-command" class="size-[15px] tint-muted-foreground" />
          <Text class="text-[11px] leading-3 text-muted-foreground">命令</Text>
        </BaseButton>
        <BaseButton
          testID="open-settings-side"
          accessibilityLabel="设置"
          onPress={() => openSettings()}
          class="h-10 w-[60px] flex-col items-center justify-center gap-0.5 rounded-xl transition-colors duration-150 hover:bg-foreground/[0.05] active:scale-95"
        >
          <Icon name="breeze-settings" class="size-4 tint-muted-foreground" />
          <Text class="text-[11px] leading-3 text-muted-foreground">设置</Text>
        </BaseButton>

        <View class="mt-1.5 flex-row items-center gap-1.5" accessibilityLabel="连接状态">
          <View class={`size-1.5 rounded-full ${dotClass()}`} />
          <Text class="text-[11px] leading-3 text-muted-foreground">
            {connection() === "online" ? "在线" : connection() === "offline" ? "离线" : "连接中"}
          </Text>
        </View>
      </View>
    </View>
  );
}
