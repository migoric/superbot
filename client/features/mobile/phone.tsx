import { View, effect, horizontalSizeClass, keyboardFrame, reservedRegions, safeArea, windowSize } from "nsh";
import type { ViewStyle } from "nsh";
import { detailOpen, phoneManageOpen, quickOpen, selectedTask } from "../state/store";
import { QuickPanel } from "../dispatch/quick";
import { PhoneWorkbench } from "./phone-list";
import { PhoneDetail } from "./phone-detail";
import { PhoneManage } from "./phone-manage";
import { PhoneAutomationsPage, PhoneBotsPage } from "./phone-sections";
import { PhoneDockArea, PhoneDispatchPanel, PhoneSideRail } from "./phone-dock";
import { computeDuoLayout } from "./duo-model";
import { closePhoneDispatch, openPhoneManageSubpage, phoneConnectionRequested, phoneDockOpen, phoneSection } from "./phone-state";

/**
 * 手机 / iPhone Duo 壳（同一套 store 与 superdesk，同一套常驻组件骨架）：
 *
 * 遵循 Apple HIG「Designing for iPhone Duo」与 NSH 环境 API：
 * - 四边 safeArea 让开系统区（外屏右侧 84pt 竖轴走廊、内屏横屏右侧 84pt、内屏竖屏顶部 82pt）；
 * - Duo 外屏（compact 且右侧系统竖轴安全区 ≥72pt）：Tab 栏竖排在右侧走廊下半段的玻璃胶囊里（prominent + 在上、Tab 在下拇指区），
 *   左侧主内容区纵向全释放；点 + 后扇形/点将/输入框在左侧主内容区底部展开，键盘弹起时与 Rail 一起浮在键盘上方；
 * - regular 平展（内屏）：左列表 + 右详情主从双栏，底部居中限宽玻璃 Dock；
 * - 半折左右/上下：两区贴折缝两侧，Dock 不跨折缝；
 * - 连续性：列表与详情全树各一份实例不卸载；派活草稿在全局 draft signal 中跨模式保留。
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
    // 单栏详情自带「接着交代」输入框：进入详情时收起全局派活面板，避免双输入区叠放
    if (inSingleDetail() && phoneDockOpen()) closePhoneDispatch();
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

  const sidePanelStyle = (): ViewStyle => ({
    display: phoneDockOpen() || keyboardFrame().height > 0 ? "flex" : "none",
    paddingBottom: 8,
  });

  const dockOuterStyle = (): ViewStyle => {
    const l = layout();
    if (inSingleDetail()) return { display: "none" };
    if (l.mode === "divided") return { display: "flex", justifyContent: "flex-start", paddingLeft: l.dockMarginLeft };
    return { display: "flex", justifyContent: "center" };
  };

  const dockInnerStyle = (): ViewStyle => {
    const l = layout();
    if (l.mode === "single") return { flex: 1 };
    if (l.mode === "divided") return { width: l.dockWidthPt };
    return { width: l.dockMaxWidth || 400 };
  };

  return (
    <View class="relative flex-1 bg-background">
      {/* 左侧/主安全内容列：承担全部 safeArea 与键盘内边距 */}
      <View
        class="flex-1"
        style={{
          paddingTop: sa().top,
          paddingBottom: sa().bottom + keyboardFrame().height,
          paddingLeft: sa().left,
          paddingRight: sa().right,
        }}
      >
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

        <If when={!onTasks()}>
          <View class="w-full flex-1 self-center" style={{ maxWidth: layout().mode !== "single" ? 680 : undefined }}>
            <If when={phoneSection() === "manage"} else={
              <If when={phoneSection() === "bots"} else={<PhoneAutomationsPage />}>
                <PhoneBotsPage />
              </If>
            }>
              <PhoneManage />
            </If>
          </View>
        </If>

        {/* 派活区域：Duo 外屏侧 Tab 模式下在左内容区底部展开面板；其余姿态走底部玻璃横 Dock */}
        <If when={layout().sideTabs} else={
          <View class="w-full flex-row" style={dockOuterStyle()}>
            <View testID="phone-dock-wrap" style={dockInnerStyle()}>
              <PhoneDockArea />
            </View>
          </View>
        }>
          <View class="w-full" style={{ ...sidePanelStyle(), alignSelf: "stretch" }}>
            <PhoneDispatchPanel />
          </View>
        </If>
      </View>

      {/* Duo 外屏右侧竖向玻璃 Tab Rail（根无内边距，right:0 精确贴屏幕右缘 84pt 走廊，top 避开前摄与状态遮挡块） */}
      <If when={layout().sideTabs}>
        <View
          testID="phone-side-rail"
          style={{
            position: "absolute",
            right: 0,
            width: sa().right,
            top: layout().railTopInset,
            bottom: sa().bottom + 12 + keyboardFrame().height,
          }}
        >
          <PhoneSideRail />
        </View>
      </If>

      <If when={quickOpen()}>
        <QuickPanel />
      </If>
    </View>
  );
}
