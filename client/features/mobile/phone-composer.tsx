import { Menu, MenuItem, Button as BaseButton, Input } from "nsh/base";
import { effect, signal, Text, View } from "nsh";
import { BotAvatar } from "../../ui/brand/avatar";
import { Button } from "../../ui/controls/button";
import { Icon, ToggleIcon } from "../../ui/icon";
import { BrandIcon } from "../../ui/brand/brand-icon";
import { API_BASE } from "../core/api/client";
import {
  attachmentChipLabel,
  attachmentError,
  attachmentsBusy,
  draftAttachments,
  pickAndAddAttachments,
  removeAttachmentItem,
} from "../core/api/attachments";
import { activeMentionRange, filterMentionCandidates } from "../dispatch/composer/mention-model";
import {
  codeEngine,
  codeSummaryLabel,
  composerRef,
  connection,
  currentDeliberateSeatIds,
  deliberateMode,
  dispatch,
  dispatchCastBotIds,
  dispatchError,
  draft,
  loadProjectsOnce,
  previewRouteSoon,
  projectOptions,
  recordMentionPick,
  resetCodeDefaults,
  resetDeliberateSeats,
  routePlan,
  routePlanActive,
  routePreview,
  sending,
  setCodeCwd,
  targetBotId,
  toggleDeliberateSeat,
  bots,
} from "../state/store";
import { phoneInputFocused } from "./model/phone-state";
import { glassStyle } from "../../ui/foundation/native";

/**
 * 手机底部唯一派活 Input 实例：
 * 从点将组队、免打字速派到键盘打字全程不卸载重建（只切换上方浮层槽位）。
 * 与桌面派活对齐：@ 候选点名弹层（真实 recordMentionPick 路由）、文本附件附带、圆桌席位勾选、coding 默认参数提示与项目目录切换。
 */
export function PhoneDispatchInputBar(props: { onSent?: () => void }) {
  const route = () => routePreview();
  const raw = () => routePlan();
  const plan = () => routePlanActive();
  const planText = () => (plan()?.steps ?? []).map((s) => s.name).join(" → ");
  const specialText = () =>
    raw()?.intent === "rule"
      ? `记成 ${raw()?.rule?.name ?? ""} 的长期规矩 · 以后每次开工都带上`
      : raw()?.intent === "automate"
        ? `定时自动化 · ${raw()?.automation?.human ?? ""} 到点自己开工`
        : "";
  const offline = () => connection() === "offline";
  const castIds = () => dispatchCastBotIds();

  // @ 点名候选（手机无方向键，点选候选后直接替换 @token 并记录 botId）
  const mentionCaret = signal(draft().length);
  const mentionDismissed = signal(false);
  const seatHint = signal("");
  const mentionTargets = () => bots().filter((b) => b.kind !== "router" && b.id !== "assistant");
  const mentionRange = () => activeMentionRange(draft(), mentionCaret());
  const mentionCandidates = () => {
    if (mentionDismissed()) return [];
    const m = mentionRange();
    return m ? filterMentionCandidates(mentionTargets(), m.query, 5) : [];
  };
  const mentionMenuOpen = () => mentionCandidates().length > 0;
  const pickMention = (b: { id: string; name: string }) => {
    const m = activeMentionRange(draft(), mentionCaret()) ?? { start: 0, end: 0, query: "" };
    recordMentionPick(b);
    const insert = `@${b.name} `;
    const next = draft().slice(0, m.start) + insert + draft().slice(m.end);
    const nextCaret = m.start + insert.length;
    draft.set(next);
    mentionCaret.set(nextCaret);
    mentionDismissed.set(false);
    previewRouteSoon(next, targetBotId());
    setTimeout(() => {
      composerRef()?.focus();
      composerRef()?.setSelection(nextCaret, nextCaret);
    }, 30);
  };

  effect(() => {
    previewRouteSoon(draft(), targetBotId());
  });

  const send = () => {
    if (mentionMenuOpen()) {
      const first = mentionCandidates()[0];
      if (first) {
        pickMention(first);
        return;
      }
    }
    void dispatch().then(() => {
      if (!draft().trim()) props.onSent?.();
    });
  };

  return (
    <View class="w-full gap-1 px-3" style={{ alignSelf: "stretch" }}>
      <If when={offline()}>
        <Text class="px-2 text-xs text-destructive">{`未连接本地服务（${API_BASE}）`}</Text>
      </If>
      <If when={!offline() && dispatchError() !== null}>
        <Text testID="dispatch-error" class="px-2 text-xs text-destructive">{dispatchError() ?? ""}</Text>
      </If>
      <If when={specialText().length > 0}>
        <Text testID="phone-special" class="px-2 text-xs font-medium text-signal-ink">{specialText()}</Text>
      </If>
      <If when={plan() !== null} else={
        <If when={route()}>
          {(bot) => (
            <Text class="px-2 text-xs text-muted-foreground">
              {`预计交给 ${bot().name}${bot().acts === true ? " · 需批准" : ""}`}
            </Text>
          )}
        </If>
      }>
        <Text class="px-2 text-xs text-muted-foreground">
          {`预计分工 ${planText()}${(plan()?.approvals ?? 0) > 0 ? ` · 需 ${plan()?.approvals ?? 0} 次批准` : ""}`}
        </Text>
      </If>

      {/* @ 候选弹层：点选后把 @token 替换为 @名字 并写入 mention botIds */}
      <If when={mentionMenuOpen()}>
        <View testID="phone-mention-menu" class="gap-0.5 rounded-2xl border border-border/60 bg-card p-1.5" style={{ boxShadow: "0 10px 28px -10px rgba(20,30,26,0.25)" }}>
          <Each of={mentionCandidates()} key={(b) => b.id}>
            {(b) => (
              <BaseButton
                testID={`phone-mention-item-${b().id}`}
                onPress={() => pickMention(b())}
                class="min-h-[44px] w-full flex-row items-center gap-2.5 rounded-xl px-2.5 active:bg-secondary"
              >
                <BotAvatar botId={b().id} name={b().name} hue={b().hue ?? 1} mood="idle" size="sm" />
                <Text class="text-small font-semibold text-foreground">{b().name}</Text>
                <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">{b().role}</Text>
              </BaseButton>
            )}
          </Each>
        </View>
      </If>

      <View
        class="w-full gap-2 rounded-[24px] border border-primary/15 p-2"
        style={{
          ...glassStyle({ kind: "regular", blur: 24 }),
          boxShadow: "0 8px 24px -12px rgba(20,30,26,0.22)",
        }}
      >
        {/* 已附带文件 chips */}
        <If when={draftAttachments().length > 0}>
          <View testID="phone-attach-chips" class="flex-row flex-wrap items-center gap-1.5 px-1">
            <Each of={draftAttachments()} key={(a) => a.id}>
              {(a) => (
                <View class="h-8 flex-row items-center gap-1 rounded-lg border border-border/60 bg-card px-2">
                  <Text class="max-w-[150px] truncate text-caption font-medium text-foreground">{attachmentChipLabel(a())}</Text>
                  <BaseButton
                    testID={`phone-attach-remove-${a().id}`}
                    onPress={() => removeAttachmentItem(a().id)}
                    class="size-7 flex-row items-center justify-center"
                  >
                    <Icon name="x" class="size-3.5 tint-muted-foreground" />
                  </BaseButton>
                </View>
              )}
            </Each>
          </View>
        </If>
        <If when={attachmentError() !== null}>
          <Text testID="phone-attach-error" class="px-1 text-caption text-approval">{attachmentError() ?? ""}</Text>
        </If>

        <View class="flex-row items-center gap-2">
          <Input
            ref={composerRef}
            testID="dispatch"
            value={draft()}
            onSelectionChange={({ start }) => mentionCaret.set(start)}
            onChange={({ value }) => {
              const prevCaret = mentionCaret();
              const delta = value.length - draft().length;
              draft.set(value);
              mentionCaret.set(Math.max(0, Math.min(value.length, prevCaret + delta)));
              if (mentionDismissed()) mentionDismissed.set(false);
              if (dispatchError() !== null) dispatchError.set(null);
            }}
            onFocus={() => phoneInputFocused.set(true)}
            onBlur={() => phoneInputFocused.set(false)}
            onSubmit={send}
            submitBehavior="submit"
            returnKeyType="send"
            placeholder={deliberateMode() ? "抛出想争论清楚的议题…" : castIds().length > 0 ? "给点中的专员交代任务…" : "输入指令，或 @ 点名专员…"}
            class="h-10 min-w-0 flex-1 rounded-xl bg-secondary/70 px-3 text-small text-foreground placeholder:text-faint"
          />
          <Button
            testID="phone-dock-send"
            label={sending() ? "派活中" : "派活"}
            size="sm"
            class="h-9 rounded-full px-4"
            disabled={draft().trim().length === 0 || sending()}
            onPress={send}
          />
        </View>

        <View class="flex-row flex-wrap items-center justify-between gap-1 pl-1 pr-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <BaseButton
              testID="phone-attach"
              accessibilityLabel="添加文本附件"
              onPress={() => void pickAndAddAttachments()}
              class="flex-row h-8 items-center justify-center gap-1 rounded-full bg-secondary/80 px-3"
            >
              <Icon name="breeze-plus" class="size-3.5 tint-muted-foreground" />
              <Text class="text-caption font-medium text-muted-foreground">{attachmentsBusy() ? "读取中" : "附文件"}</Text>
            </BaseButton>
            <BaseButton
              testID="phone-deliberate"
              onPress={() => {
                const next = !deliberateMode();
                deliberateMode.set(next);
                seatHint.set("");
                // 圆桌辩论与点将组队互斥：开启辩论即清空已点名的队员
                if (next) dispatchCastBotIds.set([]);
                previewRouteSoon(draft(), targetBotId());
              }}
              class={`flex-row h-8 items-center justify-center gap-1 rounded-full px-3 ${deliberateMode() ? "bg-primary" : "bg-secondary/80"}`}
            >
              <ToggleIcon
                name="users"
                on={deliberateMode}
                size="size-3.5"
                activeTint="tint-primary-foreground"
                inactiveTint="tint-muted-foreground"
              />
              <Text class={`text-caption font-medium ${deliberateMode() ? "text-primary-foreground" : "text-muted-foreground"}`}>圆桌辩论</Text>
            </BaseButton>
            <If when={castIds().length > 0}>
              <Text class="text-caption text-muted-foreground">{`已点名 ${castIds().length} 位专员`}</Text>
            </If>
          </View>
          <Text class="text-[11px] text-faint">{draft().trim().length > 0 ? `${draft().trim().length} 字` : ""}</Text>
        </View>

        {/* 圆桌席位自选（2–5 位） */}
        <If when={deliberateMode()}>
          <View testID="phone-deliberate-seats" class="gap-2 rounded-xl border border-border/50 bg-card/80 p-2.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-caption font-medium text-muted-foreground">{`上桌席位 · 已选 ${currentDeliberateSeatIds().length} 位（2–5 位）`}</Text>
              <BaseButton testID="phone-seats-reset" onPress={() => resetDeliberateSeats()} class="h-7 flex-row items-center justify-center px-2">
                <Text class="text-caption text-primary">恢复默认</Text>
              </BaseButton>
            </View>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={bots().filter((b) => b.kind === "text")} key={(b) => b.id}>
                {(b) => {
                  const on = () => currentDeliberateSeatIds().includes(b().id);
                  return (
                    <BaseButton
                      testID={`phone-seat-${b().id}`}
                      onPress={() => seatHint.set(toggleDeliberateSeat(b().id))}
                      class={`h-8 flex-row items-center justify-center rounded-full px-3 ${on() ? "bg-primary" : "bg-secondary/70"}`}
                    >
                      <Text class={`text-caption font-medium ${on() ? "text-primary-foreground" : "text-foreground"}`}>{b().name}</Text>
                    </BaseButton>
                  );
                }}
              </Each>
            </View>
            <If when={seatHint().length > 0}>
              <Text testID="phone-seat-hint" class="text-caption text-approval">{seatHint()}</Text>
            </If>
          </View>
        </If>
      </View>

      {/* 编程默认参数提示（引擎 / 模式 / 目录）与项目目录快切 */}
      <If when={codeSummaryLabel() !== null}>
        <View class="flex-row items-center gap-1.5 rounded-xl bg-secondary/60 px-2.5 py-1">
          {codeEngine() !== "auto" ? <BrandIcon engine={codeEngine()} size={18} /> : <Icon name="terminal" class="size-3.5 shrink-0 tint-muted-foreground" />}
          <Menu
            presentation="auto"
            placement="top"
            align="start"
            popupClass="min-w-[240px] rounded-2xl border border-border/60 bg-popover p-1.5 shadow-xl"
            trigger={
              <BaseButton
                testID="phone-code-summary"
                onPress={() => void loadProjectsOnce()}
                class="min-h-[32px] min-w-0 flex-1 flex-row items-center"
              >
                <Text class="flex-1 truncate text-caption text-foreground">{`编程默认：${codeSummaryLabel() ?? ""}`}</Text>
              </BaseButton>
            }
          >
            <Each of={projectOptions()} key={(p) => p.path}>
              {(p) => (
                <MenuItem
                  testID={`phone-code-project-${encodeURIComponent(p().path)}`}
                  onSelect={() => setCodeCwd(p().path)}
                  class="min-h-[40px] flex-row items-center rounded-lg px-3 text-small text-foreground active:bg-secondary"
                >
                  <Text class="text-small text-foreground">{p().name}</Text>
                </MenuItem>
              )}
            </Each>
          </Menu>
          <BaseButton testID="phone-code-reset" onPress={() => resetCodeDefaults()} class="min-h-[32px] flex-row items-center justify-center rounded-md px-2">
            <Text class="text-caption text-muted-foreground">重置</Text>
          </BaseButton>
        </View>
      </If>
    </View>
  );
}
