/**
 * 自动专员（Agent）进化区块：挂在「全自动进化闭环」面板下半区（不增 rsi-sections / governance/index 行数基线）。
 * 展示由 @migor/agentia 动态装配出的 @SubAgent 专员列表（工具名、状态、灰度比例、真实调用与点踩统计），
 * 支持总开关、立即跑一轮与人工转正 / 暂停 / 恢复灰度 / 删除。
 */
import { Text, View, effect } from "nsh";
import { Button } from "../../ui/controls/button";
import { SettingsSwitch } from "../settings/shared";
import { rsiBusy } from "../state/governance/rsi";
import {
  agentAutoEvolution,
  refreshAgentEvolution,
  runAgentAutoEvolutionNow,
  runAgentAutoHumanAction,
  setAgentAutoEvolutionEnabled,
} from "../state/governance/agent-evolution";

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));
const hhmm = (ts: number): string => {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

function statusLabel(s: string): string {
  if (s === "active") return "正式启用";
  if (s === "canary") return "灰度试用";
  return "已暂停";
}

function statusBadgeClass(s: string): string {
  if (s === "active") return "bg-done/15 text-foreground";
  if (s === "canary") return "bg-primary/15 text-foreground";
  return "bg-secondary/80 text-muted-foreground";
}

export function AgentAutoEvolutionPanel() {
  let started = false;
  effect(() => {
    if (started) return;
    started = true;
    void refreshAgentEvolution();
  });

  const s = () => agentAutoEvolution();
  const busy = () => rsiBusy() !== null;
  const runningNow = () => s()?.running === true || rsiBusy() === "agent-auto-run";
  const enabled = () => s()?.config.enabled ?? true;

  return (
    <View testID="agent-auto-panel" class="mt-3 gap-2.5 border-t border-border/60 pt-3">
      <View class="flex-row items-center justify-between gap-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Text class="text-body font-semibold text-foreground">专员（Agent）自动进化</Text>
            <View class="flex-row items-center gap-1.5 rounded-full bg-secondary/70 px-2 py-0.5">
              <View class={`size-1.5 rounded-full ${runningNow() ? "bg-primary" : enabled() ? "bg-done" : "bg-faint"}`} />
              <Text testID="agent-auto-status" class="text-caption text-muted-foreground">
                {runningNow() ? "本轮设计/评测中" : enabled() ? "自动运行中" : "已暂停（全手动）"}
              </Text>
            </View>
          </View>
          <Text class="text-caption text-muted-foreground">
            反复失败/被点踩的同领域任务攒够簇后，自动生成基于 agentia @SubAgent 的专属专家（独立工具与 system），沙盒对照回放胜出才小流量灰度；点踩超标自动停用。
          </Text>
        </View>
        <SettingsSwitch
          testID="agent-auto-toggle"
          accessibilityLabel="自动专员进化总开关"
          checked={enabled()}
          disabled={busy()}
          onChange={() => void setAgentAutoEvolutionEnabled(!enabled())}
        />
      </View>

      <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-sm bg-secondary/35 px-2.5 py-1.5">
        <Text testID="agent-auto-budget" class="text-caption text-muted-foreground">
          {s()
            ? `24h 预算：提案 ${s()!.budget24h.proposals24h}/${s()!.budget24h.maxProposalsPerDay} 次 · $${s()!.budget24h.costUsd24h.toFixed(3)}/$${s()!.budget24h.maxCostUsdPerDay} · 专员 ${s()!.counts.active} 正式 / ${s()!.counts.canary} 灰度`
            : "正在读取专员进化状态…"}
        </Text>
        <Button
          testID="agent-auto-run-now"
          variant="secondary"
          size="sm"
          label={runningNow() ? "专员进化中…" : "立即评估新专员"}
          disabled={busy() || runningNow()}
          onPress={() => void runAgentAutoEvolutionNow()}
        />
      </View>

      <If when={(s()?.agents.length ?? 0) > 0}>
        <View class="gap-1.5">
          <Each of={s()?.agents ?? []} key={(b) => b.id}>
            {(b) => (
              <View testID={`agent-auto-item-${b().id}`} class="gap-1.5 rounded-sm border border-border/50 bg-background/50 px-2.5 py-2">
                <View class="flex-row items-center justify-between gap-2">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-caption font-semibold text-foreground">{`${b().name} · ${b().role}`}</Text>
                    <View class={`rounded-full px-2 py-0.5 ${statusBadgeClass(b().status)}`}>
                      <Text class="text-caption">{b().status === "canary" && b().canaryRatio !== null ? `灰度 ${Math.round(b().canaryRatio! * 100)}%` : statusLabel(b().status)}</Text>
                    </View>
                  </View>
                  <Text class="text-caption text-muted-foreground">{`v${b().version} · 调用 ${b().stats.calls} / 赞 ${b().stats.praises} / 踩 ${b().stats.criticisms}`}</Text>
                </View>
                <Text class="text-caption text-muted-foreground">{`${b().brief}（agentia 工具 ${b().subagentName}）`}</Text>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <If when={b().status !== "active"}>
                    <Button testID={`agent-auto-promote-${b().id}`} variant="ghost" size="sm" label="转正" disabled={busy()} onPress={() => void runAgentAutoHumanAction(b().id, "promote")} />
                  </If>
                  <If when={b().status !== "paused"}>
                    <Button testID={`agent-auto-pause-${b().id}`} variant="ghost" size="sm" label="暂停" disabled={busy()} onPress={() => void runAgentAutoHumanAction(b().id, "pause")} />
                  </If>
                  <If when={b().status === "paused"}>
                    <Button testID={`agent-auto-resume-${b().id}`} variant="ghost" size="sm" label="恢复灰度" disabled={busy()} onPress={() => void runAgentAutoHumanAction(b().id, "resume")} />
                  </If>
                  <Button testID={`agent-auto-delete-${b().id}`} variant="ghost" size="sm" label="删除" disabled={busy()} onPress={() => void runAgentAutoHumanAction(b().id, "delete")} />
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>

      <If when={(s()?.events.length ?? 0) > 0}>
        <View class="gap-1">
          <Each of={s()?.events.slice(0, 3) ?? []} key={(ev) => `${ev.at}:${ev.kind}`}>
            {(ev) => (
              <Text class="text-caption text-muted-foreground">{`${hhmm(ev().at)}  ${ev().summary}`}</Text>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}
