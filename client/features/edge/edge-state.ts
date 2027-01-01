import { Storage, signal } from "nsh";
import type { Task } from "../core/protocol/task-model";

/**
 * 右缘常驻助手（Edge Companion）的独立状态与布局计算。
 *
 * 刻意不 import store.ts：store.ts 的通知深链（点待批横幅直接弹出右缘审批卡）会反向引用这里，
 * 保持单向依赖可避免循环引用。跨窗口共享全部走这里的模块级 signal（GPUI 多窗口同进程同 JS 作用域）。
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const CAPSULE_W = 46;
export const CAPSULE_EXPANDED_W = 232;
/** 胶囊右侧槽位宽度：容纳 46px 胶囊 + 左侧小提示气泡，不做横向变形 */
export const DOCK_SLOT_W = CAPSULE_W;
export const CAPSULE_H = 158;
export const EDGE_MARGIN = 14;
export const CARD_GAP = 12;
export const WORKBENCH_W = 492;
export const WORKBENCH_MAX_H = 716;

const KEY_EDGE_ENABLED = "superbot.edge.enabled";

/** 右缘助手总开关（默认开启，持久化到 NSH Storage） */
export const edgeEnabled = signal(true);
/** 胶囊悬停展开态 */
export const edgeHovered = signal(false);
/** 悬浮工作台是否打开 */
export const edgeWorkbenchOpen = signal(false);
/** 工作台正在播放退场动画（视图尚未卸载，用于可中断收回） */
export const edgeClosing = signal(false);
/** 工作台卡片是否挂载在常驻右缘窗口内（关闭时先播完反向形变再卸载，原生窗口永不重建） */
export const edgeCardMounted = signal(false);
/** 从通知横幅点入时要高亮定位的任务 id */
export const edgeFocusTaskId = signal<string | null>(null);
/** 自增计数：请求把已打开的工作台带到悬浮层级最前（供系统通知点击触发） */
export const edgePresentNonce = signal(0);

export const edgeDraft = signal("");
/** 指定专员 id；null = 自动路由 */
export const edgeTarget = signal<string | null>(null);
export const edgeSending = signal(false);
export const edgeError = signal<string | null>(null);
/** 卡片内轻提示（如「已派出」「已批准」），几秒后自动消失 */
export const edgeNotice = signal<string | null>(null);

/** 当前读到的剪贴板文本与是否作为附件带上 */
export const edgeClipboardText = signal("");
export const edgeIncludeClipboard = signal(false); // 默认不附带剪贴板，需用户主动点击附加
/** 追问上一条已完成任务的上下文（带 contextId 续派给原专员） */
export const edgeFollowUp = signal<{ contextId: string; botId: string; title: string } | null>(null);

/** 正在提交审批决定的 taskId -> 决定内容，用于按钮 loading 态 */
export const edgeDeciding = signal<Record<string, boolean>>({});

let prefsHydrated = false;
export async function hydrateEdgePrefs(): Promise<void> {
  if (prefsHydrated) return;
  prefsHydrated = true;
  try {
    const v = await Storage.getItem(KEY_EDGE_ENABLED);
    if (v !== null && v !== undefined) edgeEnabled.set(v !== "0");
  } catch {
    /* 默认开启 */
  }
}

export async function setEdgeEnabled(enabled: boolean): Promise<void> {
  edgeEnabled.set(enabled);
  if (!enabled) {
    edgeHovered.set(false);
    edgeWorkbenchOpen.set(false);
  }
  await Storage.setItem(KEY_EDGE_ENABLED, enabled ? "1" : "0").catch(() => undefined);
}

export function capsuleRectFor(visible: Rect, expanded: boolean): Rect {
  const width = expanded ? CAPSULE_EXPANDED_W : CAPSULE_W;
  const x = visible.x + visible.width - EDGE_MARGIN - width;
  const y = Math.round(visible.y + visible.height * 0.32);
  return { x, y, width, height: CAPSULE_H };
}

/** 工作台贴在胶囊左侧，水平留出 CARD_GAP；屏幕窄时收进可视工作区内，绝不超出菜单栏与 Dock */
export function workbenchRectFor(visible: Rect, capsule: Rect | null): Rect {
  const width = Math.min(WORKBENCH_W, Math.max(340, visible.width - 32));
  const height = Math.min(WORKBENCH_MAX_H, Math.max(420, visible.height - 40));
  const anchorLeft = capsule ? capsule.x : visible.x + visible.width - EDGE_MARGIN;
  let x = anchorLeft - CARD_GAP - width;
  const minX = visible.x + 12;
  const maxX = Math.max(minX, visible.x + visible.width - width - 12);
  x = Math.min(maxX, Math.max(minX, x));

  const anchorY = capsule ? capsule.y + capsule.height / 2 : visible.y + visible.height * 0.4;
  let y = Math.round(anchorY - height * 0.42);
  const minY = visible.y + 12;
  const maxY = Math.max(minY, visible.y + visible.height - height - 12);
  y = Math.min(maxY, Math.max(minY, y));
  return { x, y, width, height };
}

/** 正在跑 / 排队的未归档任务（按开始时间新的在前） */
export function pickEdgeRunningTasks(tasks: readonly Task[], limit = 4): Task[] {
  return tasks
    .filter((t) => !t.archived && (t.state === "running" || t.state === "queued"))
    .slice(0, limit);
}

/** 待拍板任务（needs_approval），按创建时间早的优先处理 */
export function pickEdgeApprovalTasks(tasks: readonly Task[], limit = 8): Task[] {
  return tasks
    .filter((t) => !t.archived && t.state === "needs_approval")
    .slice(0, limit);
}

/** 把步骤机器注（常是带长编码参数的完整 URL）压成域名 / 短路径，避免卡片副标题糊一串 %22 */
function compactStepNote(note: string): string {
  const urlMatch = note.match(/https?:\/\/[^\s"'<>）)]+/i);
  if (urlMatch) {
    const clean = urlMatch[0].replace(/^https?:\/\//i, "").split(/[?#]/)[0].replace(/\/+$/, "");
    const parts = clean.split("/");
    const host = parts[0];
    if (parts.length <= 1 || parts[1] === "search" || parts[1] === "s") return host;
    const path = parts.slice(1).join("/");
    return `${host}/${path.length > 20 ? `${path.slice(0, 20)}…` : path}`;
  }
  const oneLine = note.replace(/\s+/g, " ").trim();
  return oneLine.length > 40 ? `${oneLine.slice(0, 40)}…` : oneLine;
}

/** 正在跑卡片上的当前动作小注（人话步骤名 + 精简目标） */
export function runningStepText(t: Task): string {
  const steps = t.steps ?? [];
  const active = steps.find((s) => s.state === "running") ?? steps[steps.length - 1];
  if (!active) return t.state === "queued" ? "排队等待空闲席位" : "正在接手任务";
  const label = (active.label ?? "").trim();
  const note = active.note ? compactStepNote(active.note) : "";
  if (label && note && !label.includes(note) && !note.includes(label)) {
    const combined = `${label} · ${note}`;
    return combined.length > 56 ? `${combined.slice(0, 56)}…` : combined;
  }
  return note || label || (t.state === "queued" ? "排队等待空闲席位" : "正在处理");
}

export function taskProgressRatio(t: Task): number | null {
  const steps = t.steps ?? [];
  if (steps.length === 0) return null;
  const done = steps.filter((s) => s.state === "done" || s.state === "skipped").length;
  return Math.max(0.06, Math.min(1, done / steps.length));
}

export function approvalSummary(t: Task): { title: string; sub: string } {
  const p = t.pending?.[0];
  if (!p) return { title: t.customTitle || t.title, sub: "请求批准操作" };
  const raw = (p.command ?? p.action ?? p.tool ?? "").replace(/\s+/g, " ").trim();
  const title = raw.length > 64 ? `${raw.slice(0, 64)}…` : raw || p.tool;
  const subParts = [p.tool, p.cwd ? `目录 ${p.cwd}` : ""].filter(Boolean);
  return { title, sub: subParts.join(" · ") || (t.customTitle || t.title) };
}

/** 审批完成后或点详情之外，清理临时高亮 */
export function resetEdgeTransient(): void {
  edgeHovered.set(false);
  edgeFocusTaskId.set(null);
  edgeError.set(null);
}

export interface DockLayout {
  window: Rect;
  cardWidth: number;
  cardHeight: number;
  /** 卡片在窗口内的上边距 */
  cardTop: number;
  /** 卡片右侧到胶囊槽位的间距（即 CARD_GAP） */
  slotX: number;
  slotWidth: number;
  /** 胶囊中心在窗口内的局部 y 坐标 */
  capCenterY: number;
  /** 胶囊收起态中心对应胶囊卡片左缘的水平坐标差，用于 morph transformOrigin */
  originInCard: [number, number];
}

/**
 * 单常驻窗口（Edge Dock）的整体几何：
 * - 窗口固定贴在右缘一次定位，之后永不 resize / 永不 move；
 * - 胶囊槽位固定在窗口右列，卡片固定在左列，二者间距恒为 CARD_GAP；
 * - 卡片 morph 的 transformOrigin 指向胶囊中心（卡片局部坐标），实现「从胶囊长出、收回胶囊」的连续形变。
 */
export function dockLayoutFor(visible: Rect): DockLayout {
  const cardWidth = Math.min(WORKBENCH_W, Math.max(340, visible.width - 120));
  const cardHeight = Math.min(WORKBENCH_MAX_H, Math.max(420, visible.height - 56));
  const cardTop = 12;
  const slotWidth = DOCK_SLOT_W;
  const W = cardWidth + CARD_GAP + slotWidth;
  const H = cardHeight + cardTop * 2;
  const windowX = Math.round(visible.x + visible.width - EDGE_MARGIN - W);

  const capScreenCenterY = visible.y + visible.height * 0.32 + CAPSULE_H / 2;
  const capCenterY = Math.round(H * 0.42);
  let windowY = Math.round(capScreenCenterY - capCenterY);
  const minY = visible.y + 12;
  const maxY = Math.max(minY, visible.y + visible.height - H - 12);
  windowY = Math.min(maxY, Math.max(minY, windowY));

  return {
    window: { x: windowX, y: windowY, width: W, height: H },
    cardWidth,
    cardHeight,
    cardTop,
    slotX: cardWidth + CARD_GAP,
    slotWidth,
    capCenterY,
    originInCard: [cardWidth + CARD_GAP + CAPSULE_W / 2, capCenterY - cardTop],
  };
}

/** 折叠态原生窗口内边距：上方留给悬停提示气泡，右侧与下方留阴影/波纹余量 */
export const FOLDED_DOCK_PAD_TOP = 44;
export const FOLDED_DOCK_PAD_BOTTOM = 16;
export const FOLDED_DOCK_PAD_RIGHT = 10;
export const FOLDED_DOCK_W = 128;

export interface EdgeDockFrameSpec {
  window: Rect;
  /** 胶囊根节点（CAPSULE_W × CAPSULE_H）在窗口内的左上角坐标 */
  capsuleLeftInWin: number;
  capsuleTopInWin: number;
  cardMounted: boolean;
}

/**
 * 原生窗口 frame 随工作台挂载状态切换（修复透明大窗口吞掉主窗口右侧点击的问题）：
 * - 工作台未挂载：原生窗口收缩到只包胶囊 + 上方悬停提示气泡（128×218），不再向屏幕内侧伸出约 500px 隐形挡板；
 * - 工作台挂载：恢复完整 dock 窗口；
 * - 两种状态下胶囊在屏幕上的位置严格一致。
 */
export function edgeDockFrameFor(visible: Rect, cardMounted: boolean): EdgeDockFrameSpec {
  const l = dockLayoutFor(visible);
  const win = l.window;
  // 展开态槽位：marginTop = capCenterY - 86，槽位高 172，胶囊高 CAPSULE_H，垂直居中 => 胶囊顶偏移 capCenterY - 79
  const capTopInWin = l.capCenterY - 86 + Math.round((172 - CAPSULE_H) / 2);
  const capRightScreenX = win.x + win.width;
  const capTopScreenY = win.y + capTopInWin;
  if (cardMounted) {
    return {
      window: win,
      capsuleLeftInWin: win.width - CAPSULE_W,
      capsuleTopInWin: capTopInWin,
      cardMounted: true,
    };
  }
  const foldedH = FOLDED_DOCK_PAD_TOP + CAPSULE_H + FOLDED_DOCK_PAD_BOTTOM;
  const fx = Math.round(capRightScreenX - (FOLDED_DOCK_W - FOLDED_DOCK_PAD_RIGHT));
  const fy = Math.round(capTopScreenY - FOLDED_DOCK_PAD_TOP);
  return {
    window: { x: fx, y: fy, width: FOLDED_DOCK_W, height: foldedH },
    capsuleLeftInWin: FOLDED_DOCK_W - FOLDED_DOCK_PAD_RIGHT - CAPSULE_W,
    capsuleTopInWin: FOLDED_DOCK_PAD_TOP,
    cardMounted: false,
  };
}

/** 最近完成的未归档任务（有产出文本，按完成时间新的在前） */
export function pickEdgeDoneTasks(tasks: readonly Task[], limit = 2): Task[] {
  return tasks
    .filter((t) => !t.archived && t.state === "done" && Boolean(t.resultText && t.resultText.trim()))
    .sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))
    .slice(0, limit);
}

/** 提取交付结果首行摘要（去掉 markdown 标记，控制长度） */
export function doneSummaryText(t: Task): string {
  const line = (t.resultText ?? "")
    .split("\n")
    .map((l) => l.replace(/\*\*/g, "").replace(/^[#>*\-\s]+/, "").trim())
    .find((l) => l.length > 0) ?? "已完成";
  return line.length > 56 ? `${line.slice(0, 56)}…` : line;
}

export interface CardHeightInput {
  runningCount: number;
  approvalCount: number;
  doneCount: number;
  hasFollowUp: boolean;
}

/**
 * 估算工作台卡片紧凑高度：高度贴合实际内容，空闲时约 420px（不再留半屏黑洞），任务多时封顶滚动。
 */
export function estimateCardHeight(input: CardHeightInput, maxHeight = 680): number {
  let h = 250; // 头部 52 + 输入框 98 + 起手式 46 + 底部提示行 40 + 留白
  if (input.hasFollowUp) h += 38;
  if (input.approvalCount > 0) h += Math.min(4, input.approvalCount) * 112 + 8;
  if (input.runningCount > 0) h += Math.min(3, input.runningCount) * 112 + 8;
  if (input.doneCount > 0) h += 38 + Math.min(4, input.doneCount) * 56;
  return Math.round(Math.min(maxHeight, Math.max(300, h)));
}
