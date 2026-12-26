/**
 * 右缘常驻助手桌面宿主：负责无边框置顶窗体几何、hover 开合与窗口生命周期；
 * 纯视图组件见 ./capsule-view、./workbench-panel 与 ./edge-visuals。
 */

import { openTaskInDesktop, tasks } from "../state/store";
import { EdgeCapsuleView } from "./capsule-view";
import { CAPSULE_W, CARD_GAP, dockLayoutFor, edgeCardMounted, edgeClosing, edgeEnabled, edgeError, edgeFocusTaskId, edgeFollowUp, edgeHovered, edgePresentNonce, edgeWorkbenchOpen, estimateCardHeight, hydrateEdgePrefs, pickEdgeApprovalTasks, pickEdgeDoneTasks, pickEdgeRunningTasks, type Rect } from "./edge-state";
import { IS_DESKTOP, showMainWindow, clearEdgeNotice } from "./edge-visuals";
import { EdgeWorkbenchPanel } from "./workbench-panel";
import { cleanup, effect, signal, View } from "nsh";
import { displays, Window, type WindowRef } from "nsh/desktop";

let edgeHoverTimer: ReturnType<typeof setTimeout> | null = null;

function primaryVisibleRect(): Rect {
  const list = displays();
  const d = list.find((x) => x.primary) ?? list[0];
  if (!d) return { x: 0, y: 0, width: 1440, height: 900 };
  const vb = d.visibleBounds;
  return { x: vb.origin.x, y: vb.origin.y, width: vb.size.width, height: vb.size.height };
}

/**
 * 右缘常驻单窗口宿主（Edge Dock）：
 * - 只创建一个原生 overlay 窗口，定位后永不 resize / move；透明区域靠 box-none 穿透给下层软件，不占桌面；
 * - 悬停展开胶囊、点开 morph 拉出工作台全部是同一 React 树内的纯 GPU transform / opacity 动画；
 * - 关闭工作台只播反向形变后卸载卡片视图，原生窗口保留待命，下次打开零创建开销。
 */
export function EdgeCompanionHost() {
  if (!IS_DESKTOP) return <If when={false}>{null}</If>;

  const dockWin = signal<WindowRef | null>(null);
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let closeSeq = 0;

  const syncWindowFrame = () => {
    const w = dockWin() ?? Window.get("edge-dock");
    if (!w || !edgeEnabled()) return;
    const target = dockLayoutFor(primaryVisibleRect()).window;
    w.setBounds({ origin: { x: target.x, y: target.y }, size: { width: target.width, height: target.height } });
    if (!w.state()?.visible) w.show();
  };


  // 初始化偏好 & 常驻单窗口生命周期
  effect(() => {
    void hydrateEdgePrefs();
    if (!edgeEnabled()) {
      edgeHovered.set(false);
      edgeWorkbenchOpen.set(false);
      edgeCardMounted.set(false);
      edgeClosing.set(false);
      closeSeq += 1;
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      const existing = dockWin() ?? Window.get("edge-dock");
      if (existing) existing.close();
      dockWin.set(null);
      return;
    }
    let w = dockWin() ?? Window.get("edge-dock");
    if (!w) {
      try {
        w = Window.open(
          () => <EdgeDockSurface />,
          {
            id: "edge-dock",
            kind: "overlay",
            title: "SuperBot 右缘助手",
            frame: "none",
            transparent: true,
            level: "floating",
            focusable: true,
            activate: false,
            resizable: false,
            movable: false,
            minimizable: false,
            maximizable: false,
            taskbar: false,
            closeOnBlur: false,
            closeOnEscape: false,
            closeOnPress: false,
            pointerEvents: "box-none",
            workspaces: "current",
            defaultSize: { width: 736, height: 700 },
          },
        );
        dockWin.set(w);
        w.on("close", () => {
          dockWin.set(null);
        });
        // 键盘焦点从卡片上离开后自动收回卡片（保留胶囊常驻）
        let cardHadFocus = false;
        w.on("focusChange", ({ focused }) => {
          if (focused) {
            if (edgeCardMounted()) cardHadFocus = true;
            return;
          }
          if (cardHadFocus && edgeWorkbenchOpen() && edgeEnabled()) {
            cardHadFocus = false;
            setTimeout(() => {
              const cur = dockWin() ?? Window.get("edge-dock");
              if (edgeWorkbenchOpen() && !cur?.state()?.focused) edgeWorkbenchOpen.set(false);
            }, 180);
          }
        });
      } catch (e) {
        console.warn("[edge] open dock window failed", e);
        dockWin.set(null);
        return;
      }
    }
    syncWindowFrame();
  });

  // 显示器变化时校准一次常驻窗口 frame（平时悬停、开合完全不碰 setBounds）
  effect(() => {
    displays();
    if (edgeEnabled()) syncWindowFrame();
  });

  // 工作台开合：打开立即挂载卡片；关闭先播 170ms 收拢回胶囊动画，再卸载卡片视图
  effect(() => {
    const open = edgeWorkbenchOpen();
    if (open) {
      closeSeq += 1;
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      edgeClosing.set(false);
      edgeCardMounted.set(true);
      return;
    }
    if (!edgeCardMounted()) {
      edgeClosing.set(false);
      return;
    }
    if (edgeClosing()) return;
    edgeClosing.set(true);
    const seq = ++closeSeq;
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (seq !== closeSeq || edgeWorkbenchOpen()) return;
      edgeCardMounted.set(false);
      edgeClosing.set(false);
    }, 175);
  });

  // 系统通知点击（edgePresentNonce 自增）：把窗口带到最前并聚焦
  effect(() => {
    const nonce = edgePresentNonce();
    if (nonce > 0 && edgeEnabled() && edgeWorkbenchOpen()) {
      edgeCardMounted.set(true);
      const w = dockWin() ?? Window.get("edge-dock");
      if (w) {
        if (!w.state()?.visible) w.show();
        w.focus();
      }
    }
  });

  cleanup(() => {
    if (hoverTimer) clearTimeout(hoverTimer);
    if (closeTimer) clearTimeout(closeTimer);
    clearEdgeNotice();
    const w = dockWin() ?? Window.get("edge-dock");
    if (w) w.close();
  });

  return <View testID="edge-companion-host" class="h-0 w-0 overflow-hidden" />;
}

/** 常驻窗口内的单棵树布局：左列工作台 morph 舞台 + 右列胶囊槽位（所有透明区域 box-none 穿透） */

function EdgeDockSurface() {
  const layout = () => dockLayoutFor(primaryVisibleRect());
  const cardH = () =>
    estimateCardHeight(
      {
        runningCount: pickEdgeRunningTasks(tasks(), 3).length,
        approvalCount: pickEdgeApprovalTasks(tasks(), 4).length,
        doneCount: pickEdgeDoneTasks(tasks(), 2).length,
        hasFollowUp: edgeFollowUp() !== null,
      },
      layout().cardHeight,
    );
  const cardTop = () =>
    Math.max(10, Math.min(layout().window.height - cardH() - 10, Math.round(layout().capCenterY - cardH() / 2)));
  const originInCard = (): [number, number] => [
    layout().cardWidth + CARD_GAP + CAPSULE_W / 2,
    layout().capCenterY - cardTop(),
  ];

  const onHoverChange = (hovered: boolean) => {
    // 延迟逻辑与宿主一致：80ms 内滑入、220ms 后收回
    if (edgeHoverTimer) {
      clearTimeout(edgeHoverTimer);
      edgeHoverTimer = null;
    }
    if (hovered) {
      edgeHoverTimer = setTimeout(() => {
        edgeHovered.set(true);
        edgeHoverTimer = null;
      }, 60);
    } else {
      edgeHoverTimer = setTimeout(() => {
        edgeHovered.set(false);
        edgeHoverTimer = null;
      }, 220);
    }
  };

  const openWorkbench = (focusApprovals?: boolean) => {
    if (focusApprovals) {
      const first = pickEdgeApprovalTasks(tasks(), 1)[0];
      edgeFocusTaskId.set(first ? first.id : null);
    }
    edgeError.set(null);
    edgeClosing.set(false);
    edgeWorkbenchOpen.set(true);
    edgeCardMounted.set(true);
    const w = Window.get("edge-dock");
    if (w) {
      w.focus();
    }
  };

  return (
    <View testID="edge-dock-root" class="h-full w-full flex-row items-start" style={{ pointerEvents: "box-none" }}>
      {/* 左列：固定槽位宽度，开合不改变右侧胶囊位置；外层透明区 box-none 穿透 */}
      <View
        class="flex-col"
        style={{
          width: layout().cardWidth,
          height: cardH(),
          marginTop: cardTop(),
          pointerEvents: "box-none",
        }}
      >
        <If when={edgeCardMounted()}>
          <EdgeWorkbenchPanel
            origin={originInCard()}
            onClose={() => edgeWorkbenchOpen.set(false)}
            onOpenMain={() => {
              edgeWorkbenchOpen.set(false);
              showMainWindow();
            }}
            onOpenTaskInMain={(taskId) => {
              edgeWorkbenchOpen.set(false);
              openTaskInDesktop(taskId);
              showMainWindow();
            }}
          />
        </If>
      </View>

      {/* 右列：胶囊槽位，右对齐，收起与悬停展开右缘永远对齐同一屏幕坐标 */}
      <View
        class="flex-col items-end justify-center"
        style={{
          width: layout().slotWidth,
          height: 172,
          marginLeft: CARD_GAP,
          marginTop: layout().capCenterY - 86,
          pointerEvents: "box-none",
        }}
      >
        <EdgeCapsuleView
          expanded={edgeHovered()}
          onOpenMain={() => showMainWindow()}
          onOpenWorkbench={(focusApprovals) => openWorkbench(focusApprovals)}
          onHoverChange={onHoverChange}
        />
      </View>
    </View>
  );
}
