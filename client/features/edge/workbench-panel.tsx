/** 右缘快捷工作台（方案 A 指令中心）：输入框主角 + 紧凑待批/在跑 + 无框最近完成 */

import { cleanup, Clipboard, createMotion, effect, Scroll, signal, Text, View, type InputRef } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { BotAvatar } from "../../ui/brand/avatar";
import { Button } from "../../ui/controls/button";
import { Icon } from "../../ui/icon";
import { SHADOW_FLOAT } from "../../ui/foundation/atmosphere";
import { type Task } from "../core/protocol/task-model";
import { activeMentionRange, filterMentionCandidates, mentionBotInText } from "../dispatch/composer/mention-model";
import { steerActiveTask } from "../state/governance/rsi";
import { actionError, botById, bots, counts, decideEdgeApproval, submitEdgeDispatch, tasks, templates } from "../state/store";
import { edgeClipboardText, edgeClosing, edgeDeciding, edgeDraft, edgeError, edgeFocusTaskId, edgeFollowUp, edgeIncludeClipboard, edgeNotice, edgeSending, edgeTarget, edgeWorkbenchOpen, pickEdgeApprovalTasks, pickEdgeDoneTasks, pickEdgeRunningTasks, WORKBENCH_W } from "./edge-state";
import { edgePatQuip, flashNotice, PattableStageAvatar } from "./edge-visuals";
import { ApprovalList, BotTargetMenu, DoneList, RunningList } from "./workbench-sections";

const PREFERRED_STARTERS = ["bug", "translate", "research"];

function shortText(s: string, max: number): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * 悬浮工作台纯视图：不直接调用 Window API，方便在测试里独立挂载验证完整交互。
 * 窗口折叠/展开与帧同步由 edge-companion.tsx 负责。
 */
export function EdgeWorkbenchPanel(props: {
  onClose: () => void;
  onOpenMain: () => void;
  onOpenTaskInMain: (taskId: string) => void;
  /** morph 缩放锚点（相对卡片左上角的点坐标，指向胶囊中心） */
  origin?: [number, number];
}) {
  const inputRef = signal<InputRef | null>(null);
  const steerTarget = signal<{ id: string; title: string } | null>(null);
  const steerMode = signal<"steer" | "queue">("steer");
  const botMenuOpen = signal(false);
  const approvalsCollapsed = signal(false);
  const runningCollapsed = signal(false);
  const mentionCaret = signal(0);
  const mentionActiveId = signal<string | null>(null);
  const mentionDismissed = signal(false);
  const origin = props.origin ?? [WORKBENCH_W + 32, 200];
  const pullIn = createMotion({
    enter: {
      spring: { stiffness: 310, damping: 27, mass: 0.85 },
      keyframes: [
        { opacity: 0, scaleX: 0.17, scaleY: 0.26, translateX: 14 },
        { opacity: 1, scaleX: 1, scaleY: 1, translateX: 0 },
      ],
    },
  });
  const contentFade = createMotion({
    enter: { delay: 65, duration: 160, keyframes: [{ opacity: 0 }, { opacity: 1 }] },
  });

  effect(() => {
    if (edgeClosing()) {
      void pullIn.play({
        spring: { stiffness: 380, damping: 32, mass: 0.85 },
        keyframes: [
          { opacity: 1, scaleX: 1, scaleY: 1, translateX: 0 },
          { opacity: 0, scaleX: 0.17, scaleY: 0.26, translateX: 14 },
        ],
      });
    }
  });

  // 默认不读剪贴板、不附带剪贴板；只在用户主动点击附件按钮时读取
  effect(() => {
    edgeIncludeClipboard.set(false);
    const t = setTimeout(() => inputRef()?.focus(), 90);
    cleanup(() => clearTimeout(t));
  });

  const running = () => (runningCollapsed() ? [] : pickEdgeRunningTasks(tasks(), 3));
  const approvals = () => {
    if (approvalsCollapsed()) return [];
    const list = [...pickEdgeApprovalTasks(tasks(), 6)];
    const fid = edgeFocusTaskId();
    if (fid) {
      const idx = list.findIndex((t) => t.id === fid);
      if (idx > 0) {
        const [hit] = list.splice(idx, 1);
        if (hit) list.unshift(hit);
      }
    }
    return list;
  };
  const doneList = () => pickEdgeDoneTasks(tasks(), 4);
  const starters = () => {
    const all = templates();
    const picked = PREFERRED_STARTERS.map((id) => all.find((s) => s.id === id)).filter((s): s is NonNullable<typeof s> => Boolean(s));
    return [...picked, ...all.filter((s) => !picked.some((p) => p.id === s.id))].slice(0, 3);
  };
  const allTargets = () => bots().filter((b) => b.kind !== "router" && b.id !== "router");
  const routerName = () => bots().find((b) => b.kind === "router")?.name ?? "中枢";
  const mentionRange = () => activeMentionRange(edgeDraft(), mentionCaret());
  const mentionCandidates = () => {
    if (!edgeWorkbenchOpen() || mentionDismissed()) return [];
    const m = mentionRange();
    if (!m) return [];
    return filterMentionCandidates(allTargets(), m.query, 8);
  };
  const mentionMenuOpen = () => mentionCandidates().length > 0;
  const activeMentionCandidate = () => {
    const list = mentionCandidates();
    const id = mentionActiveId();
    return list.find((b) => b.id === id) ?? list[0] ?? null;
  };

  const pickMention = (bot: { id: string; name: string }) => {
    const m = activeMentionRange(edgeDraft(), mentionCaret()) ?? { start: 0, end: 0, query: "" };
    const insert = `@${bot.name} `;
    const next = edgeDraft().slice(0, m.start) + insert + edgeDraft().slice(m.end);
    const nextCaret = m.start + insert.length;
    edgeDraft.set(next);
    mentionCaret.set(nextCaret);
    mentionActiveId.set(null);
    mentionDismissed.set(false);
    edgeTarget.set(null);
    botMenuOpen.set(false);
    setTimeout(() => {
      inputRef()?.focus();
      inputRef()?.setSelection(nextCaret, nextCaret);
    }, 30);
  };

  const moveMentionSelection = (delta: number) => {
    const list = mentionCandidates();
    if (list.length === 0) return;
    const curId = activeMentionCandidate()?.id;
    const idx = Math.max(0, list.findIndex((b) => b.id === curId));
    mentionActiveId.set(list[(idx + delta + list.length) % list.length]!.id);
  };

  const targetLabel = () => {
    const id = edgeTarget() ?? mentionBotInText(edgeDraft(), allTargets())?.id ?? null;
    if (!id) return "自动路由 ▾";
    const b = botById(id);
    return b ? `${b.name} ▾` : "自动路由 ▾";
  };

  const readClipboardNow = async () => {
    try {
      const txt = (await Clipboard.readText())?.trim() ?? "";
      if (txt) {
        edgeClipboardText.set(txt);
        edgeIncludeClipboard.set(true);
      } else {
        detachClipboard();
        flashNotice("剪贴板里暂时没有文本");
      }
    } catch {
      flashNotice("暂时读不到剪贴板内容");
    }
  };

  const detachClipboard = () => {
    edgeIncludeClipboard.set(false);
    edgeClipboardText.set("");
  };

  const send = async () => {
    if (mentionMenuOpen()) {
      const b = activeMentionCandidate();
      if (b) pickMention(b);
      return;
    }
    if (edgeSending()) return;
    const q = edgeDraft().trim();
    if (!q) {
      edgeError.set("先写一句要派的话，再回车派出");
      return;
    }
    const st = steerTarget();
    if (st) {
      edgeSending.set(true);
      edgeError.set(null);
      const mode = steerMode();
      try {
        const res = await steerActiveTask(st.id, q, mode);
        edgeDraft.set("");
        steerTarget.set(null);
        flashNotice(mode === "queue"
          ? (res.dispatched ? "当前已空闲，已直接派出" : "已排队，当前这单跑完自动接着交代")
          : "已中止原执行并重开，已把已抓材料带到新任务");
      } catch (e) {
        edgeError.set(e instanceof Error && e.message ? e.message : "插话失败，请检查连接");
      } finally {
        edgeSending.set(false);
      }
      return;
    }
    const effectiveBotId = edgeTarget() ?? mentionBotInText(q, allTargets())?.id ?? null;
    botMenuOpen.set(false);
    edgeSending.set(true);
    edgeError.set(null);
    try {
      await submitEdgeDispatch(
        q,
        effectiveBotId,
        edgeIncludeClipboard() ? edgeClipboardText() : undefined,
        edgeFollowUp()?.contextId ?? null,
      );
      edgeDraft.set("");
      edgeFollowUp.set(null);
      detachClipboard();
      flashNotice("已派出，专员已在后台接手");
    } catch (e) {
      edgeError.set(e instanceof Error && e.message ? e.message : "派出失败，请检查本机服务连接");
    } finally {
      edgeSending.set(false);
    }
  };

  const decideOne = async (taskId: string, allow: boolean) => {
    if (edgeDeciding()[taskId] !== undefined) return;
    edgeError.set(null);
    edgeDeciding.update((m) => ({ ...m, [taskId]: allow }));
    const ok = await decideEdgeApproval(taskId, allow);
    edgeDeciding.update((m) => {
      const next = { ...m };
      delete next[taskId];
      return next;
    });
    if (ok) {
      flashNotice(allow ? "已批准，任务继续执行" : "已拒绝该操作");
      if (edgeFocusTaskId() === taskId) edgeFocusTaskId.set(null);
    } else {
      edgeError.set(actionError() ?? "审批未提交成功，请点开详情处理");
    }
  };

  const startFollowUp = (t: Task) => {
    edgeError.set(null);
    steerTarget.set(null);
    edgeFollowUp.set({ contextId: t.contextId ?? t.id, botId: t.botId, title: shortText(t.customTitle || t.title || "上次任务", 14) });
    setTimeout(() => inputRef()?.focus(), 40);
  };

  const startSteer = (t: Task, mode: "steer" | "queue") => {
    edgeError.set(null);
    edgeFollowUp.set(null);
    steerTarget.set({ id: t.id, title: shortText(t.customTitle || t.title || "在跑任务", 14) });
    steerMode.set(mode);
    setTimeout(() => inputRef()?.focus(), 40);
  };

  return (
    <View
      testID="edge-workbench"
      class="h-full w-full flex-col overflow-hidden rounded-sheet border border-border bg-popover"
      style={{ ...pullIn.style, transformOrigin: origin, boxShadow: SHADOW_FLOAT, borderCurve: "continuous" }}
      captureKeys={mentionMenuOpen() ? ["up", "down", "escape"] : "none"}
      onKeyDown={(e) => {
        if (e.isComposing) return;
        if (mentionMenuOpen()) {
          if (e.key === "ArrowDown") {
            moveMentionSelection(1);
            return;
          }
          if (e.key === "ArrowUp") {
            moveMentionSelection(-1);
            return;
          }
        }
        if (e.key === "Escape") {
          if (mentionMenuOpen()) {
            mentionDismissed.set(true);
            return;
          }
          if (botMenuOpen()) botMenuOpen.set(false);
          else props.onClose();
        }
      }}
    >
      {/* 顶栏：状态玩偶 + 名称 + 可折叠分组徽标 + 关闭 */}
      <View class="flex-row items-center justify-between gap-2 px-4 pt-3.5 pb-2.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
          <PattableStageAvatar pixelSize={28} />
          <Text class="truncate text-body font-semibold text-foreground">{routerName()}</Text>
          <If when={counts().approval > 0}>
            <BaseButton testID="edge-wb-badge-approval" accessibilityLabel="展开或收起待批准任务" onPress={() => approvalsCollapsed.set(!approvalsCollapsed())} class="h-6 flex-row items-center rounded-md bg-approval/10 px-2">
              <Text class="text-caption font-medium text-approval">{`${counts().approval} 待批`}</Text>
            </BaseButton>
          </If>
          <If when={counts().running > 0}>
            <BaseButton testID="edge-wb-badge-running" accessibilityLabel="展开或收起正在跑的任务" onPress={() => runningCollapsed.set(!runningCollapsed())} class="h-6 flex-row items-center rounded-md bg-secondary px-2">
              <Text class="text-caption text-muted-foreground">{`${counts().running} 在跑`}</Text>
            </BaseButton>
          </If>
        </View>
        <BaseButton testID="edge-close-btn" accessibilityLabel="收起工作台" onPress={() => props.onClose()} class="flex-row size-7 shrink-0 items-center justify-center rounded-md hover:bg-secondary">
          <Icon name="breeze-x" class="size-3.5 tint-muted-foreground" />
        </BaseButton>
      </View>

      {/* 输入区与起手式（常驻不滚） */}
      <View class="flex-col px-4" style={contentFade.style}>
        <If when={edgePatQuip() !== null}>
          <View class="mb-2 self-start rounded-md bg-secondary px-2.5 py-1">
            <Text testID="edge-pat-quip" class="text-caption text-muted-foreground">{edgePatQuip() ?? ""}</Text>
          </View>
        </If>
        <If when={edgeNotice() !== null}>
          <View testID="edge-notice" class="mb-2 rounded-md bg-secondary px-2.5 py-1.5">
            <Text class="text-caption font-medium text-foreground">{edgeNotice() ?? ""}</Text>
          </View>
        </If>
        <If when={edgeError() !== null}>
          <View testID="edge-error" class="mb-2 rounded-md bg-destructive/10 px-2.5 py-1.5">
            <Text class="text-caption text-destructive">{edgeError() ?? ""}</Text>
          </View>
        </If>

        <If when={edgeFollowUp() !== null}>
          <View class="mb-2 flex-row items-center justify-between rounded-md bg-secondary px-2.5 py-1.5">
            <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">{`追问：${edgeFollowUp()?.title ?? ""}`}</Text>
            <BaseButton testID="edge-followup-clear" accessibilityLabel="取消追问上下文" onPress={() => edgeFollowUp.set(null)} class="ml-2 size-5 flex-row items-center justify-center rounded-sm hover:bg-card">
              <Icon name="breeze-x" class="size-3 tint-muted-foreground" />
            </BaseButton>
          </View>
        </If>

        <If when={steerTarget() !== null}>
          <View testID="edge-steer-banner" class="mb-2 flex-col gap-1.5 rounded-md bg-secondary px-2.5 py-1.5">
            <View class="flex-row items-center justify-between">
              <Text class="min-w-0 flex-1 truncate text-caption text-foreground">{steerTarget()?.title ?? ""}</Text>
              <BaseButton testID="edge-steer-clear" accessibilityLabel="取消插话目标" onPress={() => steerTarget.set(null)} class="ml-2 size-5 flex-row items-center justify-center rounded-sm hover:bg-card">
                <Icon name="breeze-x" class="size-3 tint-muted-foreground" />
              </BaseButton>
            </View>
            <View class="flex-row items-center gap-1.5">
              <BaseButton testID="edge-steer-mode-now" onPress={() => steerMode.set("steer")} class={`h-6 flex-row items-center justify-center rounded-md px-2 ${steerMode() === "steer" ? "bg-card" : "bg-transparent"}`}>
                <Text class={`text-caption ${steerMode() === "steer" ? "font-medium text-foreground" : "text-muted-foreground"}`}>中止重开</Text>
              </BaseButton>
              <BaseButton testID="edge-steer-mode-queue" onPress={() => steerMode.set("queue")} class={`h-6 flex-row items-center justify-center rounded-md px-2 ${steerMode() === "queue" ? "bg-card" : "bg-transparent"}`}>
                <Text class={`text-caption ${steerMode() === "queue" ? "font-medium text-foreground" : "text-muted-foreground"}`}>排队等它跑完</Text>
              </BaseButton>
            </View>
          </View>
        </If>

        <View class="rounded-lg border border-border bg-card px-3 pt-2.5 pb-2.5">
          <Input
            ref={inputRef}
            testID="edge-input"
            value={edgeDraft()}
            placeholder={steerTarget() ? (steerMode() === "steer" ? "输入调整方向，立即带已抓材料接管…" : "输入补充要求，当前这单跑完自动接着干…") : edgeFollowUp() ? "接着上一句问，比如：再精简成三条…" : "说一句话派活，@ 可点名专员…"}
            onChange={({ value }) => {
              const prevLen = edgeDraft().length;
              const prevCaret = mentionCaret();
              edgeDraft.set(value);
              if (value.length !== prevLen) mentionCaret.set(Math.max(0, Math.min(value.length, prevCaret + (value.length - prevLen))));
              if (mentionDismissed()) mentionDismissed.set(false);
              if (edgeError()) edgeError.set(null);
              if (botMenuOpen()) botMenuOpen.set(false);
            }}
            onSelectionChange={({ start }) => mentionCaret.set(start)}
            onSubmit={() => void send()}
            submitBehavior="submit"
            returnKeyType="send"
            class="min-h-[40px] w-full bg-transparent text-small leading-[1.5] text-foreground placeholder:text-faint"
          />
          <View class="mt-2 flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <BaseButton testID="edge-target-picker" accessibilityLabel="选择执行专员" onPress={() => botMenuOpen.set(!botMenuOpen())} class={`h-7 flex-row items-center rounded-md px-2 ${edgeTarget() === null ? "bg-secondary" : "bg-accent"}`}>
                <Text class="text-caption font-medium text-foreground">{targetLabel()}</Text>
              </BaseButton>
              <If when={edgeIncludeClipboard() && edgeClipboardText().trim().length > 0}>
                <View testID="edge-clipboard-chip" class="h-7 max-w-[210px] flex-row items-center gap-1 rounded-md bg-secondary pl-2 pr-1">
                  <Icon name="copy" class="size-3 shrink-0 tint-muted-foreground" />
                  <Text class="min-w-0 flex-1 truncate text-caption text-foreground">{shortText(edgeClipboardText().replace(/\s+/g, " "), 12)}</Text>
                  <BaseButton testID="edge-clipboard-remove" accessibilityLabel="移除剪贴板附件" onPress={detachClipboard} class="size-5 shrink-0 flex-row items-center justify-center rounded-sm hover:bg-card">
                    <Icon name="breeze-x" class="size-3 tint-muted-foreground" />
                  </BaseButton>
                </View>
              </If>
              <If when={!(edgeIncludeClipboard() && edgeClipboardText().trim().length > 0)}>
                <BaseButton testID="edge-clipboard-pick" accessibilityLabel="附加剪贴板文本" onPress={() => void readClipboardNow()} class="h-7 flex-row items-center rounded-md px-1.5 hover:bg-secondary">
                  <Icon name="copy" class="size-3.5 tint-muted-foreground" />
                </BaseButton>
              </If>
            </View>
            <Button testID="edge-send-btn" variant="primary" size="sm" label={edgeSending() ? "派出中…" : "派出"} disabled={edgeSending()} onPress={() => void send()} />
          </View>
        </View>

        <If when={mentionMenuOpen()}>
          <View testID="edge-mention-menu" class="mt-2 flex-col rounded-md border border-border bg-card p-1.5">
            <View class="mb-1 flex-row items-center justify-between px-2 pt-0.5">
              <Text class="text-caption text-muted-foreground">点名专员</Text>
              <Text class="text-caption text-faint">回车填入 · Esc 收起</Text>
            </View>
            <Scroll class="max-h-[216px]">
              <Each of={mentionCandidates()} key={(b) => b.id}>
                {(b) => {
                  const active = () => activeMentionCandidate()?.id === b().id;
                  return (
                    <BaseButton testID={`edge-mention-${b().id}`} accessibilityLabel={`点名 ${b().name}`} onPress={() => pickMention(b())} class={`mb-0.5 w-full flex-row items-center gap-2.5 rounded-md px-2 py-1.5 ${active() ? "bg-secondary" : "bg-transparent"}`}>
                      <BotAvatar botId={b().id} name={b().name} hue={b().hue ?? 0} mood="idle" pixelSize={22} />
                      <Text class="text-small font-medium text-foreground">{b().name}</Text>
                      <Text class="ml-auto text-caption text-muted-foreground">{b().role}</Text>
                    </BaseButton>
                  );
                }}
              </Each>
            </Scroll>
          </View>
        </If>

        <If when={starters().length > 0}>
          <View class="mt-2.5 mb-1 flex-row flex-wrap items-center gap-1.5">
            <Each of={starters()} key={(s) => s.id}>
              {(s) => (
                <BaseButton testID={`edge-starter-${s().id}`} accessibilityLabel={`起手式：${s().label}`} onPress={() => { edgeDraft.set(s().prompt); edgeFollowUp.set(null); inputRef()?.focus(); }} class="h-7 flex-row items-center rounded-md border border-border/70 bg-card px-2.5 hover:bg-secondary">
                  <Text class="text-caption text-muted-foreground">{s().label}</Text>
                </BaseButton>
              )}
            </Each>
          </View>
        </If>
      </View>

      {/* 滚动区：拍板 → 在跑 → 最近完成 */}
      <Scroll testID="edge-scroll" class="min-h-0 flex-1 px-4">
        <ApprovalList items={approvals} onDecide={(id, allow) => void decideOne(id, allow)} onOpenDetail={props.onOpenTaskInMain} />
        <RunningList items={running} onOpenDetail={props.onOpenTaskInMain} onSteer={startSteer} />
        <DoneList items={doneList} onOpenDetail={props.onOpenTaskInMain} onFollowUp={startFollowUp} onOpenMain={props.onOpenMain} />
        <View class="flex-row items-center justify-between px-0.5 pt-2.5 pb-3">
          <Text class="text-caption text-faint">↵ 派出 · @ 点名 · Esc 收起</Text>
          <BaseButton testID="edge-open-main-btn" onPress={() => props.onOpenMain()} class="flex-row items-center rounded-md px-1 py-0.5 hover:bg-secondary">
            <Text class="text-caption text-muted-foreground">主窗口 ›</Text>
          </BaseButton>
        </View>
      </Scroll>

      <BotTargetMenu open={botMenuOpen} targets={allTargets} onClose={() => botMenuOpen.set(false)} />
    </View>
  );
}
