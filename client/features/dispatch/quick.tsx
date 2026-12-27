import { cleanup, createMotion, effect, platform, signal, Text, View } from "nsh";
import { Button as BaseButton, Dialog, Input } from "nsh/base";
import { Button } from "../../ui/controls/button";
import { Icon } from "../../ui/icon";
import { Kbd } from "../../ui/controls/kbd";
import { SHADOW_FLOAT } from "../../ui/foundation/atmosphere";
import { SPRING, springRise } from "../../ui/foundation/motion";
import { glassStyle } from "../../ui/foundation/native";
import {
  botById,
  bots,
  closeQuick,
  codeSummaryLabel,
  currentDeliberateSeatIds,
  deliberateBotIds,
  deliberateMode,
  openSettings,
  previewQuickSoon,
  quickDraft,
  quickError,
  quickFallbackBot,
  quickOpen,
  quickPlan,
  quickRef,
  quickSending,
  quickTarget,
  recentAsks,
  resetDeliberateSeats,
  submitQuick,
  templates,
  toggleDeliberateSeat,
  type Bot,
} from "../state/store";
import { handleComposerDrop, handleComposerPaste, pickAndAddAttachments } from "../core/api/attachments";
import { AttachmentBar, DeliberateSuggestBar } from "./composer/composer-extras";

/**
 * 快捷派活（⇧⌘Space）：不管在干嘛，按一下就把一句话丢进蜂巢。
 *
 * 一块落下来的面板：大输入框 + 实时分工（/route 预判：知微 → 主笔 · 2 段专员会话）+
 * 起手式模板 + 最近派过的活。⏎ 直接派活（POST /dispatch，source=botfloor-quick），
 * 成功就关窗、选中新任务，回到任务工作区看它展开。
 */

function PlanLine() {
  const plan = () => quickPlan();
  const local = () => quickFallbackBot();
  const steps = () => plan()?.steps ?? [];
  const hasPlan = () => steps().length > 0;
  const approvals = () => plan()?.approvals ?? 0;
  const intent = () => plan()?.intent ?? "";
  const localName = () => local()?.name ?? "";
  const localRole = () => local()?.role ?? "";
  const ruleName = () => plan()?.rule?.name ?? "";
  const ruleText = () => plan()?.rule?.text ?? "";
  const autoHuman = () => plan()?.automation?.human ?? "";
  const autoTask = () => plan()?.automation?.task ?? "";
  const dupTitle = () => plan()?.duplicateOf?.title ?? "";
  // 还没写任何东西：分工条只当一行说明文字，不要套上边框看起来像第二个输入框
  const bare = () => intent() === "" && local() === null;
  return (
    <View
      testID="quick-plan"
      class={
        bare()
          ? "px-3 py-1"
          : "gap-1.5 rounded-2xl bg-secondary/60 px-3.5 py-2.5"
      }
    >
      <View class="min-h-[18px] flex-row flex-wrap items-center gap-1.5">
        <If
          when={intent() === "rule"}
          else={
            <If
              when={intent() === "automate"}
              else={
                <If
                  when={hasPlan()}
                  else={
                    <If
                      when={local() !== null}
                      else={
                        <Text class="text-small text-faint">说一句话，中枢会分给最合适的专员；或者点下面的起手式</Text>
                      }
                    >
                      <View class="size-1.5 shrink-0 rounded-full bg-signal" />
                      <Text class="text-small text-muted-foreground">{`大概交给 ${localName()}`}</Text>
                      <If when={local()?.acts === true}>
                        <Text class="text-small font-medium text-approval">需批准</Text>
                      </If>
                      <View class="flex-1" />
                      <Text class="truncate text-caption text-faint">{localRole()}</Text>
                    </If>
                  }
                >
                  <Text class="shrink-0 text-small font-semibold text-muted-foreground">
                    {intent() === "deliberate" ? "圆桌" : "预计分工"}
                  </Text>
                  <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1">
                    <Each of={steps()} key={(s) => s.botId + s.action}>
                      {(step, i) => (
                        <View class="flex-row items-center gap-1">
                          <If when={i() > 0}>
                            <Text class="text-caption text-faint">{intent() === "deliberate" ? "·" : "→"}</Text>
                          </If>
                          <Text class="text-small font-medium text-foreground">{step().name}</Text>
                          <Text class="text-caption text-faint">{step().role}</Text>
                        </View>
                      )}
                    </Each>
                  </View>
                  <If
                    when={approvals() > 0}
                    else={<Text class="shrink-0 text-small font-medium text-done">无需批准</Text>}
                  >
                    <Text class="shrink-0 text-small font-medium text-approval">{`需 ${approvals()} 次批准`}</Text>
                  </If>
                </If>
              }
            >
              {/* 「每天 / 每周X + 时间……」：会建一条定时自动化 */}
              <View testID="quick-plan-automate" class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                <Text class="text-small font-semibold text-signal-ink">定时自动化</Text>
                <Text class="text-small font-medium text-foreground">{`${autoHuman()} 自动开工`}</Text>
                <Text class="min-w-0 flex-1 truncate text-small text-muted-foreground">{autoTask()}</Text>
              </View>
            </If>
          }
        >
          {/* 「以后……」：记成某位专员的长期规矩 */}
          <View testID="quick-plan-rule" class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
            <Text class="text-small font-semibold text-signal-ink">规矩</Text>
            <Text class="text-small font-medium text-foreground">{`记成 ${ruleName()} 的规矩`}</Text>
            <Text class="min-w-0 flex-1 truncate text-small text-muted-foreground">{`以后每次开工都带上 · ${ruleText()}`}</Text>
          </View>
        </If>
      </View>
      <If when={plan()?.duplicateOf !== undefined}>
        <View testID="quick-dup" class="flex-row items-center gap-2">
          <View class="size-1.5 shrink-0 rounded-full bg-approval" />
          <Text class="min-w-0 flex-1 truncate text-small text-approval">{`和正在跑的「${dupTitle()}」很像 · 可能重复开工`}</Text>
        </View>
      </If>
    </View>
  );
}

function TargetPill() {
  const bot = () => {
    const id = quickTarget();
    return id ? botById(id) : undefined;
  };
  return (
    <If when={bot() !== undefined}>
      <View class="flex-row items-center gap-2 self-start rounded-full border border-signal/20 bg-accent/80 py-1 pe-1.5 ps-3">
        <Text class="text-small font-medium text-foreground">{`指定交给 ${bot()?.name ?? ""}`}</Text>
        <BaseButton
          testID="quick-target-clear"
          accessibilityLabel="不指定，交回中枢判断"
          onPress={() => quickTarget.set(null)}
          class="flex-row size-5 items-center justify-center rounded-full transition-colors duration-150 hover:bg-signal/15"
        >
          <Icon name="breeze-x" class="size-3 tint-signal-ink" />
        </BaseButton>
      </View>
    </If>
  );
}

function TemplateChips() {
  const enter = springRise({ distance: 6 });
  return (
    <View class="gap-1.5" style={enter.style}>
      <Text class="text-small font-semibold text-muted-foreground">起手式</Text>
      <View class="flex-row flex-wrap gap-1.5">
        <Each of={templates()} key={(t) => t.id}>
          {(tpl) => (
            <BaseButton
              testID={`quick-tpl-${tpl().id}`}
              onPress={() => {
                quickDraft.set(tpl().prompt);
                quickRef()?.focus();
              }}
              class="justify-center h-8 flex-row items-center gap-1.5 rounded-lg border border-border/70 bg-card px-2.5 transition-colors duration-150 hover:bg-secondary/60"
            >
              <Text class="text-small font-medium text-foreground">{tpl().label}</Text>
              <Text class="text-caption text-faint">{tpl().prompt.slice(0, 12)}…</Text>
            </BaseButton>
          )}
        </Each>
      </View>
    </View>
  );
}

function RecentRow() {
  const list = () => recentAsks().slice(0, 3);
  return (
    <If when={list().length > 0}>
      <View class="gap-0.5">
        <Text class="pb-1 text-small font-semibold text-muted-foreground">最近派过</Text>
        <Each of={list()} key={(r) => r.taskId}>
          {(r, i) => (
            <BaseButton
              testID={`quick-recent-${i()}`}
              onPress={() => {
                quickDraft.set(r().title);
                quickRef()?.focus();
              }}
              class="h-9 w-full flex-row items-center gap-2 rounded-xl px-2.5 transition-colors duration-100 hover:bg-secondary/60 active:bg-selected"
            >
              <Text class="text-caption text-faint">↻</Text>
              <Text class="min-w-0 flex-1 truncate text-small text-muted-foreground">{r().title}</Text>
              <Text class="shrink-0 text-caption text-faint">再派一次</Text>
            </BaseButton>
          )}
        </Each>
      </View>
    </If>
  );
}

const ON_PHONE = platform.os === "ios" || platform.os === "android";

export function QuickPanel() {
  const hasDraft = () => quickDraft().trim().length > 0;
  const sendLabel = () =>
    quickSending()
      ? "派活中…"
      : quickPlan()?.intent === "rule"
        ? "记下"
        : quickPlan()?.intent === "automate"
          ? "建自动化"
          : deliberateMode() || quickPlan()?.intent === "deliberate"
            ? "开圆桌"
            : "派活";
  const pop = createMotion({
    enter: {
      spring: SPRING.breeze,
      keyframes: [
        { opacity: 0, translateY: -14 },
        { opacity: 1, translateY: 0 },
      ],
    },
  });

  // 打开时把焦点交给大输入框（Dialog 挂载后 ref 才就位）
  effect(() => {
    if (!quickOpen()) return;
    const t = setTimeout(() => quickRef()?.focus(), 80);
    cleanup(() => clearTimeout(t));
  });

  // 草稿 / 点名 / 圆桌开关变了就重新预判分工（防抖 160ms）
  effect(() => {
    const text = quickDraft();
    const target = quickTarget();
    deliberateMode();
    previewQuickSoon(text, target);
  });

  const pickOpen = signal(false);
  const seatsOpen = signal(false);
  const textSeatBots = () => bots().filter((b) => b.id !== "assistant" && b.kind !== "ops" && b.kind !== "code");
  const isDelib = () => deliberateMode() || quickPlan()?.intent === "deliberate";

  return (
    <Dialog
      open={quickOpen()}
      animation="fade"
      onOpenChange={(e) => {
        if (!e.open) closeQuick();
      }}
      backdropClass="bg-black/30"
      accessibilityLabel="快捷派活"
      class="relative mx-auto mt-[64px] w-[92%] max-w-[620px] overflow-hidden rounded-[26px] border border-white/40 md:mt-[84px]"
      style={glassStyle({ kind: "regular", blur: 32 })}
    >
      <View class="w-full flex-col" style={{ ...pop.style, boxShadow: SHADOW_FLOAT }}>

        <View class="flex-row items-center gap-3 px-5 pb-1 pt-4">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-subhead font-semibold tracking-[-0.01em] text-foreground">快捷派活</Text>
          </View>
          <If when={!ON_PHONE}>
            <Kbd label="Shift ⌘ Space" />
          </If>
          <BaseButton
            testID="quick-close"
            accessibilityLabel="关闭快捷派活"
            onPress={closeQuick}
            class="flex-row size-8 items-center justify-center rounded-full transition-colors duration-150 hover:bg-secondary"
          >
            <Icon name="breeze-x" class="size-4 tint-muted-foreground" />
          </BaseButton>
        </View>

        <View class="px-5 pb-1 pt-2">
          <View class="overflow-hidden rounded-xl border border-border/70 bg-card/75 transition-colors duration-150 focus-within:border-signal/40">
            <View class="min-h-[54px] flex-row items-center gap-2 px-4" onFileDrop={handleComposerDrop}>
              <Input
                ref={quickRef}
                testID="quick-input"
                value={quickDraft()}
                pasteMaxSize={512 * 1024}
                onPaste={handleComposerPaste}
                onChange={({ value }) => quickDraft.set(value)}
                onSubmit={() => {
                  void submitQuick();
                }}
                submitBehavior="submit"
                returnKeyType="send"
                placeholder="说一句话，比如：帮我调研 NSH 的动效写法，再整理成一份周报"
                class="min-h-[52px] min-w-0 flex-1 bg-transparent px-0 text-subhead leading-[1.5] text-foreground placeholder:text-faint"
              />
              <BaseButton
                testID="quick-attach"
                accessibilityLabel="添加附件文件"
                onPress={() => {
                  void pickAndAddAttachments();
                }}
                class="justify-center h-8 shrink-0 flex-row items-center rounded-full px-2 transition-colors duration-150 hover:bg-secondary"
              >
                <Icon name="breeze-plus" class="size-3.5 tint-muted-foreground" />
              </BaseButton>
              <BaseButton
                testID="quick-deliberate"
                accessibilityLabel="圆桌探讨开关"
                onPress={() => {
                  deliberateMode.set(!deliberateMode());
                  previewQuickSoon(quickDraft(), quickTarget());
                }}
                class={`justify-center h-8 shrink-0 flex-row items-center gap-1 rounded-full px-2.5 transition-colors duration-150 ${
                  deliberateMode() ? "bg-primary" : "bg-secondary/70 hover:bg-secondary"
                }`}
              >
                <Icon name="sparkles" class={`size-3 ${deliberateMode() ? "tint-primary-foreground" : "tint-muted-foreground"}`} />
                <Text class={`text-caption font-medium ${deliberateMode() ? "text-primary-foreground" : "text-muted-foreground"}`}>
                  圆桌
                </Text>
              </BaseButton>
              <Button
                testID="quick-send"
                label={sendLabel()}
                size="md"
                disabled={!hasDraft() || quickSending()}
                onPress={() => {
                  void submitQuick();
                }}
              />
            </View>
          </View>
        </View>

        <View class="gap-3 px-5 pb-4 pt-2">
          <TargetPill />
          <PlanLine />
          <View class="gap-1.5">
            <AttachmentBar testPrefix="quick-attachment" />
            <DeliberateSuggestBar source="quick" plan={quickPlan} />
          </View>

          {/* 与主派活框对齐的快捷控制：点名换人、圆桌选席位、查看编程默认参数 */}
          <View class="flex-row flex-wrap items-center gap-2 px-1">
            <BaseButton
              testID="quick-target-pick"
              onPress={() => pickOpen.update((v) => !v)}
              class={`justify-center h-6 flex-row items-center rounded-md px-2 transition-colors ${pickOpen() ? "bg-accent" : "hover:bg-secondary"}`}
            >
              <Text class="text-caption font-medium text-muted-foreground">{quickTarget() !== null ? "换人 / 取消点名" : "点名专员"}</Text>
            </BaseButton>
            <If when={isDelib()}>
              <BaseButton
                testID="quick-seats-toggle"
                onPress={() => seatsOpen.update((v) => !v)}
                class={`justify-center h-6 flex-row items-center rounded-md px-2 transition-colors ${seatsOpen() ? "bg-accent" : "hover:bg-secondary"}`}
              >
                <Text class="text-caption font-medium text-muted-foreground">
                  {deliberateBotIds() !== null ? `已选 ${currentDeliberateSeatIds().length} 席` : "选席位"}
                </Text>
              </BaseButton>
            </If>
            <View class="flex-1" />
            <If when={codeSummaryLabel() !== null}>
              <BaseButton
                testID="quick-code-summary"
                onPress={() => {
                  closeQuick();
                  openSettings("code");
                }}
                class="justify-center h-6 flex-row items-center rounded-md px-2 hover:bg-secondary"
              >
                <Text class="max-w-[230px] truncate text-caption text-faint">{`编程：${codeSummaryLabel() ?? ""}`}</Text>
              </BaseButton>
            </If>
          </View>

          <If when={pickOpen()}>
            <View testID="quick-picker" class="flex-row flex-wrap gap-1.5 px-1">
              <Each of={bots()} key={(b) => b.id}>
                {(b) => (
                  <BaseButton
                    testID={`quick-pick-${b().id}`}
                    onPress={() => {
                      quickTarget.set(b().id);
                      pickOpen.set(false);
                    }}
                    class={`justify-center shrink-0 h-7 flex-row items-center rounded-full px-2.5 transition-all ${
                      quickTarget() === b().id ? "bg-primary" : "border border-border/70 bg-card hover:bg-accent/50"
                    }`}
                  >
                    <Text class={`text-small ${quickTarget() === b().id ? "font-medium text-primary-foreground" : "text-foreground"}`}>
                      {b().name}
                    </Text>
                  </BaseButton>
                )}
              </Each>
              <BaseButton
                testID="quick-pick-auto"
                onPress={() => {
                  quickTarget.set(null);
                  pickOpen.set(false);
                }}
                class="justify-center shrink-0 h-7 flex-row items-center rounded-full px-2 hover:bg-secondary/70"
              >
                <Text class="text-small text-muted-foreground">让中枢自己分</Text>
              </BaseButton>
            </View>
          </If>

          <If when={seatsOpen() && isDelib()}>
            <View testID="quick-seats-panel" class="gap-2 rounded-xl border border-border/70 bg-card/80 p-2.5">
              <View class="flex-row items-center gap-2">
                <Text class="min-w-0 flex-1 text-caption text-muted-foreground">{`勾选上桌专员（2–5 位 · 已选 ${currentDeliberateSeatIds().length} 位）`}</Text>
                <If when={deliberateBotIds() !== null}>
                  <BaseButton
                    testID="quick-seats-reset"
                    onPress={() => {
                      resetDeliberateSeats();
                      previewQuickSoon(quickDraft(), quickTarget());
                    }}
                    class="flex-row items-center justify-center h-5 rounded-md px-1.5 hover:bg-secondary"
                  >
                    <Text class="text-caption font-medium text-signal-ink">默认三席</Text>
                  </BaseButton>
                </If>
              </View>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={textSeatBots()} key={(b) => b.id}>
                  {(b) => {
                    const on = () => currentDeliberateSeatIds().includes(b().id);
                    return (
                      <BaseButton
                        testID={`quick-seat-${b().id}`}
                        onPress={() => {
                          toggleDeliberateSeat(b().id);
                          previewQuickSoon(quickDraft(), quickTarget());
                        }}
                        class={`justify-center shrink-0 h-7 flex-row items-center gap-1.5 rounded-full border px-2.5 ${
                          on() ? "border-primary/35 bg-accent" : "border-border/70 bg-background/60"
                        }`}
                      >
                        <View class={`size-1.5 rounded-full ${on() ? "bg-primary" : "bg-faint/40"}`} />
                        <Text class={`text-small ${on() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{b().name}</Text>
                      </BaseButton>
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>

          <If when={!hasDraft()}>
            <View class="gap-3">
              <TemplateChips />
              <RecentRow />
            </View>
          </If>
          <If when={quickError() !== null}>
            <Text class="text-small text-destructive">{`派活失败：${quickError() ?? ""}`}</Text>
          </If>
        </View>

        <View class="h-9 flex-row items-center border-t border-border/50 bg-secondary/40 px-5">
          <Text class="min-w-0 flex-1 truncate text-caption text-faint">
            {ON_PHONE ? "「以后……」记成规矩 · 「每天早上 9 点……」建自动化" : "⏎ 派活 · 「以后……」记成规矩 · 「每天早上 9 点……」建自动化 · esc 关闭"}
          </Text>
          <Text class="shrink-0 text-caption text-faint">SuperBot</Text>
        </View>
      </View>
    </Dialog>
  );
}
