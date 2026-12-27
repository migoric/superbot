import { effect, Image, Scroll, signal, Text, View } from "nsh";
import { Input, Switch } from "nsh/base";
import { Button } from "../../ui/controls/button";
import { Icon } from "../../ui/icon";
import { MONO } from "../../ui/foundation/type";
import { CSS_SPRING } from "../../ui/foundation/motion";
import { Button as BaseButton } from "nsh/base";
import {
  autoEditingId,
  autoFormOpen,
  autoRunsOpenId,
  autoStructBotId,
  autoPrecheckType,
  autoPrecheckValue,
  autoStructPreset,
  autoStructRunAtText,
  autoStructTime,
  autoStructTitle,
  autoStructWeekday,
  automationDraft,
  automationError,
  automationPreview,
  automationSaving,
  automations,
  bots,
  botById,
  createAutomation,
  openAutomationEditor,
  openTaskInDesktop,
  previewAutomationSoon,
  runningAutomationId,
  removeAutomation,
  runAutomationNow,
  saveAutomationStructured,
  toggleAutomation,
  toggleAutomationRuns,
  type AutoPreset,
} from "../state/store";
import type { AutomationDto, AutomationPrecheckDto, AutomationRunDto } from "../core/api/client";
import { WebhookPanel } from "./webhooks";
import automationMorningImg from "../../assets/illustrations/automation-morning.jpg";

/**
 * 定时时刻表（v32「清风」）：白瓷圆角时刻卡 + 浅青时间徽章 + 原生弹簧 Switch。
 */

function formatWhen(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function targetLabel(a: AutomationDto): string {
  if (!a.botId) return "中枢自动分工";
  return `交给 ${botById(a.botId)?.name ?? a.botId}`;
}

function precheckSummary(p: AutomationPrecheckDto | undefined): string {
  if (!p) return "";
  if (p.type === "command") return `零模型预检 · 命令通过才跑：${p.command}（手动跑不预检）`;
  return `零模型预检 · 网页变化才跑：${p.url}（手动跑不预检）`;
}

function timeParts(a: AutomationDto): { big: string; small: string; bigSize: number } {
  const sc = a.schedule as { freq?: string; intervalMinutes?: number; hour?: number; minute?: number } | undefined;
  if (sc?.freq === "interval" || /每\s*\d+\s*(分钟|小时)/.test(a.human)) {
    const mins = sc?.intervalMinutes ?? 0;
    if (mins >= 120 && mins % 60 === 0) return { big: `每 ${mins / 60}h`, small: "间隔运行", bigSize: 15 };
    return { big: a.human.replace(/运行|一次/g, "").trim(), small: "间隔", bigSize: 14 };
  }
  const m = a.human.match(/(\d{1,2}):(\d{2})/);
  if (m) {
    const hh = String(Number(m[1])).padStart(2, "0");
    return { big: `${hh}:${m[2]}`, small: a.human.includes("工作日") ? "工作日" : a.human.includes("周一") || a.human.includes("每周") ? "每周" : "每天", bigSize: 19 };
  }
  return { big: "定时", small: "按排期", bigSize: 15 };
}

function ScheduleRow(props: { item: () => AutomationDto; index: number }) {
  const a = () => props.item();
  const on = () => a().enabled;
  const tp = () => timeParts(a());
  const lastText = () => {
    switch (a().lastStatus) {
      case "succeeded": return "上次成功 ↗";
      case "failed":
      case "cancelled": return "上次失败 ↗";
      case "suspended": return "上次待批 ↗";
      case "running":
      case "queued": return "上次正在跑 ↗";
      default: return `上次 ${formatWhen(a().lastRunAt ?? 0)}`;
    }
  };
  const lastTone = () => {
    if (a().lastStatus === "failed" || a().lastStatus === "cancelled") return "text-failed";
    if (a().lastStatus === "suspended") return "text-approval";
    return "text-muted-foreground";
  };
  const runsOpen = () => autoRunsOpenId() === a().id;
  const runStatusLabel = (r: AutomationRunDto) => {
    if (r.status === "skipped") return "预检跳过";
    if (r.status === "succeeded") return "已完成";
    if (r.status === "failed" || r.status === "cancelled") return "失败";
    if (r.status === "suspended") return "待批准";
    if (r.status === "running" || r.status === "queued") return "进行中";
    return "已触发";
  };
  return (
    <View
      testID={`automation-${a().id}`}
      class={`px-4 py-3 ${props.index > 0 ? "border-t border-border/45" : ""}`}
    >
      <View class="flex-row items-center gap-4">
        <View class="w-[76px] shrink-0">
          <Text
            class={`font-semibold tabular-nums tracking-[-0.02em] leading-[24px] ${on() ? "text-foreground" : "text-faint"}`}
            style={{ fontSize: tp().bigSize, fontFamily: MONO }}
          >
            {tp().big}
          </Text>
          <Text class="mt-0.5 text-[11px] text-faint">{tp().small}</Text>
        </View>

        <BaseButton
          onPress={() => openAutomationEditor(a())}
          class="min-w-0 flex-1 flex-col items-start text-left"
        >
          <Text class={`w-full truncate text-[13px] font-medium leading-5 ${on() ? "text-foreground" : "text-muted-foreground"}`} style={{ numberOfLines: 1 }}>
            {a().title}
          </Text>
          <View class="mt-1 w-full flex-row flex-wrap items-center gap-x-1.5 gap-y-1 overflow-hidden">
            <Text class="text-caption text-faint">{a().human}</Text>
            <Text class="text-caption text-faint">·</Text>
            <Text class="text-caption text-muted-foreground">{targetLabel(a())}</Text>
            <Text class="text-caption text-faint">·</Text>
            <Text class={`text-caption tabular-nums ${on() ? "text-muted-foreground" : "text-approval"}`}>
              {on() ? `下次 ${formatWhen(a().nextRunAt)}` : "已暂停"}
            </Text>
            <If when={a().lastRunAt !== null && a().lastTaskId !== null}>
              <BaseButton
                testID={`automation-last-${a().id}`}
                onPress={() => {
                  const id = a().lastTaskId;
                  if (id) openTaskInDesktop(id);
                }}
                class="flex-row items-center rounded px-1 hover:bg-secondary"
              >
                <Text class={`text-caption ${lastTone()}`}>{lastText()}</Text>
              </BaseButton>
            </If>
          </View>
          <If when={a().needsAttention === true || (a().consecutiveFailures ?? 0) >= 3}>
            <Text class="mt-1 text-caption text-failed">连续失败已自动暂停 · 重新启用或编辑后重新排期</Text>
          </If>
          <If when={a().precheck !== undefined}>
            <Text testID={`automation-precheck-badge-${a().id}`} class="mt-1 text-caption text-muted-foreground">
              {precheckSummary(a().precheck)}
            </Text>
          </If>
          <If when={!a().needsAttention && (a().missedCount ?? 0) > 0}>
            <Text class="mt-0.5 text-caption text-faint">{`关机期间错过 ${a().missedCount ?? 0} 次 · 已跳过不补跑`}</Text>
          </If>
        </BaseButton>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <BaseButton
            testID={`automation-run-${a().id}`}
            accessibilityLabel="立即跑一次（不经预检）"
            disabled={runningAutomationId() !== null}
            onPress={() => void runAutomationNow(a().id)}
            class="size-8 flex-row items-center justify-center rounded-full bg-secondary/80 transition-transform hover:bg-secondary active:scale-95"
          >
            <Icon name="play" class="size-3.5 tint-muted-foreground" />
          </BaseButton>
          <Switch
            testID={`automation-toggle-${a().id}`}
            checked={on()}
            accessibilityLabel={on() ? "暂停" : "启用"}
            onChange={(e) => void toggleAutomation(a().id, e.checked)}
            class="shrink-0"
            trackClass="h-[24px] w-[42px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
            thumbClass="size-[18px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[18px]"
            thumbStyle={{ boxShadow: "0 1px 2px rgba(0,0,0,0.18)" }}
          />
          <BaseButton
            testID={`automation-edit-${a().id}`}
            onPress={() => openAutomationEditor(a())}
            class="h-7 flex-row items-center justify-center rounded-md px-2 hover:bg-secondary"
          >
            <Text class="text-caption text-muted-foreground">编辑</Text>
          </BaseButton>
          <BaseButton
            testID={`automation-runs-${a().id}`}
            onPress={() => toggleAutomationRuns(a().id)}
            class={`h-7 flex-row items-center justify-center rounded-md px-2 ${runsOpen() ? "bg-secondary" : "hover:bg-secondary/70"}`}
          >
            <Text class="text-caption text-muted-foreground">记录</Text>
          </BaseButton>
          <BaseButton
            testID={`automation-delete-${a().id}`}
            accessibilityLabel="删除班次"
            onPress={() => void removeAutomation(a().id)}
            class="size-7 flex-row items-center justify-center rounded-md hover:bg-destructive/10"
          >
            <Icon name="breeze-x" class="size-3.5 tint-faint" />
          </BaseButton>
        </View>
      </View>

      <If when={runsOpen()}>
        <View testID={`automation-runs-panel-${a().id}`} class="mt-2.5 gap-1 rounded-[8px] bg-secondary/40 p-2.5">
          <Text class="text-caption font-medium text-muted-foreground">最近运行记录</Text>
          <If
            when={(a().runs?.length ?? 0) > 0}
            else={<Text class="py-1 text-small text-faint">还没有跑过，到点或点「立即跑一次」后会记录在这里。</Text>}
          >
            <Each of={(a().runs ?? []).slice(0, 6)} key={(r) => `${r.taskId ?? "skip"}:${r.at}`}>
              {(r, i) => (
                <If
                  when={Boolean(r().taskId) && r().status !== "skipped"}
                  else={
                    <View
                      testID={`automation-run-skipped-${i()}`}
                      class="min-h-8 flex-row items-center gap-3 rounded-md px-2 py-1"
                    >
                      <Text class="w-20 shrink-0 text-caption tabular-nums text-muted-foreground" style={{ fontFamily: MONO }}>
                        {formatWhen(r().at)}
                      </Text>
                      <Text class="min-w-0 flex-1 text-small text-muted-foreground" style={{ numberOfLines: 2 }}>
                        {`预检跳过：${r().skipReason ?? "条件未满足"}`}
                      </Text>
                      <Text class="shrink-0 text-caption text-faint">0 模型 token</Text>
                    </View>
                  }
                >
                  <BaseButton
                    testID={`automation-run-item-${i()}`}
                    onPress={() => {
                      const id = r().taskId;
                      if (id) openTaskInDesktop(id);
                    }}
                    class="h-8 flex-row items-center gap-3 rounded-md px-2 text-left hover:bg-secondary/80"
                  >
                    <Text class="w-20 shrink-0 text-caption tabular-nums text-muted-foreground" style={{ fontFamily: MONO }}>
                      {formatWhen(r().at)}
                    </Text>
                    <Text class="flex-1 text-small text-foreground">{runStatusLabel(r())}</Text>
                    <Text class="text-caption text-primary">查看任务 ›</Text>
                  </BaseButton>
                </If>
              )}
            </Each>
          </If>
        </View>
      </If>
    </View>
  );
}

const PRESETS: { id: AutoPreset; label: string }[] = [
  { id: "daily", label: "每天" },
  { id: "workdays", label: "工作日" },
  { id: "weekly", label: "每周" },
  { id: "hourly", label: "每小时" },
  { id: "every30", label: "每 30 分钟" },
  { id: "once", label: "只跑一次" },
];

const WEEKDAYS: { id: number; label: string }[] = [
  { id: 1, label: "一" },
  { id: 2, label: "二" },
  { id: 3, label: "三" },
  { id: 4, label: "四" },
  { id: 5, label: "五" },
  { id: 6, label: "六" },
  { id: 7, label: "日" },
];

function StructuredPanel() {
  const botTargets = () => bots().filter((b) => b.id !== "assistant" && b.kind !== "ops" && b.kind !== "code");
  const hasTime = () => autoStructPreset() !== "hourly" && autoStructPreset() !== "every30" && autoStructPreset() !== "once";
  const closePanel = () => autoFormOpen.set(false);
  return (
    <View testID="automation-structured-panel" class="gap-3.5">
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-small font-semibold text-foreground">
          {autoEditingId() ? "编辑这条自动化" : "自定义排期"}
        </Text>
      </View>

      <View class="gap-1.5">
        <Text class="text-caption font-medium text-muted-foreground">要做什么（指令）</Text>
        <Input
          testID="automation-title-input"
          value={autoStructTitle()}
          onChange={({ value }) => autoStructTitle.set(value)}
          placeholder="比如：把昨天的 git 改动汇总成几句话发给我"
          class="h-10 rounded-xl border border-border bg-background/50 px-3 text-body text-foreground placeholder:text-faint"
        />
      </View>

      <View class="gap-1.5">
        <Text class="text-caption font-medium text-muted-foreground">交给谁</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <BaseButton
            testID="automation-bot-assistant"
            onPress={() => autoStructBotId.set(null)}
            class={`flex-row items-center justify-center shrink-0 h-7 rounded-full px-3 ${autoStructBotId() === null ? "bg-primary" : "border border-border/60 bg-secondary/40"}`}
          >
            <Text class={`text-small ${autoStructBotId() === null ? "text-primary-foreground" : "text-muted-foreground"}`}>中枢分工</Text>
          </BaseButton>
          <Each of={botTargets()} key={(b) => b.id}>
            {(b) => (
              <BaseButton
                testID={`automation-bot-${b().id}`}
                onPress={() => autoStructBotId.set(b().id)}
                class={`flex-row items-center justify-center shrink-0 h-7 rounded-full px-3 ${autoStructBotId() === b().id ? "bg-primary" : "border border-border/60 bg-secondary/40"}`}
              >
                <Text class={`text-small ${autoStructBotId() === b().id ? "text-primary-foreground" : "text-muted-foreground"}`}>{b().name}</Text>
              </BaseButton>
            )}
          </Each>
        </View>
      </View>

      <View class="gap-1.5">
        <Text class="text-caption font-medium text-muted-foreground">频率</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={PRESETS} key={(p) => p.id}>
            {(p) => (
              <BaseButton
                testID={`automation-preset-${p().id}`}
                onPress={() => autoStructPreset.set(p().id)}
                class={`flex-row items-center justify-center shrink-0 h-7 rounded-full px-3 ${autoStructPreset() === p().id ? "bg-primary" : "border border-border/60 bg-secondary/40"}`}
              >
                <Text class={`text-small ${autoStructPreset() === p().id ? "text-primary-foreground" : "text-muted-foreground"}`}>{p().label}</Text>
              </BaseButton>
            )}
          </Each>
        </View>
      </View>

      <If when={autoStructPreset() === "weekly"}>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Text class="mr-1 text-caption text-muted-foreground">星期</Text>
          <Each of={WEEKDAYS} key={(w) => String(w.id)}>
            {(w) => (
              <BaseButton
                testID={`automation-weekday-${w().id}`}
                onPress={() => autoStructWeekday.set(w().id)}
                class={`flex-row size-7 items-center justify-center rounded-full ${autoStructWeekday() === w().id ? "bg-primary" : "bg-secondary/50"}`}
              >
                <Text class={`text-small ${autoStructWeekday() === w().id ? "text-primary-foreground" : "text-muted-foreground"}`}>{w().label}</Text>
              </BaseButton>
            )}
          </Each>
        </View>
      </If>

      <If when={hasTime()}>
        <View class="gap-1.5">
          <Text class="text-caption font-medium text-muted-foreground">几点执行（24 小时制）</Text>
          <Input
            testID="automation-time-input"
            value={autoStructTime()}
            onChange={({ value }) => autoStructTime.set(value)}
            placeholder="09:00"
            class="h-10 w-[160px] rounded-xl border border-border bg-background/50 px-3 text-body text-foreground placeholder:text-faint"
          />
        </View>
      </If>

      <If when={autoStructPreset() === "once"}>
        <View class="gap-1.5">
          <Text class="text-caption font-medium text-muted-foreground">执行时间（格式：年-月-日 时:分）</Text>
          <Input
            testID="automation-once-input"
            value={autoStructRunAtText()}
            onChange={({ value }) => autoStructRunAtText.set(value)}
            placeholder="2026-12-24 09:30"
            class="h-10 w-[220px] rounded-xl border border-border bg-background/50 px-3 text-body text-foreground placeholder:text-faint"
          />
        </View>
      </If>

      <View class="gap-2 rounded-xl border border-border/50 bg-secondary/25 p-3">
        <Text class="text-caption font-medium text-muted-foreground">零模型预检（可选，到点先判条件，不满足就不花模型 token）</Text>
        <View class="flex-row flex-wrap items-center gap-2">
          <BaseButton
            testID="automation-precheck-type-none"
            onPress={() => autoPrecheckType.set("none")}
            class={`flex-row items-center justify-center h-8 rounded-lg px-2.5 ${autoPrecheckType() === "none" ? "bg-primary" : "bg-card border border-border/60"}`}
          >
            <Text class={`text-small ${autoPrecheckType() === "none" ? "text-primary-foreground" : "text-muted-foreground"}`}>无预检</Text>
          </BaseButton>
          <BaseButton
            testID="automation-precheck-type-command"
            onPress={() => autoPrecheckType.set("command")}
            class={`flex-row items-center justify-center h-8 rounded-lg px-2.5 ${autoPrecheckType() === "command" ? "bg-primary" : "bg-card border border-border/60"}`}
          >
            <Text class={`text-small ${autoPrecheckType() === "command" ? "text-primary-foreground" : "text-muted-foreground"}`}>命令通过才跑</Text>
          </BaseButton>
          <BaseButton
            testID="automation-precheck-type-url_change"
            onPress={() => autoPrecheckType.set("url_change")}
            class={`flex-row items-center justify-center h-8 rounded-lg px-2.5 ${autoPrecheckType() === "url_change" ? "bg-primary" : "bg-card border border-border/60"}`}
          >
            <Text class={`text-small ${autoPrecheckType() === "url_change" ? "text-primary-foreground" : "text-muted-foreground"}`}>网页变化才跑</Text>
          </BaseButton>
        </View>
        <If when={autoPrecheckType() === "command"}>
          <Input
            testID="automation-precheck-input"
            value={autoPrecheckValue()}
            onChange={({ value }) => autoPrecheckValue.set(value)}
            placeholder="如 git status --porcelain | grep . 或有新文件检查"
            class="h-10 rounded-xl border border-border bg-background/50 px-3 text-small text-foreground placeholder:text-faint"
          />
        </If>
        <If when={autoPrecheckType() === "url_change"}>
          <Input
            testID="automation-precheck-input"
            value={autoPrecheckValue()}
            onChange={({ value }) => autoPrecheckValue.set(value)}
            placeholder="https://example.com/changelog"
            class="h-10 rounded-xl border border-border bg-background/50 px-3 text-small text-foreground placeholder:text-faint"
          />
        </If>
        <If when={autoPrecheckType() !== "none"}>
          <Text class="text-caption leading-relaxed text-faint">
            {autoPrecheckType() === "command"
              ? "预检在内核只读 bash 沙箱里执行（禁写盘/禁联网），退出码 0 才派活；手动「立即跑一次」不经过预检。"
              : "首次运行建立网页内容基线，之后内容哈希无变化就跳过（0 模型 token）；手动「立即跑一次」不经过预检。"}
          </Text>
        </If>
      </View>

      <Text class="text-caption leading-relaxed text-faint">
        到点自动开工；关机错过的时间不补跑；连续 3 次失败会自动暂停并在这里提醒你。
      </Text>

      <View class="flex-row items-center justify-end gap-2 pt-1">
        <Button label="取消" variant="ghost" size="sm" onPress={closePanel} disabled={automationSaving()} />
        <Button
          testID="automation-save-structured"
          label={automationSaving() ? "保存中…" : autoEditingId() ? "保存修改" : "创建排期"}
          size="sm"
          disabled={automationSaving()}
          onPress={() => void saveAutomationStructured()}
        />
      </View>
    </View>
  );
}

function NextRunFooter(props: { list: () => AutomationDto[] }) {
  const next = () => {
    const enabled = props.list().filter((x) => x.enabled);
    if (enabled.length === 0) return null;
    return enabled.slice().sort((a, b) => a.nextRunAt - b.nextRunAt)[0] ?? null;
  };
  return (
    <View class="mt-3 flex-row items-center justify-between rounded-[10px] border border-border/60 bg-card px-4 py-2.5">
      <View class="min-w-0 flex-1 pr-3">
        <Text class="text-small font-semibold text-foreground">
          {next() ? `下一班 · ${formatWhen(next()!.nextRunAt)}` : "暂无已启用的班次"}
        </Text>
        <Text class="mt-0.5 truncate text-caption text-faint">
          {next() ? `${next()!.title} · 到点自动叫醒执行` : "打开班次右侧的开关即可恢复排期"}
        </Text>
      </View>
      <Image src={automationMorningImg} style={{ width: 96, height: 68, borderRadius: 8, objectFit: "cover" }} class="rounded-[8px]" />
    </View>
  );
}

export function AutomationsView() {
  const seg = signal<"schedule" | "webhook">("schedule");
  const list = () => {
    const all = automations();
    return [...all].sort((a, b) => Number(b.needsAttention === true || (b.consecutiveFailures ?? 0) >= 3) - Number(a.needsAttention === true || (a.consecutiveFailures ?? 0) >= 3));
  };
  const enabledCount = () => list().filter((a) => a.enabled).length;
  effect(() => {
    previewAutomationSoon(automationDraft());
  });
  return (
    <View class="min-h-0 flex-1 flex-col bg-background">
      <Scroll class="min-h-0 flex-1" fadingEdgeLength={12}>
        <View class="mx-auto w-full max-w-[960px] px-8 pb-14 pt-5">
          <Text class="text-[11px] text-faint">AUTOMATIONS · 定时任务</Text>
          <View class="mt-2.5 flex-row items-center justify-between">
            <View class="h-8 flex-row items-center rounded-[8px] bg-secondary p-0.5">
              <BaseButton
                testID="automations-seg-schedule"
                onPress={() => seg.set("schedule")}
                class={`h-7 flex-row items-center justify-center rounded-md px-3 ${seg() === "schedule" ? "bg-card shadow-sm" : ""}`}
              >
                <Text class={`text-small ${seg() === "schedule" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>定时排期</Text>
              </BaseButton>
              <BaseButton
                testID="automations-seg-webhook"
                onPress={() => seg.set("webhook")}
                class={`h-7 flex-row items-center justify-center rounded-md px-3 ${seg() === "webhook" ? "bg-card shadow-sm" : ""}`}
              >
                <Text class={`text-small ${seg() === "webhook" ? "font-semibold text-foreground" : "text-muted-foreground"}`}>Webhook 触发</Text>
              </BaseButton>
            </View>
            <Text class="text-caption text-faint">{`${enabledCount()} 条启用中 · ${list().length - enabledCount()} 条已暂停`}</Text>
          </View>

          <If
            when={seg() === "schedule"}
            else={<View class="mt-5"><WebhookPanel /></View>}
          >
            {/* 一句话排期槽 */}
            <View class="mt-4 rounded-[10px] border border-border/60 bg-card px-3.5 py-2.5">
              <View class="flex-row items-center gap-2.5">
                <Icon name="sparkles" class="size-4 shrink-0 tint-primary" />
                <Input
                  testID="automation-input"
                  value={automationDraft()}
                  onChange={({ value }) => automationDraft.set(value)}
                  onSubmit={() => {
                    void createAutomation();
                  }}
                  submitBehavior="submit"
                  returnKeyType="send"
                  placeholder="用一句话排期，比如：每个工作日早上 9 点汇总昨天的代码改动"
                  class="h-8 min-w-0 flex-1 bg-transparent px-0 text-small text-foreground placeholder:text-faint"
                />
                <BaseButton
                  testID="automation-advanced-toggle"
                  onPress={() => {
                    if (autoFormOpen()) autoFormOpen.set(false);
                    else openAutomationEditor();
                  }}
                  class="h-7 flex-row items-center rounded-md px-2 hover:bg-secondary"
                >
                  <Text class="text-caption font-medium text-primary">{autoFormOpen() ? "收起自定义" : "自定义排期 ›"}</Text>
                </BaseButton>
                <Button
                  testID="automation-create"
                  label={automationSaving() ? "创建中…" : "建自动化"}
                  size="sm"
                  disabled={automationDraft().trim().length === 0 || automationSaving()}
                  onPress={() => void createAutomation()}
                />
              </View>

              <If when={automationPreview() !== null}>
                <View
                  testID="automation-preview"
                  class="mt-2.5 flex-row flex-wrap items-center gap-x-6 gap-y-2 rounded-[8px] bg-secondary/50 px-3 py-2"
                >
                  <View class="min-w-0 flex-row items-center gap-2">
                    <Text class="text-caption text-muted-foreground">做什么</Text>
                    <Text class="max-w-[300px] truncate text-small font-medium text-foreground">{automationPreview()?.task ?? ""}</Text>
                  </View>
                  <View class="flex-row items-center gap-2">
                    <Text class="text-caption text-muted-foreground">运行时间</Text>
                    <Text class="text-small font-semibold tabular-nums text-foreground">{automationPreview()?.human ?? ""}</Text>
                  </View>
                  <View class="flex-row items-center gap-2">
                    <Text class="text-caption text-muted-foreground">交给谁</Text>
                    <Text class="text-small text-muted-foreground">中枢自动分工</Text>
                  </View>
                </View>
              </If>
              <If when={automationError() !== null && !autoFormOpen()}>
                <Text testID="automation-error" class="mt-2 text-small text-destructive">{automationError() ?? ""}</Text>
              </If>
            </View>

            <If when={autoFormOpen()}>
              <View class="mt-3 rounded-[10px] border border-border/60 bg-card p-4">
                <StructuredPanel />
              </View>
              <If when={automationError() !== null}>
                <Text testID="automation-error" class="mt-2 text-small text-destructive">{automationError() ?? ""}</Text>
              </If>
            </If>

            <If
              when={list().length > 0}
              else={
                <View testID="automation-empty" class="mt-5 flex-row items-center justify-between rounded-[12px] border border-border/60 bg-card px-6 py-6">
                  <View class="min-w-0 flex-1 pr-4">
                    <Text class="text-subhead font-semibold text-foreground">时刻表还是空的</Text>
                    <Text class="mt-1.5 text-small leading-relaxed text-muted-foreground">
                      在上面说一句「每天早上 9 点汇总昨天的代码改动」，听出时间就会建一条。
                    </Text>
                  </View>
                  <Image src={automationMorningImg} style={{ width: 132, height: 96, borderRadius: 8, objectFit: "cover" }} class="rounded-[8px]" />
                </View>
              }
            >
              <View class="mt-5 flex-row items-center justify-between px-1 pb-2">
                <Text class="text-[12px] font-semibold text-muted-foreground">定时班次</Text>
                <Text class="text-caption tabular-nums text-faint">{`${list().length} 条班次`}</Text>
              </View>
              <View class="overflow-hidden rounded-[10px] border border-border/60 bg-card">
                <Each of={list()} key={(a) => a.id}>
                  {(item, i) => <ScheduleRow item={item} index={i()} />}
                </Each>
              </View>
              <Text class="mt-2 px-1 text-caption text-faint">预检在只读沙箱先判条件，不满足跳过且不消耗模型 token；手动「立即跑」不经过预检。</Text>
              <NextRunFooter list={list} />
            </If>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
