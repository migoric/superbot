import { Text, View, effect, horizontalSizeClass, keyboardFrame, reservedRegions, safeArea, windowSize } from "nsh";
import { detailOpen, phoneManageOpen, quickOpen, selectedTask } from "../state/store";
import { Icon } from "../../ui/icon";
import { BrandMark } from "../../ui/brand";
import { QuickPanel } from "../dispatch/quick";
import { PhoneWorkbench } from "./phone-list";
import { PhoneDetail } from "./phone-detail";
import { PhoneManage } from "./phone-manage";
import { PhoneAutomationsPage, PhoneBotsPage } from "./phone-sections";
import { PhoneDockArea } from "./phone-dock";
import { computeDuoLayout } from "./duo-model";
import { openPhoneManageSubpage, phoneConnectionRequested, phoneDockOpen, phoneSection } from "./phone-state";

/** 内屏双栏右侧未选中任务时的轻量空态（不抢焦点、不遮背景） */
function DuoEmptyDetail() {
  return (
    <View testID="duo-empty-detail" class="flex-1 items-center justify-center gap-3 bg-background px-8">
      <BrandMark tone="adaptive" size={48} />
      <Text class="text-subhead font-semibold text-foreground">在左侧挑一单看详情</Text>
      <Text class="text-center text-small leading-relaxed text-muted-foreground">
        左侧列表和拍板可以同时进行；点底部「+」也能随时派新活。
      </Text>
      <View class="mt-1 flex-row items-center gap-1.5 rounded-full bg-primary/10 px-3 py-1.5">
        <Icon name="sparkles" class="size-3.5 tint-primary" />
        <Text class="text-caption font-medium text-primary">iPhone Duo 内屏双栏</Text>
      </View>
    </View>
  );
}

/**
 * 手机 / 折叠屏壳（iOS / Android）：和桌面同一套 store、同一个 superdesk。
 * - 外屏与窄屏：底部单条玻璃 Dock 四页签 + 中央「+」扇形派活/点将，单列卡片流；
 * - iPhone Duo 内屏（horizontalSizeClass = regular）：工作台双栏主从，Dock 限宽居中胶囊；
 * - 折痕（reservedRegions division）：底部交互区避开横向折痕，左右折缝落在双栏分隔沟里。
 */
export function PhoneApp() {
  const layout = () => computeDuoLayout(horizontalSizeClass(), windowSize(), reservedRegions(), phoneDockOpen() ? 220 : 84);
  const isSplit = () => layout().mode === "split";
  const bottom = () => safeArea().bottom + keyboardFrame().height;

  effect(() => {
    if (phoneConnectionRequested()) {
      phoneConnectionRequested.set(false);
      detailOpen.set(false);
      openPhoneManageSubpage("conn");
    }
    phoneManageOpen.set(phoneSection() === "manage");
  });

  const page = () => {
    const s = phoneSection();
    if (s === "manage") return "manage";
    if (s === "bots") return "bots";
    if (s === "automations") return "automations";
    return !isSplit() && detailOpen() && selectedTask() !== undefined ? "detail" : "tasks";
  };

  const singleOrPanel = () => (
    <View
      class={layout().wide ? "w-full flex-1 self-center" : "flex-1"}
      style={layout().panelMaxWidth > 0 ? { maxWidth: layout().panelMaxWidth } : undefined}
    >
      <If when={page() === "manage"} else={
        <If when={page() === "bots"} else={
          <If when={page() === "automations"} else={
            <If when={page() === "detail" ? selectedTask() : undefined} else={<PhoneWorkbench />}>
              {(t) => <PhoneDetail task={t} />}
            </If>
          }>
            <PhoneAutomationsPage />
          </If>
        }>
          <PhoneBotsPage />
        </If>
      }>
        <PhoneManage />
      </If>
    </View>
  );

  return (
    <View
      class="relative flex-1 bg-background pt-[env(safe-area-inset-top)]"
      style={{ paddingBottom: bottom(), marginBottom: layout().bottomLift }}
    >
      <If
        when={page() === "tasks" && isSplit()}
        else={singleOrPanel()}
      >
        <View testID="duo-split-workbench" class="flex-1 flex-row">
          <View
            testID="duo-master-column"
            class="shrink-0 border-r border-border/50"
            style={{ width: layout().leftColumnWidth }}
          >
            <PhoneWorkbench />
          </View>
          <View testID="duo-detail-column" class="flex-1" style={{ paddingLeft: layout().rightInsetLeft }}>
            <If when={detailOpen() && selectedTask() !== undefined ? selectedTask() : undefined} else={<DuoEmptyDetail />}>
              {(t) => <PhoneDetail task={t} embedded={true} />}
            </If>
          </View>
        </View>
      </If>

      <If when={isSplit() || page() !== "detail"}>
        <View
          testID="phone-dock-wrap"
          class="w-full self-center"
          style={layout().dockMaxWidth > 0 ? { maxWidth: layout().dockMaxWidth + 24 } : undefined}
        >
          <PhoneDockArea />
        </View>
      </If>

      <If when={quickOpen()}>
        <QuickPanel />
      </If>
    </View>
  );
}
