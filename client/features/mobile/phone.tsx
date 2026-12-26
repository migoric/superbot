import { effect, keyboardFrame, safeArea, View } from "nsh";
import { detailOpen, phoneManageOpen, quickOpen, selectedTask } from "../state/store";
import { QuickPanel } from "../dispatch/quick";
import { PhoneWorkbench } from "./phone-list";
import { PhoneDetail } from "./phone-detail";
import { PhoneManage } from "./phone-manage";
import { PhoneAutomationsPage, PhoneBotsPage } from "./phone-sections";
import { PhoneDockArea } from "./phone-dock";
import { openPhoneManageSubpage, phoneConnectionRequested, phoneSection } from "./phone-state";

/**
 * 手机端壳（iOS / Android）：和桌面同一套 store、同一个 superdesk。
 * - 底部单条玻璃 Dock 四页签（工作台 / 专员 / 自动化 / 管理）+ 中央圆「+」弹扇形派活与点将组队；
 * - 工作台走「首卡展开 + 其余折叠」白瓷纸感卡片流；详情走拍板优先的卡片信息流；
 * - 管理页为 B 式 inset 分组一级页 + 二级下钻页。
 */
export function PhoneApp() {
  const inDetail = () => phoneSection() === "tasks" && detailOpen() && selectedTask() !== undefined;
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
    return inDetail() ? "detail" : "tasks";
  };

  return (
    <View class="relative flex-1 bg-background pt-[env(safe-area-inset-top)]" style={{ paddingBottom: bottom() }}>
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

      <If when={!inDetail()}>
        <PhoneDockArea />
      </If>

      <If when={quickOpen()}>
        <QuickPanel />
      </If>
    </View>
  );
}
