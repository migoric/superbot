import { Canvas, Text, View, signal } from "nsh";
import type { Bot, BotMood, Task } from "../../core/protocol/task-model";
import { BotAvatar } from "../../../ui/brand/avatar";
import { Button } from "../../../ui/controls/button";
import { Icon } from "../../../ui/icon";
import { buildDelegationTopology, type TopoNodeState } from "./topology-model";

/**
 * 委派/多专员拓扑视图：纯 TSX + 原生 `<Canvas>` 总线式树连线（不引入 Rust nshm，保持纯 TSX OTA）。
 * 星型总线布局保证所有连线都在根卡与子卡之间的走廊内，派发 bot 再多也不会穿卡或交叉。
 */

const TRUNK_COLOR = "rgba(120, 128, 122, 0.22)";

const EDGE_COLOR: Record<TopoNodeState, string> = {
  done: "rgba(62, 126, 99, 0.3)",
  running: "rgba(196, 120, 46, 0.48)",
  failed: "rgba(196, 74, 64, 0.42)",
  approval: "rgba(196, 120, 46, 0.4)",
  pending: "rgba(120, 128, 122, 0.22)",
};

const STATE_DOT: Record<TopoNodeState, string> = {
  done: "bg-done",
  running: "bg-approval",
  failed: "bg-destructive",
  approval: "bg-approval",
  pending: "bg-faint",
};

const STATE_TEXT_CLASS: Record<TopoNodeState, string> = {
  done: "text-muted-foreground",
  running: "text-approval",
  failed: "text-destructive",
  approval: "text-approval",
  pending: "text-faint",
};

const STATE_TEXT: Record<TopoNodeState, string> = {
  done: "已完成",
  running: "进行中",
  failed: "失败",
  approval: "待拍板",
  pending: "等待",
};

function avatarMood(state: TopoNodeState): BotMood {
  if (state === "running") return "working";
  if (state === "failed") return "failed";
  if (state === "approval" || state === "pending") return "waiting";
  return "idle";
}

export function DelegationTopology(props: {
  task: () => Task;
  bots: () => Bot[];
  panelW?: () => number;
  onInspectSession?: (sessionId: string) => void;
}) {
  // 量容器自身内宽（外层 px-8 与本卡 px-4 已扣除），避免直接拿 panelW 导致右侧节点溢出卡片
  const innerW = signal(Math.max(280, (props.panelW?.() ?? 680) - 98));
  // 记录展开态所属任务 id，切换任务自动收回默认 8 段预览
  const expandedTaskId = signal<string | null>(null);
  const isExpanded = () => expandedTaskId() === props.task().id;
  const model = () => buildDelegationTopology(props.task(), props.bots(), innerW(), isExpanded() ? 40 : 8);

  return (
    <If when={model().show}>
      <View testID="delegation-topology" class="rounded-lg border border-border/45 bg-secondary/10 px-4 py-3.5">
        <View class="mb-2.5 flex-row items-baseline justify-between">
          <Text class="text-small font-semibold text-foreground">协作拓扑</Text>
          <Text testID="delegation-topology-count" class="text-caption text-muted-foreground">
            {model().overflow > 0
              ? `${model().nodes.length - 1} / ${props.task().sessions.length} 个会话`
              : `${model().nodes.length - 1} 个会话`}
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
              // 先画枝杈再画干线，顺干线切线分出的曲线在汇流处自然融接，不需要圆点强调拐角
              for (const e of model().edges) {
                const dx = e.x2 - e.x1;
                const dy = e.y2 - e.y1;
                const vy = Math.sign(dy) * Math.min(Math.abs(dy), dx * 0.45);
                cx.beginPath();
                cx.moveTo(e.x1, e.y1);
                cx.bezierCurveTo(e.x1, e.y1 + vy, e.x2 - dx * 0.55, e.y2, e.x2, e.y2);
                cx.strokeStyle = EDGE_COLOR[e.state];
                cx.lineWidth = 1.3;
                cx.lineCap = "round";
                cx.stroke();
              }
              const trunk = model().trunk;
              if (trunk) {
                cx.beginPath();
                cx.moveTo(trunk.fromX, trunk.fromY);
                cx.lineTo(trunk.spineX, trunk.fromY);
                cx.moveTo(trunk.spineX, trunk.minY);
                cx.lineTo(trunk.spineX, trunk.maxY);
                cx.strokeStyle = TRUNK_COLOR;
                cx.lineWidth = 1.2;
                cx.lineCap = "round";
                cx.stroke();
              }
            }}
          />
          <Each of={model().nodes} key={(n) => n.id}>
            {(node) => (
              <View
                testID={`topology-node-${node().id}`}
                class={`absolute rounded-md border px-2.5 ${
                  node().kind === "root" ? "flex-col justify-center gap-1 border-signal/30 bg-card" : "flex-row items-center gap-2 border-border/60 bg-card"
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
                <If
                  when={node().kind === "agent"}
                  else={
                    <>
                      <View class="flex-row items-center gap-1.5">
                        <BotAvatar
                          botId={node().botId}
                          name={node().name}
                          hue={props.bots().find((b) => b.id === node().botId)?.hue ?? 1}
                          mood={avatarMood(node().state)}
                          pixelSize={26}
                        />
                        <Text class="min-w-0 flex-1 truncate text-caption font-semibold text-foreground">{node().name}</Text>
                      </View>
                      <View class="flex-row items-center gap-1">
                        <View class={`size-1.5 shrink-0 rounded-full ${STATE_DOT[node().state]}`} />
                        <Text class="truncate text-caption leading-3 text-muted-foreground">
                          {`${node().kindLabel} · ${STATE_TEXT[node().state]}`}
                        </Text>
                      </View>
                    </>
                  }
                >
                  <If
                    when={node().sessionKind === "tool"}
                    else={
                      <BotAvatar
                        botId={node().botId}
                        name={node().name}
                        hue={props.bots().find((b) => b.id === node().botId)?.hue ?? 1}
                        mood={avatarMood(node().state)}
                        pixelSize={26}
                      />
                    }
                  >
                    <View class="size-7 shrink-0 items-center justify-center rounded-md bg-secondary">
                      <Icon name="terminal" class="size-3.5 text-muted-foreground" />
                    </View>
                  </If>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="flex-row items-center gap-1.5">
                      <Text class="min-w-0 shrink truncate text-caption font-semibold text-foreground">{node().name}</Text>
                      <View class="shrink-0 rounded-sm bg-secondary px-1.5 py-0.5">
                        <Text class="text-caption leading-3 text-muted-foreground">{node().kindLabel}</Text>
                      </View>
                    </View>
                    <Text class="truncate text-caption text-muted-foreground">{node().ask}</Text>
                  </View>
                  <View class="shrink-0 flex-row items-center gap-1">
                    <View class={`size-1.5 shrink-0 rounded-full ${STATE_DOT[node().state]}`} />
                    <Text class={`text-caption ${STATE_TEXT_CLASS[node().state]}`}>{STATE_TEXT[node().state]}</Text>
                  </View>
                </If>
              </View>
            )}
          </Each>
        </View>
        <If when={model().overflow > 0 || isExpanded()}>
          <View class="mt-2 flex-row justify-center">
            <Button
              testID="delegation-topology-expand"
              variant="ghost"
              size="sm"
              label={isExpanded() ? "收起" : `展开全部 ${props.task().sessions.length} 段会话`}
              onPress={() => expandedTaskId.set(isExpanded() ? null : props.task().id)}
            />
          </View>
        </If>
      </View>
    </If>
  );
}
