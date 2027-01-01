/**
 * 专员手艺「全自动进化闭环」面板：总开关、预算与排程状态、一键立即跑一轮、最近自动动作流水。
 * 数据来自服务端 /skills/auto-evolution（持久化状态 + 审计同源），组件本身不建定时器。
 */
import { Text, View, effect } from "nsh";
import { Button } from "../../ui/controls/button";
import { SettingsSwitch } from "../settings/shared";
import { AgentAutoEvolutionPanel } from "./agent-auto-evolution";
import {
  rsiBusy,
  runSkillAutoEvolutionNow,
  setSkillAutoEvolutionEnabled,
  skillAutoEvolution,
  refreshSkillAutoEvolution,
} from "../state/governance/rsi";

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function eventDotClass(kind: string): string {
  if (kind === "proposal_passed" || kind === "canary_promoted" || kind === "config_changed") return "bg-done";
  if (kind === "proposal_rejected" || kind === "canary_rolled_back" || kind === "canary_paused" || kind === "active_archived" || kind === "active_rolled_back") return "bg-failed";
  return "bg-faint";
}

export function SkillAutoEvolutionPanel() {
  let started = false;
  effect(() => {
    if (started) return;
    started = true;
    void refreshSkillAutoEvolution();
  });

  const s = () => skillAutoEvolution();
  const busy = () => rsiBusy() !== null;
  const runningNow = () => s()?.running === true || rsiBusy() === "skill-auto-run";
  const enabled = () => s()?.config.enabled ?? true;

  return (
    <View testID="skill-auto-panel" class="mb-3 gap-2.5 rounded-md border border-border/60 bg-background/60 p-3">
      <View class="flex-row items-center justify-between gap-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Text class="text-body font-semibold text-foreground">全自动进化闭环</Text>
            <View class="flex-row items-center gap-1.5 rounded-full bg-secondary/70 px-2 py-0.5">
              <View class={`size-1.5 rounded-full ${runningNow() ? "bg-primary" : enabled() ? "bg-done" : "bg-faint"}`} />
              <Text testID="skill-auto-status" class="text-caption text-muted-foreground">
                {runningNow() ? "本轮执行中" : enabled() ? "自动运行中" : "已暂停（全手动）"}
              </Text>
            </View>
          </View>
          <Text class="text-caption text-muted-foreground">
            自动挑同类成功任务蒸馏 → 沙盒回放硬门 → 20% 灰度观察后自动转正；点踩超标自动回滚或暂停止损。关掉开关即完全手动。
          </Text>
        </View>
        <SettingsSwitch
          testID="skill-auto-toggle"
          accessibilityLabel="全自动手艺进化总开关"
          checked={enabled()}
          disabled={busy()}
          onChange={() => void setSkillAutoEvolutionEnabled(!enabled())}
        />
      </View>

      <If when={s() !== null}>
        <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-sm bg-secondary/35 px-2.5 py-1.5">
          <Text testID="skill-auto-budget" class="text-caption text-muted-foreground">
            {`24h 预算：提案 ${s()?.budget24h.proposals24h ?? 0}/${s()?.budget24h.maxProposalsPerDay ?? 0} 次 · 成本 $${(s()?.budget24h.costUsd24h ?? 0).toFixed(3)}/$${s()?.budget24h.maxCostUsdPerDay ?? 0} · 下次自动轮次 ${s() && s()!.nextAutoRunAt > 0 ? hhmm(s()!.nextAutoRunAt) : "--"}`}
          </Text>
          <Button
            testID="skill-auto-run-now"
            variant="primary"
            size="sm"
            label={runningNow() ? "闭环执行中…" : "立即跑一轮"}
            disabled={busy() || runningNow()}
            onPress={() => void runSkillAutoEvolutionNow()}
          />
        </View>
      </If>

      <If when={(s()?.events.length ?? 0) > 0}>
        <View class="gap-1.5">
          <Each of={s()?.events.slice(0, 4) ?? []} key={(ev) => `${ev.at}:${ev.kind}`}>
            {(ev) => (
              <View class="flex-row items-start gap-2">
                <View class={`mt-1.5 size-1.5 shrink-0 rounded-full ${eventDotClass(ev().kind)}`} />
                <Text class="min-w-0 flex-1 text-caption text-muted-foreground">
                  {`${hhmm(ev().at)}  ${ev().summary}`}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      <AgentAutoEvolutionPanel />
    </View>
  );
}
