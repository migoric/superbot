import type { Bot, SessionKind, StepState, Task } from "../../core/protocol/task-model";

/**
 * 多专员委派拓扑布局（纯函数模型，不依赖 Rust nshm / 图引擎，保持纯 TSX OTA）：
 * - 左侧「中枢 / 主工具」根节点，右侧按网格排各会话专员节点；
 * - 输出确定性坐标与贝塞尔连线端点，渲染层只管画 Canvas 连线 + 摆节点卡。
 */

export type TopoNodeState = "done" | "running" | "failed" | "approval" | "pending";

export interface TopoNode {
  id: string;
  kind: "root" | "agent";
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
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface DelegationTopologyModel {
  show: boolean;
  width: number;
  height: number;
  overflow: number;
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

export function buildDelegationTopology(
  task: Pick<Task, "botId" | "sessions">,
  bots: readonly Bot[],
  panelWidth: number,
): DelegationTopologyModel {
  const maxNodes = 8;
  const shownSessions = task.sessions.slice(0, maxNodes);
  const overflow = Math.max(0, task.sessions.length - shownSessions.length);
  const hasDelegate = shownSessions.some((s) => s.kind === "delegate");
  if (shownSessions.length === 0 || (!hasDelegate && shownSessions.length < 2)) {
    // 单个本机/编程工具会话已有执行轨迹可看，拓扑只在委派或多会话分工时出现
    return { show: false, width: 0, height: 0, overflow: 0, nodes: [], edges: [] };
  }

  const W = Math.max(280, Math.round(panelWidth));
  const twoCols = W >= 600 && shownSessions.length > 2;
  const cols = twoCols ? 2 : 1;
  const rootW = 104;
  const rootH = 62;
  const gapX = 12;
  const gapY = 10;
  const leftReserve = rootW + 40;
  const rightMargin = 4;
  const availForCards = Math.max(140, W - leftReserve - rightMargin);
  const cardW = Math.max(140, Math.floor((availForCards - (cols - 1) * gapX) / cols));
  const cardH = 64;

  const rows = Math.ceil(shownSessions.length / cols);
  const H = Math.max(84, rows * cardH + (rows - 1) * gapY + 16);
  const startX = Math.max(leftReserve, W - rightMargin - cols * cardW - (cols - 1) * gapX);

  const rootBot = bots.find((b) => b.id === task.botId);
  const rootNode: TopoNode = {
    id: "root",
    kind: "root",
    botId: task.botId,
    name: task.botId === "assistant" || task.botId === "router" ? "中枢" : rootBot?.name ?? "主会话",
    kindLabel: "主会话",
    ask: "任务分派与汇总",
    state: "done",
    x: 8,
    y: Math.round((H - rootH) / 2),
    w: rootW,
    h: rootH,
  };

  const agentNodes: TopoNode[] = shownSessions.map((s, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const b = bots.find((item) => item.id === s.botId);
    return {
      id: s.id,
      kind: "agent",
      botId: s.botId,
      name: b?.name ?? (s.botId === "coder" ? "鲁班" : s.botId),
      kindLabel: sessionKindLabel(s.kind),
      ask: (s.ask ?? s.report ?? "").replace(/\s+/g, " ").slice(0, 28),
      state: nodeStateOf(s.state),
      x: startX + col * (cardW + gapX),
      y: 8 + row * (cardH + gapY),
      w: cardW,
      h: cardH,
    };
  });

  const edges: TopoEdge[] = agentNodes.map((n) => ({
    id: `edge-${n.id}`,
    fromId: rootNode.id,
    toId: n.id,
    state: n.state,
    x1: rootNode.x + rootNode.w,
    y1: rootNode.y + rootNode.h / 2,
    x2: n.x,
    y2: n.y + n.h / 2,
  }));

  return {
    show: true,
    width: W,
    height: H,
    overflow,
    nodes: [rootNode, ...agentNodes],
    edges,
  };
}
