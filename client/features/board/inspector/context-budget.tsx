/** 上下文预算卡：token 占用估算与一键压缩本链历史 */

import { Button } from "../../../ui/controls/button";
import { fetchContextStats, postContextCompact, type ContextStatsDto } from "../../core/api/client";
import { type Task } from "../../state/store";
import { effect, signal, Text, View } from "nsh";

export function ContextBudgetCard(props: { task: () => Task }) {
  const stats = signal<ContextStatsDto | null>(null);
  const busy = signal(false);
  const msg = signal<string | null>(null);
  let lastKey = "";
  effect(() => {
    const t = props.task();
    const k = `${t.id}:${t.state}:${t.tokens}`;
    if (k !== lastKey) {
      lastKey = k;
      msg.set(null);
      void fetchContextStats(t.id).then((s) => stats.set(s)).catch(() => undefined);
    }
  });
  const pct = () => Math.round((stats()?.contextUsageRatio ?? 0) * 100);
  const doCompact = () => {
    if (busy()) return;
    busy.set(true);
    msg.set(null);
    void postContextCompact(props.task().id)
      .then(async (r) => {
        msg.set(`已压缩本链历史：${r.beforeChars} → ${r.afterChars} 字（省 ${r.savedPct}%）。后续「接着交代」将优先使用压缩备忘，不再重复背旧原文。`);
        const fresh = await fetchContextStats(props.task().id).catch(() => null);
        if (fresh) stats.set(fresh);
      })
      .catch((e) => msg.set(e instanceof Error && e.message ? e.message : "压缩失败或暂无可压缩历史"))
      .finally(() => busy.set(false));
  };
  return (
    <View testID="context-budget-card" class="gap-2 rounded-2xl border border-border/60 bg-secondary/20 p-3.5">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-small font-semibold text-foreground">上下文与 token 预算</Text>
        <Button
          testID="compact-context-btn"
          label={busy() ? "压缩中…" : "压缩本链上下文"}
          variant="ghost"
          size="xs"
          disabled={busy() || stats() === null}
          onPress={doCompact}
        />
      </View>
      <View class="flex-row items-center justify-between text-caption text-muted-foreground">
        <Text class="text-caption text-muted-foreground">
          {`上下文占用约 ${pct()}%（估算 ${Math.round((stats()?.estimatedContextTokens ?? 0) / 100) / 10}k / 预算 ${Math.round((stats()?.contextBudgetTokens ?? 80_000) / 1000)}k tok）`}
        </Text>
        <Text class="text-caption text-faint">{`本链累计 ${Math.round((stats()?.chainTotalTokens ?? 0) / 100) / 10}k tok`}</Text>
      </View>
      <View class="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
        <View class={`h-full w-full origin-left rounded-full ${pct() > 80 ? "bg-destructive" : pct() > 55 ? "bg-approval" : "bg-primary"}`} style={{ scale: [Math.max(0.02, Math.min(1, pct() / 100)), 1] }} />
      </View>
      <If when={stats()?.compacted}>
        <Text testID="context-compacted-badge" class="text-caption text-signal-ink">✓ 本链已启用压缩备忘，后续续派自动省 token</Text>
      </If>
      <If when={msg() !== null}>
        <Text testID="context-compact-msg" class="text-caption leading-snug text-muted-foreground">{msg() ?? ""}</Text>
      </If>
    </View>
  );
}
