import { Clipboard, createAnimatedValue, createMotion, effect, platform, signal, Text, View } from "nsh";
import { BotAvatar } from "../../../ui/brand/avatar";
import { Button } from "../../../ui/controls/button";
import { StatusBadge } from "../../../ui/controls/badge";
import { MONO } from "../../../ui/foundation/type";
import { MarkdownBody } from "../content/markdown-body";
import { LiveStreamPanel } from "../content/live-stream";
import { SETTLE } from "../../../ui/foundation/atmosphere";
import { enterSpec, riseIn, waveDelay } from "../../../ui/foundation/motion";
import { glassStyle, hapticSelection } from "../../../ui/foundation/native";
import {
  approve,
  botById,
  cleanErrorText,
  detailMode,
  redispatch,
  reject,
  sending,
  setDetailMode,
  type AgentSession,
  type Bot,
  type BotMood,
  type SessionEntry,
  type StepState,
  type Task,
} from "../../state/store";

/**
 * 会话模式：一次派活 = 一段多 agent 会话。
 *
 * 上面是主会话（你派活 + 中枢汇总回复），中间按发生顺序插入各专员的会话卡：
 * - 知微 / 主笔 / 自建专员（@SubAgent）：独立会话——交办 + 回报；
 * - 鲁班：终端会话——交给 Claude Code 的任务 + 将执行的命令 + 输出；
 * - 妙手：本机操作——读取界面 / 点击 / 填写的每一步，审批就地进行。
 * 数据全部来自 superdesk 落盘的记录：trace 的 tool.input / approval.* / tool.output，
 * 挂起时用 spec.messages 的 tool_use 补齐。没有的会话不乱画。
 */

const ON_PHONE = platform.os === "ios" || platform.os === "android";
const TAP_SIZE = ON_PHONE ? "md" : "sm";

/** 详情顶部的「文档 / 会话」切换：同一份记录两种读法；选中块是一枚会滑的白色滑块（弹簧 420/32） */
const SEG_W = 50;

export function ModeSwitch() {
  const x = createAnimatedValue(detailMode() === "doc" ? 0 : SEG_W);
  effect(() => {
    void x.spring(detailMode() === "doc" ? 0 : SEG_W, { stiffness: 420, damping: 32, mass: 0.8 });
  });
  return (
    <View class="relative h-8 shrink-0 flex-row items-center rounded-lg bg-secondary p-0.5">
      {/* 滑块：Liquid Glass 透镜 + 原生弹簧位移 */}
      <View
        class="absolute left-0.5 top-0.5 h-7 w-[50px] rounded-md border border-foreground/[0.06]"
        style={{
          ...glassStyle({ kind: "clear", blur: 12, background: "rgba(255,255,255,0.32)" }),
          translate: [x, 0],
          pointerEvents: "none",
          boxShadow: "0 2px 6px rgba(13, 52, 43, 0.10), 0 1px 2px rgba(13,52,43,0.06)",
        }}
      />
      <View
        testID="detail-mode-doc"
        onPress={() => {
          if (detailMode() !== "doc") hapticSelection();
          setDetailMode("doc");
        }}
        class="relative h-7 w-[50px] flex-row items-center justify-center active:scale-[0.96] transition-transform duration-150 ease-out motion-reduce:active:scale-100"
      >
        <Text class={`text-small leading-4 ${detailMode() === "doc" ? "font-semibold text-signal-ink" : "text-muted-foreground"}`}>
          文档
        </Text>
      </View>
      <View
        testID="detail-mode-session"
        onPress={() => {
          if (detailMode() !== "session") hapticSelection();
          setDetailMode("session");
        }}
        class="relative h-7 w-[50px] flex-row items-center justify-center active:scale-[0.96] transition-transform duration-150 ease-out motion-reduce:active:scale-100"
      >
        <Text
          class={`text-small leading-4 ${detailMode() === "session" ? "font-semibold text-foreground" : "text-muted-foreground"}`}
        >
          会话
        </Text>
      </View>
    </View>
  );
}

export const copied = signal(false);

export function copyText(text: string) {
  void Clipboard.writeText(text)
    .then((res) => {
      if (res === "failed") return;
      copied.set(true);
      setTimeout(() => copied.set(false), 1800);
    })
    .catch(() => {});
}

const STATE_LABEL: Record<StepState, string> = {
  pending: "待执行",
  running: "执行中",
  done: "完成",
  blocked: "等你批准",
  skipped: "已跳过",
  failed: "失败",
};

const STATE_TEXT: Record<StepState, string> = {
  pending: "text-faint",
  running: "text-signal-ink font-medium",
  done: "text-faint",
  blocked: "text-approval font-medium",
  skipped: "text-faint",
  failed: "text-failed",
};

const STATE_DOT: Record<StepState, string> = {
  pending: "border border-faint bg-transparent",
  running: "bg-running",
  done: "bg-done",
  blocked: "bg-approval",
  skipped: "bg-faint",
  failed: "bg-failed",
};

function moodOf(state: StepState): BotMood {
  if (state === "blocked") return "waiting";
  if (state === "running") return "working";
  if (state === "failed") return "failed";
  return "idle";
}

function byLabel(by: string | null | undefined): string {
  if (by === "mac") return "Mac";
  if (by === "phone") return "手机";
  if (by === "trust-policy") return "放权自动批准";
  return by || "你";
}

function waitLabel(ms: number | undefined): string {
  if (ms === undefined || ms <= 0) return "";
  if (ms < 1000) return ` · 等了 ${Math.max(1, Math.round(ms))}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return ` · 等了 ${s}s`;
  return ` · 等了 ${Math.round(s / 60)}m`;
}

function kindTag(kind: AgentSession["kind"]): string | null {
  if (kind === "delegate") return "独立会话";
  if (kind === "coder") return "终端会话";
  if (kind === "ops") return "本机操作";
  return null;
}

/** 一步的审批：挂起时就地放批准 / 拒绝；批完只留一行谁批的、等了多久 */
function ApprovalInline(props: { entry: () => SessionEntry; task: () => Task }) {
  const ap = () => props.entry().approval;
  const pending = () => ap()?.state === "pending";
  return (
    <If when={ap() !== undefined}>
      <If when={pending()}>
        <View class="gap-2.5 rounded-2xl border border-approval/25 bg-approval/[0.07] px-4 py-3.5">
          <View class="flex-row items-center gap-1.5">
            <Text class="text-small font-semibold leading-4 text-approval">需要你批准</Text>
          </View>
          <View class="flex-row items-center gap-2">
            <Text class="min-w-0 flex-1 text-small leading-relaxed text-muted-foreground">
              批准后继续执行这一步
            </Text>
            <Button label="拒绝" variant="ghost" size={TAP_SIZE} onPress={() => reject(props.task().id)} />
            <Button label="批准" size={TAP_SIZE} onPress={() => approve(props.task().id)} />
          </View>
        </View>
      </If>
      <If when={!pending()}>
        <View class="flex-row items-center gap-1.5">
          <View class={`size-1.5 rounded-full ${ap()?.state === "approved" ? "bg-done" : "bg-failed"}`} />
          <Text class="text-small text-faint">
            {`${ap()?.state === "approved" ? "已批准" : "已拒绝"} · ${byLabel(ap()?.by)}${waitLabel(ap()?.waitedMs)}`}
          </Text>
        </View>
      </If>
    </If>
  );
}

/** 专员会话里的一步：本机操作的一次调用 / Claude Code 的一次执行 */
function EntryRow(props: { entry: () => SessionEntry; task: () => Task; index: number }) {
  const entry = () => props.entry();
  const running = () => entry().state === "running";
  const dim = () => entry().state === "pending" || entry().state === "skipped";
  const strong = () => entry().state === "running" || entry().state === "blocked" || entry().state === "failed";
  const enter = createMotion({ enter: enterSpec(waveDelay(props.index, 26), 4, 320) });
  return (
    <View class="flex-row gap-2.5" style={enter.style}>
      <View class="w-2.5 shrink-0 flex-col items-center">
        <View class="relative mt-[5px] size-2.5 items-center justify-center">
          <If
            when={entry().state === "blocked"}
            else={<View class={`size-2 shrink-0 rounded-full ${STATE_DOT[entry().state]}`} />}
          >
            <View class="size-2.5 items-center justify-center rounded-full bg-approval/20">
              <View class="size-1.5 rounded-full bg-approval" />
            </View>
          </If>
        </View>
      </View>
      <View class="min-w-0 flex-1 gap-1.5 pb-1">
        <View class="flex-row items-center gap-2">
          <Text
            class={`min-w-0 flex-1 text-small leading-5 ${
              dim() ? "text-muted-foreground" : strong() ? "font-medium text-foreground" : "text-foreground"
            }`}
          >
            {entry().label}
          </Text>
          <If when={entry().at !== null}>
            <Text class="shrink-0 text-caption tabular-nums text-faint" style={{ fontFamily: MONO }}>
              {formatAt(entry().at)}
            </Text>
          </If>
          <Text class={`shrink-0 text-small ${STATE_TEXT[entry().state]}`}>{STATE_LABEL[entry().state]}</Text>
        </View>

        <If when={entry().note !== null}>
          <Text class="text-small leading-relaxed text-muted-foreground">{entry().note}</Text>
        </If>

        {/* 编程 CLI：把真正会跑的命令和目录摊开，和审批卡同一套写法；API 引擎无单条命令时展示上方步骤说明 */}
        <If when={entry().command !== undefined}>
          <View class="gap-1 rounded-xl border border-border/60 bg-secondary/45 px-3 py-2.5">
            <View class="flex-row items-start gap-2">
              <Text class="shrink-0 text-small leading-[18px] text-signal-ink" style={{ fontFamily: MONO }}>
                $
              </Text>
              <Text
                class="min-w-0 flex-1 text-small leading-[18px] text-foreground"
                style={{ fontFamily: MONO, numberOfLines: 2 }}
              >
                {entry().command ?? ""}
              </Text>
            </View>
            <View class="flex-row items-center gap-2">
              <Text class="shrink-0 text-caption leading-[16px] text-faint" style={{ fontFamily: MONO }}>
                cwd
              </Text>
              <Text
                class="min-w-0 flex-1 truncate text-caption leading-[16px] text-muted-foreground"
                style={{ fontFamily: MONO }}
              >
                {entry().cwd ?? ""}
              </Text>
            </View>
          </View>
        </If>

        <If when={entry().output !== null && entry().output !== ""}>
          <View class="rounded-xl border border-border/50 bg-secondary/40 px-3 py-2">
            <Text
              class={`text-small leading-[18px] ${entry().state === "failed" ? "text-failed" : "text-muted-foreground"}`}
              style={{ fontFamily: MONO, numberOfLines: 8 }}
            >
              {entry().output ?? ""}
            </Text>
          </View>
        </If>

        <ApprovalInline entry={entry} task={props.task} />
      </View>
    </View>
  );
}

function formatAt(at: number | null): string {
  if (at === null) return "";
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function SessionHeader(props: { session: () => AgentSession }) {
  const s = () => props.session();
  const bot = () => botById(s().botId);
  return (
    <View class="flex-row items-center gap-2.5">
      <BotAvatar hue={bot()?.hue ?? 1} mood={moodOf(s().state)} name={bot()?.name} size="sm" />
      <View class="min-w-0 flex-1 flex-row items-baseline gap-1.5">
        <Text class="shrink-0 text-small font-semibold leading-5 text-foreground">{bot()?.name ?? s().botId}</Text>
        <Text class="min-w-0 truncate text-small leading-5 text-muted-foreground">{bot()?.role ?? ""}</Text>
        <If when={kindTag(s().kind) !== null}>
          <Text class="shrink-0 rounded-full bg-secondary px-2 text-caption leading-4 text-muted-foreground">
            {kindTag(s().kind) ?? ""}
          </Text>
        </If>
      </View>
      <If when={s().at !== null}>
        <Text class="shrink-0 text-caption tabular-nums text-faint" style={{ fontFamily: MONO }}>
          {formatAt(s().at)}
        </Text>
      </If>
      <Text class={`shrink-0 text-small ${STATE_TEXT[s().state]}`}>{STATE_LABEL[s().state]}</Text>
    </View>
  );
}

/** 一张专员会话卡：干净的圆角白卡，里面是这位专员自己的上下文与产出 */
function SessionCard(props: { session: () => AgentSession; task: () => Task; index: number }) {
  const session = () => props.session();
  const bot = () => botById(session().botId);
  const failed = () => session().state === "failed";
  const enter = riseIn({ delay: waveDelay(props.index, 40), distance: 10, duration: 380 });
  return (
    <View class="overflow-hidden rounded-[20px] border border-border/60 bg-card" style={enter.style}>
      <View class="flex-row">
        <View class="min-w-0 flex-1 gap-3 p-4">
          <SessionHeader session={session} />

          <If when={session().kind === "delegate"}>
            <View class="gap-3">
              <View class="gap-1">
                <Text class="text-caption font-semibold text-faint">交给它的活</Text>
                <Text class="text-small leading-[1.7] text-foreground">
                  {session().ask ?? "（没有记录交办内容）"}
                </Text>
              </View>
              <View class="h-px bg-border/70" />
              <View class="gap-1">
                <Text class="text-caption font-semibold text-faint">回报</Text>
                <If
                  when={session().report !== null && session().report !== ""}
                  else={
                    <Text class="text-small leading-relaxed text-faint">
                      {failed() ? "没有拿到回报" : "还在独立上下文里干…"}
                    </Text>
                  }
                >
                  <MarkdownBody
                    text={session().report}
                    class={`w-full text-small ${failed() ? "text-failed" : "text-foreground"}`}
                  />
                </If>
              </View>
            </View>
          </If>

          <If when={session().kind === "coder"}>
            <View class="gap-3">
              <If when={session().ask !== null}>
                <View class="gap-1">
                  <Text class="text-caption font-semibold text-faint">交给编程引擎的活</Text>
                  <Text class="text-small leading-[1.7] text-foreground">{session().ask ?? ""}</Text>
                </View>
              </If>
              <View class="gap-0.5">
                <Each of={session().entries} key={(e) => e.id}>
                  {(e, i) => <EntryRow entry={e} task={props.task} index={i()} />}
                </Each>
              </View>
            </View>
          </If>

          <If when={session().kind === "ops" || session().kind === "tool"}>
            <View class="gap-2.5">
              <Each of={session().entries} key={(e) => e.id}>
                {(e, i) => <EntryRow entry={e} task={props.task} index={i()} />}
              </Each>
            </View>
          </If>
        </View>
      </View>
    </View>
  );
}

/** 会话里没有专员、只有挂起审批时的兜底：照样能就地批准 */
function PendingBlock(props: { task: () => Task }) {
  const task = () => props.task();
  return (
    <View class="rounded-[20px] border border-approval/25 bg-approval/[0.07] px-5 py-4">
      <View class="min-w-0 flex-1 gap-2.5">
        <View class="flex-row items-center gap-1.5">
          <Text class="text-small font-semibold text-approval">需要你批准</Text>
        </View>
        <Each of={task().pending} key={(a) => a.id}>
          {(approval) => (
            <View class="gap-0.5">
              <Text class="text-body font-medium text-foreground">{approval().action}</Text>
              <If when={approval().detail.length > 0}>
                <Text class="text-small leading-relaxed text-muted-foreground">{approval().detail}</Text>
              </If>
            </View>
          )}
        </Each>
        <View class="flex-row items-center gap-2">
          <Text class="min-w-0 flex-1 text-small text-faint">批准后继续执行挂起的那一步</Text>
          <Button label="拒绝" variant="ghost" size={TAP_SIZE} onPress={() => reject(task().id)} />
          <Button label="批准" size={TAP_SIZE} onPress={() => approve(task().id)} />
        </View>
      </View>
    </View>
  );
}

/** 主会话的回复：中枢把专员的结果汇总成最终答复（和文档模式的结果卡同一张纸） */
function ReplyCard(props: { task: () => Task }) {
  const task = () => props.task();
  const router = () => botById("assistant");
  const enter = riseIn({ delay: 60, distance: 10, duration: 400 });
  const copyPop = createMotion({});
  let wasCopied = false;
  effect(() => {
    const c = copied();
    if (c && !wasCopied) void copyPop.play({ duration: 280, keyframes: { scale: [1, 1.07, 1] } });
    wasCopied = c;
  });
  return (
    <View class="overflow-hidden rounded-[20px] border border-border/60 bg-card" style={enter.style}>
      <View class="flex-row items-center gap-2.5 border-b border-border/60 px-4 py-2.5">
        <BotAvatar hue={router()?.hue ?? 5} mood="idle" name={router()?.name} size="sm" />
        <View class="min-w-0 flex-1 flex-row items-baseline gap-1.5">
          <Text class="shrink-0 text-small font-semibold text-foreground">{router()?.name ?? "中枢"}</Text>
          <Text class="min-w-0 truncate text-small text-muted-foreground">{router()?.role ?? "统一入口"}</Text>
        </View>
        <Text class="shrink-0 text-caption tabular-nums text-faint" style={{ fontFamily: MONO }}>
          {formatAt(task().finishedAt ?? task().createdAt)}
        </Text>
        <View style={copyPop.style}>
          <Button
            testID="copy-result"
            label={copied() ? "已复制" : "复制"}
            variant="ghost"
            size="xs"
            onPress={() => copyText(task().resultText ?? "")}
          />
        </View>
      </View>
      <View class="px-4 pb-4 pt-3">
        <MarkdownBody testID="session-result-markdown" text={task().resultText} class="w-full text-body text-foreground" quote taskCheckKey={task().id} />
      </View>
      <View class="flex-row items-center gap-2 border-t border-border/60 bg-secondary/45 px-4 py-2.5">
        <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">
          {`由 ${router()?.name ?? "中枢"} 汇总 · ${task().tokens.toLocaleString("en-US")} tokens`}
        </Text>
        <If when={task().cost > 0}>
          <Text class="shrink-0 text-small tabular-nums text-faint">{`$${task().cost.toFixed(5)}`}</Text>
        </If>
      </View>
    </View>
  );
}

/** 失败区：原因 + /login 指引 + 再派一次（文档与会话两种模式共用） */
export function FailureBlock(props: { task: () => Task }) {
  const task = () => props.task();
  const needsLogin = () => /登录|login/i.test(task().error ?? "");
  const enter = riseIn({ distance: 10, duration: 360 });
  return (
    <View
      testID={task().cancelled ? "cancelled-block" : undefined}
      class="gap-3 rounded-[18px] border border-border bg-card p-5"
      style={enter.style}
    >
      <View class="gap-1.5">
        <View class="flex-row items-center gap-2">
          <View class={`size-2 shrink-0 rounded-full ${task().cancelled ? "bg-faint" : "bg-failed"}`} />
          <Text class="text-small font-semibold text-foreground">{task().cancelled ? "已取消" : "失败原因"}</Text>
        </View>
        <Text class="min-w-0 text-body leading-[1.7] text-foreground">
          {task().cancelled ? "这条任务已中止，执行循环与子进程已停止。" : cleanErrorText(task().error)}
        </Text>
      </View>

      <If when={needsLogin()}>
        <View class="flex-row items-center gap-2 rounded-xl border border-border/60 bg-card px-3 py-2.5">
          <Text class="text-caption text-faint" style={{ fontFamily: MONO }}>$</Text>
          <Text class="min-w-0 flex-1 text-small leading-relaxed text-muted-foreground">
            在终端运行 claude 并 /login 后，再派一次这个任务
          </Text>
        </View>
      </If>

      <View class="flex-row items-center gap-2.5">
        <Button
          testID="retry-task"
          label={sending() ? "派活中…" : "再派一次"}
          variant="secondary"
          size="sm"
          disabled={sending()}
          onPress={() => void redispatch(task().id)}
        />
        <Text class="min-w-0 flex-1 truncate text-small text-faint">作为新任务重新交给 Router</Text>
      </View>
    </View>
  );
}

function ParticipantChip(props: { bot: () => Bot | undefined }) {
  const bot = () => props.bot();
  return (
    <View class="flex-row items-center gap-1.5 rounded-lg border border-border/60 bg-card py-0.5 pe-2.5 ps-1">
      <BotAvatar hue={bot()?.hue ?? 1} mood="idle" name={bot()?.name} size="sm" />
      <Text class="text-small font-medium text-foreground">{bot()?.name ?? "助手"}</Text>
      <Text class="text-caption text-faint">{bot()?.role ?? ""}</Text>
    </View>
  );
}

export function TaskSession(props: { task: () => Task }) {
  const task = () => props.task();
  const sessions = () => task().sessions;
  const router = () => botById("assistant");
  const hasResult = () => task().resultText !== null && task().resultText !== "";
  const failed = () => task().state === "failed";
  const pendingOnly = () => sessions().length === 0 && task().pending.length > 0;
  const thinking = () => sessions().length === 0 && !hasResult() && !failed() && task().pending.length === 0;
  // 参与者：中枢 + 出现过的专员（同一个专员多次会话只占一个位置）
  const workers = (): AgentSession[] => {
    const seen: Record<string, boolean> = {};
    const out: AgentSession[] = [];
    for (const s of sessions()) {
      if (seen[s.botId]) continue;
      seen[s.botId] = true;
      out.push(s);
    }
    return out;
  };
  const summary = () => {
    const n = sessions().length;
    const m = workers().length;
    if (n === 0) return "只有中枢";
    return `${m} 位专员 · ${n} 段专员会话`;
  };

  return (
    <View class="gap-4">
      {/* 谁在这段会话里：中枢 + 各位专员，右侧是任务当前状态 */}
      <View class="gap-2.5">
        <View class="flex-row items-center gap-2">
          <Text class="shrink-0 text-small font-semibold text-faint">会话</Text>
          <Text class="min-w-0 flex-1 truncate text-small text-faint">{summary()}</Text>
          <StatusBadge state={task().state} pulse={task().state === "running"} />
        </View>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <ParticipantChip bot={router} />
          <Each of={workers()} key={(s) => s.botId}>
            {(worker) => (
              <View class="flex-row items-center gap-1.5">
                <Text class="text-small text-faint">›</Text>
                <ParticipantChip bot={() => botById(worker().botId)} />
              </View>
            )}
          </Each>
        </View>
      </View>

      {/* 你的派活 */}
      <View class="gap-1.5 rounded-[20px] bg-secondary/55 px-4 py-3.5">
        <View class="flex-row items-center gap-2">
          <Text class="text-small font-semibold text-muted-foreground">你</Text>
          <View class="size-[3px] rounded-full bg-faint/60" />
          <Text class="text-caption tabular-nums text-faint" style={{ fontFamily: MONO }}>
            {`${formatAt(task().createdAt)} 派活`}
          </Text>
        </View>
        <Text class="text-body font-medium leading-[1.6] text-foreground">{task().title}</Text>
      </View>

      {/* 各专员的独立会话，按发生顺序 */}
      <If when={sessions().length > 0}>
        <View class="gap-3">
          <Each of={sessions()} key={(s) => s.id}>
            {(session, index) => <SessionCard session={session} task={task} index={index()} />}
          </Each>
        </View>
      </If>

      <If when={pendingOnly()}>
        <PendingBlock task={task} />
      </If>

      {/* 还没有专员接手：中枢在想 */
      }
      <If when={task().state === "running" || task().state === "queued"}>
        <View class="gap-3">
          <LiveStreamPanel task={task} />
          <If when={thinking()}>
            <View class="flex-row items-center gap-2.5 rounded-2xl border border-border/60 bg-card px-4 py-3">
              <BotAvatar hue={router()?.hue ?? 5} mood="working" name={router()?.name} size="sm" />
              <Text class="min-w-0 flex-1 text-small text-muted-foreground">
                {task().state === "queued" ? "排队中，中枢马上接手…" : "中枢正在统筹各位专员…"}
              </Text>
              <View class="flex-row items-center gap-1">
                <View class="size-1 animate-pulse rounded-full bg-faint" />
                <View class="size-1 animate-pulse rounded-full bg-faint" />
                <View class="size-1 animate-pulse rounded-full bg-faint" />
              </View>
            </View>
          </If>
        </View>
      </If>

      <If when={hasResult()}>
        <ReplyCard task={task} />
      </If>

      <If when={failed()}>
        <FailureBlock task={task} />
      </If>

      <View class="flex-row items-center gap-1.5 pt-1">
        <Text class="text-caption text-faint">会话只列已落盘的记录</Text>
        <View class="size-[2px] rounded-full bg-faint/60" />
        <Text class="text-caption text-faint">专员的中间往返不出它的独立上下文</Text>
      </View>
    </View>
  );
}
