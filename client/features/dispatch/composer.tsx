import { createMotion, effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Collapsible, Input } from "nsh/base";
import { HintTooltip } from "../../ui/tooltip";
import { Button } from "../../ui/button";
import { BotAvatar } from "../../ui/avatar";
import { Icon } from "../../ui/icon";
import { Kbd } from "../../ui/kbd";
import { SPRING } from "../../ui/foundation/motion.ts";
import { activeMentionRange, filterMentionCandidates } from "../edge/edge-state";
import {
  openQuick,
  botById,
  bots,
  codeSummaryLabel,
  composerRef,
  currentDeliberateSeatIds,
  dispatchError,
  deliberateBotIds,
  deliberateMode,
  dispatch,
  draft,
  openSettings,
  previewRouteSoon,
  recordMentionPick,
  resetCodeDefaults,
  resetDeliberateSeats,
  toggleDeliberateSeat,
  routePlan,
  routePlanActive,
  routePreview,
  sending,
  setTargetBot,
  targetBotId,
  type Bot,
} from "../state/store";
import type { RouteStepDto } from "../core/api";
import { handleComposerDrop, handleComposerPaste, pickAndAddAttachments } from "../core/attachments";
import { AttachmentBar, DeliberateSuggestBar } from "./composer-extras";

/**
 * 派活盒（v32「清风」）：白瓷浮板顶部的柔雾输入槽，回车或点青碧按钮派出。
 * 有草稿或点名时，下方的 RouteBar 用原生 Collapsible reveal 弹簧展开：
 * 展示「大概交给 X / 预计分工 / 记成长期规矩 / 定时自动化」，以及点名胶囊与专员选择。
 */

function SpecialLine() {
  const plan = () => routePlan();
  const isRule = () => plan()?.intent === "rule";
  return (
    <View testID="composer-special" class="min-w-0 flex-1 gap-0.5 pr-2">
      <Text class="text-small font-medium leading-snug text-foreground">
        {isRule() ? `记成 ${plan()?.rule?.name ?? "专员"} 的长期规矩` : `定时自动化 · ${plan()?.automation?.human ?? ""}`}
      </Text>
      <Text class="text-caption leading-snug text-muted-foreground">
        {isRule() ? "以后每次开工都带上" : `${plan()?.automation?.task ?? ""} · 到点自己开工`}
      </Text>
    </View>
  );
}

function StepChip(props: { step: () => RouteStepDto; arrow: () => boolean }) {
  return (
    <View class="flex-row items-center gap-1.5">
      <View class="h-6 flex-row items-center gap-1 rounded-full border border-border/60 bg-card px-2">
        <Text class="text-small font-medium leading-4 text-foreground">{props.step().name}</Text>
        <If when={props.step().needsApproval}>
          <View class="size-1.5 rounded-full bg-approval" />
        </If>
      </View>
      <If when={props.arrow()}>
        <Text class="text-caption text-muted-foreground">→</Text>
      </If>
    </View>
  );
}

function SeatPicker() {
  const warn = signal("");
  let warnTimer: ReturnType<typeof setTimeout> | null = null;
  const textBots = () => bots().filter((b) => b.id !== "assistant" && b.kind !== "ops" && b.kind !== "code");
  const rows = () => {
    const cur = currentDeliberateSeatIds();
    return textBots().map((b, i) => ({ b, i, on: cur.includes(b.id) }));
  };
  const count = () => currentDeliberateSeatIds().length;
  return (
    <View testID="composer-deliberate-seats" class="gap-2 rounded-xl border border-border/70 bg-card/80 p-2.5">
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-caption text-muted-foreground">{`勾选上桌专员（2–5 位 · 已选 ${count()} 位）`}</Text>
        <If when={deliberateBotIds() !== null}>
          <BaseButton
            testID="composer-deliberate-seats-reset"
            onPress={resetDeliberateSeats}
            class="flex-row items-center justify-center h-5 rounded-md px-1.5 transition-colors hover:bg-secondary"
          >
            <Text class="text-caption font-medium text-signal-ink">默认三席</Text>
          </BaseButton>
        </If>
      </View>
      <View class="flex-row flex-wrap gap-1.5">
        <Each of={rows()} key={(r) => r.b.id}>
          {(r) => (
            <BaseButton
              testID={`composer-seat-${r().b.id}`}
              onPress={() => {
                const msg = toggleDeliberateSeat(r().b.id);
                warn.set(msg);
                if (warnTimer) clearTimeout(warnTimer);
                if (msg) warnTimer = setTimeout(() => warn.set(""), 2200);
              }}
              class={`justify-center shrink-0 h-7 flex-row items-center gap-1.5 rounded-full border px-2.5 transition-colors duration-150 ${
                r().on ? "border-primary/35 bg-accent" : "border-border/70 bg-background/60"
              }`}
            >
              <View class={`size-1.5 rounded-full ${r().on ? "bg-primary" : "bg-faint/40"}`} />
              <Text class={`text-small ${r().on ? "font-medium text-foreground" : "text-muted-foreground"}`}>{r().b.name}</Text>
            </BaseButton>
          )}
        </Each>
      </View>
      <If when={warn() !== ""}>
        <Text class="text-caption font-medium text-approval">{warn()}</Text>
      </If>
      <Text class="text-caption leading-snug text-faint">
        妙手、鲁班要动本机或改代码、过审批闸，不上纯文本圆桌。自选席位在后续圆桌保持，可点「默认三席」复位。
      </Text>
    </View>
  );
}

function RouteBar() {
  const pick = signal(false);
  const seatsOpen = signal(false);
  const target = () => {
    const id = targetBotId();
    return id ? botById(id) : undefined;
  };
  const raw = () => routePlan();
  const special = () => raw()?.intent === "rule" || raw()?.intent === "automate";
  const isDelib = () => !special() && (deliberateMode() || raw()?.intent === "deliberate");
  const dupTitle = () => raw()?.duplicateOf?.title ?? "";
  const plan = () => routePlanActive();
  const steps = () => plan()?.steps ?? [];
  const multi = () => steps().length > 1;
  const parallel = () => plan()?.intent === "swarm";
  const approvals = () => plan()?.approvals ?? 0;
  const fallback = (): Bot | null => routePreview();
  const rows = () => {
    const list = steps();
    if (list.length === 0 && isDelib()) {
      return currentDeliberateSeatIds().map((id, i) => ({
        step: { botId: id, name: botById(id)?.name ?? id, role: "", action: "", needsApproval: false },
        i,
        arrow: false,
      }));
    }
    return list.map((s, i) => ({ step: s, i, arrow: i < list.length - 1 }));
  };

  return (
    <View class="mt-2.5 gap-2 border-t border-border/70 pt-2.5">
      <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1.5">
        <If when={target() !== undefined}>
          <View
            testID="composer-target-chip"
            class="h-6 shrink-0 flex-row items-center gap-1 rounded-md bg-secondary ps-2.5 pe-1"
          >
            <Text class="text-small font-medium text-foreground">{`点名交给 ${target()?.name ?? ""}`}</Text>
            <BaseButton
              testID="composer-target-clear"
              accessibilityLabel="取消点名"
              onPress={() => setTargetBot(null)}
              class="flex-row size-4 shrink-0 items-center justify-center rounded-md hover:bg-foreground/10"
            >
              <Icon name="breeze-x" class="size-3 tint-muted-foreground" />
            </BaseButton>
          </View>
        </If>

        <If
          when={special()}
          else={
            <If
              when={multi() || isDelib()}
              else={<SingleLine fallback={fallback} hasTarget={() => target() !== undefined} />}
            >
              <View testID="composer-plan" class="flex-row flex-wrap items-center gap-1">
                <Text class="me-0.5 shrink-0 text-small text-muted-foreground">{isDelib() ? "圆桌" : "预计分工"}</Text>
                <Each of={rows()} key={(r) => String(r.i)}>
                  {(row) => (
                    <StepChip step={() => row().step} arrow={() => !isDelib() && row().arrow} />
                  )}
                </Each>
                <Text class="ms-1 shrink-0 text-caption text-muted-foreground">
                  {isDelib() ? "交锋后中枢定稿" : parallel() ? "并行" : "顺次"}
                </Text>
                <If
                  when={approvals() > 0}
                  else={<Text class="ms-1 shrink-0 text-caption font-medium text-done">无需批准</Text>}
                >
                  <Text class="ms-1 shrink-0 text-caption font-medium text-approval">{`需 ${approvals()} 次批准`}</Text>
                </If>
                <Text class="ms-1 shrink-0 text-caption text-faint">· 预判仅供参考</Text>
              </View>
            </If>
          }
        >
          <SpecialLine />
        </If>

        <View class="flex-1" />

        <If when={isDelib()}>
          <BaseButton
            testID="composer-deliberate-seats-toggle"
            accessibilityLabel="选择圆桌席位"
            onPress={() => seatsOpen.update((v) => !v)}
            class={`justify-center h-6 shrink-0 flex-row items-center rounded-full px-2 transition-colors duration-150 ${
              seatsOpen() || deliberateBotIds() !== null ? "bg-accent" : "hover:bg-card/80"
            }`}
          >
            <Text class="text-caption font-medium text-muted-foreground">
              {deliberateBotIds() !== null ? `已选 ${currentDeliberateSeatIds().length} 席` : "选席位"}
            </Text>
          </BaseButton>
        </If>

        <BaseButton
          testID="composer-target"
          accessibilityLabel="点名交给某位专员"
          onPress={() => pick.update((v) => !v)}
          class={`justify-center h-6 shrink-0 flex-row items-center rounded-full px-2 transition-colors duration-150 ${
            pick() ? "bg-accent" : "hover:bg-card/80"
          }`}
        >
          <Text class="text-caption font-medium text-muted-foreground">{target() !== undefined ? "换人" : "点名"}</Text>
        </BaseButton>
      </View>

      <If when={raw()?.duplicateOf !== undefined}>
        <View testID="composer-dup" class="flex-row items-center gap-1.5 px-0.5">
          <View class="size-1.5 shrink-0 rounded-full bg-approval" />
          <Text class="min-w-0 flex-1 text-small leading-snug text-approval">{`和正在跑的「${dupTitle()}」很像 · 可能重复开工`}</Text>
        </View>
      </If>

      <If when={pick()}>
        <View testID="composer-picker" class="flex-row flex-wrap gap-1.5 pt-0.5">
          <Each of={bots()} key={(b) => b.id}>
            {(b) => (
              <BaseButton
                testID={`composer-pick-${b().id}`}
                onPress={() => {
                  setTargetBot(b().id);
                  pick.set(false);
                }}
                class={`justify-center shrink-0 h-7 flex-row items-center rounded-full px-2.5 transition-all ${
                  targetBotId() === b().id
                    ? "bg-primary"
                    : "border border-border/70 bg-card hover:bg-accent/50"
                }`}
              >
                <Text class={`text-small ${targetBotId() === b().id ? "font-medium text-primary-foreground" : "text-foreground"}`}>
                  {b().name}
                </Text>
              </BaseButton>
            )}
          </Each>
          <BaseButton
            testID="composer-pick-auto"
            onPress={() => {
              setTargetBot(null);
              pick.set(false);
            }}
            class="justify-center shrink-0 h-7 flex-row items-center rounded-full px-2 transition-colors duration-150 hover:bg-card/80"
          >
            <Text class="text-small text-muted-foreground">让中枢自己分</Text>
          </BaseButton>
        </View>
      </If>

      <If when={seatsOpen() && isDelib()}>
        <SeatPicker />
      </If>
    </View>
  );
}


function SingleLine(props: { fallback: () => Bot | null; hasTarget: () => boolean }) {
  const bot = () => props.fallback();
  const enter = createMotion({});
  let lastId = "";
  effect(() => {
    const b = bot();
    const id = b?.id ?? "";
    if (id === lastId) return;
    lastId = id;
    if (!id) return;
    void enter.play({
      spring: SPRING.snappy,
      keyframes: [
        { opacity: 0.4, translateY: 3 },
        { opacity: 1, translateY: 0 },
      ],
    });
  });
  return (
    <View class="flex-row items-center gap-1.5" style={enter.style}>
      <Text class="text-small text-muted-foreground">
        {props.hasTarget() ? `按点名的来：${bot()?.name ?? ""}` : `大概交给 ${bot()?.name ?? ""}`}
      </Text>
      <If when={bot()?.acts === true}>
        <Text class="ms-1 text-small font-medium text-approval">需批准</Text>
      </If>
      <Text class="truncate text-caption text-faint">{bot()?.role ?? ""}</Text>
    </View>
  );
}

function SendButton(props: { sending: () => boolean; label: () => string; onPress: () => void }) {
  const pop = createMotion({
    enter: {
      spring: SPRING.snappy,
      keyframes: [
        { opacity: 0, scale: 0.86 },
        { opacity: 1, scale: 1 },
      ],
    },
  });
  return (
    <View style={pop.style}>
      <Button testID="composer-send" label={props.label()} onPress={props.onPress} disabled={props.sending()} size="sm" class="h-8 rounded-xl px-3" />
    </View>
  );
}

export function Composer(props?: { compact?: boolean }) {
  const compact = () => props?.compact === true;
  const target = () => targetBotId();
  const hasDraft = () => draft().trim().length > 0;
  const open = () => hasDraft() || target() !== null || deliberateMode();

  // 主派活框 `@` 点名联想：复用右缘同一套纯函数（排除 email/URL 的 @），Backspace/移动光标自动重算
  const mentionCaret = signal(draft().length);
  const mentionActiveId = signal<string | null>(null);
  const mentionDismissed = signal(false);
  const mentionTargets = () => bots().filter((b) => b.kind !== "router" && b.id !== "router");
  const mentionRange = () => activeMentionRange(draft(), mentionCaret());
  const mentionCandidates = () => {
    if (mentionDismissed()) return [];
    const m = mentionRange();
    if (!m) return [];
    return filterMentionCandidates(mentionTargets(), m.query, 8);
  };
  const mentionMenuOpen = () => mentionCandidates().length > 0;
  const activeMentionCandidate = () => {
    const list = mentionCandidates();
    const id = mentionActiveId();
    return list.find((b) => b.id === id) ?? list[0] ?? null;
  };
  const moveMentionSelection = (delta: number) => {
    const list = mentionCandidates();
    if (list.length === 0) return;
    const curId = activeMentionCandidate()?.id;
    const idx = Math.max(0, list.findIndex((b) => b.id === curId));
    const nextIdx = (idx + delta + list.length) % list.length;
    mentionActiveId.set(list[nextIdx]!.id);
  };
  const pickMention = (b: { id: string; name: string }) => {
    const m = activeMentionRange(draft(), mentionCaret()) ?? { start: 0, end: 0, query: "" };
    recordMentionPick(b);
    const insert = `@${b.name} `;
    const next = draft().slice(0, m.start) + insert + draft().slice(m.end);
    const nextCaret = m.start + insert.length;
    draft.set(next);
    mentionCaret.set(nextCaret);
    mentionActiveId.set(null);
    mentionDismissed.set(false);
    previewRouteSoon(next, targetBotId());
    setTimeout(() => {
      composerRef()?.focus();
      composerRef()?.setSelection(nextCaret, nextCaret);
    }, 30);
  };
  // 规矩 / 定时优先于圆桌开关：后端 /dispatch 同样先判规矩与自动化，按钮文案必须与真实去向一致
  const sendLabel = () =>
    sending()
      ? "派活中…"
      : routePlan()?.intent === "rule"
        ? "记下"
        : routePlan()?.intent === "automate"
          ? "建自动化"
          : deliberateMode() || routePlan()?.intent === "deliberate"
            ? "开圆桌"
            : "派活";
  effect(() => {
    previewRouteSoon(draft(), target());
  });
  return (
    <View
      class={compact() ? "shrink-0 px-3 pb-2 pt-2.5" : "shrink-0 px-4 pb-3 pt-3.5"}
      onFileDrop={handleComposerDrop}
      captureKeys={mentionMenuOpen() ? ["up", "down", "escape"] : "none"}
      onKeyDown={(e) => {
        if (e.isComposing || !mentionMenuOpen()) return;
        if (e.key === "ArrowDown") moveMentionSelection(1);
        else if (e.key === "ArrowUp") moveMentionSelection(-1);
        else if (e.key === "Escape") mentionDismissed.set(true);
      }}
    >
      <If when={dispatchError() !== null}>
        <View class="mb-2 rounded-lg bg-destructive/10 px-3 py-2">
          <Text testID="dispatch-error" class="text-small leading-snug text-destructive">{dispatchError() ?? ""}</Text>
        </View>
      </If>
      <View class={`flex-row items-center ${compact() ? "gap-1" : "gap-2"} rounded-xl border border-border bg-background/60 ${compact() ? "px-2.5 py-1" : "px-3 py-1.5"} transition-colors duration-150 focus-within:border-signal/45 focus-within:bg-card`}>
        <Input
          ref={composerRef}
          testID="dispatch"
          value={draft()}
          pasteMaxSize={512 * 1024}
          onPaste={handleComposerPaste}
          onSelectionChange={({ start }) => mentionCaret.set(start)}
          onChange={({ value }) => {
            const prevLen = draft().length;
            const prevCaret = mentionCaret();
            draft.set(value);
            mentionCaret.set(Math.max(0, Math.min(value.length, prevCaret + (value.length - prevLen))));
            if (mentionDismissed()) mentionDismissed.set(false);
            if (dispatchError() !== null) dispatchError.set(null);
          }}
          onSubmit={() => {
            if (mentionMenuOpen()) {
              const b = activeMentionCandidate();
              if (b) pickMention(b);
              return;
            }
            void dispatch();
          }}
          submitBehavior="submit"
          returnKeyType="send"
          placeholder={deliberateMode() ? (compact() ? "抛出议题…" : "抛出想争论清楚的议题…") : (compact() ? "说一句话，交给团队…" : "说一句话，交给你的团队…（输入 @ 点名专员）")}
          class={`${compact() ? "h-8 text-small" : "h-9 text-body"} min-w-0 flex-1 bg-transparent px-0 text-foreground placeholder:text-faint`}
        />
        <BaseButton
          testID="composer-attach"
          accessibilityLabel="添加附件文件"
          tooltip={<HintTooltip text="添加附件文件" placement="bottom" />}
          onPress={() => {
            void pickAndAddAttachments();
          }}
          class={compact() ? "size-7 shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-secondary" : "h-7 shrink-0 flex-row items-center gap-1 rounded-full px-2 transition-colors duration-150 hover:bg-secondary"}
        >
          <Icon name="breeze-plus" class={compact() ? "size-3.5 tint-muted-foreground" : "size-3 tint-muted-foreground"} />
          <If when={!compact()}>
            <Text class="text-caption font-medium text-muted-foreground">附文件</Text>
          </If>
        </BaseButton>
        <BaseButton
          testID="composer-deliberate"
          accessibilityLabel="圆桌探讨开关"
          tooltip={<HintTooltip text="圆桌探讨：让多位专员围绕议题讨论" placement="bottom" />}
          onPress={() => {
            const next = !deliberateMode();
            deliberateMode.set(next);
            previewRouteSoon(draft(), targetBotId());
          }}
          class={compact()
            ? `size-7 shrink-0 items-center justify-center rounded-full transition-colors duration-150 ${deliberateMode() ? "bg-primary" : "hover:bg-secondary"}`
            : `h-7 shrink-0 flex-row items-center gap-1 rounded-full px-2.5 transition-colors duration-150 ${deliberateMode() ? "bg-primary" : "bg-secondary/60 hover:bg-secondary"}`}
        >
          <Icon name="sparkles" class={`${compact() ? "size-3.5" : "size-3"} ${deliberateMode() ? "tint-primary-foreground" : "tint-muted-foreground"}`} />
          <If when={!compact()}>
            <Text class={`text-caption font-medium ${deliberateMode() ? "text-primary-foreground" : "text-muted-foreground"}`}>
              圆桌
            </Text>
          </If>
        </BaseButton>
        <If
          when={hasDraft()}
          else={
            compact() ? (
              <BaseButton
                testID="composer-open-quick"
                accessibilityLabel="打开快捷派活弹层"
                tooltip={<HintTooltip text="快捷派活（⇧⌘Space）" placement="bottom" />}
                onPress={() => openQuick()}
                class="flex-row size-7 shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-secondary"
              >
                <Icon name="command" class="size-3.5 tint-muted-foreground" />
              </BaseButton>
            ) : (
              <Kbd label="↵" />
            )
          }
        >
          <SendButton sending={sending} label={sendLabel} onPress={() => void dispatch()} />
        </If>
      </View>

      <If when={mentionMenuOpen()}>
        <View
          testID="composer-mention-menu"
          class="mt-1.5 flex-col rounded-xl border border-border bg-popover p-1.5 shadow-lg"
        >
          <View class="mb-1 flex-row items-center justify-between px-2 pt-0.5">
            <Text class="text-caption font-medium text-foreground">点名专员</Text>
            <Text class="text-caption text-faint">↑↓ 选择 · 回车填入 · Esc 收起</Text>
          </View>
          <Scroll class="max-h-[216px]">
            <Each of={mentionCandidates()} key={(b: Bot) => b.id}>
              {(b) => {
                const active = () => activeMentionCandidate()?.id === b().id;
                return (
                  <BaseButton
                    testID={`composer-mention-${b().id}`}
                    accessibilityLabel={`点名 ${b().name}`}
                    onPress={() => pickMention(b())}
                    class={`mb-0.5 w-full flex-row items-center gap-2 rounded-lg px-2 py-1.5 ${
                      active() ? "bg-secondary" : "bg-transparent"
                    }`}
                  >
                    <BotAvatar botId={b().id} name={b().name} hue={b().hue ?? 1} mood="idle" pixelSize={22} />
                    <Text class={`text-small ${active() ? "font-semibold text-foreground" : "text-foreground"}`}>
                      {b().name}
                    </Text>
                    <Text class="ml-auto min-w-0 truncate text-caption text-muted-foreground">{b().role}</Text>
                  </BaseButton>
                );
              }}
            </Each>
          </Scroll>
        </View>
      </If>

      <View class="mt-1.5 gap-1.5">
        <AttachmentBar testPrefix="composer-attachment" />
        <DeliberateSuggestBar source="composer" plan={routePlan} />
      </View>

      <Collapsible
        open={open()}
        reveal
        revealSpring={{ stiffness: 320, damping: 30 }}
        content={<RouteBar />}
      />
      <If when={codeSummaryLabel() !== null}>
        <View class="mt-2 flex-row items-center gap-1.5 rounded-lg bg-accent/50 px-2.5 py-1.5">
          <Icon name="terminal" class="size-3.5 shrink-0 tint-muted-foreground" />
          <BaseButton
            testID="code-active-summary"
            onPress={() => openSettings("code")}
            class="min-w-0 flex-1 flex-row items-center"
          >
            <Text class="truncate text-caption text-foreground">{`编程默认：${codeSummaryLabel() ?? ""}`}</Text>
          </BaseButton>
          <BaseButton
            testID="code-active-reset"
            accessibilityLabel="恢复默认编程参数"
            onPress={resetCodeDefaults}
            class="flex-row items-center justify-center h-5 shrink-0 rounded-md px-1.5 transition-colors hover:bg-secondary"
          >
            <Text class="text-caption text-muted-foreground">重置</Text>
          </BaseButton>
        </View>
      </If>
    </View>
  );
}
