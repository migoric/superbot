import {
  Clipboard,
  Image,
  Scroll,
  Text,
  View,
  cleanup,
  createMotion,
  effect,
  platform,
  motions,
  reduceMotion,
  signal,
  type InputRef,
} from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Window, displays, type WindowRef } from "nsh/desktop";
import brandIcon from "../../assets/brand/app-icon.png";
import zapSvg from "../../assets/icons/zap.svg";
import xSvg from "../../assets/icons/breeze-x.svg";
import copySvg from "../../assets/icons/copy.svg";
import refreshSvg from "../../assets/icons/refresh.svg";
import inboxSvg from "../../assets/icons/inbox.svg";
import alertSvg from "../../assets/icons/breeze-alert.svg";
import { SHADOW_FLOAT } from "../../ui/foundation/atmosphere.ts";
import { BotAvatar } from "../../ui/avatar";
import { SPRING } from "../../ui/foundation/motion.ts";
import { steerActiveTask } from "../state/rsi";

type SvgAsset = Parameters<typeof Image>[0]["src"];

function TIcon(props: { src: SvgAsset; color: string; size?: number }) {
  const s = props.size ?? 16;
  return (
    <Image
      src={props.src}
      class="shrink-0"
      style={{ width: s, height: s, tintColor: props.color }}
    />
  );
}
import {
  actionError,
  botById,
  bots,
  counts,
  decideEdgeApproval,
  openTaskInDesktop,
  submitEdgeDispatch,
  tasks,
  templates,
  openSettings,
  tick,
} from "../state/store";
import type { Task } from "../core/task-model";
import {
  CAPSULE_EXPANDED_W,
  CARD_GAP,
  CAPSULE_H,
  CAPSULE_W,
  WORKBENCH_W,
  edgeClipboardText,
  edgeClosing,
  edgeDeciding,
  edgeDraft,
  edgeEnabled,
  edgeError,
  edgeFocusTaskId,
  edgeHovered,
  edgeIncludeClipboard,
  edgeNotice,
  edgePresentNonce,
  edgeSending,
  edgeTarget,
  edgeWorkbenchOpen,
  hydrateEdgePrefs,
  dockLayoutFor,
  edgeCardMounted,
  edgeFollowUp,
  estimateCardHeight,
  doneSummaryText,
  pickEdgeDoneTasks,
  pickEdgeApprovalTasks,
  pickEdgeRunningTasks,
  approvalSummary,
  runningStepText,
  taskProgressRatio,
  activeMentionRange,
  filterMentionCandidates,
  mentionBotInText,
  type Rect,
} from "./edge-state";

/** 待机睡觉漂浮 z z Z：两枚小字母错峰上飘渐隐，安静不抢戏 */
function SleepZzz(props: { size: number }) {
  const z1 = createMotion({ initial: { opacity: 0 } });
  const z2 = createMotion({ initial: { opacity: 0 } });
  effect(() => {
    if (reduceMotion()) return;
    const frames = [
      { opacity: 0, translateY: 3 },
      { opacity: 0.85, translateY: -3 },
      { opacity: 0, translateY: -10 },
    ];
    void z1.play({ duration: 2800, iterations: "infinite", easing: "easeInOut", keyframes: frames });
    const timer = setTimeout(() => {
      void z2.play({ duration: 2800, iterations: "infinite", easing: "easeInOut", keyframes: frames });
    }, 1400);
    cleanup(() => {
      clearTimeout(timer);
      z1.stop();
      z2.stop();
    });
  });
  return (
    <View style={{ position: "absolute", width: 0, height: 0, right: 1, top: 0, pointerEvents: "none" }}>
      <Text
        class="absolute font-bold text-[#8fbfa6]"
        style={{ fontSize: Math.max(9, Math.round(props.size * 0.28)), right: 4, top: 8, opacity: z1.opacity, transform: z1.transform }}
      >
        z
      </Text>
      <Text
        class="absolute font-bold text-[#b8e0cd]"
        style={{ fontSize: Math.max(11, Math.round(props.size * 0.34)), right: -3, top: -2, opacity: z2.opacity, transform: z2.transform }}
      >
        Z
      </Text>
    </View>
  );
}

/**
 * 右缘门面头像三态：
 * - 待拍板：当前待批任务的专员玩偶瞪眼（waiting）；
 * - 干活中：当前在跑任务的专员玩偶冒思考点（working）——按正在干活的角色变化；
 * - 收工空闲：回到 App 品牌图标 + 睡觉 zzz 动画（SleepZzz）。
 */
const edgePatQuip = signal<string | null>(null);
const PAT_QUIPS = [
  "戳我干嘛，活干完啦？👀",
  "拍一拍，元气充满 ⚡",
  "收到鼓励！这单一定漂亮 ✨",
  "轻点轻点，发型乱了～",
  "这就去帮专员把把关！",
];

export function patQuipFor(clickCount: number): string {
  if (clickCount > 0 && clickCount % 5 === 0) return "好啦好啦，我去催专员干活啦～（光圈祝福已送达 ✨）";
  return PAT_QUIPS[Math.abs(clickCount - 1) % PAT_QUIPS.length]!;
}

function PattableStageAvatar(props: { pixelSize: number }) {
  const patCount = signal(0);
  const patMotion = createMotion({ initial: { scale: 1, translateY: 0, rotate: 0 } });
  const haloMotion = createMotion({ initial: { scale: 0.85, opacity: 0 } });
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onPat = (): void => {
    const next = patCount() + 1;
    patCount.set(next);
    edgePatQuip.set(patQuipFor(next));
    // 单段 duration 多关键帧曲线（不用 spring，避免 spring 忽略中间帧），Q 弹拍扁回弹
    void patMotion.play({
      duration: 380,
      easing: "easeInOut",
      keyframes: [
        { scale: 1.16, translateY: -5, rotate: -8, easing: "easeOut" },
        { scale: 0.94, translateY: 1, rotate: 6 },
        { scale: 1.05, translateY: -2, rotate: -3 },
        { scale: 1, translateY: 0, rotate: 0 },
      ],
    });
    if (next % 5 === 0) {
      // 每拍 5 次触发一次祝福光圈扩散
      void haloMotion.play({
        duration: 720,
        easing: "easeOut",
        keyframes: [
          { scale: 0.85, opacity: 0.6 },
          { scale: 1.85, opacity: 0 },
        ],
      });
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => edgePatQuip.set(null), 2_800);
  };

  return (
    <View class="relative shrink-0 items-center justify-center" style={{ width: 44, height: 44 }}>
      <View
        testID="edge-pat-halo"
        class="absolute size-11 rounded-full border-2 border-[#8df0c4]"
        style={{ opacity: haloMotion.opacity, transform: haloMotion.transform }}
      />
      <BaseButton
        testID="edge-doll-pat"
        accessibilityLabel="拍一拍专员玩偶"
        onPress={onPat}
        class="flex-row items-center justify-center rounded-xl"
      >
        <View style={{ transform: patMotion.transform }}>
          <StageAvatar pixelSize={props.pixelSize} />
        </View>
      </BaseButton>
    </View>
  );
}

function StageAvatar(props: { pixelSize: number }) {
  const sleep = () => counts().approval === 0 && counts().running === 0;
  const botId = () => {
    const p = pickEdgeApprovalTasks(tasks(), 1)[0];
    if (p?.botId) return p.botId;
    const r = pickEdgeRunningTasks(tasks(), 1)[0];
    return r?.botId || "assistant";
  };
  return (
    <If
      when={!sleep()}
      else={
        <View
          testID="edge-sleep-avatar"
          class="relative shrink-0 items-center justify-center"
          style={{ width: props.pixelSize, height: props.pixelSize }}
        >
          <Image
            src={brandIcon}
            style={{
              width: Math.round(props.pixelSize * 0.76),
              height: Math.round(props.pixelSize * 0.76),
              borderRadius: 7,
            }}
          />
          <SleepZzz size={props.pixelSize} />
        </View>
      }
    >
      <BotAvatar
        botId={botId()}
        name={botById(botId())?.name}
        hue={botById(botId())?.hue ?? 0}
        mood={counts().approval > 0 ? "waiting" : "working"}
        pixelSize={props.pixelSize}
      />
    </If>
  );
}

/** 10px 低饱和进度小圆环：只表达「正在动」，用 `motions.spin` 预置（自动遵守 Reduce Motion） */
function MiniRing() {
  const spin = createMotion({ enter: motions.spin });
  return (
    <View
      class="shrink-0 rounded-full border-[1.5px]"
      style={{
        width: 10,
        height: 10,
        borderColor: "rgba(159, 212, 187, 0.2)",
        borderTopColor: "#9fd4bb",
        transform: spin.transform,
      }}
    />
  );
}

const IS_DESKTOP = platform.os === "macos" || platform.os === "windows" || platform.os === "linux";

function showMainWindow() {
  const w = Window.get("main");
  if (!w) return;
  w.show();
  w.focus();
}

let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let edgeHoverTimer: ReturnType<typeof setTimeout> | null = null;
function flashNotice(msg: string) {
  if (noticeTimer) clearTimeout(noticeTimer);
  edgeNotice.set(msg);
  noticeTimer = setTimeout(() => {
    if (edgeNotice() === msg) edgeNotice.set(null);
    noticeTimer = null;
  }, 4500);
}

function primaryVisibleRect(): Rect {
  const list = displays();
  const d = list.find((x) => x.primary) ?? list[0];
  if (!d) return { x: 0, y: 0, width: 1440, height: 900 };
  const vb = d.visibleBounds;
  return { x: vb.origin.x, y: vb.origin.y, width: vb.size.width, height: vb.size.height };
}

function fmtElapsed(t: Task, now: number): string {
  const start = t.startedAt ?? t.createdAt ?? now;
  const sec = Math.max(0, Math.floor((now - start) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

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
      void lift.play({ spring: SPRING.snappy, keyframes: [{ scale: 1.04 }] });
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
        { opacity: 0.55, scale: 0.96 },
        { opacity: 0, scale: 1.44 },
      ],
    });
    void ripple2.play({
      delay: 110,
      duration: 780,
      easing: "easeOut",
      keyframes: [
        { opacity: 0.4, scale: 0.96 },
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
            right: CAPSULE_W + 4,
            top: Math.round(CAPSULE_H / 2) - 16,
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
              counts().approval > 0 ? "border-[#6e5424] bg-[#2b2314]" : "border-[#3d6e5b] bg-[#182d24]"
            }`}
          >
            <TIcon src={zapSvg} color={counts().approval > 0 ? "#fbbf24" : "#6ee7b7"} size={12} />
            <Text class={`text-caption font-semibold ${counts().approval > 0 ? "text-[#fde68a]" : "text-[#d7f2e5]"}`}>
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
            borderWidth: 2,
            borderColor: "#6ee7b7",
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
            borderWidth: 1.2,
            borderColor: "#b8f7da",
            pointerEvents: "none",
            transformOrigin: "center",
            opacity: ripple2.opacity,
            transform: ripple2.transform,
          }}
        />
        <View style={{ ...droplet.style, width: CAPSULE_W, height: CAPSULE_H, transformOrigin: "center" }}>
          <View
            testID="edge-capsule-body"
            class={`rounded-full border bg-[#15241e] flex-col items-center overflow-hidden ${
              props.expanded ? "border-[#4f8f76]" : "border-[#2d4a3e]"
            }`}
            style={{ ...capMotion.style, width: CAPSULE_W, height: CAPSULE_H }}
          >
            {/* 水滴高光膜 */}
            <View
              style={{
                position: "absolute",
                top: 4,
                left: 6,
                right: 6,
                height: 54,
                borderRadius: 99,
                backgroundImage: "linear-gradient(180deg, rgba(220, 255, 236, 0.14), rgba(220, 255, 236, 0))",
                pointerEvents: "none",
              }}
            />
            <BaseButton
              testID="edge-logo-btn"
              accessibilityLabel="打开 SuperBot 主窗口"
              onPress={() => {
                splashDroplet();
                props.onOpenMain();
              }}
              class="flex-row mt-2 size-10 items-center justify-center rounded-full hover:bg-[#1d352b] transition-transform active:scale-95"
            >
              <StageAvatar pixelSize={34} />
            </BaseButton>

            <View class="my-2 h-px w-5 bg-[#2d4a3e]" />

            <BaseButton
              testID="edge-running-btn"
              accessibilityLabel={`正在运行 ${counts().running} 个任务，点击查看`}
              onPress={() => {
                stretchDroplet();
                props.onOpenWorkbench(false);
              }}
              class="justify-center flex-row items-center gap-1 rounded-full px-2 py-1.5 hover:bg-[#1d352b] transition-transform active:scale-95"
            >
              <View
                class={`size-1.5 rounded-full ${counts().running > 0 ? "bg-[#34d399]" : "bg-[#4b675b]"}`}
                style={dotGlow.style}
              />
              <If when={counts().running > 0}>
                <Text testID="edge-running-count" class="text-small font-bold text-[#6ee7b7]">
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
                class="justify-center flex-row items-center gap-1 rounded-xl px-1.5 py-1.5 hover:bg-[#1d352b] transition-transform active:scale-95"
              >
                <TIcon
                  src={counts().approval > 0 ? alertSvg : inboxSvg}
                  color={counts().approval > 0 ? "#fbbf24" : "#8ba69a"}
                  size={16}
                />
                <If when={counts().approval > 0}>
                  <View
                    class="min-w-[16px] items-center justify-center rounded-full bg-[#f59e0b] px-1"
                    style={badgePop.style}
                  >
                    <Text testID="edge-approval-badge" class="text-[10px] font-bold text-[#1a1205]">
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
export function EdgeWorkbenchPanel(props: {
  onClose: () => void;
  onOpenMain: () => void;
  onOpenTaskInMain: (taskId: string) => void;
  /** morph 缩放锚点（相对卡片左上角的点坐标，指向胶囊中心） */
  origin?: [number, number];
}) {
  const inputRef = signal<InputRef | null>(null);
  const steerTarget = signal<{ id: string; title: string } | null>(null);
  const steerMode = signal<'steer' | 'queue'>('steer');
  const botMenuOpen = signal(false);
  const moreOpen = signal(false);
  const mentionCaret = signal(0);
  const mentionActiveId = signal<string | null>(null);
  const mentionDismissed = signal(false);
  const origin = props.origin ?? [WORKBENCH_W + 32, 200];
  // 连续形变：缩放原点锚在胶囊中心；所有通道同一弹簧时间轴同步起停
  const pullIn = createMotion({
    enter: {
      spring: { stiffness: 310, damping: 27, mass: 0.85 },
      keyframes: [
        { opacity: 0, scaleX: 0.17, scaleY: 0.26, translateX: 14 },
        { opacity: 1, scaleX: 1, scaleY: 1, translateX: 0 },
      ],
    },
  });
  // 内容层只做纯透明度淡入（不做位移，避免文字和外框不同步）
  const contentFade = createMotion({
    enter: { delay: 65, duration: 160, keyframes: [{ opacity: 0 }, { opacity: 1 }] },
  });

  effect(() => {
    if (edgeClosing()) {
      void pullIn.play({
        spring: { stiffness: 380, damping: 32, mass: 0.85 },
        keyframes: [
          { opacity: 1, scaleX: 1, scaleY: 1, translateX: 0 },
          { opacity: 0, scaleX: 0.17, scaleY: 0.26, translateX: 14 },
        ],
      });
    }
  });

  effect(() => {
    void Clipboard.readText()
      .then((txt) => edgeClipboardText.set(txt ?? ""))
      .catch(() => {});
    const t = setTimeout(() => inputRef()?.focus(), 90);
    cleanup(() => clearTimeout(t));
  });

  const running = () => pickEdgeRunningTasks(tasks(), 3);
  const approvals = () => {
    const list = [...pickEdgeApprovalTasks(tasks(), 6)];
    const fid = edgeFocusTaskId();
    if (fid) {
      const idx = list.findIndex((t) => t.id === fid);
      if (idx > 0) {
        const [hit] = list.splice(idx, 1);
        list.unshift(hit);
      }
    }
    return list;
  };
  const doneList = () => pickEdgeDoneTasks(tasks(), 2);
  const starters = () => templates().slice(0, 3);
  const allTargets = () => bots().filter((b) => b.kind !== "router" && b.id !== "router");
  const routerName = () => bots().find((b) => b.kind === "router")?.name ?? "中枢";
  const mentionRange = () => activeMentionRange(edgeDraft(), mentionCaret());
  const mentionCandidates = () => {
    if (!edgeWorkbenchOpen() || mentionDismissed()) return [];
    const m = mentionRange();
    if (!m) return [];
    return filterMentionCandidates(allTargets(), m.query, 8);
  };
  const mentionMenuOpen = () => mentionCandidates().length > 0;
  const activeMentionCandidate = () => {
    const list = mentionCandidates();
    const id = mentionActiveId();
    return list.find((b) => b.id === id) ?? list[0] ?? null;
  };

  const pickMention = (bot: { id: string; name: string }) => {
    const m = activeMentionRange(edgeDraft(), mentionCaret()) ?? { start: 0, end: 0, query: "" };
    const insert = `@${bot.name} `;
    const next = edgeDraft().slice(0, m.start) + insert + edgeDraft().slice(m.end);
    const nextCaret = m.start + insert.length;
    edgeDraft.set(next);
    mentionCaret.set(nextCaret);
    mentionActiveId.set(null);
    mentionDismissed.set(false);
    edgeTarget.set(null); // 清掉旧的胶囊手动指定，避免旧 botId 覆盖文本里的 @点名
    botMenuOpen.set(false);
    setTimeout(() => {
      inputRef()?.focus();
      inputRef()?.setSelection(nextCaret, nextCaret);
    }, 30);
  };

  const moveMentionSelection = (delta: number) => {
    const list = mentionCandidates();
    if (list.length === 0) return;
    const curId = activeMentionCandidate()?.id;
    const idx = Math.max(0, list.findIndex((b) => b.id === curId));
    const nextIdx = (idx + delta + list.length) % list.length;
    mentionActiveId.set(list[nextIdx]!.id);
  };

  const targetLabel = () => {
    const id = edgeTarget() ?? mentionBotInText(edgeDraft(), allTargets())?.id ?? null;
    if (!id) return "✦ 自动路由 ▾";
    const b = botById(id);
    return b ? `${b.name} ▾` : "✦ 自动路由 ▾";
  };

  const readClipboardNow = async () => {
    try {
      const txt = await Clipboard.readText();
      edgeClipboardText.set(txt ?? "");
      if (txt && txt.trim()) {
        edgeIncludeClipboard.set(true);
      } else {
        flashNotice("剪贴板里暂时没有文本");
      }
    } catch {
      flashNotice("暂时读不到剪贴板内容");
    }
  };

  const send = async () => {
    if (mentionMenuOpen()) {
      const b = activeMentionCandidate();
      if (b) pickMention(b);
      return;
    }
    if (edgeSending()) return;
    const q = edgeDraft().trim();
    if (!q) {
      edgeError.set("先写一句要派的话，再回车派出");
      return;
    }
    const st = steerTarget();
    if (st) {
      edgeSending.set(true);
      edgeError.set(null);
      const mode = steerMode();
      try {
        const res = await steerActiveTask(st.id, q, mode);
        edgeDraft.set("");
        steerTarget.set(null);
        flashNotice(mode === "queue"
          ? (res.dispatched ? "当前已空闲，已直接派出 ✓" : "已排队 ✓ 当前这单跑完自动接着交代")
          : "已插话接管 ✓ 已带着已抓材料继续执行");
      } catch (e) {
        edgeError.set(e instanceof Error && e.message ? e.message : "插话失败，请检查连接");
      } finally {
        edgeSending.set(false);
      }
      return;
    }
    const effectiveBotId = edgeTarget() ?? mentionBotInText(q, allTargets())?.id ?? null;
    botMenuOpen.set(false);
    moreOpen.set(false);
    edgeSending.set(true);
    edgeError.set(null);
    try {
      await submitEdgeDispatch(
        q,
        effectiveBotId,
        edgeIncludeClipboard() ? edgeClipboardText() : undefined,
        edgeFollowUp()?.contextId ?? null,
      );
      edgeDraft.set("");
      edgeFollowUp.set(null);
      flashNotice("已派出 ✓ 专员已在后台接手");
    } catch (e) {
      edgeError.set(e instanceof Error && e.message ? e.message : "派出失败，请检查本机服务连接");
    } finally {
      edgeSending.set(false);
    }
  };

  const decideOne = async (taskId: string, allow: boolean) => {
    if (edgeDeciding()[taskId] !== undefined) return;
    edgeError.set(null);
    edgeDeciding.update((m) => ({ ...m, [taskId]: allow }));
    const ok = await decideEdgeApproval(taskId, allow);
    edgeDeciding.update((m) => {
      const next = { ...m };
      delete next[taskId];
      return next;
    });
    if (ok) {
      flashNotice(allow ? "已批准 ✓ 任务继续执行" : "已拒绝该操作");
      if (edgeFocusTaskId() === taskId) edgeFocusTaskId.set(null);
    } else {
      edgeError.set(actionError() ?? "审批未提交成功，请点开详情处理");
    }
  };

  const startFollowUp = (t: Task) => {
    edgeError.set(null);
    steerTarget.set(null);
    const rawTitle = t.customTitle || t.title || "上次任务";
    edgeFollowUp.set({
      contextId: t.contextId ?? t.id,
      botId: t.botId,
      title: rawTitle.length > 14 ? `${rawTitle.slice(0, 14)}…` : rawTitle,
    });
    setTimeout(() => inputRef()?.focus(), 40);
  };

  const startSteer = (t: Task, mode: "steer" | "queue") => {
    edgeError.set(null);
    edgeFollowUp.set(null);
    const rawTitle = t.customTitle || t.title || "在跑任务";
    steerTarget.set({ id: t.id, title: rawTitle.length > 14 ? `${rawTitle.slice(0, 14)}…` : rawTitle });
    steerMode.set(mode);
    setTimeout(() => inputRef()?.focus(), 40);
  };

  return (
    <View
      testID="edge-workbench"
      class="h-full w-full flex-col overflow-hidden rounded-[24px] border border-[#2f5545] bg-[#13211b]"
      style={{ ...pullIn.style, transformOrigin: origin, boxShadow: SHADOW_FLOAT }}
      captureKeys={mentionMenuOpen() ? ["up", "down", "escape"] : "none"}
      onKeyDown={(e) => {
        if (e.isComposing) return;
        if (mentionMenuOpen()) {
          if (e.key === "ArrowDown") {
            moveMentionSelection(1);
            return;
          }
          if (e.key === "ArrowUp") {
            moveMentionSelection(-1);
            return;
          }
        }
        if (e.key === "Escape") {
          if (mentionMenuOpen()) {
            mentionDismissed.set(true);
            return;
          }
          if (botMenuOpen()) botMenuOpen.set(false);
          else if (moreOpen()) moreOpen.set(false);
          else props.onClose();
        }
      }}
    >
      {/* 头部：品牌 + 状态感知副文案 + 更多/关闭 */}
      <View class="flex-row items-center justify-between px-5 pt-4 pb-3">
        <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
          <PattableStageAvatar pixelSize={36} />
          <View class="min-w-0 flex-col gap-0.5">
            <Text class="truncate text-subhead font-bold text-[#f0faf5]">{routerName()} · 小助手</Text>
            <Text class="text-caption text-[#86a596]">
              {counts().running === 0 && counts().approval === 0
                ? "小憩中 · 有活随时叫醒我"
                : `${counts().running} 个在跑 · ${counts().approval} 个待批`}
            </Text>
          </View>
        </View>
        <View class="flex-row items-center gap-1.5">
          <BaseButton
            testID="edge-more-btn"
            accessibilityLabel="更多选项"
            onPress={() => {
              botMenuOpen.set(false);
              moreOpen.set(!moreOpen());
            }}
            class="flex-row size-7 items-center justify-center rounded-full hover:bg-[#1e352b]"
          >
            <Text class="text-body font-bold text-[#9ec0b1]">⋯</Text>
          </BaseButton>
          <BaseButton
            testID="edge-close-btn"
            accessibilityLabel="收起工作台"
            onPress={() => props.onClose()}
            class="flex-row size-7 items-center justify-center rounded-full bg-[#1c3027] hover:bg-[#264538]"
          >
            <TIcon src={xSvg} color="#b7d4c6" size={14} />
          </BaseButton>
        </View>
      </View>

      {/* 轻提示与错误（按需出现，不常驻占位） */}
      {/* 拍一拍玩偶的小气泡（自动消失，不挤布局） */}
      <If when={edgePatQuip() !== null}>
        <View class="mx-5 mb-2 self-start rounded-full border border-[#2d5b48] bg-[#193629] px-2.5 py-1">
          <Text testID="edge-pat-quip" class="text-caption font-medium text-[#8df0c4]">{edgePatQuip() ?? ""}</Text>
        </View>
      </If>

      <If when={edgeNotice() !== null}>
        <View testID="edge-notice" class="mx-5 mb-2 rounded-xl bg-[#1a352a] px-3 py-1.5">
          <Text class="text-caption font-medium text-[#6ee7b7]">{edgeNotice() ?? ""}</Text>
        </View>
      </If>
      <If when={edgeError() !== null}>
        <View testID="edge-error" class="mx-5 mb-2 rounded-xl bg-[#3a2218] px-3 py-1.5">
          <Text class="text-caption font-medium text-[#fdba74]">{edgeError() ?? ""}</Text>
        </View>
      </If>

      <View class="min-h-0 flex-1 flex-col px-5" style={contentFade.style}>
        {/* 追问上下文条 */}
        <If when={edgeFollowUp() !== null}>
          <View class="mb-2 flex-row items-center justify-between rounded-lg bg-[#1a362a] px-2.5 py-1.5">
            <Text class="min-w-0 flex-1 truncate text-caption text-[#8df0c4]">
              {`↳ 追问：${edgeFollowUp()?.title ?? ""}`}
            </Text>
            <BaseButton
              testID="edge-followup-clear"
              accessibilityLabel="取消追问上下文"
              onPress={() => edgeFollowUp.set(null)}
              class="flex-row items-center justify-center ml-2 px-1 text-caption text-[#8fb3a2]"
            >
              <Text class="text-caption text-[#9ec0b1]">✕</Text>
            </BaseButton>
          </View>
        </If>

        {/* 在跑任务插话/排队条 */}
        <If when={steerTarget() !== null}>
          <View testID="edge-steer-banner" class="mb-2 flex-col gap-1.5 rounded-lg bg-[#1a362a] px-2.5 py-1.5">
            <View class="flex-row items-center justify-between">
              <Text class="min-w-0 flex-1 truncate text-caption text-[#8df0c4]">
                {`⚡ ${steerTarget()?.title ?? ""}`}
              </Text>
              <BaseButton
                testID="edge-steer-clear"
                accessibilityLabel="取消插话目标"
                onPress={() => steerTarget.set(null)}
                class="flex-row items-center justify-center ml-2 px-1"
              >
                <Text class="text-caption text-[#9ec0b1]">✕</Text>
              </BaseButton>
            </View>
            <View class="flex-row items-center gap-1.5">
              <BaseButton
                testID="edge-steer-mode-now"
                onPress={() => steerMode.set("steer")}
                class={`flex-row items-center justify-center rounded-md px-2 py-0.5 ${steerMode() === "steer" ? "bg-[#2b5947]" : "bg-transparent"}`}
              >
                <Text class={`text-caption ${steerMode() === "steer" ? "text-[#8df0c4]" : "text-[#8fb3a2]"}`}>立即插话接管</Text>
              </BaseButton>
              <BaseButton
                testID="edge-steer-mode-queue"
                onPress={() => steerMode.set("queue")}
                class={`flex-row items-center justify-center rounded-md px-2 py-0.5 ${steerMode() === "queue" ? "bg-[#2b5947]" : "bg-transparent"}`}
              >
                <Text class={`text-caption ${steerMode() === "queue" ? "text-[#8df0c4]" : "text-[#8fb3a2]"}`}>排队等它跑完</Text>
              </BaseButton>
            </View>
          </View>
        </If>

        {/* 输入框（主角） */}
        <View class="rounded-2xl border border-[#3b7059] bg-[#0c1612] px-3.5 pt-2.5 pb-2.5">
          <Input
            ref={inputRef}
            testID="edge-input"
            value={edgeDraft()}
            placeholder={steerTarget() ? (steerMode() === "steer" ? "输入调整方向，立即带已抓材料接管…" : "输入补充要求，当前这单跑完自动接着干…") : edgeFollowUp() ? "接着上一句问，比如：再精简成三条…" : "说一句话派活，@ 可点名专员…"}
            onChange={({ value }) => {
              const prevLen = edgeDraft().length;
              const prevCaret = mentionCaret();
              edgeDraft.set(value);
              if (value.length !== prevLen) {
                mentionCaret.set(Math.max(0, Math.min(value.length, prevCaret + (value.length - prevLen))));
              }
              if (mentionDismissed()) mentionDismissed.set(false);
              if (edgeError()) edgeError.set(null);
              if (botMenuOpen()) botMenuOpen.set(false);
            }}
            onSelectionChange={({ start }) => mentionCaret.set(start)}
            onSubmit={() => void send()}
            submitBehavior="submit"
            returnKeyType="send"
            class="min-h-[36px] w-full bg-transparent text-small leading-[1.5] text-[#ecf7f1] placeholder:text-[#6e8c7e]"
          />
          <View class="mt-2 flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <BaseButton
                testID="edge-target-picker"
                accessibilityLabel="选择执行专员"
                onPress={() => {
                  moreOpen.set(false);
                  botMenuOpen.set(!botMenuOpen());
                }}
                class={`justify-center flex-row items-center rounded-lg px-2.5 py-1 ${
                  edgeTarget() === null ? "bg-[#1a3328]" : "bg-[#1e4738]"
                }`}
              >
                <Text class={`text-caption font-medium ${edgeTarget() === null ? "text-[#bfe6d4]" : "text-[#6ee7b7]"}`}>
                  {targetLabel()}
                </Text>
              </BaseButton>

              <If when={edgeClipboardText().trim().length > 0}>
                <BaseButton
                  testID="edge-clipboard-chip"
                  accessibilityLabel="切换是否附带剪贴板文本"
                  onPress={() => edgeIncludeClipboard.set(!edgeIncludeClipboard())}
                  class={`justify-center max-w-[160px] flex-row items-center gap-1 rounded-lg px-2 py-1 ${
                    edgeIncludeClipboard() ? "bg-[#1e3a2f]" : "bg-[#16241e]"
                  }`}
                >
                  <TIcon src={copySvg} color="#9ec0b1" size={11} />
                  <Text class="truncate text-caption text-[#c4e0d2]">
                    {`${edgeClipboardText().trim().length} 字${edgeIncludeClipboard() ? " ✓" : "（不带）"}`}
                  </Text>
                </BaseButton>
              </If>
              <If when={edgeClipboardText().trim().length === 0}>
                <BaseButton
                  testID="edge-clipboard-pick"
                  accessibilityLabel="读取剪贴板作为上下文"
                  onPress={() => void readClipboardNow()}
                  class="flex-row items-center justify-center rounded-lg px-1.5 py-1"
                >
                  <Text class="text-caption text-[#6f8e7f]">＋ 剪贴板</Text>
                </BaseButton>
              </If>
            </View>

            <BaseButton
              testID="edge-send-btn"
              accessibilityLabel="派出任务"
              onPress={() => void send()}
              class={`flex-row size-8 shrink-0 items-center justify-center rounded-full ${
                edgeSending() ? "bg-[#28654d]" : "bg-[#34d399]"
              }`}
            >
              <TIcon src={zapSvg} color="#042017" size={14} />
            </BaseButton>
          </View>
        </View>

        {/* @ 点名专员候选下拉：跟随输入框下方，点击或回车填入 @名字 */}
        <If when={mentionMenuOpen()}>
          <View
            testID="edge-mention-menu"
            class="mt-2 flex-col rounded-xl border border-[#3d6e5b] bg-[#162820] p-1.5"
          >
            <View class="mb-1 flex-row items-center justify-between px-2 pt-0.5">
              <Text class="text-caption text-[#8fb3a2]">点名专员</Text>
              <Text class="text-caption text-[#6f8e7f]">回车填入 · Esc 收起</Text>
            </View>
            <Scroll class="max-h-[216px]">
              <Each of={mentionCandidates()} key={(b) => b.id}>
                {(b) => {
                  const active = () => activeMentionCandidate()?.id === b().id;
                  return (
                    <BaseButton
                      testID={`edge-mention-${b().id}`}
                      accessibilityLabel={`点名 ${b().name}`}
                      onPress={() => pickMention(b())}
                      class={`mb-0.5 w-full flex-row items-center gap-2.5 rounded-lg px-2 py-1.5 ${
                        active() ? "bg-[#214536]" : "bg-transparent"
                      }`}
                    >
                      <BotAvatar botId={b().id} name={b().name} hue={b().hue ?? 0} mood="idle" pixelSize={22} />
                      <Text class={`text-small ${active() ? "font-semibold text-[#e8f7ef]" : "text-[#d6ebe0]"}`}>
                        {b().name}
                      </Text>
                      <Text class="ml-auto text-caption text-[#8fb3a2]">{b().role}</Text>
                    </BaseButton>
                  );
                }}
              </Each>
            </Scroll>
          </View>
        </If>

        {/* 下方滚动区：按需出现的分区 + 最近完成 + 起手式 */}
        <Scroll testID="edge-scroll" class="min-h-0 flex-1">
          <If
            when={running().length > 0 || approvals().length > 0}
            else={
              <Text class="mt-3 text-caption text-[#6f8e7f]">此刻没有正在跑或待拍板的任务，清净。</Text>
            }
          >
            <View class="mt-3" />
          </If>

          <If when={running().length > 0}>
            <View class="mt-2">
              <View class="mb-1.5 flex-row items-center justify-between">
                <Text class="text-caption text-[#8ba99b]">正在跑</Text>
                <Text class="text-caption text-[#6f8e7f]">{`${counts().running} 项`}</Text>
              </View>
              <Each of={running()} key={(t) => t.id}>
                {(task) => {
                  const ratio = () => taskProgressRatio(task());
                  const bot = () => botById(task().botId);
                  return (
                    <View class="mb-1.5 flex-col gap-1">
                    <BaseButton
                      testID={`edge-running-${task().id}`}
                      accessibilityLabel={`查看正在运行的任务 ${task().customTitle || task().title}`}
                      onPress={() => props.onOpenTaskInMain(task().id)}
                      class="items-center w-full flex-col rounded-lg border border-[#22362d] bg-[#16241e] px-3 py-2.5 text-left"
                    >
                      <View class="w-full flex-row items-center gap-2.5">
                        <BotAvatar
                          botId={task().botId}
                          name={bot()?.name}
                          hue={bot()?.hue ?? 0}
                          mood={task().state === "queued" ? "idle" : "working"}
                          pixelSize={30}
                        />
                        <View class="min-w-0 flex-1 flex-col">
                          <View class="w-full flex-row items-center justify-between gap-2">
                            <Text class="min-w-0 flex-1 truncate text-small font-medium text-[#e3ece7]">
                              {task().customTitle || task().title}
                            </Text>
                            <View class="shrink-0 flex-row items-center gap-1.5">
                              <If
                                when={task().state === "running"}
                                else={<View class="size-2 rounded-full border border-[#5f7d6f]" />}
                              >
                                <MiniRing />
                              </If>
                              <Text class="text-caption text-[#9ab8aa]">
                                {task().state === "queued" ? "排队中" : "执行中"}
                              </Text>
                            </View>
                          </View>
                          <Text class="mt-1 w-full truncate text-caption text-[#7f998d]">
                            {`${bot()?.name ?? "专员"} · ${runningStepText(task())}`}
                          </Text>
                          <If when={ratio() !== null}>
                            <View class="mt-1.5 h-[2px] w-full origin-left overflow-hidden rounded-full bg-[#21382e]">
                              <View
                                class="h-full w-full origin-left rounded-full bg-[#86bfa4] transition-transform duration-500"
                                style={{ scale: [ratio() ?? 0, 1] }}
                              />
                            </View>
                          </If>
                        </View>
                      </View>
                    </BaseButton>
                    <View class="flex-row items-center justify-end gap-2 px-1">
                      <BaseButton
                        testID={`edge-queue-btn-${task().id}`}
                        accessibilityLabel="给这个任务排队补充要求"
                        onPress={() => startSteer(task(), "queue")}
                        class="flex-row items-center justify-center rounded-md px-2 py-0.5 hover:bg-[#1e362c]"
                      >
                        <Text class="text-caption text-[#8fb3a2]">排队交代</Text>
                      </BaseButton>
                      <BaseButton
                        testID={`edge-steer-btn-${task().id}`}
                        accessibilityLabel="立即插话接管这个任务"
                        onPress={() => startSteer(task(), "steer")}
                        class="flex-row items-center justify-center rounded-md bg-[#1d3b30] px-2 py-0.5"
                      >
                        <Text class="text-caption font-medium text-[#8df0c4]">⚡ 插话接管</Text>
                      </BaseButton>
                    </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <If when={approvals().length > 0}>
            <View class="mt-2">
              <View class="mb-1.5 flex-row items-center justify-between">
                <Text class="text-caption font-semibold text-[#d6c39a]">等你拍板</Text>
                <Text class="text-caption font-bold text-[#fbbf24]">{`${counts().approval} 条待处理`}</Text>
              </View>
              <Each of={approvals()} key={(t) => t.id}>
                {(task) => {
                  const info = () => approvalSummary(task());
                  const busy = () => edgeDeciding()[task().id] !== undefined;
                  const highlighted = () => edgeFocusTaskId() === task().id;
                  return (
                    <View
                      testID={`edge-approval-${task().id}`}
                      class={`mb-2 flex-col rounded-2xl bg-[#2c2516] px-3 py-2.5 ${
                        highlighted() ? "border-2 border-[#fbbf24]" : "border border-[#5c4822]"
                      }`}
                    >
                      <Text class="truncate text-small font-bold text-[#fde68a]">{info().title}</Text>
                      <Text class="mt-0.5 truncate text-caption text-[#cbb78e]">
                        {`${botById(task().botId)?.name ?? "专员"} · ${info().sub}`}
                      </Text>
                      <View class="mt-2 flex-row items-center gap-2">
                        <BaseButton
                          testID={`edge-reject-${task().id}`}
                          accessibilityLabel="拒绝此操作"
                          disabled={busy()}
                          onPress={() => void decideOne(task().id, false)}
                          class="flex-row items-center justify-center rounded-lg bg-[#3a3324] px-3 py-1.5"
                        >
                          <Text class="text-caption font-semibold text-[#e6d7b5]">
                            {busy() && edgeDeciding()[task().id] === false ? "提交中" : "拒绝"}
                          </Text>
                        </BaseButton>
                        <BaseButton
                          testID={`edge-approve-${task().id}`}
                          accessibilityLabel="批准执行"
                          disabled={busy()}
                          onPress={() => void decideOne(task().id, true)}
                          class="flex-row items-center justify-center rounded-lg bg-[#34d399] px-3 py-1.5"
                        >
                          <Text class="text-caption font-bold text-[#042017]">
                            {busy() && edgeDeciding()[task().id] === true ? "批准中…" : "批准执行 ✓"}
                          </Text>
                        </BaseButton>
                        <BaseButton
                          testID={`edge-detail-${task().id}`}
                          accessibilityLabel="查看完整详情"
                          onPress={() => props.onOpenTaskInMain(task().id)}
                          class="flex-row items-center justify-center ml-auto px-1.5 py-1"
                        >
                          <Text class="text-caption text-[#cbb78e]">详情</Text>
                        </BaseButton>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <If when={doneList().length > 0}>
            <View class="mt-3">
              <View class="mb-1.5 flex-row items-center justify-between">
                <Text class="text-caption font-semibold text-[#9ab8aa]">最近完成</Text>
                <BaseButton testID="edge-done-more" onPress={() => props.onOpenMain()} class="flex-row items-center justify-center px-1">
                  <Text class="text-caption text-[#8fb3a2]">全部 →</Text>
                </BaseButton>
              </View>
              <Each of={doneList()} key={(t) => t.id}>
                {(task) => (
                  <View
                    testID={`edge-done-${task().id}`}
                    class="mb-1.5 flex-col rounded-xl border border-[#203d31] bg-[#162820] px-3 py-2"
                  >
                    <View class="w-full flex-row items-center justify-between gap-2">
                      <BaseButton
                        onPress={() => props.onOpenTaskInMain(task().id)}
                        class="flex-row items-center min-w-0 flex-1"
                      >
                        <Text class="truncate text-small font-semibold text-[#d8efe4]">
                          {task().customTitle || task().title}
                        </Text>
                      </BaseButton>
                      <BaseButton
                        testID={`edge-followup-${task().id}`}
                        accessibilityLabel="针对这个结果追问一句"
                        onPress={() => startFollowUp(task())}
                        class="flex-row items-center justify-center shrink-0 rounded-md px-1.5 py-0.5"
                      >
                        <Text class="text-caption text-[#a7cbb9]">追问一句 ↗</Text>
                      </BaseButton>
                    </View>
                    <Text class="mt-0.5 truncate text-caption text-[#8ba99b]">{doneSummaryText(task())}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>

          <If when={starters().length > 0}>
            <View class="mt-3 mb-2.5 flex-row flex-wrap gap-1.5">
              <Each of={starters()} key={(s) => s.id}>
                {(s) => (
                  <BaseButton
                    testID={`edge-starter-${s().id}`}
                    accessibilityLabel={`起手式：${s().label}`}
                    onPress={() => {
                      edgeDraft.set(s().prompt);
                      edgeFollowUp.set(null);
                      inputRef()?.focus();
                    }}
                    class="flex-row items-center justify-center rounded-full border border-[#264738] bg-[#1a2f25] px-2.5 py-1"
                  >
                    <Text class="text-caption text-[#b4d4c5]">{s().label}</Text>
                  </BaseButton>
                )}
              </Each>
            </View>
          </If>
        </Scroll>

        {/* 极简底部 */}
        <View class="flex-row items-center justify-between border-t border-[#213a2f] pt-2 pb-2.5">
          <Text class="text-caption text-[#6f8e7f]">Esc 收起</Text>
          <BaseButton testID="edge-open-main-btn" onPress={() => props.onOpenMain()} class="flex-row items-center justify-center px-1 py-0.5">
            <Text class="text-caption font-medium text-[#6ee7b7]">主窗口 ↗</Text>
          </BaseButton>
        </View>
      </View>

      {/* 全部专员下拉（浮在卡片上层，不占常驻行高） */}
      <If when={botMenuOpen()}>
        <View
          testID="edge-bot-menu"
          class="rounded-2xl border border-[#3d6e5b] bg-[#162820] p-1.5"
          style={{ position: "absolute", left: 20, top: 136, width: 264, zIndex: 50, boxShadow: SHADOW_FLOAT }}
        >
          <Scroll class="max-h-[280px]">
            <BaseButton
              testID="edge-target-auto"
              onPress={() => {
                edgeTarget.set(null);
                botMenuOpen.set(false);
              }}
              class="w-full flex-row items-center justify-between rounded-xl px-3 py-2 hover:bg-[#1f3d30]"
            >
              <Text class="text-small font-semibold text-[#6ee7b7]">✦ 自动路由</Text>
              <Text class="text-caption text-[#8fb3a2]">小助手分配</Text>
            </BaseButton>
            <Each of={allTargets()} key={(b) => b.id}>
              {(b) => (
                <BaseButton
                  testID={`edge-target-${b().id}`}
                  onPress={() => {
                    edgeTarget.set(b().id);
                    botMenuOpen.set(false);
                  }}
                  class="w-full flex-row items-center justify-between rounded-xl px-3 py-2 hover:bg-[#1f3d30]"
                >
                  <Text class={`text-small ${edgeTarget() === b().id ? "font-bold text-[#6ee7b7]" : "text-[#e2f2ea]"}`}>
                    {b().name}
                  </Text>
                  <Text class="text-caption text-[#8fb3a2]">{b().role}</Text>
                </BaseButton>
              )}
            </Each>
          </Scroll>
        </View>
      </If>

      {/* ⋯ 菜单：收起调试感入口 */}
      <If when={moreOpen()}>
        <View
          testID="edge-more-menu"
          class="rounded-2xl border border-[#3d6e5b] bg-[#162820] p-1.5"
          style={{ position: "absolute", right: 20, top: 54, width: 180, zIndex: 50, boxShadow: SHADOW_FLOAT }}
        >
          <BaseButton
            testID="edge-menu-notif-pref"
            onPress={() => {
              moreOpen.set(false);
              props.onClose();
              props.onOpenMain();
              openSettings("general");
            }}
            class="flex-row items-center w-full rounded-xl px-3 py-2 text-left hover:bg-[#1f3d30]"
          >
            <Text class="text-small text-[#d7f2e5]">通知偏好设置…</Text>
          </BaseButton>
        </View>
      </If>
    </View>
  );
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
    if (noticeTimer) clearTimeout(noticeTimer);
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
