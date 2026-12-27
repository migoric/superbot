import { View, createMotion, effect, horizontalSizeClass, keyboardFrame, lifecycle, network, reservedRegions, safeArea, wakeCount, windowSize } from "nsh";
import type { ViewStyle } from "nsh";
import { detailOpen, phoneManageOpen, quickOpen, refresh, refreshCollabState, selectedTask } from "../state/store";
import { QuickPanel } from "../dispatch/quick";
import { PhoneWorkbench } from "./phone-list";
import { PhoneDetail } from "./detail/phone-detail";
import { PhoneManage } from "./manage/phone-manage";
import { PhoneAutomationsPage, PhoneBotsPage } from "./phone-sections";
import { PhoneDockArea, PhoneDispatchPanel, PhoneSideRail } from "./phone-dock";
import { SETTLE, surfaceAtmosphere } from "../../ui/foundation/atmosphere";
import { computeDuoLayout } from "./model/duo-model";
import { closePhoneDispatch, openPhoneManageSubpage, phoneConnectionRequested, phoneDockOpen, phoneSection } from "./model/phone-state";

/**
 * Tab 页内容切换容器：各 Tab 页面常驻保留状态，激活时播放 190ms 淡入 + 轻浮起（零延迟起播，遵循系统减动效）。
 * 非激活页仅 display:none 隐藏，不卸载不闪白。
 */
function PhoneTabPane(props: { active: () => boolean; style?: ViewStyle; children?: ReturnType<typeof View> }) {
  const motion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  let first = true;
  let prev = props.active();
  effect(() => {
    const on = props.active();
    if (first) {
      first = false;
      prev = on;
      return;
    }
    if (on && !prev) {
      void motion.play({
        duration: 190,
        keyframes: [
          { opacity: 0, translateY: 5, easing: SETTLE },
          { opacity: 1, translateY: 0 },
        ],
      });
    }
    prev = on;
  });
  return (
    <View style={{ ...motion.style, flexDirection: "column", ...props.style, display: props.active() ? "flex" : "none" }}>
      {props.children}
    </View>
  );
}

/**
 * 手机 / iPhone Duo 壳（同一套 store 与 superdesk，同一套常驻组件骨架）：
 *
 * 遵循 Apple HIG「Designing for iPhone Duo」与 NSH 环境 API：
 * - 四边 safeArea 让开系统区（外屏右侧 84pt 竖轴走廊、内屏横屏右侧 84pt、内屏竖屏顶部 82pt）；
 * - Duo 外屏与内屏横屏（右侧系统竖轴安全区 ≥72pt）：遵循 Apple HIG 竖向控制轴规则，Tab 栏竖排在右侧走廊玻璃胶囊里
 *   （prominent + 在上、Tab 在下拇指区），内屏横屏与外屏保持同一侧边位置；仅内屏竖屏例外保留底部横向栏（safeArea.right=0 自动回退）；
 * - 点 + 后派活面板按屏幕宽度自适应展开（single 铺满安全宽、内屏横屏宽屏 440~540pt 居中、书页半折在折缝左侧列表栏内不跨折缝），键盘弹起时浮在键盘上方；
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

  // 回前台 / 设备唤醒 / 网络恢复时立即拉一次最新看板与协作状态（长轮询由 App 根组件统一 startCollabEventLoop 负责，不重复开轮询）
  let wasBackground = false;
  let lastNetOnline: boolean | null = null;
  effect(() => {
    const state = lifecycle();
    const online = network().online;
    const isBg = state === "background";
    if (wasBackground && state === "active") {
      void refresh();
      void refreshCollabState();
    }
    if (lastNetOnline === false && online) {
      void refresh();
    }
    wasBackground = isBg;
    lastNetOnline = online;
  });
  effect(() => {
    if (wakeCount() > 0) void refresh();
  });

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

  // 注意 NSH 布局约定：style 中单独写 display:"flex" 会变成 row 横排，必须显式写 flexDirection:"column" 才是纵向容器
  const masterStyle = (): ViewStyle => {
    const l = layout();
    const display = masterVisible() ? ("flex" as const) : ("none" as const);
    const base = { display, flexDirection: "column" as const };
    if (l.mode === "divided") return { ...base, width: l.masterWidthPt, flexShrink: 0 };
    if (l.mode === "tabletop") return { ...base, height: l.masterHeightPt, flexShrink: 0 };
    if (l.mode === "split") return { ...base, width: `${l.masterWidthPct}%`, flexShrink: 0 };
    return { ...base, flex: 1 };
  };

  const detailStyle = (): ViewStyle => {
    const l = layout();
    const display = detailVisible() ? ("flex" as const) : ("none" as const);
    const base = { display, flexDirection: "column" as const };
    if (l.mode === "divided") return { ...base, flex: 1, marginLeft: l.detailMarginLeft, borderLeftWidth: 1 };
    if (l.mode === "tabletop") return { ...base, flex: 1, marginTop: l.detailMarginTop, borderTopWidth: 1 };
    if (l.mode === "split") return { ...base, flex: 1, borderLeftWidth: 1 };
    return { ...base, flex: 1 };
  };

  const sidePanelStyle = (): ViewStyle => {
    const l = layout();
    return {
      display: "flex",
      flexDirection: "column",
      alignSelf: l.sidePanelAlignSelf,
      width: l.sidePanelWidthPt > 0 ? l.sidePanelWidthPt : "100%",
      marginLeft: l.sidePanelMarginLeftPt,
      paddingBottom: phoneDockOpen() || keyboardFrame().height > 0 ? 8 : 0,
    };
  };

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

  // 内屏竖屏顶部状态块只占右上 144pt（x=525..669）时：左栏导航栏与右栏详情切换栏上移坐进 sa.top=82pt 横条，并严格让开右上遮挡块
  const splitMasterW = (): number => Math.round(((windowSize().width - sa().left - sa().right) * layout().masterWidthPct) / 100);

  const masterTopBarStyle = (): ViewStyle => {
    const l = layout();
    if (!l.topBarInsetMode) return { height: 48 };
    const masterW = splitMasterW();
    return {
      position: "absolute",
      top: -sa().top,
      left: 0,
      height: sa().top,
      width: Math.min(masterW, l.topBarRightLimitPt - sa().left),
      paddingLeft: 4,
      paddingRight: 4,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
    };
  };

  const detailTopBarStyle = (): ViewStyle => {
    const l = layout();
    if (!l.topBarInsetMode) return { height: 48 };
    const masterW = splitMasterW();
    const detailSurfaceLeft = sa().left + masterW;
    const detailW = windowSize().width - sa().right - detailSurfaceLeft;
    return {
      position: "absolute",
      top: -sa().top,
      left: 0,
      height: sa().top,
      width: Math.max(176, Math.min(detailW, l.topBarRightLimitPt - detailSurfaceLeft)),
      paddingLeft: 6,
      paddingRight: 4,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
    };
  };

  return (
    // 根节点全屏铺设氛围背景（含四边 safeArea、右侧 84pt 走廊与底部 Home 区），内页一律 bg-transparent，消除安全区断层与接缝
    <View class="relative flex-1 bg-background" style={{ backgroundImage: surfaceAtmosphere() }}>
      {/* 左侧/主安全内容列：只约束可交互控件避开 safeArea 与键盘；sideTabs 下 safeArea.top=0 时补至少 8pt 顶部呼吸距 */}
      <View
        class="flex-1"
        style={{
          paddingTop: layout().sideTabs ? Math.max(sa().top, 8) : sa().top,
          paddingBottom: sa().bottom + keyboardFrame().height,
          paddingLeft: sa().left,
          paddingRight: sa().right,
        }}
      >
        <PhoneTabPane active={onTasks} style={{ flex: 1, flexDirection: layout().mode === "tabletop" ? "column" : "row" }}>
          <View testID="phone-master-pane" class="min-w-0" style={masterStyle()}>
            <PhoneWorkbench
              compactHeader={layout().mode === "tabletop"}
              topBarStyle={masterTopBarStyle()}
              compactNav={layout().mode === "split"}
            />
          </View>
          <View testID="phone-detail-pane" class="min-w-0 border-border/50" style={detailStyle()}>
            <If when={selectedTask()}>
              {(t) => <PhoneDetail task={t} embedded={layout().mode !== "single"} topBarStyle={detailTopBarStyle()} />}
            </If>
          </View>
        </PhoneTabPane>

        <PhoneTabPane active={() => phoneSection() === "bots"} style={{ flex: 1 }}>
          <View class="w-full flex-1 self-center" style={{ maxWidth: layout().mode !== "single" ? 960 : undefined }}>
            <PhoneBotsPage />
          </View>
        </PhoneTabPane>
        <PhoneTabPane active={() => phoneSection() === "automations"} style={{ flex: 1 }}>
          <View class="w-full flex-1 self-center" style={{ maxWidth: layout().mode !== "single" ? 960 : undefined }}>
            <PhoneAutomationsPage />
          </View>
        </PhoneTabPane>
        <PhoneTabPane active={() => phoneSection() === "manage"} style={{ flex: 1 }}>
          <View class="w-full flex-1 self-center" style={{ maxWidth: layout().mode !== "single" ? 960 : undefined }}>
            <PhoneManage />
          </View>
        </PhoneTabPane>

        {/* 派活区域：Duo 外屏侧 Tab 模式下在左内容区底部展开面板；其余姿态走底部玻璃横 Dock */}
        <If when={layout().sideTabs} else={
          <View class="w-full flex-row" style={dockOuterStyle()}>
            <View testID="phone-dock-wrap" style={dockInnerStyle()}>
              <PhoneDockArea />
            </View>
          </View>
        }>
          <View testID="phone-dock-wrap" style={sidePanelStyle()}>
            <View style={{ display: !inSingleDetail() && (phoneDockOpen() || keyboardFrame().height > 0) ? "flex" : "none", flexDirection: "column" }}>
              <PhoneDispatchPanel />
            </View>
          </View>
        </If>
      </View>

      {/* Duo 右侧竖向玻璃 Tab Rail（根无内边距，right:0 精确贴右缘 84pt 走廊；位置固定不随键盘上推，键盘弹出时自然盖在底部 Rail 上，避免挤压碰撞顶部状态区） */}
      <If when={layout().sideTabs}>
        <View
          testID="phone-side-rail"
          style={{
            position: "absolute",
            right: 0,
            width: sa().right,
            top: layout().railTopInset,
            bottom: sa().bottom + 12,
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
