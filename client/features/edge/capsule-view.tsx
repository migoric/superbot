/** 右缘常驻窄胶囊纯视图：在跑/待批读数、悬停微浮与水滴拉伸入口 */

import alertSvg from "../../assets/icons/breeze-alert.svg";
import inboxSvg from "../../assets/icons/inbox.svg";
import zapSvg from "../../assets/icons/zap.svg";
import { SPRING } from "../../ui/foundation/motion";
import { counts } from "../state/store";
import { CAPSULE_H, CAPSULE_W, edgeWorkbenchOpen } from "./edge-state";
import { StageAvatar, TIcon } from "./edge-visuals";
import { cleanup, createMotion, effect, reduceMotion, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Window } from "nsh/desktop";
import { SHADOW_LIFT, edgeHex } from "../../ui/foundation/atmosphere";

/**
 * 右缘窄胶囊纯视图：收起态分清「在跑数」和「待批角标」，悬停向左滑出快捷入口。
 */
export function EdgeCapsuleView(props: {
  expanded?: boolean;
  onOpenMain: () => void;
  onOpenWorkbench: (focusApprovals?: boolean) => void;
  onHoverChange: (hovered: boolean) => void;
}) {
  // 胶囊本体永远保持竖向 46×158 不变形：悬停只做轻微浮起 + 提亮，杜绝横跳与 hover 抖动
  const lift = createMotion({ initial: { scale: 1 } });
  effect(() => {
    if (props.expanded && !reduceMotion()) {
      void lift.play({ spring: SPRING.snappy, keyframes: [{ scale: 1.03 }] });
    } else {
      void lift.play({ spring: SPRING.snappy, keyframes: [{ scale: 1 }] });
    }
  });

  // 水滴交互物理：不用 await 串联（会停在中间帧等 settle 造成迟滞感），也不用多帧 spring（spring 忽略中间帧）；
  // 改用单段 duration 多关键帧曲线（逐帧播放全部关键帧），按下态由按钮原生 active: 类零延迟承担。
  const droplet = createMotion({ initial: { scaleX: 1, scaleY: 1, translateX: 0, translateY: 0 } });
  const ripple1 = createMotion({ initial: { scale: 0.95, opacity: 0 } });
  const ripple2 = createMotion({ initial: { scale: 0.95, opacity: 0 } });

  const playRipple = () => {
    if (reduceMotion()) return;
    void ripple1.play({
      duration: 680,
      easing: "easeOut",
      keyframes: [
        { opacity: 0.35, scale: 0.96 },
        { opacity: 0, scale: 1.44 },
      ],
    });
    void ripple2.play({
      delay: 110,
      duration: 780,
      easing: "easeOut",
      keyframes: [
        { opacity: 0.25, scale: 0.96 },
        { opacity: 0, scale: 1.62 },
      ],
    });
  };

  const splashDroplet = () => {
    playRipple();
    if (reduceMotion()) return;
    void droplet.play({
      duration: 420,
      easing: "easeInOut",
      keyframes: [
        { scaleX: 1.1, scaleY: 0.9, translateY: 4, easing: "easeOut" },
        { scaleX: 0.95, scaleY: 1.06, translateY: -5, easing: "easeInOut" },
        { scaleX: 1.03, scaleY: 0.98, translateY: 1 },
        { scaleX: 1, scaleY: 1, translateY: 0 },
      ],
    });
  };

  const stretchDroplet = () => {
    playRipple();
    if (reduceMotion()) return;
    void droplet.play({
      duration: 520,
      easing: "easeInOut",
      keyframes: [
        { scaleX: 1.13, scaleY: 0.92, translateX: -9, translateY: 3, easing: "easeOut" },
        { scaleX: 0.95, scaleY: 1.05, translateX: 2, translateY: -2, easing: "easeInOut" },
        { scaleX: 1.02, scaleY: 0.99, translateX: -1, translateY: 0 },
        { scaleX: 1, scaleY: 1, translateX: 0, translateY: 0 },
      ],
    });
  };

  const tipIn = createMotion({
    enter: {
      spring: SPRING.snappy,
      keyframes: [
        { opacity: 0, translateX: 8, scale: 0.95 },
        { opacity: 1, translateX: 0, scale: 1 },
      ],
    },
  });

  const capMotion = createMotion({
    enter: {
      spring: SPRING.gentle,
      keyframes: [
        { opacity: 0, scale: 0.94, translateX: 8 },
        { opacity: 1, scale: 1, translateX: 0 },
      ],
    },
  });

  const dotGlow = createMotion({});
  effect(() => {
    if (counts().running > 0 && !reduceMotion()) {
      void dotGlow.play("glow", { duration: 1800 });
      cleanup(() => dotGlow.stop());
    } else {
      dotGlow.stop();
    }
  });
  const badgePop = createMotion({
    enter: {
      spring: SPRING.snappy,
      keyframes: [
        { opacity: 0, scale: 0.4 },
        { opacity: 1, scale: 1 },
      ],
    },
  });
  let prevApproval = counts().approval;
  let firstSync = true;
  effect(() => {
    const next = counts().approval;
    if (!firstSync && next > prevApproval && !reduceMotion()) {
      void badgePop.play("pulse", { duration: 380 });
    }
    firstSync = false;
    prevApproval = next;
  });

  return (
    <View
      testID="edge-capsule-root"
      style={{ position: "relative", width: CAPSULE_W, height: CAPSULE_H, pointerEvents: "box-none" }}
      onMouseEnter={() => props.onHoverChange(true)}
      onMouseLeave={() => props.onHoverChange(false)}

    >
      {/* 悬停时在左侧探出一枚轻提示气泡（不是按钮横条，可点可不点，移开即隐） */}
      <If when={props.expanded && !edgeWorkbenchOpen()}>
        <View
          style={{
            ...tipIn.style,
            position: "absolute",
            right: 0,
            bottom: CAPSULE_H + 8,
            zIndex: 30,
          }}
        >
          <BaseButton
            testID="edge-hover-tip"
            accessibilityLabel="快捷派活，打开小助手工作台"
            onPress={() => {
              stretchDroplet();
              props.onOpenWorkbench(counts().approval > 0);
            }}
            class={`justify-center flex-row items-center gap-1.5 rounded-full border px-2.5 py-1.5 ${
              counts().approval > 0 ? "border-edge-warn/30 bg-edge-bg" : "border-edge-border-soft bg-edge-bg"
            }`}
          >
            <TIcon src={zapSvg} color={counts().approval > 0 ? edgeHex().warn : edgeHex().accent} size={12} />
            <Text class={`text-caption font-medium ${counts().approval > 0 ? "text-edge-warn" : "text-edge-ink"}`}>
              {counts().approval > 0 ? `${counts().approval > 99 ? "99+" : counts().approval} 待拍板` : "快捷派活"}
            </Text>
          </BaseButton>
        </View>
      </If>

      {/* 竖胶囊本体：外层悬停轻浮，中层水滴弹簧形变，内层入场动效，互不覆盖 transform */}
      <View style={lift.style}>
        {/* 外扩水波纹环：放在 overflow-hidden 之外，不拦截指针 */}
        <View
          testID="edge-ripple-ring"
          style={{
            position: "absolute",
            left: -3,
            top: -3,
            width: CAPSULE_W + 6,
            height: CAPSULE_H + 6,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: edgeHex().accent,
            pointerEvents: "none",
            transformOrigin: "center",
            opacity: ripple1.opacity,
            transform: ripple1.transform,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: -3,
            top: -3,
            width: CAPSULE_W + 6,
            height: CAPSULE_H + 6,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: edgeHex().border,
            pointerEvents: "none",
            transformOrigin: "center",
            opacity: ripple2.opacity,
            transform: ripple2.transform,
          }}
        />
        <View style={{ ...droplet.style, width: CAPSULE_W, height: CAPSULE_H, transformOrigin: "center" }}>
          <View
            testID="edge-capsule-body"
            class={`rounded-full border bg-edge-bg flex-col items-center overflow-hidden ${
              props.expanded ? "border-edge-border" : "border-edge-border-soft"
            }`}
            style={{ ...capMotion.style, width: CAPSULE_W, height: CAPSULE_H, boxShadow: SHADOW_LIFT }}
          >
            <BaseButton
              testID="edge-logo-btn"
              accessibilityLabel="打开 SuperBot 主窗口"
              onPress={() => {
                splashDroplet();
                props.onOpenMain();
              }}
              class="flex-row mt-2 size-10 items-center justify-center rounded-full hover:bg-edge-surface transition-transform active:scale-95"
            >
              <StageAvatar pixelSize={34} />
            </BaseButton>

            <View class="my-2 h-px w-5 bg-edge-border-soft" />

            <BaseButton
              testID="edge-running-btn"
              accessibilityLabel={`正在运行 ${counts().running} 个任务，点击查看`}
              onPress={() => {
                stretchDroplet();
                props.onOpenWorkbench(false);
              }}
              class="justify-center flex-row items-center gap-1 rounded-full px-2 py-1.5 hover:bg-edge-surface transition-transform active:scale-95"
            >
              <View
                class={`size-1.5 rounded-full ${counts().running > 0 ? "bg-edge-ok" : "bg-edge-border"}`}
                style={dotGlow.style}
              />
              <If when={counts().running > 0}>
                <Text testID="edge-running-count" class="text-small font-semibold text-edge-ink-bright">
                  {String(counts().running)}
                </Text>
              </If>
            </BaseButton>

            <View class="mt-auto mb-2.5">
              <BaseButton
                testID="edge-approval-btn"
                accessibilityLabel={`待批任务 ${counts().approval} 个，点击处理`}
                onPress={() => {
                  stretchDroplet();
                  props.onOpenWorkbench(true);
                }}
                class="justify-center flex-row items-center gap-1 rounded-md px-1.5 py-1.5 hover:bg-edge-surface transition-transform active:scale-95"
              >
                <TIcon
                  src={counts().approval > 0 ? alertSvg : inboxSvg}
                  color={counts().approval > 0 ? edgeHex().warn : edgeHex().ink}
                  size={16}
                />
                <If when={counts().approval > 0}>
                  <View
                    class="min-w-[16px] items-center justify-center rounded-full bg-edge-warn-bg px-1"
                    style={badgePop.style}
                  >
                    <Text testID="edge-approval-badge" class="text-caption font-semibold text-edge-warn">
                      {counts().approval > 99 ? "99+" : String(counts().approval)}
                    </Text>
                  </View>
                </If>
              </BaseButton>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}

/**
 * 悬浮工作台纯视图（A 胶囊点开后的 B 卡片内拍板 + 派活 + 在跑进度）：
 * 不直接调用 Window API，方便在测试里独立挂载验证完整交互。
 */
