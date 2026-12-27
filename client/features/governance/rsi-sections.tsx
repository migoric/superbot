import { effect, signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { MONO } from "../../ui/foundation/type";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere";
import { Button } from "../../ui/controls/button";
import type { MemoryKind } from "../core/api/client";
import { MEMORY_KIND_BADGE_CLS, MEMORY_KIND_LABEL, memoryKindOf as sharedMemoryKindOf, memoryScopeLabel, pendingMemoryList } from "../core/protocol/memory-model";
import { postMemoryFact } from "../core/api/client";
import { addMemoryFact, botById, bots, governanceError, governanceLoadError, memoryData, memoryRevoking, revokeMemoryEntry, refreshGovernance, refresh } from "../state/store";
import { postDispatch } from "../core/api/client";
import {
  confirmMemoryEntry,
  rejectMemoryEntry,
  updateMemoryScope,
  memoryKindFilter,
  memoryOnlyPending,
  memorySearchText,
  filteredMemoryEntries,
  memoryKeyOf,
  learnMemoryFromText,
  sourceStatsData,
  resetSourceStats,
  feedbackData,
  skillsData,
  skillDetailData,
  rsiBusy,
  rsiNotice,
  proposeSkillFromRecent,
  openSkillDetail,
  closeSkillDetail,
  skillAction,
  saveSkillDraft,
  refreshRsiGovernance,
  validateSkillReplay,
  skillForceHint,
  skillForceAction,
  externalSessionsData,
  refreshExternalSessionsNow,
} from "../state/governance/rsi";

function Card(props: { testID: string; index?: string; title: string; note?: string; children?: ReturnType<typeof View> }) {
  return (
    <View testID={props.testID} class="rounded-[22px] border border-border/50 bg-card p-5" style={{ boxShadow: SHADOW_CARD }}>
      <View class="mb-3.5 flex-row flex-wrap items-baseline gap-2.5 border-b border-border/60 pb-3">
        <Text class="text-body font-semibold text-foreground">{props.title}</Text>
        {props.note ? <Text class="ml-auto text-caption text-faint">{props.note}</Text> : null}
      </View>
      {props.children}
    </View>
  );
}

const KIND_META: Record<MemoryKind, { label: string; cls: string }> = {
  fact: { label: MEMORY_KIND_LABEL.fact, cls: MEMORY_KIND_BADGE_CLS.fact },
  preference: { label: MEMORY_KIND_LABEL.preference, cls: MEMORY_KIND_BADGE_CLS.preference },
  guardrail: { label: MEMORY_KIND_LABEL.guardrail, cls: MEMORY_KIND_BADGE_CLS.guardrail },
};

const kindOf = sharedMemoryKindOf;

function scopeLabel(e: { scope?: { kind: string; id?: string } }): string {
  return memoryScopeLabel(e.scope, (id) => botById(id)?.name);
}

function safeKey(k: string): string {
  return k.replace(/[^a-zA-Z0-9_-]/g, "_");
}

const ORIGIN_LABEL: Record<string, string> = { user: "你亲口说的", tool: "工具实测", web: "网页外部", inferred: "经验提炼" };

export function MemoryManagerCard() {
  const newFact = signal("");
  const newKind = signal<MemoryKind>("fact");
  const learnText = signal("");
  const learnOpen = signal(false);

  const add = () => {
    const text = newFact().trim();
    if (!text) return;
    if (newKind() === "fact") {
      void addMemoryFact(text).then((ok) => {
        if (ok) newFact.set("");
      });
    } else {
      void postMemoryFact(text, undefined, newKind()).then((dto) => {
        memoryData.set(dto);
        newFact.set("");
      });
    }
  };

  return (
    <Card testID="gov-memory" index="02" title="长期规矩与记忆" note="分槽管理 · 作用域隔离 · 敏感拦截">
      {/* 待确认区 */}
      <View testID="memory-pending-box">
        <If when={pendingMemoryList(memoryData()).length > 0}>
          <View class="mb-3 gap-2 rounded-2xl border border-amber-500/35 bg-amber-500/8 p-3">
            <View class="flex-row items-center justify-between">
              <Text class="text-small font-semibold text-approval">待你确认的经验（{pendingMemoryList(memoryData()).length} 条）</Text>
              <Text class="text-caption text-muted-foreground">未确认前绝不注入任务，防止错误观点自我强化</Text>
            </View>
            <Each of={(memoryData()?.entries ?? []).filter((e) => e.needConfirm && !e.revoked)} key={(e) => memoryKeyOf(e)}>
              {(item) => (
                <View testID={`memory-pending-${safeKey(memoryKeyOf(item()))}`} class="flex-row items-center gap-2 rounded-xl bg-card/90 px-3 py-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-small font-medium text-foreground">{item().value}</Text>
                    <Text class="text-caption text-faint">置信度 {Math.round(item().confidence * 100)}% · {scopeLabel(item())}{item().isClaim ? " · 主观主张" : ""}</Text>
                  </View>
                  <Button
                    testID={`memory-confirm-${safeKey(memoryKeyOf(item()))}`}
                    label="确认生效"
                    size="xs"
                    onPress={() => void confirmMemoryEntry(memoryKeyOf(item()))}
                  />
                  <Button
                    testID={`memory-reject-${safeKey(memoryKeyOf(item()))}`}
                    label="不要"
                    variant="ghost"
                    size="xs"
                    onPress={() => void rejectMemoryEntry(memoryKeyOf(item()))}
                  />
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>

      {/* 新增规矩 */}
      <View class="mb-3 gap-2 rounded-xl border border-border/60 bg-background/60 p-3">
        <View class="flex-row items-center gap-2">
          <Input
            testID="memory-add-input"
            value={newFact()}
            onChange={({ value }) => newFact.set(value)}
            placeholder="记一条规矩或偏好，比如：调研汇报先给结论再给来源"
            class="h-8 min-w-0 flex-1 bg-transparent text-small text-foreground placeholder:text-faint"
          />
          <Button
            testID="memory-add-submit"
            label="记下"
            size="sm"
            disabled={newFact().trim().length === 0}
            onPress={add}
          />
        </View>
        <View class="flex-row items-center justify-between">
          <View class="flex-row items-center gap-1.5">
            <Text class="mr-1 text-caption text-faint">分类：</Text>
            <Each of={[
              { id: "fact" as const, label: "事实" },
              { id: "preference" as const, label: "偏好" },
              { id: "guardrail" as const, label: "避坑规矩" },
            ]} key={(k) => k.id}>
              {(k) => (
                <BaseButton
                  testID={`memory-add-kind-${k().id}`}
                  onPress={() => newKind.set(k().id)}
                  class={`flex-row items-center justify-center rounded-full px-2.5 py-1 ${newKind() === k().id ? "bg-primary" : "bg-secondary/60"}`}
                >
                  <Text class={`text-caption ${newKind() === k().id ? "text-primary-foreground" : "text-muted-foreground"}`}>{k().label}</Text>
                </BaseButton>
              )}
            </Each>
          </View>
          <BaseButton
            testID="memory-learn-toggle"
            onPress={() => learnOpen.set(!learnOpen())}
            class="flex-row items-center justify-center rounded-lg px-2 py-1 hover:bg-secondary"
          >
            <Text class="text-caption font-medium text-signal-ink">{learnOpen() ? "收起提炼" : "从一段经验提炼规矩"}</Text>
          </BaseButton>
        </View>
        <If when={learnOpen()}>
          <View class="gap-2 border-t border-border/50 pt-2">
            <Input
              testID="memory-learn-input"
              multiline
              value={learnText()}
              onChange={({ value }) => learnText.set(value)}
              placeholder="粘贴一段刚才干得好的做法、你的改稿心得或踩坑经过，AI 会提炼成跨任务可用的避坑规矩（默认先放进待确认，由你点确认才生效）"
              class="h-20 w-full rounded-lg border border-border/50 bg-card px-2.5 py-2 text-small text-foreground placeholder:text-faint"
            />
            <View class="flex-row justify-end">
              <Button
                testID="memory-learn-submit"
                label={rsiBusy() === "learn-memory" ? "提炼中…" : "提炼为待确认规矩"}
                size="sm"
                disabled={rsiBusy() !== null || learnText().trim().length < 4}
                onPress={() => {
                  void learnMemoryFromText(learnText()).then((ok) => {
                    if (ok) learnText.set("");
                  });
                }}
              />
            </View>
          </View>
        </If>
      </View>

      {/* 搜索与筛选工具条 */}
      <View class="mb-3 flex-row flex-wrap items-center gap-2">
        <Input
          testID="memory-search-input"
          value={memorySearchText()}
          onChange={({ value }) => memorySearchText.set(value)}
          placeholder="搜索记忆内容或来源…"
          class="h-8 min-w-[180px] flex-1 rounded-lg border border-border/60 bg-background px-2.5 text-small text-foreground placeholder:text-faint"
        />
        <Each of={[
          { id: "all" as const, label: "全部" },
          { id: "guardrail" as const, label: "避坑规矩" },
          { id: "preference" as const, label: "偏好" },
          { id: "fact" as const, label: "事实" },
        ]} key={(k) => k.id}>
          {(k) => (
            <BaseButton
              testID={`memory-filter-${k().id}`}
              onPress={() => memoryKindFilter.set(k().id)}
              class={`flex-row items-center justify-center shrink-0 h-8 rounded-full border px-2.5 ${memoryKindFilter() === k().id ? "border-primary bg-primary" : "border-border/70 bg-card"}`}
            >
              <Text class={`text-caption ${memoryKindFilter() === k().id ? "text-primary-foreground" : "text-muted-foreground"}`}>{k().label}</Text>
            </BaseButton>
          )}
        </Each>
      </View>

      <If when={filteredMemoryEntries(memoryData()).length > 0}>
        <View class="gap-1.5">
          <Each of={filteredMemoryEntries(memoryData())} key={(e) => memoryKeyOf(e)}>
            {(e) => {
              const k = () => KIND_META[kindOf(e())]!;
              return (
                <View testID={`memory-row-${safeKey(memoryKeyOf(e()))}`} class="flex-row items-center gap-2.5 rounded-xl bg-secondary/35 px-3 py-2.5">
                  <View class={`shrink-0 rounded-md px-1.5 py-0.5 ${k().cls}`}>
                    <Text class="text-caption font-medium">{k().label}</Text>
                  </View>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-small font-medium leading-snug text-foreground">{e().value}</Text>
                    <View class="flex-row items-center gap-2">
                      <Text class="truncate text-caption text-faint">
                        {e().key.startsWith("rule:") ? "长期规矩（同步专员档案）" : `${ORIGIN_LABEL[e().origin] ?? e().origin} · ${e().source.slice(0, 40)}`}
                      </Text>
                      {e().isClaim ? <Text class="text-caption text-approval">观点主张·非定论</Text> : null}
                    </View>
                  </View>
                  <If when={!e().key.startsWith("rule:")}>
                    <BaseButton
                      testID={`memory-scope-${safeKey(memoryKeyOf(e()))}`}
                      accessibilityLabel={`当前范围：${scopeLabel(e())}，点击切换适用范围`}
                      onPress={() => {
                        const opts: Array<{ kind: "global" } | { kind: "bot"; id: string }> = [
                          { kind: "global" },
                          ...(bots() as Array<{ id: string }>).filter((b) => b.id !== "assistant").slice(0, 10).map((b) => ({ kind: "bot" as const, id: b.id })),
                        ];
                        const sc = e().scope;
                        const curKey = sc && sc.kind === "bot" ? `bot:${sc.id ?? ""}` : "global";
                        const idx = opts.findIndex((o) => (o.kind === "global" ? "global" : `bot:${o.id}`) === curKey);
                        const next = opts[(idx + 1) % opts.length]!;
                        void updateMemoryScope(memoryKeyOf(e()), next.kind === "global" ? { kind: "global" } : { kind: "bot", id: next.id });
                      }}
                      class="flex-row items-center justify-center h-7 shrink-0 rounded-lg border border-border/60 bg-card px-2"
                    >
                      <Text class="text-caption text-muted-foreground">{scopeLabel(e())} ▾</Text>
                    </BaseButton>
                  </If>
                  <BaseButton
                    testID={`memory-revoke-${safeKey(e().key)}`}
                    accessibilityLabel={`撤销 ${e().value}`}
                    onPress={() => void revokeMemoryEntry(memoryKeyOf(e()))}
                    class="justify-center h-7 shrink-0 flex-row items-center rounded-lg border border-border/70 bg-card px-2.5 transition-colors hover:border-destructive/40"
                  >
                    <Text class="text-caption font-medium text-muted-foreground">{memoryRevoking() === e().key ? "撤销中" : "撤销"}</Text>
                  </BaseButton>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
      <If when={filteredMemoryEntries(memoryData()).length === 0}>
        <If when={memoryData() === null && governanceLoadError() !== null} else={
          <Text class="text-small text-faint">{memoryData() === null ? "正在读取记忆…" : "没有符合条件的记忆。可以直接记一条规矩，或点右上角「从一段经验提炼规矩」。"}</Text>
        }>
          <View class="flex-row items-center gap-3 rounded-xl border border-approval/30 bg-approval/[0.06] px-3.5 py-2.5" testID="memory-load-error">
            <Text class="min-w-0 flex-1 text-small text-muted-foreground">记忆列表加载失败，当前没有可显示的数据（不是空列表）。</Text>
            <Button testID="memory-load-retry" label="重试加载" variant="secondary" size="xs" onPress={() => void refreshGovernance()} />
          </View>
        </If>
      </If>
      <If when={governanceError() !== null}>
        <Text testID="gov-error" class="mt-2 text-small text-destructive">{governanceError() ?? ""}</Text>
      </If>
      <If when={rsiNotice() !== null}>
        <Text testID="rsi-notice" class="mt-2 text-caption leading-relaxed text-signal-ink">{rsiNotice() ?? ""}</Text>
      </If>
    </Card>
  );
}

export function SourceReachabilityCard() {
  return (
    <Card testID="gov-source-stats" index="04" title="网页来源可达性记忆" note="跨任务持久 · 近 7 天滚动实测">
      <View class="mb-3 flex-row items-center justify-between">
        <Text class="min-w-0 flex-1 text-caption leading-relaxed text-muted-foreground">
          自动记住哪些网站最近经常抓不到：搜索候选会给低可达域名打标签，并给调研员注入避坑提示；恢复后网站可手动重置。
        </Text>
        <Button
          testID="source-reset-all"
          label="清空全部"
          variant="ghost"
          size="xs"
          onPress={() => void resetSourceStats(undefined, true)}
        />
      </View>
      <If when={(sourceStatsData()?.domains.length ?? 0) > 0}>
        <View class="gap-1.5">
          <Each of={(sourceStatsData()?.domains ?? []).slice(0, 12)} key={(d) => d.host}>
            {(d) => (
              <View class="flex-row items-center gap-3 rounded-xl bg-secondary/30 px-3 py-2">
                <Text class="min-w-0 flex-1 truncate text-small font-medium text-foreground" style={{ fontFamily: MONO }}>{d().host}</Text>
                <Text class={`text-caption ${d().avoid ? "text-destructive" : d().successRate7d < 0.5 ? "text-approval" : "text-done"}`}>
                  {`成功率 ${Math.round(d().successRate7d * 100)}%（${d().ok7d}成/${d().fail7d}败）${d().avoid ? " · 已避坑" : ""}`}
                </Text>
                <Button
                  testID={`source-reset-${d().host}`}
                  label="重置"
                  variant="ghost"
                  size="xs"
                  onPress={() => void resetSourceStats(d().host)}
                />
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={(sourceStatsData()?.domains.length ?? 0) === 0}>
        <Text class="text-small text-faint">还没有网页抓取统计。之后每次用 fetch_webpage 抓取都会自动记录成功与失败。</Text>
      </If>
    </Card>
  );
}

const SIGNAL_LABEL: Record<string, string> = {
  task_praised: "你点了好评",
  task_criticized: "你点了负反馈",
  task_steered: "中途插话接管",
  task_followup: "交付后追问",
  task_rerouted: "改派专员",
  task_cancelled_human: "手动取消",
  tool_approved: "批准工具操作",
  tool_rejected: "拒绝工具操作",
  loop_guard_tripped: "触发防循环护栏",
  acceptance_failed: "交付验收存疑",
  outcome_succeeded: "任务交付完成",
  outcome_failed: "任务执行失败",
  outcome_cancelled: "任务已取消",
};

function fmtClock(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function FeedbackLedgerCard() {
  const t7 = () => feedbackData()?.summary7d.totals ?? {};
  return (
    <Card testID="gov-feedback" index="05" title="专员反馈账本与协作信号" note="近 14 天表现已自动软参考进主代理派活提示">
      <View class="mb-3 flex-row flex-wrap gap-2">
        {[
          { label: "好评", val: t7().task_praised ?? 0 },
          { label: "插话接管", val: t7().task_steered ?? 0 },
          { label: "改派专员", val: t7().task_rerouted ?? 0 },
          { label: "工具被拒", val: t7().tool_rejected ?? 0 },
          { label: "循环护栏触发", val: t7().loop_guard_tripped ?? 0 },
          { label: "验收存疑", val: t7().acceptance_failed ?? 0 },
        ].map((item) => (
          <View class="rounded-xl border border-border/50 bg-secondary/35 px-3 py-2">
            <Text class="text-body font-semibold tabular-nums text-foreground">{item.val}</Text>
            <Text class="text-caption text-faint">{`近7天 ${item.label}`}</Text>
          </View>
        ))}
      </View>

      <If when={(feedbackData()?.summary7d.byBot.length ?? 0) > 0}>
        <View class="mb-3 gap-1">
          <Text class="mb-1 text-caption font-semibold text-muted-foreground">专员近 7 天表现（含人类反馈）</Text>
          <Each of={feedbackData()?.summary7d.byBot.slice(0, 8) ?? []} key={(b) => b.botId}>
            {(b) => (
              <View class="flex-row items-center justify-between rounded-lg bg-secondary/25 px-3 py-1.5">
                <Text class="w-20 shrink-0 text-small font-medium text-foreground">{botById(b().botId)?.name ?? b().botId}</Text>
                <Text class="flex-1 text-caption text-muted-foreground">
                  {`成功 ${b().succeeded} · 失败 ${b().failed} · 好评 ${b().praised} · 插话 ${b().steered} · 改派 ${b().reroutedFrom}`}
                </Text>
                <Text class="text-caption tabular-nums text-faint">{`${Math.round(b().tokens / 1000)}k tok`}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      <If when={(feedbackData()?.events.length ?? 0) > 0}>
        <View class="gap-1.5 border-t border-border/50 pt-3">
          <Text class="text-caption font-semibold text-muted-foreground">最近反馈事件</Text>
          <Each of={(feedbackData()?.events ?? []).slice(0, 8)} key={(e) => e.id}>
            {(e) => (
              <View class="flex-row items-baseline gap-2">
                <Text class="w-20 shrink-0 text-caption tabular-nums text-faint" style={{ fontFamily: MONO }}>{fmtClock(e().at)}</Text>
                <Text class="w-24 shrink-0 text-caption font-medium text-signal-ink">{SIGNAL_LABEL[e().signal] ?? e().signal}</Text>
                <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">{e().text ?? e().taskId}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </Card>
  );
}

const SKILL_STATUS_META: Record<string, { label: string; cls: string }> = {
  draft: { label: "待审核", cls: "bg-amber-500/15 text-approval" },
  canary: { label: "灰度试用", cls: "bg-sky-500/15 text-signal-ink" },
  active: { label: "已启用", cls: "bg-emerald-500/15 text-done" },
  paused: { label: "已暂停", cls: "bg-secondary text-muted-foreground" },
  archived: { label: "已归档", cls: "bg-secondary text-faint" },
};

function SkillDetailEditor() {
  const draft = signal("");
  let syncKey = "";
  effect(() => {
    const d = skillDetailData();
    const k = d ? `${d.skill.id}:v${d.skill.latestVersion}:u${d.skill.updatedAt}` : "";
    if (d && k !== syncKey) {
      syncKey = k;
      draft.set(d.draftContent ?? "");
    }
  });

  return (
    <If when={skillDetailData() !== null}>
      <View testID="skill-detail-panel" class="mt-3 gap-3 rounded-2xl border border-primary/35 bg-background/80 p-4">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="min-w-0 flex-1 text-body font-semibold text-foreground">{skillDetailData()?.skill.name ?? ""}</Text>
          <Button testID="skill-detail-close" label="收起" variant="ghost" size="xs" onPress={closeSkillDetail} />
        </View>
        <Text class="text-caption leading-relaxed text-muted-foreground">
          {skillDetailData()?.skill.liveVersion !== null
            ? `当前线上生效 v${skillDetailData()?.skill.liveVersion}；下方编辑的是最新提案 v${skillDetailData()?.skill.latestVersion}（不影响线上，直到点「保存并启用」或「启用最新提案」）。`
            : "这份手艺目前还是草稿，专员暂时看不到它；审阅确认后点「启用」才会生效。"}
        </Text>
        <Input
          testID="skill-editor-input"
          multiline
          value={draft()}
          onChange={({ value }) => draft.set(value)}
          class="h-48 w-full rounded-xl border border-border/70 bg-card px-3 py-2.5 text-caption leading-relaxed text-foreground"
          style={{ fontFamily: MONO }}
        />
        <If when={skillDetailData()?.skill.lastValidation !== undefined}>
          <View testID="skill-validation-report" class="rounded-xl bg-secondary/40 p-3">
            <Text class="text-caption leading-relaxed text-foreground">{skillDetailData()?.skill.lastValidation?.report ?? ""}</Text>
          </View>
        </If>
        <View class="flex-row flex-wrap items-center gap-2">
          <Button
            testID="skill-validate-static"
            label={rsiBusy() === `validate:${skillDetailData()?.skill.id}` ? "验证中…" : "快速静态检查"}
            variant="ghost"
            size="sm"
            disabled={rsiBusy() !== null}
            onPress={() => {
              const d = skillDetailData();
              if (d) void validateSkillReplay(d.skill.id, "static");
            }}
          />
          <Button
            testID="skill-save-draft"
            label="保存为候选"
            variant="ghost"
            size="sm"
            disabled={rsiBusy() !== null || draft().trim().length < 20}
            onPress={() => {
              const d = skillDetailData();
              if (d) void saveSkillDraft(d.skill.id, draft(), false);
            }}
          />
          <Button
            testID="skill-save-activate"
            label={rsiBusy() === `skill:${skillDetailData()?.skill.id}` ? "处理中…" : "保存并立即启用"}
            size="sm"
            disabled={rsiBusy() !== null || draft().trim().length < 20}
            onPress={() => {
              const d = skillDetailData();
              if (d) void saveSkillDraft(d.skill.id, draft(), true);
            }}
          />
          <If when={skillDetailData()?.skill.status !== "active"}>
            <Button
              testID="skill-approve-btn"
              label={`直接启用 v${skillDetailData()?.skill.latestVersion ?? 1}`}
              size="sm"
              variant="ghost"
              onPress={() => {
                const d = skillDetailData();
                if (d) void skillAction(d.skill.id, "approve");
              }}
            />
          </If>
        </View>

        <View class="gap-1.5 border-t border-border/50 pt-2.5">
          <Text class="text-caption font-semibold text-muted-foreground">版本历史（一键回滚到任一历史版本内容）</Text>
          <Each of={[...(skillDetailData()?.skill.versions ?? [])].reverse()} key={(v) => v.version}>
            {(v) => (
              <View class="flex-row items-center gap-2 rounded-lg bg-secondary/30 px-2.5 py-1.5">
                <Text class="w-12 shrink-0 text-caption font-semibold tabular-nums text-foreground">v{v().version}</Text>
                <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">{v().note}</Text>
                <BaseButton
                  testID={`skill-rollback-${v().version}`}
                  onPress={() => {
                    const d = skillDetailData();
                    if (d) void skillAction(d.skill.id, "rollback", v().version);
                  }}
                  class="flex-row items-center justify-center rounded-md px-2 py-0.5 hover:bg-secondary"
                >
                  <Text class="text-caption text-signal-ink">回滚到此版</Text>
                </BaseButton>
              </View>
            )}
          </Each>
        </View>
      </View>
    </If>
  );
}

export function SkillWorkshopCard() {
  const instruction = signal("");
  const botFilterId = signal<string | undefined>(undefined);

  return (
    <Card testID="gov-skills" index="03" title="专员手艺库（自进化技能）" note="成功轨迹提炼 · 人审启用 · 版本可回滚">
      <Text class="mb-3 text-caption leading-relaxed text-muted-foreground">
        把你拍板满意的成功做法沉淀成「手艺」（SKILL.md 步骤指南）。草稿绝不进线上；只有点「启用」后，主代理和专员才会通过 list_skills / load_skill 按需加载，不占日常上下文。
      </Text>

      <View class="mb-3 gap-2 rounded-xl border border-border/60 bg-background/60 p-3">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Text class="mr-1 text-caption text-faint">提炼范围：</Text>
          <BaseButton onPress={() => botFilterId.set(undefined)} class={`flex-row items-center justify-center rounded-full px-2.5 py-1 ${botFilterId() === undefined ? "bg-primary" : "bg-secondary/60"}`}>
            <Text class={`text-caption ${botFilterId() === undefined ? "text-primary-foreground" : "text-muted-foreground"}`}>全部专员</Text>
          </BaseButton>
          <Each of={["research", "writer", "coder", "translator"]} key={(id) => id}>
            {(id) => (
              <BaseButton onPress={() => botFilterId.set(id())} class={`flex-row items-center justify-center rounded-full px-2.5 py-1 ${botFilterId() === id() ? "bg-primary" : "bg-secondary/60"}`}>
                <Text class={`text-caption ${botFilterId() === id() ? "text-primary-foreground" : "text-muted-foreground"}`}>{botById(id())?.name ?? id()}</Text>
              </BaseButton>
            )}
          </Each>
        </View>
        <View class="flex-row items-center gap-2">
          <Input
            testID="skill-propose-instruction"
            value={instruction()}
            onChange={({ value }) => instruction.set(value)}
            placeholder="可选补充要求：比如重点总结怎么省 token、怎么排期写稿…"
            class="h-8 min-w-0 flex-1 rounded-lg bg-card px-2.5 text-small text-foreground placeholder:text-faint"
          />
          <Button
            testID="skill-propose-btn"
            label={rsiBusy() === "propose-skill" ? "提炼中…" : "从成功任务提炼提案"}
            size="sm"
            disabled={rsiBusy() !== null}
            onPress={() => {
              const b = botFilterId();
              void proposeSkillFromRecent({ instruction: instruction(), ...(b ? { botId: b } : {}) }).then((ok) => {
                if (ok) instruction.set("");
              });
            }}
          />
        </View>
      </View>

      <If when={(skillsData()?.skills.length ?? 0) > 0}>
        <View class="gap-2">
          <Each of={skillsData()?.skills ?? []} key={(s) => s.id}>
            {(s) => {
              const st = () => SKILL_STATUS_META[s().status] ?? SKILL_STATUS_META.draft!;
              const pendingNew = () => s().liveVersion !== null && s().latestVersion !== s().liveVersion;
              return (
                <View testID={`skill-row-${s().id}`} class="rounded-xl border border-border/50 bg-secondary/25 p-3">
                  <View class="flex-row items-center gap-2.5">
                    <View class={`shrink-0 rounded-md px-1.5 py-0.5 ${st().cls}`}>
                      <Text class="text-caption font-medium">{s().status === "canary" ? `${st().label} ${Math.round((s().canaryRatio ?? 0.2) * 100)}%` : st().label}</Text>
                    </View>
                    <View class="min-w-0 flex-1">
                      <Text class="truncate text-small font-semibold text-foreground">{s().name}</Text>
                      <Text class="truncate text-caption text-faint">
                        {`${s().description} · ${s().ownerBots.length > 0 ? `专员：${s().ownerBots.map((b) => botById(b)?.name ?? b).join("、")}` : "通用"} · 被加载 ${s().stats.uses} 次`}
                      </Text>
                    </View>
                    <Text class="shrink-0 text-caption text-faint">
                      {s().liveVersion !== null ? `线上 v${s().liveVersion}${pendingNew() ? `（v${s().latestVersion} 待审）` : ""}` : `草稿 v${s().latestVersion}`}
                    </Text>
                  </View>
                  <If when={s().lastValidation !== undefined}>
                    <Text class={`mt-1.5 text-caption ${s().lastValidation?.verdict === "pass" ? "text-done" : "text-destructive"}`}>
                      {`最近回放：${s().lastValidation?.verdict === "pass" ? "通过" : "未通过"}（${s().lastValidation?.scoreBaseline} → ${s().lastValidation?.scoreCandidate}，Δ ${(s().lastValidation?.delta ?? 0) >= 0 ? "+" : ""}${s().lastValidation?.delta}）`}
                    </Text>
                  </If>
                  <If when={skillForceHint() === s().id}>
                    <Text class="mt-1 text-caption text-approval">{skillForceAction() === "canary" ? "回放未通过被门控拦下；若你已审阅并仍要灰度试用，请点右侧「强制灰度」。" : "回放未通过被门控拦下；若你已审阅并仍要启用，请点右侧「强制启用」。"}</Text>
                  </If>
                  <View class="mt-2 flex-row flex-wrap items-center gap-1.5">
                    <Button testID={`skill-open-${s().id}`} label="审阅 / 编辑 / 版本" variant="ghost" size="xs" onPress={() => void openSkillDetail(s().id)} />
                    <Button
                      testID={`skill-validate-${s().id}`}
                      label={rsiBusy() === `validate:${s().id}` ? "回放中…" : "回放验证"}
                      variant="ghost"
                      size="xs"
                      disabled={rsiBusy() !== null}
                      onPress={() => void validateSkillReplay(s().id, "simulation")}
                    />
                    <If when={s().status !== "canary" && s().status !== "archived"}>
                      <Button testID={`skill-canary-${s().id}`} label="20% 灰度" variant="ghost" size="xs" onPress={() => void skillAction(s().id, "canary")} />
                    </If>
                    <If when={skillForceHint() === s().id}>
                      <Button testID={`skill-force-${s().id}`} label={skillForceAction() === "canary" ? "强制灰度" : "强制启用"} size="xs" onPress={() => void skillAction(s().id, skillForceAction(), true)} />
                    </If>
                    <If when={s().status !== "active" || pendingNew()}>
                      <Button
                        testID={`skill-approve-${s().id}`}
                        label={s().liveVersion !== null ? `启用最新 v${s().latestVersion}` : "启用上手"}
                        size="xs"
                        onPress={() => void skillAction(s().id, "approve")}
                      />
                    </If>
                    <If when={s().status === "active"}>
                      <Button testID={`skill-pause-${s().id}`} label="暂停" variant="ghost" size="xs" onPress={() => void skillAction(s().id, "pause")} />
                    </If>
                    <If when={s().status !== "archived"}>
                      <Button testID={`skill-archive-${s().id}`} label="归档停用" variant="ghost" size="xs" onPress={() => void skillAction(s().id, "archive")} />
                    </If>
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
      <If when={(skillsData()?.skills.length ?? 0) === 0}>
        <Text class="text-small text-faint">还没有沉淀的手艺。先在旁边跑一次顺手的任务，再回来点「从成功任务提炼提案」。</Text>
      </If>

      <If when={(skillsData()?.consolidation?.unused.length ?? 0) > 0 || (skillsData()?.consolidation?.overlapping.length ?? 0) > 0}>
        <Text testID="skill-consolidation-hint" class="mt-3 text-caption leading-relaxed text-muted-foreground">
          {`手艺库盘点建议：${skillsData()?.consolidation?.unused.length ?? 0} 个启用/暂停超两周零调用的手艺可考虑归档，${skillsData()?.consolidation?.overlapping.length ?? 0} 组手艺触发词高度重叠建议合并（保持技能库精简防膨胀）。`}
        </Text>
      </If>

      <If when={(skillsData()?.catalog.filter((c) => c.source === "claude").length ?? 0) > 0}>
        <Text testID="claude-skills-count" class="mt-3 text-caption text-muted-foreground">
          已发现本机 Claude Code 技能 {skillsData()?.catalog.filter((c) => c.source === "claude").length ?? 0} 个：全部纳入 list_skills / load_skill 按需目录，只有被点名的技能才会读入全文。
        </Text>
      </If>

      <SkillDetailEditor />
    </Card>
  );
}


export function ExternalSessionsCard() {
  return (
    <Card testID="gov-external-sessions" index="06" title="外部 Claude Code 会话（只读）" note="只读扫描本机会话记录 · 不修改原文件">
      <View class="mb-3 flex-row items-center justify-between gap-2">
        <Text class="min-w-0 flex-1 text-caption leading-relaxed text-muted-foreground">
          自动聚合你在终端里用 Claude Code 最近进行的会话（项目、分支与摘要）。看中了可以一键交给 SuperBot 专员接着干。
        </Text>
        <Button testID="external-sessions-refresh" label="刷新" variant="ghost" size="xs" onPress={() => void refreshExternalSessionsNow()} />
      </View>
      <If when={(externalSessionsData()?.sessions.length ?? 0) > 0}>
        <View class="gap-2">
          <Each of={(externalSessionsData()?.sessions ?? []).slice(0, 8)} key={(s) => s.id}>
            {(s) => (
              <View class="flex-col gap-1.5 rounded-xl border border-border/50 bg-secondary/25 p-3">
                <View class="flex-row items-center gap-2">
                  <Text class="min-w-0 flex-1 truncate text-small font-semibold text-foreground">
                    {`${s().projectDirLabel}${s().gitBranch ? ` · ${s().gitBranch}` : ""}`}
                  </Text>
                  <Text class="text-caption text-faint">{`${s().messageCount} 条消息`}</Text>
                </View>
                <Text class="text-small leading-snug text-foreground">{s().summary}</Text>
                <If when={s().lastReply !== undefined}>
                  <Text class="truncate text-caption text-muted-foreground">{`最近进展：${s().lastReply ?? ""}`}</Text>
                </If>
                <View class="mt-1 flex-row justify-end">
                  <Button
                    testID={`external-relay-${s().id}`}
                    label="交给专员接力 →"
                    size="xs"
                    variant="ghost"
                    onPress={() => {
                      const session = s();
                      const text = `请接着外部 Claude Code 会话的进展继续处理（只读参考以下摘要，不要假装你亲身跑过终端会话）：\n项目目录：${session.cwd || "未知"}\n原会话主题：${session.summary}\n最近进展：${session.lastReply ?? "无"}\n请先核对当前工作区真实状态再继续推进。`;
                      void postDispatch(text, { source: "external-session" })
                        .then(async () => {
                          rsiNotice.set("已把外部会话背景接力派给专员 ✓ 切到「任务」看板查看进度");
                          await refresh().catch(() => undefined);
                        })
                        .catch(() => rsiNotice.set("接力派活失败，请检查本机服务连接"));
                    }}
                  />
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={(externalSessionsData()?.sessions.length ?? 0) === 0}>
        <Text class="text-small text-faint">暂未扫描到本机 Claude Code 历史会话（~/.claude/projects 下暂无可用 .jsonl 记录）。</Text>
      </If>
    </Card>
  );
}

export function refreshGovernanceAll(): Promise<void> {
  return Promise.all([refreshGovernance(), refreshRsiGovernance()]).then(() => undefined);
}
