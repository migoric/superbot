/** 右缘胶囊与工作台共用的视觉小组件（门面三态头像、拍一拍动画、进度环与提示工具） */

import brandIcon from "../../assets/brand/app-icon.png";
import { BotAvatar } from "../../ui/brand/avatar";
import { type Task } from "../core/protocol/task-model";
import { botById, counts, tasks } from "../state/store";
import { edgeNotice, pickEdgeApprovalTasks, pickEdgeRunningTasks } from "./edge-state";
import { cleanup, createMotion, effect, Image, motions, platform, reduceMotion, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Window } from "nsh/desktop";

export type SvgAsset = Parameters<typeof Image>[0]["src"];

export function TIcon(props: { src: SvgAsset; color: string; size?: number }) {
  const s = props.size ?? 16;
  return (
    <Image
      src={props.src}
      class="shrink-0"
      style={{ width: s, height: s, tintColor: props.color }}
    />
  );
}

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

/**
 * 右缘门面头像三态：
 * - 待拍板：当前待批任务的专员玩偶瞪眼（waiting）；
 * - 干活中：当前在跑任务的专员玩偶冒思考点（working）——按正在干活的角色变化；
 * - 收工空闲：回到 App 品牌图标 + 睡觉 zzz 动画（SleepZzz）。
 */
export const edgePatQuip = signal<string | null>(null);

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

export function PattableStageAvatar(props: { pixelSize: number }) {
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

export function StageAvatar(props: { pixelSize: number }) {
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

export function MiniRing() {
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

export const IS_DESKTOP = platform.os === "macos" || platform.os === "windows" || platform.os === "linux";

export function showMainWindow() {
  const w = Window.get("main");
  if (!w) return;
  w.show();
  w.focus();
}

let noticeTimer: ReturnType<typeof setTimeout> | null = null;

export function clearEdgeNotice() {
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = null;
}

export function flashNotice(msg: string) {
  if (noticeTimer) clearTimeout(noticeTimer);
  edgeNotice.set(msg);
  noticeTimer = setTimeout(() => {
    if (edgeNotice() === msg) edgeNotice.set(null);
    noticeTimer = null;
  }, 4500);
}

export function fmtElapsed(t: Task, now: number): string {
  const start = t.startedAt ?? t.createdAt ?? now;
  const sec = Math.max(0, Math.floor((now - start) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

/**
 * 右缘窄胶囊纯视图：收起态分清「在跑数」和「待批角标」，悬停向左滑出快捷入口。
 */
