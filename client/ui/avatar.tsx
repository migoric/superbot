import { Image, View } from "nsh";
import type { ImageAsset } from "nsh";
import type { BotMood } from "../features/core/task-model";

import routerIdle from "../assets/avatars/router-idle.png";
import routerWorking from "../assets/avatars/router-working.png";
import routerWaiting from "../assets/avatars/router-waiting.png";
import routerFailed from "../assets/avatars/router-failed.png";

import researchIdle from "../assets/avatars/research-idle.png";
import researchWorking from "../assets/avatars/research-working.png";
import researchWaiting from "../assets/avatars/research-waiting.png";
import researchFailed from "../assets/avatars/research-failed.png";

import writerIdle from "../assets/avatars/writer-idle.png";
import writerWorking from "../assets/avatars/writer-working.png";
import writerWaiting from "../assets/avatars/writer-waiting.png";
import writerFailed from "../assets/avatars/writer-failed.png";

import opsIdle from "../assets/avatars/ops-idle.png";
import opsWorking from "../assets/avatars/ops-working.png";
import opsWaiting from "../assets/avatars/ops-waiting.png";
import opsFailed from "../assets/avatars/ops-failed.png";

import coderIdle from "../assets/avatars/coder-idle.png";
import coderWorking from "../assets/avatars/coder-working.png";
import coderWaiting from "../assets/avatars/coder-waiting.png";
import coderFailed from "../assets/avatars/coder-failed.png";

import translatorIdle from "../assets/avatars/translator-idle.png";
import translatorWorking from "../assets/avatars/translator-working.png";
import translatorWaiting from "../assets/avatars/translator-waiting.png";
import translatorFailed from "../assets/avatars/translator-failed.png";

import botIdle from "../assets/avatars/bot-idle.png";
import botWorking from "../assets/avatars/bot-working.png";
import botWaiting from "../assets/avatars/bot-waiting.png";
import botFailed from "../assets/avatars/bot-failed.png";

/**
 * 专员角色头像：参考 MeowSora 开源 Bloub（MIT）的 `PlushBot` 毛绒引擎逐帧采样
 * 渲染的 192×192 全彩 APNG（扩展名为 .png 的标准多帧 PNG，苹果 ImageIO / 原生
 * 关键帧动画直接解码播放，无 GIF 256 色限制，毫秒级帧间隔，透明边缘干净）。
 *
 * NSH 官方文档：Animated GIF、WebP、APNG 在 `<Image>` 中自动播放（iOS 原生关键帧
 * 动画、macOS 遵循 loop=0 循环）。注意两点：
 * - 不传 `tintColor`（iOS 上着色会让动图退化为首帧）；
 * - 不传自定义 `key`（原生 `<Image>` 对未声明的 key prop 会告警并影响视图更新）。
 * 切换 `mood` 时 `src` 资产变化，原生图片视图自动加载对应状态并持续循环播放。
 *
 * 状态映射：
 * - idle：专属造型缓慢呼吸 + 眨眼（2.4s 周期，24 帧）
 * - working：thinking 状态，头顶浮起角色同色的思考三点（3.0s 周期，30 帧）
 * - waiting：wide 状态，睁大圆眼等你拍板（1.8s 周期，18 帧）+ 右下角琥珀小点
 * - failed：收紧的眼睛（2.4s 周期，20 帧）+ 右下角红小点
 */

export type AvatarSize = "sm" | "md" | "lg";
export type AvatarSurface = "paper" | "ink";

type RoleKey = "router" | "research" | "writer" | "ops" | "coder" | "translator" | "bot";

const PX: Record<AvatarSize, number> = { sm: 34, md: 44, lg: 68 };

const APNGS: Record<RoleKey, Record<BotMood, ImageAsset>> = {
  router: { idle: routerIdle, working: routerWorking, waiting: routerWaiting, failed: routerFailed },
  research: { idle: researchIdle, working: researchWorking, waiting: researchWaiting, failed: researchFailed },
  writer: { idle: writerIdle, working: writerWorking, waiting: writerWaiting, failed: writerFailed },
  ops: { idle: opsIdle, working: opsWorking, waiting: opsWaiting, failed: opsFailed },
  coder: { idle: coderIdle, working: coderWorking, waiting: coderWaiting, failed: coderFailed },
  translator: { idle: translatorIdle, working: translatorWorking, waiting: translatorWaiting, failed: translatorFailed },
  bot: { idle: botIdle, working: botWorking, waiting: botWaiting, failed: botFailed },
};

const FALLBACK_ROLES: RoleKey[] = ["bot", "research", "writer", "ops", "coder", "translator"];

const BUILTIN_ID_ROLE: Record<string, RoleKey> = {
  assistant: "router",
  research: "research",
  writer: "writer",
  ops: "ops",
  coder: "coder",
  translator: "translator",
};

const BUILTIN_NAME_ROLE: Record<string, RoleKey> = {
  中枢: "router",
  知微: "research",
  主笔: "writer",
  妙手: "ops",
  鲁班: "coder",
  信雅: "translator",
  // 旧名兼容
  小助: "router",
  小研: "research",
  小墨: "writer",
  小操: "ops",
  小码: "coder",
  小翻: "translator",
};

/** 非内置专员的专属色环配色（低饱和天然矿色，不抢毛绒玩偶主体） */
const IDENTITY_COLORS = ["#c46b4b", "#4b7f8c", "#6d6ac4", "#b05c88", "#b5893a", "#4f8a68"];

function hashKey(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

function identityOf(botId: string | undefined, name: string | undefined, hue: number): { role: RoleKey; custom: boolean; color: string } {
  const key = (botId && botId.trim()) || (name ?? "");
  const byId = botId ? BUILTIN_ID_ROLE[botId] : undefined;
  const byName = name ? BUILTIN_NAME_ROLE[name] : undefined;
  if (byId || byName) {
    return { role: (byId ?? byName) as RoleKey, custom: false, color: IDENTITY_COLORS[hashKey(key) % IDENTITY_COLORS.length] };
  }
  const h = hashKey(key || String(hue));
  return {
    role: FALLBACK_ROLES[h % FALLBACK_ROLES.length] ?? "bot",
    custom: true,
    color: IDENTITY_COLORS[h % IDENTITY_COLORS.length],
  };
}

export function BotAvatar(props: {
  hue: number;
  mood: BotMood;
  name?: string;
  /** 传了 botId 时优先按专员 id 精确识别造型与专属色环，避免「小核/小选」按名字串脸 */
  botId?: string;
  size?: AvatarSize;
  surface?: AvatarSurface;
  /** 需要非标准尺寸时（如 BrandMark 30px）直接指定像素边长 */
  pixelSize?: number;
}) {
  const size = () => props.size ?? "md";
  const px = () => props.pixelSize ?? PX[size()];
  const ident = () => identityOf(props.botId, props.name, props.hue);
  const role = () => ident().role;
  const mood = () => (APNGS[role()][props.mood] !== undefined ? props.mood : "idle");
  const src = () => APNGS[role()][mood()];

  const dot = () =>
    props.mood === "waiting"
      ? "bg-approval"
      : props.mood === "failed"
        ? "bg-failed"
        : "";

  return (
    <View
      class="relative shrink-0 items-center justify-center"
      style={{
        width: px(),
        height: px(),
        // 沿玩偶透明轮廓的柔和投影（非矩形 boxShadow），让角色像小摆件浮在纸面上
        filter: `drop-shadow(0 ${Math.max(2, Math.round(px() * 0.09))}px ${Math.max(4, Math.round(px() * 0.16))}px rgba(18, 34, 29, 0.14))`,
      }}
    >
      <If when={ident().custom}>
        <View
          class="absolute rounded-full"
          style={{
            width: px() * 0.82,
            height: px() * 0.82,
            borderRadius: px(),
            backgroundColor: `${ident().color}14`,
            borderWidth: 1.5,
            borderColor: `${ident().color}66`,
          }}
        />
      </If>
      <Image src={src()} style={{ width: px(), height: px() }} />
      <If when={dot() !== ""}>
        <View
          class={`absolute bottom-0 right-0 size-2 rounded-full border-[1.5px] border-card ${dot()}`}
          style={{ pointerEvents: "none" }}
        />
      </If>
    </View>
  );
}
