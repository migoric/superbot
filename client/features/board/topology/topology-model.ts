import type { AgentSession, Bot, SessionKind, StepState, Task, TaskState } from "../../core/protocol/task-model";

/**
 * 多专员委派拓扑布局（纯函数模型，不依赖 Rust nshm / 图引擎，保持纯 TSX OTA）：
 * - 星型树（总线/汇流排）布局：左侧「中枢 / 主会话」根节点垂直居中，右侧所有会话单列排布；
 * - 连线只走根节点与子卡之间的专属走廊（竖向干线 + 顺干线切线柔和分出的贝塞尔枝杈），不穿卡也不交叉；
 * - 委派会话排在前面并紧凑相邻，主会话自己调用的通用工具组（kind=tool）排在最后且独立命名，不与中枢重名。
 */

export type TopoNodeState = "done" | "running" | "failed" | "approval" | "pending";

export interface TopoNode {
  id: string;
  kind: "root" | "agent";
  /** 子会话类别（root 节点为空），视图据此决定头像或终端图标 */
  sessionKind?: SessionKind;
  botId: string;
  name: string;
  kindLabel: string;
  ask: string;
  state: TopoNodeState;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TopoEdge {
  id: string;
  fromId: string;
  toId: string;
  state: TopoNodeState;
  /** 分支起点（汇流排 spineX 上的对应高度） */
  x1: number;
  y1: number;
  /** 分支终点（子卡左缘中点） */
  x2: number;
  y2: number;
}

/** 根节点到汇流排的干线几何（所有分支共享一条竖向总线） */
export interface TopoTrunk {
  fromX: number;
  fromY: number;
  spineX: number;
  minY: number;
  maxY: number;
}

export interface DelegationTopologyModel {
  show: boolean;
  width: number;
  height: number;
  overflow: number;
  trunk: TopoTrunk | null;
  nodes: TopoNode[];
  edges: TopoEdge[];
}

export function nodeStateOf(s: StepState): TopoNodeState {
  if (s === "done") return "done";
  if (s === "running") return "running";
  if (s === "failed") return "failed";
  if (s === "blocked") return "approval";
  return "pending";
}

function sessionKindLabel(kind: SessionKind): string {
  if (kind === "delegate") return "委派";
  if (kind === "coder") return "编程";
  if (kind === "ops") return "本机";
  return "工具";
}

/** 委派优先聚在一起，本机/编程随后，主会话自身的通用工具组垫底，避免穿插打断 bot 列表 */
function kindRank(kind: SessionKind): number {
  if (kind === "delegate") return 0;
  if (kind === "coder") return 1;
  if (kind === "ops") return 2;
  return 3;
}

function rootStateOf(taskState: TaskState | undefined, sessions: readonly AgentSession[]): TopoNodeState {
  if (taskState) {
    const map: Record<TaskState, TopoNodeState> = {
      done: "done",
      failed: "failed",
      running: "running",
      needs_approval: "approval",
      queued: "pending",
    };
    return map[taskState];
  }
  const states = sessions.map((s) => nodeStateOf(s.state));
  if (states.includes("approval")) return "approval";
  if (states.includes("running")) return "running";
  if (states.length > 0 && states.every((s) => s === "done")) return "done";
  if (states.includes("failed")) return "failed";
  return "pending";
}

function sessionPreview(s: AgentSession): string {
  const raw = (s.ask ?? s.report ?? "").replace(/\s+/g, " ").trim();
  if (raw) return raw.slice(0, 48);
  const first = s.entries[0]?.label;
  if (first) return s.entries.length > 1 ? `${first} 等 ${s.entries.length} 项` : first;
  return s.kind === "tool" ? "主会话直接调用的工具" : `${sessionKindLabel(s.kind)}会话`;
}

function sessionName(s: AgentSession, bots: readonly Bot[]): string {
  if (s.kind === "tool") return "内置工具";
  const b = bots.find((item) => item.id === s.botId);
  if (b) return b.name;
  if (s.kind === "ops") return "本机操作";
  if (s.kind === "coder") return "鲁班";
  return s.botId === "assistant" ? "中枢" : s.botId;
}

export function buildDelegationTopology(
  task: Pick<Task, "botId" | "sessions"> & Partial<Pick<Task, "state">>,
  bots: readonly Bot[],
  panelWidth: number,
  maxNodes = 8,
): DelegationTopologyModel {
  const sorted = task.sessions
    .map((s, idx) => ({ s, idx }))
    .sort((a, b) => kindRank(a.s.kind) - kindRank(b.s.kind) || a.idx - b.idx)
    .map((x) => x.s);
  const limit = Math.max(1, Math.round(maxNodes));
  const shownSessions = sorted.slice(0, limit);
  const overflow = Math.max(0, sorted.length - shownSessions.length);
  const hasDelegate = sorted.some((s) => s.kind === "delegate");
  const emptyTrunk: TopoTrunk | null = null;
  if (shownSessions.length === 0 || (!hasDelegate && shownSessions.length < 2)) {
    // 单个本机/编程工具会话已有执行轨迹可看，拓扑只在委派或多会话分工时出现
    return { show: false, width: 0, height: 0, overflow: 0, trunk: emptyTrunk, nodes: [], edges: [] };
  }

  const W = Math.max(280, Math.round(panelWidth));
  const compact = W < 460;
  const rootW = compact ? 116 : 140;
  const rootH = 58;
  const corridor = compact ? 32 : 56;
  const leftPad = 4;
  const rightPad = 4;
  const cardX = leftPad + rootW + corridor;
  const cardW = Math.max(120, W - cardX - rightPad);
  const cardH = 52;
  const gapY = 8;

  const rows = shownSessions.length;
  const H = Math.max(84, rows * cardH + (rows - 1) * gapY + 16);

  const rootBot = bots.find((b) => b.id === task.botId);
  const rootNode: TopoNode = {
    id: "root",
    kind: "root",
    botId: task.botId,
    name: task.botId === "assistant" || task.botId === "router" ? "中枢" : rootBot?.name ?? "主会话",
    kindLabel: "主会话",
    ask: "",
    state: rootStateOf(task.state, shownSessions),
    x: leftPad,
    y: Math.round((H - rootH) / 2),
    w: rootW,
    h: rootH,
  };

  const agentNodes: TopoNode[] = shownSessions.map((s, i) => ({
    id: s.id,
    kind: "agent",
    sessionKind: s.kind,
    botId: s.botId,
    name: sessionName(s, bots),
    kindLabel: sessionKindLabel(s.kind),
    ask: sessionPreview(s),
    state: nodeStateOf(s.state),
    x: cardX,
    y: 8 + i * (cardH + gapY),
    w: cardW,
    h: cardH,
  }));

  const rootRight = rootNode.x + rootNode.w;
  const rootCy = rootNode.y + rootNode.h / 2;
  const spineX = rootRight + Math.round(corridor / 2);
  const edges: TopoEdge[] = agentNodes.map((n) => {
    const cy = n.y + n.h / 2;
    // 枝杈起点沿干线向根中心方向微微上移/下移，让曲线顺干线方向柔和分出而非硬直角拐出
    const dir = cy >= rootCy ? 1 : -1;
    const pull = Math.min(16, Math.abs(cy - rootCy) * 0.25);
    return {
      id: `edge-${n.id}`,
      fromId: rootNode.id,
      toId: n.id,
      state: n.state,
      x1: spineX,
      y1: cy - dir * pull,
      x2: n.x,
      y2: cy,
    };
  });
  const startYs = edges.map((e) => e.y1);
  const trunk: TopoTrunk = {
    fromX: rootRight,
    fromY: rootCy,
    spineX,
    minY: Math.min(...startYs, rootCy),
    maxY: Math.max(...startYs, rootCy),
  };

  return {
    show: true,
    width: W,
    height: H,
    overflow,
    trunk,
    nodes: [rootNode, ...agentNodes],
    edges,
  };
}
