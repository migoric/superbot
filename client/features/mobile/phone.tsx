import { View, effect, horizontalSizeClass, keyboardFrame, reservedRegions, safeArea, windowSize } from "nsh";
import type { ViewStyle } from "nsh";
import { detailOpen, phoneManageOpen, quickOpen, selectedTask } from "../state/store";
import { QuickPanel } from "../dispatch/quick";
import { PhoneWorkbench } from "./phone-list";
import { PhoneDetail } from "./phone-detail";
import { PhoneManage } from "./phone-manage";
import { PhoneAutomationsPage, PhoneBotsPage } from "./phone-sections";
import { PhoneDockArea } from "./phone-dock";
import { computeDuoLayout } from "./duo-model";
import { openPhoneManageSubpage, phoneConnectionRequested, phoneSection } from "./phone-state";

/**
 * 手机 / iPhone Duo 壳（同一套 store 与 superdesk，同一套常驻组件骨架）：
 *
 * 遵循 Apple HIG「Designing for iPhone Duo」与 NSH 环境 API：
 * - 四边 safeArea 原生内边距（外屏/内屏横屏右侧 84pt 系统竖轴、内屏竖屏顶部 82pt）让开前摄与状态区；
 * - compact（外屏）：单栏层级，底部玻璃 Dock；详情为整页并隐藏返回键以外的干扰，返回键可退回列表；
 * - regular 平展（内屏）：左列表 + 右详情主从双栏，详情隐藏返回键（列表就在旁边），底部居中限宽 Dock；
 * - 半折左右分屏（竖向 division）：两栏贴折缝两侧，Dock 居中在右半屏，绝不跨折缝；
 * - 半折上下分屏（横向 division / 桌面站立）：上半列表扫读、下半详情拍板，折痕正好落在两区之间；
 * - 连续性：列表、详情、派活输入框全树各一份实例，姿态切换仅改容器几何与显隐，滚动位置、草稿与选中状态不丢。
 */
export function PhoneApp() {
  const sa = () => safeArea();
  const layout = () => computeDuoLayout(horizontalSizeClass(), windowSize(), sa(), reservedRegions());
  const onTasks = () => phoneSection() === "tasks";
  const inSingleDetail = () => layout().mode === "single" && detailOpen() && selectedTask() !== undefined;
  const masterVisible = () => onTasks() && !inSingleDetail();
  const detailVisible = () => onTasks() && (layout().mode !== "single" || detailOpen()) && selectedTask() !== undefined;

  effect(() => {
    if (phoneConnectionRequested()) {
      phoneConnectionRequested.set(false);
      detailOpen.set(false);
      openPhoneManageSubpage("conn");
    }
    phoneManageOpen.set(phoneSection() === "manage");
  });

  const masterStyle = (): ViewStyle => {
    const l = layout();
    const display = masterVisible() ? ("flex" as const) : ("none" as const);
    if (l.mode === "divided") return { width: l.masterWidthPt, flexShrink: 0, display };
    if (l.mode === "tabletop") return { height: l.masterHeightPt, flexShrink: 0, display };
    if (l.mode === "split") return { width: `${l.masterWidthPct}%`, flexShrink: 0, display };
    return { flex: 1, display };
  };

  const detailStyle = (): ViewStyle => {
    const l = layout();
    const display = detailVisible() ? ("flex" as const) : ("none" as const);
    if (l.mode === "divided") return { flex: 1, marginLeft: l.detailMarginLeft, borderLeftWidth: 1, display };
    if (l.mode === "tabletop") return { flex: 1, marginTop: l.detailMarginTop, borderTopWidth: 1, display };
    if (l.mode === "split") return { flex: 1, borderLeftWidth: 1, display };
    return { flex: 1, display };
  };

  const dockOuterStyle = (): ViewStyle => {
    const l = layout();
    if (inSingleDetail()) return { display: "none" };
    if (l.mode === "divided") {
      return { display: "flex", justifyContent: "flex-start", paddingLeft: l.dockMarginLeft };
    }
    return { display: "flex", justifyContent: "center" };
  };

  const dockInnerStyle = (): ViewStyle => {
    const l = layout();
    if (l.mode === "single") return { flex: 1 };
    if (l.mode === "divided") return { width: l.dockWidthPt };
    return { width: l.dockMaxWidth || 400 };
  };

  return (
    <View
      class="flex-1 bg-background pt-[env(safe-area-inset-top)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]"
      style={{ paddingBottom: sa().bottom + keyboardFrame().height }}
    >
      {/* 工作台常驻骨架：Master 列表 + Detail 详情（永不因姿态切换卸载） */}
      <View
        class="flex-1"
        style={{ flexDirection: layout().mode === "tabletop" ? "column" : "row", display: onTasks() ? "flex" : "none" }}
      >
        <View testID="phone-master-pane" class="min-w-0" style={masterStyle()}>
          <PhoneWorkbench compactHeader={layout().mode === "tabletop"} />
        </View>
        <View testID="phone-detail-pane" class="min-w-0 border-border/50" style={detailStyle()}>
          <If when={selectedTask()}>
            {(t) => <PhoneDetail task={t} embedded={layout().mode !== "single"} />}
          </If>
        </View>
      </View>

      {/* 非工作台一级页：宽屏限宽居中（滚动内容本身豁免折痕位移） */}
      <If when={!onTasks()}>
        <View
          class="w-full flex-1 self-center"
          style={{ maxWidth: layout().mode !== "single" ? 680 : undefined }}
        >
          <If when={phoneSection() === "manage"} else={
            <If when={phoneSection() === "bots"} else={<PhoneAutomationsPage />}>
              <PhoneBotsPage />
            </If>
          }>
            <PhoneManage />
          </If>
        </View>
      </If>

      {/* 底部唯一派活 Dock：外屏详情时隐藏但保留挂载，草稿与输入框实例连续 */}
      <View class="w-full flex-row" style={dockOuterStyle()}>
        <View testID="phone-dock-wrap" style={dockInnerStyle()}>
          <PhoneDockArea />
        </View>
      </View>

      <If when={quickOpen()}>
        <QuickPanel />
      </If>
    </View>
  );
}
