import { createAnimatedValue, effect, Scroll, signal, Text, View, type ScrollRef } from "nsh";
import { Dialog } from "nsh/base";
import { SHADOW_FLOAT } from "../../ui/foundation/atmosphere";
import { IconButton } from "../../ui/controls/button";
import { riseIn } from "../../ui/foundation/motion";
import { closeSettings, connection, isCollabOwner, settingsOpen, settingsTab } from "../state/store";
import { NavItem } from "./shared";
import { CodeTab } from "./tabs/code-tab";
import { ModelTab } from "./model/model-tab";
import { GeneralTab } from "./tabs/general-tab";
import { CollabTab } from "./tabs/collab-tab";

/** 设置弹窗：macOS 系统设置式双栏（侧栏 bg-sidebar + 白色标题栏 + 浅灰画布上的白分组卡） */
export function SettingsPanel() {
  const pop = riseIn({ distance: 8, duration: 300 });
  const settingsScroll = signal<ScrollRef>();
  const settingsScrollOffset = createAnimatedValue(0);
  effect(() => {
    settingsTab();
    settingsOpen();
    settingsScrollOffset.set(0);
    settingsScroll()?.scrollTo({ y: 0, animated: false });
    const timer = setTimeout(() => settingsScroll()?.scrollTo({ y: 0, animated: false }), 0);
    return () => clearTimeout(timer);
  });
  const title = () => (settingsTab() === "model" ? "模型" : settingsTab() === "code" ? "编程引擎" : settingsTab() === "collab" ? "协作空间" : "通用");
  return (
    <Dialog
      open={settingsOpen()}
      animation="fade"
      onOpenChange={(e) => {
        if (!e.open) closeSettings();
      }}
      backdropClass="bg-black/25"
      accessibilityLabel="设置"
      class="relative m-auto w-[920px] max-w-[95%]"
    >
      <View
        testID="settings-panel"
        class="h-[700px] w-full flex-row overflow-hidden rounded-[14px] border border-border/80 bg-background"
        style={{ ...pop.style, boxShadow: SHADOW_FLOAT }}
      >
        <View class="w-[206px] shrink-0 flex-col border-r border-border/60 bg-sidebar px-3 pb-3.5 pt-5">
          <Text class="px-2.5 pb-2.5 text-caption font-semibold tracking-[0.02em] text-muted-foreground">设置</Text>
          <View class="gap-0.5">
            <NavItem id="model" label="模型" icon="breeze-spark" />
            <If when={isCollabOwner()}>
              <NavItem id="code" label="编程引擎" icon="terminal" />
            </If>
            <NavItem id="general" label="通用" icon="sliders" />
            <NavItem id="collab" label="协作空间" icon="hexagon" />
          </View>
          <View class="mt-auto flex-row items-center gap-2 px-2.5">
            <View class={`size-1.5 rounded-full ${connection() === "online" ? "bg-done" : connection() === "offline" ? "bg-failed" : "bg-faint"}`} />
            <Text class="text-caption text-muted-foreground">
              {connection() === "online" ? "本地服务在线" : connection() === "offline" ? "服务离线" : "连接中"}
            </Text>
          </View>
        </View>

        <View class="min-w-0 flex-1 flex-col">
          <View class="h-[50px] shrink-0 flex-row items-center justify-between border-b border-border/60 bg-card px-5">
            <Text class="text-body font-semibold tracking-[-0.01em] text-card-foreground">{title()}</Text>
            <IconButton testID="settings-close" icon="x" label="关闭设置" size="sm" onPress={closeSettings} />
          </View>
          <Scroll ref={settingsScroll} testID="settings-scroll" class="min-h-0 flex-1 bg-background" fadingEdgeLength={8} scrollValue={settingsScrollOffset}>
            <If when={settingsTab() === "model"}>
              <ModelTab />
            </If>
            <If when={settingsTab() === "code"}>
              <If when={isCollabOwner()} else={<View testID="code-owner-only" class="p-6"><Text class="text-small text-muted-foreground">编程引擎与编程密钥仅负责人可配置。</Text></View>}>
                <CodeTab />
              </If>
            </If>
            <If when={settingsTab() === "general"}>
              <GeneralTab />
            </If>
            <If when={settingsTab() === "collab"}>
              <CollabTab />
            </If>
          </Scroll>
        </View>
      </View>
    </Dialog>
  );
}
