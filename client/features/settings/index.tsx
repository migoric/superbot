import { Scroll, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { SHADOW_FLOAT } from "../../ui/atmosphere";
import { IconButton } from "../../ui/button";
import { riseIn } from "../../ui/motion";
import { closeSettings, connection, isCollabOwner, settingsOpen, settingsTab } from "../state/store";
import { NavItem } from "./shared";
import { CodeTab } from "./code-tab";
import { ModelTab } from "./model-tab";
import { GeneralTab } from "./general-tab";
import { CollabTab } from "./collab-tab";

/**
 * 设置弹窗（macOS 系统设置式双栏面板）：
 * 左侧导航（编程引擎 / 通用 / 协作空间），右侧分组卡片。
 * 把原先塞在派活框里的引擎/模式/目录面板与准则页的密钥卡收拢到这里；
 * 密钥配置用面板内下钻页而不是叠一层 Dialog，层级干净。
 */

export function SettingsPanel() {
  const pop = riseIn({ distance: 8, duration: 300 });
  const title = () => (settingsTab() === "model" ? "模型" : settingsTab() === "code" ? "编程引擎" : settingsTab() === "collab" ? "协作空间" : "通用");
  const subtitle = () =>
    settingsTab() === "model"
      ? "派活大脑、备用模型与本机配置发现"
      : settingsTab() === "code"
        ? "默认参数、引擎与编程密钥"
        : "";
  return (
    <Dialog
      open={settingsOpen()}
      animation="fade"
      onOpenChange={(e) => {
        if (!e.open) closeSettings();
      }}
      backdropClass="bg-black/30"
      accessibilityLabel="设置"
      class="relative m-auto w-[780px] max-w-[95%]"
    >
      <View
        testID="settings-panel"
        class="h-[576px] w-full flex-row overflow-hidden rounded-[26px] border border-border/60 bg-popover"
        style={{ ...pop.style, boxShadow: SHADOW_FLOAT }}
      >
        <View class="w-[198px] shrink-0 flex-col border-r border-border/60 bg-secondary/40 px-3 pb-4 pt-5">
          <Text class="px-2.5 pb-3 text-title font-semibold tracking-[-0.02em] text-foreground">设置</Text>
          <View class="gap-1">
            <NavItem id="model" label="模型" icon="breeze-spark" tileClass="bg-primary/12" iconTint="tint-primary" />
            <If when={isCollabOwner()}>
              <NavItem id="code" label="编程引擎" icon="terminal" tileClass="bg-primary/12" iconTint="tint-primary" />
            </If>
            <NavItem id="general" label="通用" icon="breeze-settings" tileClass="bg-foreground/[0.08]" iconTint="tint-muted-foreground" />
            <NavItem id="collab" label="协作空间" icon="hexagon" tileClass="bg-primary/12" iconTint="tint-primary" />
          </View>
          <View class="mt-auto flex-row items-center gap-2 px-2.5">
            <View class={`size-1.5 rounded-full ${connection() === "online" ? "bg-done" : connection() === "offline" ? "bg-failed" : "bg-faint"}`} />
            <Text class="text-caption text-muted-foreground">
              {connection() === "online" ? "服务在线" : connection() === "offline" ? "服务离线" : "连接中"}
            </Text>
          </View>
        </View>

        <View class="min-w-0 flex-1 flex-col">
          <View class="h-[58px] shrink-0 flex-row items-center gap-3 border-b border-border/60 px-6">
            <View class="min-w-0 flex-1 flex-row items-baseline gap-2.5">
              <Text class="text-title font-semibold tracking-[-0.02em] text-popover-foreground">{title()}</Text>
              <If when={subtitle().length > 0}>
                <Text class="text-caption text-muted-foreground">{subtitle()}</Text>
              </If>
            </View>
            <IconButton testID="settings-close" icon="x" label="关闭设置" size="sm" onPress={closeSettings} />
          </View>
          <Scroll testID="settings-scroll" class="min-h-0 flex-1" fadingEdgeLength={10}>
            <If
              when={settingsTab() === "model"}
              else={
                <If
                  when={settingsTab() === "code"}
                  else={
                    <If when={settingsTab() === "collab"} else={<GeneralTab />}>
                      <CollabTab />
                    </If>
                  }
                >
                  <If when={isCollabOwner()} else={<View testID="code-owner-only" class="p-6 text-small text-muted-foreground"><Text class="text-small text-muted-foreground">编程引擎与编程密钥仅负责人可配置。</Text></View>}>
                    <CodeTab />
                  </If>
                </If>
              }
            >
              <ModelTab />
            </If>
          </Scroll>
        </View>
      </View>
    </Dialog>
  );
}
