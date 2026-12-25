import {
  Clipboard,
  Image,
  Scroll,
  Text,
  View,
  cleanup,
  createMotion,
  effect,
  platform,
  reduceMotion,
  signal,
  type InputRef,
} from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Window, displays, type WindowRef } from "nsh/desktop";
import brandIcon from "../../assets/brand/app-icon.png";
import zapSvg from "../../assets/icons/zap.svg";
import xSvg from "../../assets/icons/breeze-x.svg";
import copySvg from "../../assets/icons/copy.svg";
import refreshSvg from "../../assets/icons/refresh.svg";
import inboxSvg from "../../assets/icons/inbox.svg";
import alertSvg from "../../assets/icons/breeze-alert.svg";
import { Kbd } from "../../ui/kbd";
import { SHADOW_FLOAT } from "../../ui/atmosphere";
import { SPRING, riseIn } from "../../ui/motion";

type SvgAsset = Parameters<typeof Image>[0]["src"];

function TIcon(props: { src: SvgAsset; color: string; size?: number }) {
  const s = props.size ?? 16;
  return (
    <Image
      src={props.src}
      class="shrink-0"
      style={{ width: s, height: s, tintColor: props.color }}
    />
  );
}
import {
  actionError,
  botById,
  bots,
  counts,
  decideEdgeApproval,
  openTaskInDesktop,
  submitEdgeDispatch,
  tasks,
  tick,
} from "../state/store";
import type { Task } from "../core/task-model";
import {
  CAPSULE_EXPANDED_W,
  CAPSULE_H,
  CAPSULE_W,
  WORKBENCH_W,
  capsuleRectFor,
  edgeClipboardText,
  edgeClosing,
  edgeDeciding,
  edgeDraft,
  edgeEnabled,
  edgeError,
  edgeFocusTaskId,
  edgeHovered,
  edgeIncludeClipboard,
  edgeNotice,
  edgePresentNonce,
  edgeSending,
  edgeTarget,
  edgeWorkbenchOpen,
  hydrateEdgePrefs,
  pickEdgeApprovalTasks,
  pickEdgeRunningTasks,
  approvalSummary,
  runningStepText,
  taskProgressRatio,
  workbenchRectFor,
  type Rect,
} from "./edge-state";

const IS_DESKTOP = platform.os === "macos" || platform.os === "windows" || platform.os === "linux";

function showMainWindow() {
  const w = Window.get("main");
  if (!w) return;
  w.show();
  w.focus();
}

let noticeTimer: ReturnType<typeof setTimeout> | null = null;
function flashNotice(msg: string) {
  if (noticeTimer) clearTimeout(noticeTimer);
  edgeNotice.set(msg);
  noticeTimer = setTimeout(() => {
    if (edgeNotice() === msg) edgeNotice.set(null);
    noticeTimer = null;
  }, 4500);
}

function primaryVisibleRect(): Rect {
  const list = displays();
  const d = list.find((x) => x.primary) ?? list[0];
  if (!d) return { x: 0, y: 0, width: 1440, height: 900 };
  const vb = d.visibleBounds;
  return { x: vb.origin.x, y: vb.origin.y, width: vb.size.width, height: vb.size.height };
}

function fmtElapsed(t: Task, now: number): string {
  const start = t.startedAt ?? t.createdAt ?? now;
  const sec = Math.max(0, Math.floor((now - start) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

/**
 * 右缘窄胶囊纯视图：收起态分清「在跑数」和「待批角标」，悬停向左滑出快捷入口。
 */
export function EdgeCapsuleView(props: {
  expanded: boolean;
  onOpenMain: () => void;
  onOpenWorkbench: (focusApprovals?: boolean) => void;
  onHoverChange: (hovered: boolean) => void;
}) {
  const colMotion = createMotion({
    enter: {
      spring: SPRING.gentle,
      keyframes: [
        { opacity: 0, scale: 0.92, translateX: 14 },
        { opacity: 1, scale: 1, translateX: 0 },
      ],
    },
  });
  const pillMotion = createMotion({
    enter: {
      spring: SPRING.snappy,
      keyframes: [
        { opacity: 0, scaleX: 0.78, scaleY: 0.92, translateX: 22 },
        { opacity: 1, scaleX: 1, scaleY: 1, translateX: 0 },
      ],
    },
  });
  const dotGlow = createMotion({});
  effect(() => {
    if (counts().running > 0 && !reduceMotion()) {
      void dotGlow.play("glow", { duration: 1800 });
      cleanup(() => dotGlow.stop());
    } else {
      dotGlow.stop();
    }
  });
  const badgePop = createMotion({
    enter: {
      spring: SPRING.snappy,
      keyframes: [
        { opacity: 0, scale: 0.4 },
        { opacity: 1, scale: 1 },
      ],
    },
  });
  let prevApproval = counts().approval;
  let firstSync = true;
  effect(() => {
    const next = counts().approval;
    if (!firstSync && next > prevApproval && !reduceMotion()) {
      void badgePop.play("pulse", { duration: 380 });
    }
    firstSync = false;
    prevApproval = next;
  });

  return (
    <View
      testID="edge-capsule-root"
      class="h-full w-full flex-col items-end justify-center"
      onMouseEnter={() => props.onHoverChange(true)}
      onMouseLeave={() => props.onHoverChange(false)}
    >
      <If
        when={props.expanded}
        else={
          <View
            class="rounded-full border border-[#2d4a3e] bg-[#15241e] flex-col items-center overflow-hidden"
            style={{ ...colMotion.style, width: CAPSULE_W, height: CAPSULE_H }}
          >
            <BaseButton
              testID="edge-logo-btn"
              accessibilityLabel="打开 SuperBot 主窗口"
              onPress={() => props.onOpenMain()}
              class="mt-2.5 size-9 items-center justify-center rounded-xl hover:bg-[#1d352b]"
            >
              <Image src={brandIcon} class="size-7 rounded-lg" />
            </BaseButton>

            <View class="my-2 h-px w-5 bg-[#2d4a3e]" />

            <BaseButton
              testID="edge-running-btn"
              accessibilityLabel={`正在运行 ${counts().running} 个任务，点击查看`}
              onPress={() => props.onOpenWorkbench(false)}
              class="flex-row items-center gap-1.5 rounded-full px-2 py-1 hover:bg-[#1d352b]"
            >
              <View
                class={`size-1.5 rounded-full ${counts().running > 0 ? "bg-[#34d399]" : "bg-[#4b675b]"}`}
                style={dotGlow.style}
              />
              <If when={counts().running > 0}>
                <Text testID="edge-running-count" class="text-small font-bold text-[#6ee7b7]">
                  {String(counts().running)}
                </Text>
              </If>
            </BaseButton>

            <View class="mt-auto mb-2.5">
              <BaseButton
                testID="edge-approval-btn"
                accessibilityLabel={`待批任务 ${counts().approval} 个，点击处理`}
                onPress={() => props.onOpenWorkbench(true)}
                class="flex-row items-center gap-1 rounded-xl px-1.5 py-1.5 hover:bg-[#1d352b]"
              >
                <TIcon
                  src={counts().approval > 0 ? alertSvg : inboxSvg}
                  color={counts().approval > 0 ? "#fbbf24" : "#8ba69a"}
                  size={16}
                />
                <If when={counts().approval > 0}>
                  <View
                    class="min-w-[16px] items-center justify-center rounded-full bg-[#f59e0b] px-1"
                    style={badgePop.style}
                  >
                    <Text testID="edge-approval-badge" class="text-[10px] font-bold text-[#1a1205]">
                      {counts().approval > 99 ? "99+" : String(counts().approval)}
                    </Text>
                  </View>
                </If>
              </BaseButton>
            </View>
          </View>
        }
      >
        <View
          testID="edge-hover-pill"
          class="flex-row items-center justify-between gap-2 rounded-full border border-[#3d6e5b] bg-[#15241e] px-2.5"
          style={{ ...pillMotion.style, width: CAPSULE_EXPANDED_W, height: 54 }}
        >
          <BaseButton
            testID="edge-expand-dispatch-btn"
            accessibilityLabel="展开快捷派活工作台"
            onPress={() => props.onOpenWorkbench(false)}
            class="flex-row items-center justify-center gap-1.5 rounded-full bg-[#34d399] px-3 py-2"
          >
            <TIcon src={zapSvg} color="#042017" size={13} />
            <Text class="text-small font-bold text-[#042017]">快捷派活</Text>
          </BaseButton>

          <BaseButton
            testID="edge-hover-running"
            onPress={() => props.onOpenWorkbench(false)}
            class="flex-row items-center gap-1 rounded-lg px-1.5 py-1"
          >
            <View class={`size-1.5 rounded-full ${counts().running > 0 ? "bg-[#34d399]" : "bg-[#4b675b]"}`} />
            <Text class="text-caption font-semibold text-[#bfe6d4]">{`${counts().running} 在飞`}</Text>
          </BaseButton>

          <BaseButton
            testID="edge-hover-approval"
            onPress={() => props.onOpenWorkbench(true)}
            class={`flex-row items-center rounded-lg px-1.5 py-1 ${
              counts().approval > 0 ? "bg-[#3d2d12]" : ""
            }`}
          >
            <Text class={`text-caption ${counts().approval > 0 ? "font-bold text-[#fbbf24]" : "text-[#7c998c]"}`}>
              {counts().approval > 0 ? `${counts().approval} 待批` : "无待批"}
            </Text>
          </BaseButton>
        </View>
      </If>
    </View>
  );
}

/**
 * 悬浮工作台纯视图（A 胶囊点开后的 B 卡片内拍板 + 派活 + 在跑进度）：
 * 不直接调用 Window API，方便在测试里独立挂载验证完整交互。
 */
export function EdgeWorkbenchPanel(props: {
  onClose: () => void;
  onOpenMain: () => void;
  onOpenTaskInMain: (taskId: string) => void;
}) {
  const inputRef = signal<InputRef | null>(null);
  // 从右侧胶囊方向拉出展开（可中断弹簧）；关闭时往胶囊方向收回
  const pullIn = createMotion({
    enter: {
      spring: { stiffness: 290, damping: 25, mass: 0.88 },
      keyframes: [
        { opacity: 0, translateX: 56, scale: 0.93 },
        { opacity: 1, translateX: 0, scale: 1 },
      ],
    },
  });
  const inputSectionIn = riseIn({ delay: 35, distance: 10 });
  const runningSectionIn = riseIn({ delay: 75, distance: 10 });
  const approvalSectionIn = riseIn({ delay: 115, distance: 10 });

  effect(() => {
    if (edgeClosing()) {
      void pullIn.play({
        duration: 150,
        keyframes: [
          { opacity: 1, translateX: 0, scale: 1 },
          { opacity: 0, translateX: 36, scale: 0.96 },
        ],
      });
    } else {
      pullIn.reset();
      pullIn.play({
        spring: { stiffness: 290, damping: 25, mass: 0.88 },
        keyframes: [
          { opacity: 0, translateX: 40, scale: 0.95 },
          { opacity: 1, translateX: 0, scale: 1 },
        ],
      });
    }
  });

  const running = () => pickEdgeRunningTasks(tasks(), 4);
  const approvals = () => {
    const list = [...pickEdgeApprovalTasks(tasks(), 8)];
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
  const targetBots = () => bots().filter((b) => b.kind !== "router" && b.id !== "router").slice(0, 4);

  effect(() => {
    void Clipboard.readText()
      .then((txt) => edgeClipboardText.set(txt ?? ""))
      .catch(() => {});
    const t = setTimeout(() => inputRef()?.focus(), 120);
    cleanup(() => clearTimeout(t));
  });

  const readClipboardNow = async () => {
    try {
      const txt = await Clipboard.readText();
      edgeClipboardText.set(txt ?? "");
      edgeIncludeClipboard.set(Boolean(txt && txt.trim()));
      if (!txt || !txt.trim()) flashNotice("剪贴板里暂时没有文本");
    } catch {
      flashNotice("暂时读不到剪贴板内容");
    }
  };

  const send = async () => {
    if (edgeSending()) return;
    const q = edgeDraft().trim();
    if (!q) {
      edgeError.set("先写一句要派的话，再回车派出");
      return;
    }
    edgeSending.set(true);
    edgeError.set(null);
    try {
      await submitEdgeDispatch(
        q,
        edgeTarget(),
        edgeIncludeClipboard() ? edgeClipboardText() : undefined,
      );
      edgeDraft.set("");
      flashNotice("已派出 ✓ 专员已在后台接手，主窗口不会被打扰");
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
      flashNotice(allow ? "已批准 ✓ 任务继续执行，卡片保持打开" : "已拒绝该操作，结果已回传给专员");
      if (edgeFocusTaskId() === taskId) edgeFocusTaskId.set(null);
    } else {
      edgeError.set(actionError() ?? "审批未提交成功，请点开详情处理");
    }
  };

  return (
    <View
      testID="edge-workbench"
      class="h-full w-full flex-col overflow-hidden rounded-[24px] border border-[#2f5545] bg-[#13211b]"
      style={{ ...pullIn.style, boxShadow: SHADOW_FLOAT }}
      onKeyDown={(e) => {
        if (e.key === "Escape") props.onClose();
      }}
    >
      {/* 顶部栏 */}
      <View class="flex-row items-center justify-between px-5 pt-4 pb-2.5">
        <View class="flex-row items-center gap-2">
          <View class="size-7 items-center justify-center rounded-lg bg-[#1e3a2f]">
            <TIcon src={zapSvg} color="#6ee7b7" size={16} />
          </View>
          <Text class="text-subhead font-bold text-[#eff8f3]">小助手工作台</Text>
        </View>
        <View class="flex-row items-center gap-2">
          <Text class="text-caption text-[#7fa393]">不开主窗口</Text>
          <Kbd label="Esc" />
          <BaseButton
            testID="edge-close-btn"
            accessibilityLabel="收起工作台"
            onPress={() => props.onClose()}
            class="ml-1 size-7 items-center justify-center rounded-full bg-[#1c3027] hover:bg-[#264538]"
          >
            <TIcon src={xSvg} color="#b7d4c6" size={14} />
          </BaseButton>
        </View>
      </View>

      <If when={edgeNotice() !== null}>
        <View testID="edge-notice" class="mx-5 mb-2 rounded-xl bg-[#1a352a] px-3 py-2">
          <Text class="text-caption font-medium text-[#6ee7b7]">{edgeNotice() ?? ""}</Text>
        </View>
      </If>
      <If when={edgeError() !== null}>
        <View testID="edge-error" class="mx-5 mb-2 rounded-xl bg-[#3a2218] px-3 py-2">
          <Text class="text-caption font-medium text-[#fdba74]">{edgeError() ?? ""}</Text>
        </View>
      </If>

      {/* 派活输入区（固定不滚） */}
      <View class="px-5 pb-2" style={inputSectionIn.style}>
        <View class="flex-row flex-wrap items-center gap-1.5 pb-2.5">
          <BaseButton
            testID="edge-target-auto"
            onPress={() => edgeTarget.set(null)}
            class={`rounded-lg px-2.5 py-1.5 ${
              edgeTarget() === null ? "bg-[#1e4738] border border-[#34d399]" : "bg-[#1a2c24]"
            }`}
          >
            <Text class={`text-caption ${edgeTarget() === null ? "font-semibold text-[#6ee7b7]" : "text-[#a5c1b4]"}`}>
              ✦ 自动路由
            </Text>
          </BaseButton>
          <Each of={targetBots()} key={(b) => b.id}>
            {(b) => (
              <BaseButton
                testID={`edge-target-${b().id}`}
                onPress={() => edgeTarget.set(b().id)}
                class={`rounded-lg px-2.5 py-1.5 ${
                  edgeTarget() === b().id ? "bg-[#1e4738] border border-[#34d399]" : "bg-[#1a2c24]"
                }`}
              >
                <Text
                  class={`text-caption ${
                    edgeTarget() === b().id ? "font-semibold text-[#6ee7b7]" : "text-[#a5c1b4]"
                  }`}
                >
                  {b().name}
                </Text>
              </BaseButton>
            )}
          </Each>
        </View>

        <View class="rounded-2xl border border-[#356351] bg-[#0d1713] px-3.5 pt-2.5 pb-2.5">
          <Input
            ref={inputRef}
            testID="edge-input"
            value={edgeDraft()}
            placeholder="说一句话派活，比如：帮我看下这份报错日志的原因…"
            onChange={({ value }) => {
              edgeDraft.set(value);
              if (edgeError()) edgeError.set(null);
            }}
            onSubmit={() => void send()}
            submitBehavior="submit"
            returnKeyType="send"
            class="min-h-[40px] w-full bg-transparent text-small leading-[1.5] text-[#ecf7f1] placeholder:text-[#6e8c7e]"
          />
          <View class="mt-2 flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <If when={edgeClipboardText().trim().length > 0}>
                <BaseButton
                  testID="edge-clipboard-chip"
                  accessibilityLabel="切换是否附带剪贴板文本"
                  onPress={() => edgeIncludeClipboard.set(!edgeIncludeClipboard())}
                  class={`max-w-[240px] flex-row items-center gap-1.5 rounded-lg px-2 py-1 ${
                    edgeIncludeClipboard() ? "bg-[#1e3a2f]" : "bg-[#16241e]"
                  }`}
                >
                  <TIcon src={copySvg} color="#9ec0b1" size={12} />
                  <Text class="truncate text-caption text-[#c4e0d2]">
                    {`剪贴板 ${edgeClipboardText().trim().length} 字${edgeIncludeClipboard() ? " ✓" : "（不带）"}`}
                  </Text>
                </BaseButton>
              </If>
              <BaseButton
                testID="edge-clipboard-refresh"
                accessibilityLabel="重新读取剪贴板"
                onPress={() => void readClipboardNow()}
                class="rounded-md px-1.5 py-1 hover:bg-[#1c3329]"
              >
                <TIcon src={refreshSvg} color="#8fb3a2" size={14} />
              </BaseButton>
            </View>
            <BaseButton
              testID="edge-send-btn"
              accessibilityLabel="派出任务"
              onPress={() => void send()}
              class={`shrink-0 rounded-xl px-3.5 py-2 ${edgeSending() ? "bg-[#28654d]" : "bg-[#34d399]"}`}
            >
              <Text class="text-small font-bold text-[#042017]">{edgeSending() ? "派出中…" : "派出 ↵"}</Text>
            </BaseButton>
          </View>
        </View>
      </View>

      {/* 下方可滚动：正在跑 + 等你拍板 */}
      <Scroll testID="edge-scroll" class="min-h-0 flex-1 px-5">
        <View style={runningSectionIn.style}>
        <View class="flex-row items-center justify-between pt-2 pb-2">
          <Text class="text-caption font-semibold text-[#9ab8aa]">正在跑</Text>
          <Text class="text-caption text-[#6ee7b7]">{`${counts().running} 个在飞`}</Text>
        </View>

        <If
          when={running().length > 0}
          else={
            <View class="mb-2 rounded-xl bg-[#182922] px-3 py-2.5">
              <Text class="text-caption text-[#7c998c]">现在没有在跑的任务，在上方说句话就能派活</Text>
            </View>
          }
        >
          <Each of={running()} key={(t) => t.id}>
            {(task) => {
              const ratio = () => taskProgressRatio(task());
              const elapsed = () => {
                void tick();
                return fmtElapsed(task(), Date.now());
              };
              return (
                <BaseButton
                  testID={`edge-running-${task().id}`}
                  accessibilityLabel={`查看正在运行的任务 ${task().customTitle || task().title}`}
                  onPress={() => props.onOpenTaskInMain(task().id)}
                  class="mb-2 w-full flex-col rounded-xl bg-[#192b23] px-3 py-2.5 text-left hover:bg-[#1f362c]"
                >
                  <View class="w-full flex-row items-center justify-between gap-2">
                    <Text class="min-w-0 flex-1 truncate text-small font-semibold text-[#e5f4ec]">
                      {task().customTitle || task().title}
                    </Text>
                    <Text class="shrink-0 text-caption text-[#6ee7b7]">
                      {task().state === "queued" ? "排队中" : "进行中"}
                    </Text>
                  </View>
                  <View class="mt-1 w-full flex-row items-center justify-between gap-2">
                    <Text class="min-w-0 flex-1 truncate text-caption text-[#85a397]">
                      {`${botById(task().botId)?.name ?? "专员"} · ${runningStepText(task())}`}
                    </Text>
                    <Text class="shrink-0 text-caption text-[#7c998c]">{elapsed()}</Text>
                  </View>
                  <If when={ratio() !== null}>
                    <View class="mt-2 h-1 w-full overflow-hidden rounded-full bg-[#263e33]">
                      <View
                        class="h-1 rounded-full bg-[#34d399]"
                        style={{ width: `${Math.round((ratio() ?? 0.1) * 100)}%` }}
                      />
                    </View>
                  </If>
                </BaseButton>
              );
            }}
          </Each>
        </If>

        </View>
        <View style={approvalSectionIn.style}>
        <View class="flex-row items-center justify-between pt-2 pb-2">
          <Text class="text-caption font-semibold text-[#d6c39a]">等你拍板</Text>
          <Text class={`text-caption ${counts().approval > 0 ? "font-bold text-[#fbbf24]" : "text-[#7c998c]"}`}>
            {counts().approval > 0 ? `${counts().approval} 条待处理` : "已清零"}
          </Text>
        </View>

        <If
          when={approvals().length > 0}
          else={
            <View class="mb-3 rounded-xl bg-[#182922] px-3 py-2.5">
              <Text class="text-caption text-[#7c998c]">没有等你拍板的审批，省心</Text>
            </View>
          }
        >
          <Each of={approvals()} key={(t) => t.id}>
            {(task) => {
              const info = () => approvalSummary(task());
              const busy = () => edgeDeciding()[task().id] !== undefined;
              const highlighted = () => edgeFocusTaskId() === task().id;
              return (
                <View
                  testID={`edge-approval-${task().id}`}
                  class={`mb-2.5 flex-col rounded-2xl bg-[#2c2516] p-3 ${
                    highlighted() ? "border-2 border-[#fbbf24]" : "border border-[#5c4822]"
                  }`}
                >
                  <Text class="text-small font-bold text-[#fde68a]">{info().title}</Text>
                  <Text class="mt-1 text-caption text-[#cbb78e]">
                    {`${botById(task().botId)?.name ?? "专员"} · ${info().sub}`}
                  </Text>
                  <View class="mt-2.5 flex-row items-center gap-2">
                    <BaseButton
                      testID={`edge-reject-${task().id}`}
                      accessibilityLabel="拒绝此操作"
                      disabled={busy()}
                      onPress={() => void decideOne(task().id, false)}
                      class={`flex-1 items-center justify-center rounded-xl py-2 ${
                        busy() ? "bg-[#2b2a25]" : "bg-[#3a3324]"
                      }`}
                    >
                      <Text class="text-small font-semibold text-[#e6d7b5]">
                        {busy() && edgeDeciding()[task().id] === false ? "提交中…" : "拒绝"}
                      </Text>
                    </BaseButton>
                    <BaseButton
                      testID={`edge-approve-${task().id}`}
                      accessibilityLabel="批准执行"
                      disabled={busy()}
                      onPress={() => void decideOne(task().id, true)}
                      class={`flex-1 items-center justify-center rounded-xl py-2 ${
                        busy() ? "bg-[#28654d]" : "bg-[#34d399]"
                      }`}
                    >
                      <Text class="text-small font-bold text-[#042017]">
                        {busy() && edgeDeciding()[task().id] === true ? "批准中…" : "批准执行 ✓"}
                      </Text>
                    </BaseButton>
                    <BaseButton
                      testID={`edge-detail-${task().id}`}
                      accessibilityLabel="在主窗口查看完整任务详情"
                      onPress={() => props.onOpenTaskInMain(task().id)}
                      class="items-center justify-center rounded-xl border border-[#5c4f35] px-3 py-2"
                    >
                      <Text class="text-small font-medium text-[#d6c7a6]">详情</Text>
                    </BaseButton>
                  </View>
                </View>
              );
            }}
          </Each>
        </If>

        </View>
        <View class="mt-1 mb-3 flex-row items-center justify-between border-t border-[#213a2f] pt-2.5">
          <BaseButton
            testID="edge-notify-pref-btn"
            onPress={() => {
              props.onClose();
              props.onOpenMain();
            }}
            class="flex-row items-center gap-1.5 rounded-md py-0.5"
          >
            <Text class="text-caption text-[#8fb3a2]">通知偏好与系统横幅设置 →</Text>
          </BaseButton>
          <BaseButton
            testID="edge-open-main-btn"
            onPress={() => props.onOpenMain()}
            class="rounded-md py-0.5"
          >
            <Text class="text-caption text-[#6ee7b7]">打开主窗口 ↗</Text>
          </BaseButton>
        </View>
      </Scroll>
    </View>
  );
}

/** 右缘多窗口宿主：挂在主窗口组件树里（不绘制可见内容），统一管理胶囊窗与工作台窗的生命周期和贴边位置 */
export function EdgeCompanionHost() {
  if (!IS_DESKTOP) return <If when={false}>{null}</If>;

  const capsuleWin = signal<WindowRef | null>(null);
  const workbenchWin = signal<WindowRef | null>(null);
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;
  let blurTimer: ReturnType<typeof setTimeout> | null = null;
  let closingWorkbenchByCode = false;

  const syncCapsuleBounds = () => {
    const w = capsuleWin() ?? Window.get("edge-capsule");
    if (!w || !edgeEnabled()) return;
    const target = capsuleRectFor(primaryVisibleRect(), edgeHovered());
    w.setBounds({ origin: { x: target.x, y: target.y }, size: { width: target.width, height: target.height }, animated: true });
    if (!w.state()?.visible) w.show();
  };

  const syncWorkbenchBounds = (animated = false) => {
    const w = workbenchWin() ?? Window.get("edge-workbench");
    if (!w || !edgeWorkbenchOpen()) return;
    const capW = capsuleWin() ?? Window.get("edge-capsule");
    const capState = capW?.state()?.bounds ?? null;
    const capRect: Rect | null = capState
      ? { x: capState.origin.x, y: capState.origin.y, width: capState.size.width, height: capState.size.height }
      : null;
    const target = workbenchRectFor(primaryVisibleRect(), capRect);
    w.setBounds({ origin: { x: target.x, y: target.y }, size: { width: target.width, height: target.height }, animated });
  };

  const openWorkbenchNative = (): WindowRef => {
    const w = Window.open(
      () => (
        <EdgeWorkbenchPanel
          onClose={() => edgeWorkbenchOpen.set(false)}
          onOpenMain={() => {
            edgeWorkbenchOpen.set(false);
            showMainWindow();
          }}
          onOpenTaskInMain={(taskId) => {
            edgeWorkbenchOpen.set(false);
            openTaskInDesktop(taskId);
            showMainWindow();
          }}
        />
      ),
      {
        id: "edge-workbench",
        kind: "overlay",
        title: "SuperBot 小助手工作台",
        frame: "none",
        transparent: true,
        level: "floating",
        focusable: true,
        activate: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        taskbar: false,
        closeOnBlur: false,
        closeOnEscape: true,
        closeOnPress: true,
        workspaces: "current",
        minSize: null,
        sizeToContent: false,
        defaultSize: { width: WORKBENCH_W, height: 680 },
      },
    );
    workbenchWin.set(w);
    w.on("close", () => {
      if (closingWorkbenchByCode) {
        closingWorkbenchByCode = false;
        return;
      }
      workbenchWin.set(null);
      if (edgeWorkbenchOpen()) edgeWorkbenchOpen.set(false);
    });
    // 只在「拿到过键盘焦点后又失去焦点」时自动收起：点胶囊打开时不抢焦点，也不会一开就误关
    let hadFocus = false;
    w.on("focusChange", ({ focused }) => {
      if (focused) {
        hadFocus = true;
        if (blurTimer) {
          clearTimeout(blurTimer);
          blurTimer = null;
        }
        return;
      }
      if (hadFocus && edgeWorkbenchOpen()) {
        if (blurTimer) clearTimeout(blurTimer);
        blurTimer = setTimeout(() => {
          blurTimer = null;
          if (edgeWorkbenchOpen() && !w.state()?.focused) edgeWorkbenchOpen.set(false);
        }, 200);
      }
    });
    return w;
  };

  const ensureWorkbenchOpen = (bringToFront: boolean) => {
    let w = workbenchWin() ?? Window.get("edge-workbench");
    if (!w) {
      closingWorkbenchByCode = false;
      try {
        w = openWorkbenchNative();
      } catch (e) {
        console.warn("[edge] open workbench window failed", e);
        workbenchWin.set(null);
        return;
      }
      if (!w) {
        workbenchWin.set(null);
        return;
      }
    }
    edgeError.set(null);
    // 关键顺序：先把窗口摆到目标位置再 show，避免在屏幕默认位置闪现一下再跳走
    syncWorkbenchBounds(false);
    if (bringToFront) {
      w.set({ activate: true });
      w.show();
      w.focus();
    } else {
      w.show();
    }
  };

  const openWorkbenchFromUser = (focusApprovals?: boolean) => {
    if (focusApprovals) {
      const first = pickEdgeApprovalTasks(tasks(), 1)[0];
      edgeFocusTaskId.set(first ? first.id : null);
    }
    edgeError.set(null);
    edgeWorkbenchOpen.set(true);
    ensureWorkbenchOpen(true);
  };

  // 初始化偏好 & 胶囊窗口生命周期
  effect(() => {
    void hydrateEdgePrefs();
    if (!edgeEnabled()) {
      edgeHovered.set(false);
      edgeWorkbenchOpen.set(false);
      const existingCap = capsuleWin() ?? Window.get("edge-capsule");
      if (existingCap) existingCap.close();
      capsuleWin.set(null);
      return;
    }
    let cw = capsuleWin() ?? Window.get("edge-capsule");
    if (!cw) {
      try {
        cw = Window.open(
          () => (
            <EdgeCapsuleView
              expanded={edgeHovered()}
              onOpenMain={() => showMainWindow()}
              onOpenWorkbench={(focusApprovals) => openWorkbenchFromUser(focusApprovals)}
              onHoverChange={(hovered) => {
                if (hoverTimer) {
                  clearTimeout(hoverTimer);
                  hoverTimer = null;
                }
                if (hovered) {
                  hoverTimer = setTimeout(() => {
                    edgeHovered.set(true);
                    hoverTimer = null;
                  }, 80);
                } else {
                  hoverTimer = setTimeout(() => {
                    edgeHovered.set(false);
                    hoverTimer = null;
                  }, 280);
                }
              }}
            />
          ),
          {
            id: "edge-capsule",
            kind: "overlay",
            title: "SuperBot 右缘助手",
            frame: "none",
            transparent: true,
            level: "floating",
            focusable: false,
            activate: false,
            resizable: false,
            movable: false,
            minimizable: false,
            maximizable: false,
            taskbar: false,
            closeOnBlur: false,
            closeOnEscape: false,
            closeOnPress: false,
            workspaces: "current",
            minSize: null,
            sizeToContent: false,
            defaultSize: { width: CAPSULE_W, height: CAPSULE_H },
          },
        );
        capsuleWin.set(cw);
        cw.on("close", () => {
          capsuleWin.set(null);
        });
      } catch (e) {
        console.warn("[edge] open capsule window failed", e);
        capsuleWin.set(null);
        return;
      }
    }
    syncCapsuleBounds();
  });

  // 屏幕变化或悬停态变化时，始终贴住可视区右缘
  effect(() => {
    displays();
    edgeHovered();
    if (edgeEnabled()) syncCapsuleBounds();
  });

  let closeSeq = 0;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  // 工作台开关信号与原生窗口双向同步（点击胶囊 / 点通知横幅 / Esc / 失焦 / 设置关闭统一收口）
  effect(() => {
    const shouldOpen = edgeEnabled() && edgeWorkbenchOpen();
    if (shouldOpen) {
      closeSeq += 1;
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      edgeClosing.set(false);
      ensureWorkbenchOpen(false);
      return;
    }
    const w = workbenchWin() ?? Window.get("edge-workbench");
    if (!w) {
      workbenchWin.set(null);
      edgeClosing.set(false);
      return;
    }
    // 关闭助手总开关或窗口不可见时立即收掉，不播退场
    if (!edgeEnabled() || !w.state()?.visible) {
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = null;
      closingWorkbenchByCode = true;
      w.close();
      workbenchWin.set(null);
      edgeClosing.set(false);
      return;
    }
    if (edgeClosing()) return;
    edgeClosing.set(true);
    const seq = ++closeSeq;
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (seq !== closeSeq || edgeWorkbenchOpen()) return;
      const cur = workbenchWin() ?? Window.get("edge-workbench");
      if (cur) {
        closingWorkbenchByCode = true;
        cur.close();
      }
      workbenchWin.set(null);
      edgeClosing.set(false);
    }, 170);
  });

  // 通知点击显式 bump edgePresentNonce：把已打开的工作台推到悬浮层最前并聚焦
  effect(() => {
    const nonce = edgePresentNonce();
    if (nonce > 0 && edgeWorkbenchOpen() && edgeEnabled()) ensureWorkbenchOpen(true);
  });

  cleanup(() => {
    if (closeTimer) clearTimeout(closeTimer);
    if (hoverTimer) clearTimeout(hoverTimer);
    if (blurTimer) clearTimeout(blurTimer);
    if (noticeTimer) clearTimeout(noticeTimer);
    const wb = workbenchWin() ?? Window.get("edge-workbench");
    if (wb) wb.close();
    const cw = capsuleWin() ?? Window.get("edge-capsule");
    if (cw) cw.close();
  });

  return <View testID="edge-companion-host" class="h-0 w-0 overflow-hidden" />;
}
