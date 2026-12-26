import { Image, View, createMotion, effect } from "nsh";
import activity from "../assets/icons/activity.svg";
import alert from "../assets/icons/alert.svg";
import arrowUp from "../assets/icons/arrow-up.svg";
import checkCircle from "../assets/icons/check-circle.svg";
import chevronDown from "../assets/icons/chevron-down.svg";
import chevronsUpDown from "../assets/icons/chevrons-up-down.svg";
import infoIcon from "../assets/icons/info.svg";
import cpuIcon from "../assets/icons/cpu.svg";
import chevronLeft from "../assets/icons/chevron-left.svg";
import chevronRight from "../assets/icons/chevron-right.svg";
import circle from "../assets/icons/circle.svg";
import circleX from "../assets/icons/circle-x.svg";
import clock from "../assets/icons/clock.svg";
import hexagon from "../assets/icons/hexagon.svg";
import command from "../assets/icons/command.svg";
import copy from "../assets/icons/copy.svg";
import inbox from "../assets/icons/inbox.svg";
import minusCircle from "../assets/icons/minus-circle.svg";
import plus from "../assets/icons/plus.svg";
import refresh from "../assets/icons/refresh.svg";
import search from "../assets/icons/search.svg";
import sparkles from "../assets/icons/sparkles.svg";
import store from "../assets/icons/store.svg";
import thumbsUp from "../assets/icons/thumbs-up.svg";
import thumbsDown from "../assets/icons/thumbs-down.svg";
import check from "../assets/icons/check.svg";
import pin from "../assets/icons/pin.svg";
import pencil from "../assets/icons/pencil.svg";
import archive from "../assets/icons/archive.svg";
import download from "../assets/icons/download.svg";
import squarePen from "../assets/icons/square-pen.svg";
import user from "../assets/icons/user.svg";
import terminal from "../assets/icons/terminal.svg";
import wifiOff from "../assets/icons/wifi-off.svg";
import x from "../assets/icons/x.svg";
import zap from "../assets/icons/zap.svg";
import users from "../assets/icons/users.svg";
import calendar from "../assets/icons/calendar.svg";
import sliders from "../assets/icons/sliders.svg";
import mic from "../assets/icons/mic.svg";
import play from "../assets/icons/play.svg";
import wifi from "../assets/icons/wifi.svg";
import breeze_grid from "../assets/icons/breeze-grid.svg";
import breeze_spark from "../assets/icons/breeze-spark.svg";
import breeze_orbit from "../assets/icons/breeze-orbit.svg";
import breeze_clock from "../assets/icons/breeze-clock.svg";
import breeze_shield from "../assets/icons/breeze-shield.svg";
import breeze_plus from "../assets/icons/breeze-plus.svg";
import breeze_send from "../assets/icons/breeze-send.svg";
import breeze_search from "../assets/icons/breeze-search.svg";
import breeze_refresh from "../assets/icons/breeze-refresh.svg";
import breeze_store from "../assets/icons/breeze-store.svg";
import breeze_check from "../assets/icons/breeze-check.svg";
import breeze_check_circle from "../assets/icons/breeze-check-circle.svg";
import breeze_chevron_left from "../assets/icons/breeze-chevron-left.svg";
import breeze_chevron_right from "../assets/icons/breeze-chevron-right.svg";
import breeze_chevron_down from "../assets/icons/breeze-chevron-down.svg";
import breeze_copy from "../assets/icons/breeze-copy.svg";
import breeze_x from "../assets/icons/breeze-x.svg";
import breeze_alert from "../assets/icons/breeze-alert.svg";
import breeze_command from "../assets/icons/breeze-command.svg";
import breeze_more from "../assets/icons/breeze-more.svg";
import breeze_settings from "../assets/icons/breeze-settings.svg";
import role_router from "../assets/icons/role-router.svg";
import role_research from "../assets/icons/role-research.svg";
import role_writer from "../assets/icons/role-writer.svg";
import role_ops from "../assets/icons/role-ops.svg";
import role_coder from "../assets/icons/role-coder.svg";
import role_translator from "../assets/icons/role-translator.svg";
import role_bot from "../assets/icons/role-bot.svg";

/**
 * 图标库：v32 起新增 breeze-*（界面圆润几何图标）与 role-*（专员角色徽标），
 * 自绘 24 网格、1.8 圆头描边，不再是通用 Lucide 模板。旧名称保留兼容手机端。
 */

const ICONS = {
  activity,
  alert,
  "arrow-up": arrowUp,
  "check-circle": checkCircle,
  "chevron-down": chevronDown,
  "chevrons-up-down": chevronsUpDown,
  info: infoIcon,
  cpu: cpuIcon,
  "chevron-left": chevronLeft,
  "chevron-right": chevronRight,
  circle,
  "circle-x": circleX,
  clock,
  command,
  copy,
  hexagon,
  inbox,
  "minus-circle": minusCircle,
  plus,
  refresh,
  search,
  sparkles,
  store,
  "thumbs-up": thumbsUp,
  "thumbs-down": thumbsDown,
  check,
  pin,
  pencil,
  archive,
  download,
  "square-pen": squarePen,
  user,
  terminal,
  "wifi-off": wifiOff,
  x,
  zap,
  users,
  calendar,
  sliders,
  mic,
  play,
  wifi,
  "breeze-grid": breeze_grid,
  "breeze-spark": breeze_spark,
  "breeze-orbit": breeze_orbit,
  "breeze-clock": breeze_clock,
  "breeze-shield": breeze_shield,
  "breeze-plus": breeze_plus,
  "breeze-send": breeze_send,
  "breeze-search": breeze_search,
  "breeze-refresh": breeze_refresh,
  "breeze-store": breeze_store,
  "breeze-check": breeze_check,
  "breeze-check-circle": breeze_check_circle,
  "breeze-chevron-left": breeze_chevron_left,
  "breeze-chevron-right": breeze_chevron_right,
  "breeze-chevron-down": breeze_chevron_down,
  "breeze-copy": breeze_copy,
  "breeze-x": breeze_x,
  "breeze-alert": breeze_alert,
  "breeze-command": breeze_command,
  "breeze-more": breeze_more,
  "breeze-settings": breeze_settings,
  "role-router": role_router,
  "role-research": role_research,
  "role-writer": role_writer,
  "role-ops": role_ops,
  "role-coder": role_coder,
  "role-translator": role_translator,
  "role-bot": role_bot,
} as const;

export type IconName = keyof typeof ICONS;

export function Icon(props: { name: IconName; class?: string }) {
  // 传了 text-* 颜色但没显式给 tint-* 时，用 tint-current 让图标跟随文字色，避免「图标颜色跟文字不一致」
  const cls = props.class ?? "tint-muted-foreground";
  const tintFix = !cls.includes("tint-") && /(?:^|\s)text-/.test(cls) ? " tint-current" : "";
  return (
    <Image
      src={ICONS[props.name]}
      class={`size-4 shrink-0 ${cls}${tintFix}`}
    />
  );
}

/**
 * 选中态切换图标（用于手机底部 Tab / 侧 Rail / 开关按钮等）：
 * iOS 原生 <Image> 在动态修改 tint-* 类或被 <If> 缓存分支重挂时会保留旧的 tintColor。
 * 这里让两个不同颜色的 <Image> 实例各自常驻并保持初始主题色，只切换外层 display 显隐。
 */
export function ToggleIcon(props: {
  name: IconName;
  on: () => boolean;
  size?: string;
  activeTint?: string;
  inactiveTint?: string;
  /** 选中瞬间给一个干脆的小弹簧缩放回位（用于底部 Tab / 侧 Rail 图标，自动遵循系统减动效） */
  pop?: boolean;
}) {
  const s = () => props.size ?? "size-5";
  const popMotion = createMotion({ initial: { scale: 1 } });
  let first = true;
  let prevOn = props.on();
  effect(() => {
    const on = props.on();
    if (first) {
      first = false;
      prevOn = on;
      return;
    }
    if (props.pop && on && !prevOn) {
      void popMotion.play({
        spring: { stiffness: 520, damping: 23, mass: 0.55 },
        keyframes: [{ scale: 0.86 }, { scale: 1 }],
      });
    }
    prevOn = on;
  });
  return (
    <View class={`${s()} shrink-0`} style={{ transform: popMotion.transform }}>
      <View class={`${s()} items-center justify-center`} style={{ display: props.on() ? "flex" : "none" }}>
        <Icon name={props.name} class={`${s()} ${props.activeTint ?? "tint-primary"}`} />
      </View>
      <View class={`${s()} items-center justify-center`} style={{ display: props.on() ? "none" : "flex" }}>
        <Icon name={props.name} class={`${s()} ${props.inactiveTint ?? "tint-muted-foreground"}`} />
      </View>
    </View>
  );
}
