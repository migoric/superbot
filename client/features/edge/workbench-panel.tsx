/** 右缘悬浮工作台纯视图：A 胶囊点开后的卡片内拍板、快捷派活与在跑插话 */

import xSvg from "../../assets/icons/breeze-x.svg";
import copySvg from "../../assets/icons/copy.svg";
import zapSvg from "../../assets/icons/zap.svg";
import { BotAvatar } from "../../ui/brand/avatar";
import { SHADOW_FLOAT } from "../../ui/foundation/atmosphere";
import { type Task } from "../core/protocol/task-model";
import { activeMentionRange, filterMentionCandidates, mentionBotInText } from "../dispatch/composer/mention-model";
import { steerActiveTask } from "../state/governance/rsi";
import { actionError, botById, bots, counts, decideEdgeApproval, openSettings, submitEdgeDispatch, tasks, templates } from "../state/store";
import { approvalSummary, doneSummaryText, edgeClipboardText, edgeClosing, edgeDeciding, edgeDraft, edgeError, edgeFocusTaskId, edgeFollowUp, edgeIncludeClipboard, edgeNotice, edgeSending, edgeTarget, edgeWorkbenchOpen, pickEdgeDoneTasks, pickEdgeRunningTasks, runningStepText, taskProgressRatio, WORKBENCH_W, pickEdgeApprovalTasks } from "./edge-state";
import { edgePatQuip, flashNotice, MiniRing, PattableStageAvatar, TIcon } from "./edge-visuals";
import { cleanup, Clipboard, createMotion, effect, Scroll, signal, Text, View, type InputRef } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Window } from "nsh/desktop";

/**
 * 悬浮工作台纯视图（A 胶囊点开后的 B 卡片内拍板 + 派活 + 在跑进度）：
 * 不直接调用 Window API，方便在测试里独立挂载验证完整交互。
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
  const steerMode = signal<'steer' | 'queue'>('steer');
  const botMenuOpen = signal(false);
  const moreOpen = signal(false);
  const mentionCaret = signal(0);
  const mentionActiveId = signal<string | null>(null);
  const mentionDismissed = signal(false);
  const origin = props.origin ?? [WORKBENCH_W + 32, 200];
  // 连续形变：缩放原点锚在胶囊中心；所有通道同一弹簧时间轴同步起停
  const pullIn = createMotion({
    enter: {
      spring: { stiffness: 310, damping: 27, mass: 0.85 },
      keyframes: [
        { opacity: 0, scaleX: 0.17, scaleY: 0.26, translateX: 14 },
        { opacity: 1, scaleX: 1, scaleY: 1, translateX: 0 },
      ],
    },
  });
  // 内容层只做纯透明度淡入（不做位移，避免文字和外框不同步）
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

  effect(() => {
    void Clipboard.readText()
      .then((txt) => edgeClipboardText.set(txt ?? ""))
      .catch(() => {});
    const t = setTimeout(() => inputRef()?.focus(), 90);
    cleanup(() => clearTimeout(t));
  });

  const running = () => pickEdgeRunningTasks(tasks(), 3);
  const approvals = () => {
    const list = [...pickEdgeApprovalTasks(tasks(), 6)];
    const fid = edgeFocusTaskId();
    if (fid) {
      const idx = list.findIndex((t) => t.id === fid);
      if (idx > 0) {
        const [hit] = list.splice(idx, 1);
        list.unshift(hit);
      }
    }
    return list;
  };
  const doneList = () => pickEdgeDoneTasks(tasks(), 2);
  const starters = () => templates().slice(0, 3);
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
    edgeTarget.set(null); // 清掉旧的胶囊手动指定，避免旧 botId 覆盖文本里的 @点名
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
    const nextIdx = (idx + delta + list.length) % list.length;
    mentionActiveId.set(list[nextIdx]!.id);
  };

  const targetLabel = () => {
    const id = edgeTarget() ?? mentionBotInText(edgeDraft(), allTargets())?.id ?? null;
    if (!id) return "✦ 自动路由 ▾";
    const b = botById(id);
    return b ? `${b.name} ▾` : "✦ 自动路由 ▾";
  };

  const readClipboardNow = async () => {
    try {
      const txt = await Clipboard.readText();
      edgeClipboardText.set(txt ?? "");
      if (txt && txt.trim()) {
        edgeIncludeClipboard.set(true);
      } else {
        flashNotice("剪贴板里暂时没有文本");
      }
    } catch {
      flashNotice("暂时读不到剪贴板内容");
    }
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
          ? (res.dispatched ? "当前已空闲，已直接派出 ✓" : "已排队 ✓ 当前这单跑完自动接着交代")
          : "已中止原执行并重开 ✓ 已把已抓材料带到新任务");
      } catch (e) {
        edgeError.set(e instanceof Error && e.message ? e.message : "插话失败，请检查连接");
      } finally {
        edgeSending.set(false);
      }
      return;
    }
    const effectiveBotId = edgeTarget() ?? mentionBotInText(q, allTargets())?.id ?? null;
    botMenuOpen.set(false);
    moreOpen.set(false);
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
      flashNotice("已派出 ✓ 专员已在后台接手");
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
      flashNotice(allow ? "已批准 ✓ 任务继续执行" : "已拒绝该操作");
      if (edgeFocusTaskId() === taskId) edgeFocusTaskId.set(null);
    } else {
      edgeError.set(actionError() ?? "审批未提交成功，请点开详情处理");
    }
  };

  const startFollowUp = (t: Task) => {
    edgeError.set(null);
    steerTarget.set(null);
    const rawTitle = t.customTitle || t.title || "上次任务";
    edgeFollowUp.set({
      contextId: t.contextId ?? t.id,
      botId: t.botId,
      title: rawTitle.length > 14 ? `${rawTitle.slice(0, 14)}…` : rawTitle,
    });
    setTimeout(() => inputRef()?.focus(), 40);
  };

  const startSteer = (t: Task, mode: "steer" | "queue") => {
    edgeError.set(null);
    edgeFollowUp.set(null);
    const rawTitle = t.customTitle || t.title || "在跑任务";
    steerTarget.set({ id: t.id, title: rawTitle.length > 14 ? `${rawTitle.slice(0, 14)}…` : rawTitle });
    steerMode.set(mode);
    setTimeout(() => inputRef()?.focus(), 40);
  };

  return (
    <View
      testID="edge-workbench"
      class="h-full w-full flex-col overflow-hidden rounded-[24px] border border-[#2f5545] bg-[#13211b]"
      style={{ ...pullIn.style, transformOrigin: origin, boxShadow: SHADOW_FLOAT }}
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
          else if (moreOpen()) moreOpen.set(false);
          else props.onClose();
        }
      }}
    >
      {/* 头部：品牌 + 状态感知副文案 + 更多/关闭 */}
      <View class="flex-row items-center justify-between px-5 pt-4 pb-3">
        <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
          <PattableStageAvatar pixelSize={36} />
          <View class="min-w-0 flex-col gap-0.5">
            <Text class="truncate text-subhead font-bold text-[#f0faf5]">{routerName()} · 小助手</Text>
            <Text class="text-caption text-[#86a596]">
              {counts().running === 0 && counts().approval === 0
                ? "小憩中 · 有活随时叫醒我"
                : `${counts().running} 个在跑 · ${counts().approval} 个待批`}
            </Text>
          </View>
        </View>
        <View class="flex-row items-center gap-1.5">
          <BaseButton
            testID="edge-more-btn"
            accessibilityLabel="更多选项"
            onPress={() => {
              botMenuOpen.set(false);
              moreOpen.set(!moreOpen());
            }}
            class="flex-row size-7 items-center justify-center rounded-full hover:bg-[#1e352b]"
          >
            <Text class="text-body font-bold text-[#9ec0b1]">⋯</Text>
          </BaseButton>
          <BaseButton
            testID="edge-close-btn"
            accessibilityLabel="收起工作台"
            onPress={() => props.onClose()}
            class="flex-row size-7 items-center justify-center rounded-full bg-[#1c3027] hover:bg-[#264538]"
          >
            <TIcon src={xSvg} color="#b7d4c6" size={14} />
          </BaseButton>
        </View>
      </View>

      {/* 轻提示与错误（按需出现，不常驻占位） */}
      {/* 拍一拍玩偶的小气泡（自动消失，不挤布局） */}
      <If when={edgePatQuip() !== null}>
        <View class="mx-5 mb-2 self-start rounded-full border border-[#2d5b48] bg-[#193629] px-2.5 py-1">
          <Text testID="edge-pat-quip" class="text-caption font-medium text-[#8df0c4]">{edgePatQuip() ?? ""}</Text>
        </View>
      </If>

      <If when={edgeNotice() !== null}>
        <View testID="edge-notice" class="mx-5 mb-2 rounded-xl bg-[#1a352a] px-3 py-1.5">
          <Text class="text-caption font-medium text-[#6ee7b7]">{edgeNotice() ?? ""}</Text>
        </View>
      </If>
      <If when={edgeError() !== null}>
        <View testID="edge-error" class="mx-5 mb-2 rounded-xl bg-[#3a2218] px-3 py-1.5">
          <Text class="text-caption font-medium text-[#fdba74]">{edgeError() ?? ""}</Text>
        </View>
      </If>

      <View class="min-h-0 flex-1 flex-col px-5" style={contentFade.style}>
        {/* 追问上下文条 */}
        <If when={edgeFollowUp() !== null}>
          <View class="mb-2 flex-row items-center justify-between rounded-lg bg-[#1a362a] px-2.5 py-1.5">
            <Text class="min-w-0 flex-1 truncate text-caption text-[#8df0c4]">
              {`↳ 追问：${edgeFollowUp()?.title ?? ""}`}
            </Text>
            <BaseButton
              testID="edge-followup-clear"
              accessibilityLabel="取消追问上下文"
              onPress={() => edgeFollowUp.set(null)}
              class="flex-row items-center justify-center ml-2 px-1 text-caption text-[#8fb3a2]"
            >
              <Text class="text-caption text-[#9ec0b1]">✕</Text>
            </BaseButton>
          </View>
        </If>

        {/* 在跑任务插话/排队条 */}
        <If when={steerTarget() !== null}>
          <View testID="edge-steer-banner" class="mb-2 flex-col gap-1.5 rounded-lg bg-[#1a362a] px-2.5 py-1.5">
            <View class="flex-row items-center justify-between">
              <Text class="min-w-0 flex-1 truncate text-caption text-[#8df0c4]">
                {`⚡ ${steerTarget()?.title ?? ""}`}
              </Text>
              <BaseButton
                testID="edge-steer-clear"
                accessibilityLabel="取消插话目标"
                onPress={() => steerTarget.set(null)}
                class="flex-row items-center justify-center ml-2 px-1"
              >
                <Text class="text-caption text-[#9ec0b1]">✕</Text>
              </BaseButton>
            </View>
            <View class="flex-row items-center gap-1.5">
              <BaseButton
                testID="edge-steer-mode-now"
                onPress={() => steerMode.set("steer")}
                class={`flex-row items-center justify-center rounded-md px-2 py-0.5 ${steerMode() === "steer" ? "bg-[#2b5947]" : "bg-transparent"}`}
              >
                <Text class={`text-caption ${steerMode() === "steer" ? "text-[#8df0c4]" : "text-[#8fb3a2]"}`}>中止重开</Text>
              </BaseButton>
              <BaseButton
                testID="edge-steer-mode-queue"
                onPress={() => steerMode.set("queue")}
                class={`flex-row items-center justify-center rounded-md px-2 py-0.5 ${steerMode() === "queue" ? "bg-[#2b5947]" : "bg-transparent"}`}
              >
                <Text class={`text-caption ${steerMode() === "queue" ? "text-[#8df0c4]" : "text-[#8fb3a2]"}`}>排队等它跑完</Text>
              </BaseButton>
            </View>
          </View>
        </If>

        {/* 输入框（主角） */}
        <View class="rounded-2xl border border-[#3b7059] bg-[#0c1612] px-3.5 pt-2.5 pb-2.5">
          <Input
            ref={inputRef}
            testID="edge-input"
            value={edgeDraft()}
            placeholder={steerTarget() ? (steerMode() === "steer" ? "输入调整方向，立即带已抓材料接管…" : "输入补充要求，当前这单跑完自动接着干…") : edgeFollowUp() ? "接着上一句问，比如：再精简成三条…" : "说一句话派活，@ 可点名专员…"}
            onChange={({ value }) => {
              const prevLen = edgeDraft().length;
              const prevCaret = mentionCaret();
              edgeDraft.set(value);
              if (value.length !== prevLen) {
                mentionCaret.set(Math.max(0, Math.min(value.length, prevCaret + (value.length - prevLen))));
              }
              if (mentionDismissed()) mentionDismissed.set(false);
              if (edgeError()) edgeError.set(null);
              if (botMenuOpen()) botMenuOpen.set(false);
            }}
            onSelectionChange={({ start }) => mentionCaret.set(start)}
            onSubmit={() => void send()}
            submitBehavior="submit"
            returnKeyType="send"
            class="min-h-[36px] w-full bg-transparent text-small leading-[1.5] text-[#ecf7f1] placeholder:text-[#6e8c7e]"
          />
          <View class="mt-2 flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <BaseButton
                testID="edge-target-picker"
                accessibilityLabel="选择执行专员"
                onPress={() => {
                  moreOpen.set(false);
                  botMenuOpen.set(!botMenuOpen());
                }}
                class={`justify-center flex-row items-center rounded-lg px-2.5 py-1 ${
                  edgeTarget() === null ? "bg-[#1a3328]" : "bg-[#1e4738]"
                }`}
              >
                <Text class={`text-caption font-medium ${edgeTarget() === null ? "text-[#bfe6d4]" : "text-[#6ee7b7]"}`}>
                  {targetLabel()}
                </Text>
              </BaseButton>

              <If when={edgeClipboardText().trim().length > 0}>
                <BaseButton
                  testID="edge-clipboard-chip"
                  accessibilityLabel="切换是否附带剪贴板文本"
                  onPress={() => edgeIncludeClipboard.set(!edgeIncludeClipboard())}
                  class={`justify-center max-w-[160px] flex-row items-center gap-1 rounded-lg px-2 py-1 ${
                    edgeIncludeClipboard() ? "bg-[#1e3a2f]" : "bg-[#16241e]"
                  }`}
                >
                  <TIcon src={copySvg} color="#9ec0b1" size={11} />
                  <Text class="truncate text-caption text-[#c4e0d2]">
                    {`${edgeClipboardText().trim().length} 字${edgeIncludeClipboard() ? " ✓" : "（不带）"}`}
                  </Text>
                </BaseButton>
              </If>
              <If when={edgeClipboardText().trim().length === 0}>
                <BaseButton
                  testID="edge-clipboard-pick"
                  accessibilityLabel="读取剪贴板作为上下文"
                  onPress={() => void readClipboardNow()}
                  class="flex-row items-center justify-center rounded-lg px-1.5 py-1"
                >
                  <Text class="text-caption text-[#6f8e7f]">＋ 剪贴板</Text>
                </BaseButton>
              </If>
            </View>

            <BaseButton
              testID="edge-send-btn"
              accessibilityLabel="派出任务"
              onPress={() => void send()}
              class={`flex-row size-8 shrink-0 items-center justify-center rounded-full ${
                edgeSending() ? "bg-[#28654d]" : "bg-[#34d399]"
              }`}
            >
              <TIcon src={zapSvg} color="#042017" size={14} />
            </BaseButton>
          </View>
        </View>

        {/* @ 点名专员候选下拉：跟随输入框下方，点击或回车填入 @名字 */}
        <If when={mentionMenuOpen()}>
          <View
            testID="edge-mention-menu"
            class="mt-2 flex-col rounded-xl border border-[#3d6e5b] bg-[#162820] p-1.5"
          >
            <View class="mb-1 flex-row items-center justify-between px-2 pt-0.5">
              <Text class="text-caption text-[#8fb3a2]">点名专员</Text>
              <Text class="text-caption text-[#6f8e7f]">回车填入 · Esc 收起</Text>
            </View>
            <Scroll class="max-h-[216px]">
              <Each of={mentionCandidates()} key={(b) => b.id}>
                {(b) => {
                  const active = () => activeMentionCandidate()?.id === b().id;
                  return (
                    <BaseButton
                      testID={`edge-mention-${b().id}`}
                      accessibilityLabel={`点名 ${b().name}`}
                      onPress={() => pickMention(b())}
                      class={`mb-0.5 w-full flex-row items-center gap-2.5 rounded-lg px-2 py-1.5 ${
                        active() ? "bg-[#214536]" : "bg-transparent"
                      }`}
                    >
                      <BotAvatar botId={b().id} name={b().name} hue={b().hue ?? 0} mood="idle" pixelSize={22} />
                      <Text class={`text-small ${active() ? "font-semibold text-[#e8f7ef]" : "text-[#d6ebe0]"}`}>
                        {b().name}
                      </Text>
                      <Text class="ml-auto text-caption text-[#8fb3a2]">{b().role}</Text>
                    </BaseButton>
                  );
                }}
              </Each>
            </Scroll>
          </View>
        </If>

        {/* 下方滚动区：按需出现的分区 + 最近完成 + 起手式 */}
        <Scroll testID="edge-scroll" class="min-h-0 flex-1">
          <If
            when={running().length > 0 || approvals().length > 0}
            else={
              <Text class="mt-3 text-caption text-[#6f8e7f]">此刻没有正在跑或待拍板的任务，清净。</Text>
            }
          >
            <View class="mt-3" />
          </If>

          <If when={running().length > 0}>
            <View class="mt-2">
              <View class="mb-1.5 flex-row items-center justify-between">
                <Text class="text-caption text-[#8ba99b]">正在跑</Text>
                <Text class="text-caption text-[#6f8e7f]">{`${counts().running} 项`}</Text>
              </View>
              <Each of={running()} key={(t) => t.id}>
                {(task) => {
                  const ratio = () => taskProgressRatio(task());
                  const bot = () => botById(task().botId);
                  return (
                    <View class="mb-1.5 flex-col gap-1">
                    <BaseButton
                      testID={`edge-running-${task().id}`}
                      accessibilityLabel={`查看正在运行的任务 ${task().customTitle || task().title}`}
                      onPress={() => props.onOpenTaskInMain(task().id)}
                      class="items-center w-full flex-col rounded-lg border border-[#22362d] bg-[#16241e] px-3 py-2.5 text-left"
                    >
                      <View class="w-full flex-row items-center gap-2.5">
                        <BotAvatar
                          botId={task().botId}
                          name={bot()?.name}
                          hue={bot()?.hue ?? 0}
                          mood={task().state === "queued" ? "idle" : "working"}
                          pixelSize={30}
                        />
                        <View class="min-w-0 flex-1 flex-col">
                          <View class="w-full flex-row items-center justify-between gap-2">
                            <Text class="min-w-0 flex-1 truncate text-small font-medium text-[#e3ece7]">
                              {task().customTitle || task().title}
                            </Text>
                            <View class="shrink-0 flex-row items-center gap-1.5">
                              <If
                                when={task().state === "running"}
                                else={<View class="size-2 rounded-full border border-[#5f7d6f]" />}
                              >
                                <MiniRing />
                              </If>
                              <Text class="text-caption text-[#9ab8aa]">
                                {task().state === "queued" ? "排队中" : "执行中"}
                              </Text>
                            </View>
                          </View>
                          <Text class="mt-1 w-full truncate text-caption text-[#7f998d]">
                            {`${bot()?.name ?? "专员"} · ${runningStepText(task())}`}
                          </Text>
                          <If when={ratio() !== null}>
                            <View class="mt-1.5 h-[2px] w-full origin-left overflow-hidden rounded-full bg-[#21382e]">
                              <View
                                class="h-full w-full origin-left rounded-full bg-[#86bfa4] transition-transform duration-500"
                                style={{ scale: [ratio() ?? 0, 1] }}
                              />
                            </View>
                          </If>
                        </View>
                      </View>
                    </BaseButton>
                    <View class="flex-row items-center justify-end gap-2 px-1">
                      <BaseButton
                        testID={`edge-queue-btn-${task().id}`}
                        accessibilityLabel="给这个任务排队补充要求"
                        onPress={() => startSteer(task(), "queue")}
                        class="flex-row items-center justify-center rounded-md px-2 py-0.5 hover:bg-[#1e362c]"
                      >
                        <Text class="text-caption text-[#8fb3a2]">排队交代</Text>
                      </BaseButton>
                      <BaseButton
                        testID={`edge-steer-btn-${task().id}`}
                        accessibilityLabel="立即插话接管这个任务"
                        onPress={() => startSteer(task(), "steer")}
                        class="flex-row items-center justify-center rounded-md bg-[#1d3b30] px-2 py-0.5"
                      >
                        <Text class="text-caption font-medium text-[#8df0c4]">⚡ 插话接管</Text>
                      </BaseButton>
                    </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <If when={approvals().length > 0}>
            <View class="mt-2">
              <View class="mb-1.5 flex-row items-center justify-between">
                <Text class="text-caption font-semibold text-[#d6c39a]">等你拍板</Text>
                <Text class="text-caption font-bold text-[#fbbf24]">{`${counts().approval} 条待处理`}</Text>
              </View>
              <Each of={approvals()} key={(t) => t.id}>
                {(task) => {
                  const info = () => approvalSummary(task());
                  const busy = () => edgeDeciding()[task().id] !== undefined;
                  const highlighted = () => edgeFocusTaskId() === task().id;
                  return (
                    <View
                      testID={`edge-approval-${task().id}`}
                      class={`mb-2 flex-col rounded-2xl bg-[#2c2516] px-3 py-2.5 ${
                        highlighted() ? "border-2 border-[#fbbf24]" : "border border-[#5c4822]"
                      }`}
                    >
                      <Text class="truncate text-small font-bold text-[#fde68a]">{info().title}</Text>
                      <Text class="mt-0.5 truncate text-caption text-[#cbb78e]">
                        {`${botById(task().botId)?.name ?? "专员"} · ${info().sub}`}
                      </Text>
                      <View class="mt-2 flex-row items-center gap-2">
                        <BaseButton
                          testID={`edge-reject-${task().id}`}
                          accessibilityLabel="拒绝此操作"
                          disabled={busy()}
                          onPress={() => void decideOne(task().id, false)}
                          class="flex-row items-center justify-center rounded-lg bg-[#3a3324] px-3 py-1.5"
                        >
                          <Text class="text-caption font-semibold text-[#e6d7b5]">
                            {busy() && edgeDeciding()[task().id] === false ? "提交中" : "拒绝"}
                          </Text>
                        </BaseButton>
                        <BaseButton
                          testID={`edge-approve-${task().id}`}
                          accessibilityLabel="批准执行"
                          disabled={busy()}
                          onPress={() => void decideOne(task().id, true)}
                          class="flex-row items-center justify-center rounded-lg bg-[#34d399] px-3 py-1.5"
                        >
                          <Text class="text-caption font-bold text-[#042017]">
                            {busy() && edgeDeciding()[task().id] === true ? "批准中…" : "批准执行 ✓"}
                          </Text>
                        </BaseButton>
                        <BaseButton
                          testID={`edge-detail-${task().id}`}
                          accessibilityLabel="查看完整详情"
                          onPress={() => props.onOpenTaskInMain(task().id)}
                          class="flex-row items-center justify-center ml-auto px-1.5 py-1"
                        >
                          <Text class="text-caption text-[#cbb78e]">详情</Text>
                        </BaseButton>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <If when={doneList().length > 0}>
            <View class="mt-3">
              <View class="mb-1.5 flex-row items-center justify-between">
                <Text class="text-caption font-semibold text-[#9ab8aa]">最近完成</Text>
                <BaseButton testID="edge-done-more" onPress={() => props.onOpenMain()} class="flex-row items-center justify-center px-1">
                  <Text class="text-caption text-[#8fb3a2]">全部 →</Text>
                </BaseButton>
              </View>
              <Each of={doneList()} key={(t) => t.id}>
                {(task) => (
                  <View
                    testID={`edge-done-${task().id}`}
                    class="mb-1.5 flex-col rounded-xl border border-[#203d31] bg-[#162820] px-3 py-2"
                  >
                    <View class="w-full flex-row items-center justify-between gap-2">
                      <BaseButton
                        onPress={() => props.onOpenTaskInMain(task().id)}
                        class="flex-row items-center min-w-0 flex-1"
                      >
                        <Text class="truncate text-small font-semibold text-[#d8efe4]">
                          {task().customTitle || task().title}
                        </Text>
                      </BaseButton>
                      <BaseButton
                        testID={`edge-followup-${task().id}`}
                        accessibilityLabel="针对这个结果追问一句"
                        onPress={() => startFollowUp(task())}
                        class="flex-row items-center justify-center shrink-0 rounded-md px-1.5 py-0.5"
                      >
                        <Text class="text-caption text-[#a7cbb9]">追问一句 ↗</Text>
                      </BaseButton>
                    </View>
                    <Text class="mt-0.5 truncate text-caption text-[#8ba99b]">{doneSummaryText(task())}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>

          <If when={starters().length > 0}>
            <View class="mt-3 mb-2.5 flex-row flex-wrap gap-1.5">
              <Each of={starters()} key={(s) => s.id}>
                {(s) => (
                  <BaseButton
                    testID={`edge-starter-${s().id}`}
                    accessibilityLabel={`起手式：${s().label}`}
                    onPress={() => {
                      edgeDraft.set(s().prompt);
                      edgeFollowUp.set(null);
                      inputRef()?.focus();
                    }}
                    class="flex-row items-center justify-center rounded-full border border-[#264738] bg-[#1a2f25] px-2.5 py-1"
                  >
                    <Text class="text-caption text-[#b4d4c5]">{s().label}</Text>
                  </BaseButton>
                )}
              </Each>
            </View>
          </If>
        </Scroll>

        {/* 极简底部 */}
        <View class="flex-row items-center justify-between border-t border-[#213a2f] pt-2 pb-2.5">
          <Text class="text-caption text-[#6f8e7f]">Esc 收起</Text>
          <BaseButton testID="edge-open-main-btn" onPress={() => props.onOpenMain()} class="flex-row items-center justify-center px-1 py-0.5">
            <Text class="text-caption font-medium text-[#6ee7b7]">主窗口 ↗</Text>
          </BaseButton>
        </View>
      </View>

      {/* 全部专员下拉（浮在卡片上层，不占常驻行高） */}
      <If when={botMenuOpen()}>
        <View
          testID="edge-bot-menu"
          class="rounded-2xl border border-[#3d6e5b] bg-[#162820] p-1.5"
          style={{ position: "absolute", left: 20, top: 136, width: 264, zIndex: 50, boxShadow: SHADOW_FLOAT }}
        >
          <Scroll class="max-h-[280px]">
            <BaseButton
              testID="edge-target-auto"
              onPress={() => {
                edgeTarget.set(null);
                botMenuOpen.set(false);
              }}
              class="w-full flex-row items-center justify-between rounded-xl px-3 py-2 hover:bg-[#1f3d30]"
            >
              <Text class="text-small font-semibold text-[#6ee7b7]">✦ 自动路由</Text>
              <Text class="text-caption text-[#8fb3a2]">小助手分配</Text>
            </BaseButton>
            <Each of={allTargets()} key={(b) => b.id}>
              {(b) => (
                <BaseButton
                  testID={`edge-target-${b().id}`}
                  onPress={() => {
                    edgeTarget.set(b().id);
                    botMenuOpen.set(false);
                  }}
                  class="w-full flex-row items-center justify-between rounded-xl px-3 py-2 hover:bg-[#1f3d30]"
                >
                  <Text class={`text-small ${edgeTarget() === b().id ? "font-bold text-[#6ee7b7]" : "text-[#e2f2ea]"}`}>
                    {b().name}
                  </Text>
                  <Text class="text-caption text-[#8fb3a2]">{b().role}</Text>
                </BaseButton>
              )}
            </Each>
          </Scroll>
        </View>
      </If>

      {/* ⋯ 菜单：收起调试感入口 */}
      <If when={moreOpen()}>
        <View
          testID="edge-more-menu"
          class="rounded-2xl border border-[#3d6e5b] bg-[#162820] p-1.5"
          style={{ position: "absolute", right: 20, top: 54, width: 180, zIndex: 50, boxShadow: SHADOW_FLOAT }}
        >
          <BaseButton
            testID="edge-menu-notif-pref"
            onPress={() => {
              moreOpen.set(false);
              props.onClose();
              props.onOpenMain();
              openSettings("general");
            }}
            class="flex-row items-center w-full rounded-xl px-3 py-2 text-left hover:bg-[#1f3d30]"
          >
            <Text class="text-small text-[#d7f2e5]">通知偏好设置…</Text>
          </BaseButton>
        </View>
      </If>
    </View>
  );
}

/**
 * 右缘常驻单窗口宿主（Edge Dock）：
 * - 只创建一个原生 overlay 窗口，定位后永不 resize / move；透明区域靠 box-none 穿透给下层软件，不占桌面；
 * - 悬停展开胶囊、点开 morph 拉出工作台全部是同一 React 树内的纯 GPU transform / opacity 动画；
 * - 关闭工作台只播反向形变后卸载卡片视图，原生窗口保留待命，下次打开零创建开销。
 */
