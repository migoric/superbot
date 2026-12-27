import { signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { Task } from "../../core/protocol/task-model";
import { bots, continueTask, isViewer } from "../../state/store";
import { showToast } from "../../../ui/overlays/toast";
import { parseAgentCards } from "./agent-card-model";

/**
 * 结果中的受控生成式「方案拍板卡」：模型只声明卡片与选项，用户点选后走 `continueTask`（后端真实续派链路与权限校验）。
 * 没有合法 `agent-card` 围栏块时不渲染任何节点（对普通回复零干扰）。
 */

export function AgentActionCards(props: { task: () => Task; markdown: string | null | undefined }) {
  const cards = () => parseAgentCards(props.markdown);
  const busyKey = signal<string | null>(null);
  const chosen = signal<Record<string, string>>({});

  const runOption = async (cardIdx: number, optId: string) => {
    const key = `${cardIdx}:${optId}`;
    if (busyKey()) return;
    if (isViewer()) {
      showToast({ kind: "error", title: "只读角色不能派活", description: "可请负责人按所选方案继续交代", duration: 4000 });
      return;
    }
    const spec = cards()[cardIdx];
    const opt = spec?.options.find((o) => o.id === optId);
    if (!spec || !opt) return;
    const botItem = opt.botId ? bots().find((b) => b.id === opt.botId) : undefined;
    const text = botItem ? `@${botItem.name} ${opt.prompt}` : opt.prompt;
    busyKey.set(key);
    try {
      await continueTask(props.task(), text);
      chosen.set({ ...chosen(), [String(cardIdx)]: opt.label });
      showToast({ kind: "success", title: `已按「${opt.label}」继续交代`, description: "已创建后续任务并带上了原任务上下文", duration: 5000 });
    } finally {
      busyKey.set(null);
    }
  };

  return (
    <If when={cards().length > 0}>
      <View class="w-full flex-col gap-3">
        <Each of={cards()} key={(c) => c.title}>
          {(card, idx) => (
            <View
              testID={`agent-decision-card-${idx()}`}
              class="w-full flex-col gap-2.5 rounded-2xl border border-signal/25 bg-signal/[0.04] p-4"
            >
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-caption font-semibold text-signal-ink">方案拍板</Text>
                <If when={chosen()[String(idx())]}>
                  <Text class="text-caption text-done">已选：{chosen()[String(idx())]}</Text>
                </If>
              </View>
              <Text class="text-body font-semibold text-foreground">{card().title}</Text>
              <If when={card().summary}>
                <Text class="text-small leading-relaxed text-muted-foreground">{card().summary}</Text>
              </If>
              <View class="mt-1 flex-col gap-1.5">
                <Each of={card().options} key={(o) => o.id}>
                  {(opt) => (
                    <BaseButton
                      testID={`agent-card-${idx()}-opt-${opt().id}`}
                      onPress={() => void runOption(idx(), opt().id)}
                      class="w-full flex-row items-center justify-between gap-3 rounded-xl border border-border/60 bg-card px-3 py-2.5 text-left transition-colors hover:border-signal/40 hover:bg-secondary/40"
                    >
                      <View class="min-w-0 flex-1 flex-col gap-0.5">
                        <Text class="text-small font-medium text-foreground">{opt().label}</Text>
                        <If when={opt().detail}>
                          <Text class="text-caption leading-4 text-muted-foreground">{opt().detail}</Text>
                        </If>
                      </View>
                      <Text class="shrink-0 text-caption font-medium text-signal-ink">
                        {busyKey() === `${idx()}:${opt().id}` ? "派出中…" : "按此方案继续 →"}
                      </Text>
                    </BaseButton>
                  )}
                </Each>
              </View>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
