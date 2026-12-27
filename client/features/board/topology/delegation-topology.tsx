import { Canvas, Text, View, signal } from "nsh";
import type { Bot, Task } from "../../core/protocol/task-model";
import { BotAvatar } from "../../../ui/brand/avatar";
import { buildDelegationTopology, type TopoNodeState } from "./topology-model";

/**
 * 委派/多专员拓扑视图：纯 TSX + 原生 `<Canvas>` 贝塞尔连线（不引入 Rust nshm，保持纯 TSX OTA）。
 * 点击专员节点可跳到「会话」模式查看该段上下文（调用方传 `onInspectSession` 时启用）。
 */

const EDGE_COLOR: Record<TopoNodeState, string> = {
  done: "rgba(62, 126, 99, 0.35)",
  running: "rgba(196, 120, 46, 0.55)",
  failed: "rgba(196, 74, 64, 0.45)",
  approval: "rgba(196, 120, 46, 0.4)",
  pending: "rgba(120, 128, 122, 0.25)",
};

const STATE_DOT: Record<TopoNodeState, string> = {
  done: "bg-done",
  running: "bg-approval",
  failed: "bg-destructive",
  approval: "bg-approval",
  pending: "bg-faint",
};

const STATE_TEXT: Record<TopoNodeState, string> = {
  done: "已完成",
  running: "进行中",
  failed: "失败",
  approval: "待拍板",
  pending: "等待",
};

export function DelegationTopology(props: {
  task: () => Task;
  bots: () => Bot[];
  panelW?: () => number;
  onInspectSession?: (sessionId: string) => void;
}) {
  // 量容器自身内宽（外层 px-8 与本卡 px-4 已扣除），避免直接拿 panelW 导致右侧节点溢出卡片
  const innerW = signal(Math.max(280, (props.panelW?.() ?? 680) - 98));
  const model = () => buildDelegationTopology(props.task(), props.bots(), innerW());

  return (
    <If when={model().show}>
      <View testID="delegation-topology" class="rounded-2xl border border-border/45 bg-secondary/10 px-4 py-3.5">
        <View class="mb-2.5 flex-row items-baseline justify-between">
          <Text class="text-small font-semibold text-foreground">协作拓扑</Text>
          <Text testID="delegation-topology-count" class="text-caption text-muted-foreground">
            {model().overflow > 0 ? `${model().nodes.length - 1} 个会话 · 另 ${model().overflow} 段已折叠` : `${model().nodes.length - 1} 个专员会话`}
          </Text>
        </View>
        <View
          class="relative w-full"
          style={{ height: model().height }}
          onLayout={(e) => {
            const w = Math.round(e.bounds.size.width);
            if (w >= 240 && Math.abs(innerW() - w) > 1) innerW.set(w);
          }}
        >
          <Canvas
            style={{ position: "absolute", left: 0, top: 0, width: model().width, height: model().height, pointerEvents: "none" }}
            draw={(cx) => {
              for (const e of model().edges) {
                cx.beginPath();
                cx.moveTo(e.x1, e.y1);
                cx.bezierCurveTo(e.x1 + 34, e.y1, e.x2 - 34, e.y2, e.x2, e.y2);
                cx.strokeStyle = EDGE_COLOR[e.state];
                cx.lineWidth = 1.5;
                cx.lineCap = "round";
                cx.stroke();
              }
            }}
          />
          <Each of={model().nodes} key={(n) => n.id}>
            {(node) => (
              <View
                testID={`topology-node-${node().id}`}
                class={`absolute gap-1 rounded-xl border px-2.5 py-2 ${
                  node().kind === "root" ? "border-signal/30 bg-card" : "border-border/60 bg-card"
                }`}
                style={{
                  left: node().x,
                  top: node().y,
                  width: node().w,
                  height: node().h,
                }}
                onPress={() => {
                  if (node().kind === "agent" && props.onInspectSession) props.onInspectSession(node().id);
                }}
              >
                <View class="flex-row items-center gap-1.5">
                  <BotAvatar
                    botId={node().botId}
                    name={node().name}
                    hue={props.bots().find((b) => b.id === node().botId)?.hue ?? 1}
                    mood={node().state === "running" ? "working" : node().state === "failed" ? "failed" : node().state === "pending" ? "waiting" : "idle"}
                    pixelSize={22}
                  />
                  <Text class="min-w-0 flex-1 truncate text-caption font-semibold text-foreground">{node().name}</Text>
                </View>
                <View class="flex-row items-center gap-1">
                  <View class={`size-1.5 shrink-0 rounded-full ${STATE_DOT[node().state]}`} />
                  <Text class="truncate text-[10px] leading-3 text-muted-foreground">
                    {`${node().kindLabel} · ${STATE_TEXT[node().state]}`}
                  </Text>
                </View>
              </View>
            )}
          </Each>
        </View>
      </View>
    </If>
  );
}
