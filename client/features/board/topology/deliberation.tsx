import { Text, View } from "nsh";
import type { DeliberationRoundDto, DeliberationSpeechDto } from "../../core/api/client";
import { BotAvatar } from "../../../ui/brand/avatar";
import { Button } from "../../../ui/controls/button";
import { MarkdownBody } from "../content/markdown-body";
import { springRise } from "../../../ui/foundation/motion";
import { copyText, copied } from "../views/session";
import { continueTask, followUpError, followUpSending, type BotMood, type Task } from "../../state/store";

/**
 * 圆桌探讨视图：把一场多 Bot 交锋摊成「分轮发言流 + 中枢定稿」。
 * - 第 1 轮独立提案：各位专员互不偷看，先亮底牌；
 * - 中间轮交叉质询：拿到别人原文后点名挑错、回应质疑、修正立场；
 * - 最后一轮中枢定稿：收敛共识、摆清分歧与取舍、给出下一步行动（产出后单独高亮成定稿卡，不重复渲染）。
 * 运行中轮询只更新数据，已挂载的发言卡不闪动；running / queued 的发言显示轻骨架与呼吸圆点。
 */

function moodOf(state: string): BotMood {
  if (state === "running") return "working";
  if (state === "failed") return "failed";
  return "idle";
}

function SpeechCard(props: { speech: () => DeliberationSpeechDto }) {
  const s = () => props.speech();
  const enter = springRise({ distance: 6 });
  const badge = () => {
    if (s().state === "running") return "思考中";
    if (s().state === "failed") return "本轮未接上";
    if (s().state === "queued") return "等待中";
    return null;
  };
  return (
    <View
      testID={`delib-speech-${s().id}`}
      class={`gap-2.5 rounded-2xl border p-4 ${
        s().state === "failed" ? "border-failed/25 bg-failed/[0.03]" : "border-border/70 bg-card"
      }`}
      style={enter.style}
    >
      <View class="flex-row items-center gap-2.5">
        <BotAvatar hue={s().hue} mood={moodOf(s().state)} name={s().name} botId={s().botId} size="sm" pixelSize={36} />
        <View class="min-w-0 gap-0.5">
          <Text class="text-small font-semibold text-foreground">{s().name}</Text>
          <Text class="text-caption text-muted-foreground">{s().role}</Text>
        </View>
        <View class="flex-1" />
        <If when={badge() !== null}>
          <View
            class={`flex-row items-center gap-1.5 rounded-full px-2.5 py-1 ${
              s().state === "running" ? "bg-signal/10" : s().state === "failed" ? "bg-failed/10" : "bg-secondary/70"
            }`}
          >
            {s().state === "running" ? <View class="size-1.5 rounded-full bg-signal animate-pulse" /> : null}
            <Text
              class={`text-caption font-medium ${
                s().state === "running" ? "text-signal-ink" : s().state === "failed" ? "text-failed" : "text-muted-foreground"
              }`}
            >
              {badge() ?? ""}
            </Text>
          </View>
        </If>
      </View>

      <If when={s().factUnverified === true}>
        <View class="rounded-xl border border-approval/25 bg-approval/[0.06] px-3 py-2">
          <Text class="text-caption text-approval">只读查证未成功，本段已回退为模型观点推演 · 结论未经文件或网页核实</Text>
        </View>
      </If>

      <If
        when={s().text !== null}
        else={
          <If
            when={s().state === "failed"}
            else={
              <View class="mt-1 gap-2 opacity-70">
                <View class="h-2.5 w-11/12 rounded-full bg-secondary" />
                <View class="h-2.5 w-3/4 rounded-full bg-secondary" />
              </View>
            }
          >
            <Text class="text-small leading-relaxed text-muted-foreground">{s().error || "模型这次没有返回正文，其他席位继续。"}</Text>
          </If>
        }
      >
        <MarkdownBody text={s().text} />
      </If>
    </View>
  );
}

interface FinalSection {
  title: string;
  body: string;
}

/** 把「## 共识 / ## 分歧与取舍 / ## 建议行动」拆成小标题块；没匹配到标题就整体兜底 */
export function splitFinalSections(text: string): FinalSection[] {
  const lines = text.split(/\r?\n/);
  const out: FinalSection[] = [];
  let cur: FinalSection | null = null;
  for (const line of lines) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      if (cur && (cur.title || cur.body.trim())) out.push(cur);
      cur = { title: m[1] ?? "", body: "" };
    } else if (cur) {
      cur.body += (cur.body ? "\n" : "") + line;
    } else if (line.trim()) {
      cur = { title: "", body: line };
    }
  }
  if (cur && (cur.title || cur.body.trim())) out.push(cur);
  return out.length > 0 ? out : [{ title: "", body: text }];
}

/** 从定稿的「## 建议行动」块提取下一步指令；标题没匹配上就用全文 */
function actionPlanOf(text: string): string {
  const sec = splitFinalSections(text).find((s) => s.title.includes("行动") || s.title.includes("建议"));
  return (sec?.body ?? text).trim();
}

function FinalCard(props: { text: () => string; task: () => Task }) {
  const enter = springRise({ distance: 8 });
  const rows = () => splitFinalSections(props.text()).map((sec, i) => ({ ...sec, i }));
  return (
    <View
      testID="delib-final"
      class="gap-4 rounded-2xl border border-signal/30 bg-signal/[0.06] p-5"
      style={enter.style}
    >
      <View class="flex-row items-center gap-2.5">
        <BotAvatar hue={5} mood="idle" name="中枢" size="sm" pixelSize={36} />
        <View class="gap-0.5">
          <Text class="text-body font-semibold text-foreground">中枢定稿</Text>
          <Text class="text-caption text-muted-foreground">收敛共识 · 摆清分歧 · 下一步行动</Text>
        </View>
        <View class="flex-1" />
        <Button
          testID="delib-copy"
          label={copied() ? "已复制" : "复制定稿"}
          variant="ghost"
          size="xs"
          onPress={() => copyText(props.text())}
        />
      </View>

      <View class="gap-4 border-t border-signal/15 pt-4">
        <Each of={rows()} key={(r) => String(r.i)}>
          {(row) => (
            <View class="gap-1.5">
              {row().title ? <Text class="text-small font-semibold text-signal-ink">{row().title}</Text> : null}
              <MarkdownBody text={row().body.trim()} />
            </View>
          )}
        </Each>
      </View>

      <View class="gap-2 border-t border-signal/15 pt-3.5">
        <View class="flex-row flex-wrap items-center gap-2">
          <Button
            testID="delib-dispatch-actions"
            label={followUpSending() ? "派出中…" : "按建议行动派活"}
            size="sm"
            disabled={followUpSending()}
            onPress={() => void continueTask(props.task(), actionPlanOf(props.text()))}
          />
          <Button
            testID="delib-debate-more"
            label="再辩一轮"
            variant="secondary"
            size="sm"
            disabled={followUpSending()}
            onPress={() => {
              const seats = (props.task().deliberation?.participants ?? [])
                .map((p) => p.botId)
                .filter((id) => id !== "assistant");
              void continueTask(props.task(), "针对上一轮定稿中仍未收敛的分歧继续交锋：逐条回应对方质疑，给出修正后的立场与取舍。", {
                deliberate: true,
                botIds: seats,
              });
            }}
          />
          <Text class="text-caption text-faint">都会带着本轮定稿作为背景</Text>
        </View>
        <If when={followUpError() !== null}>
          <Text testID="delib-next-error" class="text-caption text-destructive">{followUpError() ?? ""}</Text>
        </If>
      </View>
    </View>
  );
}

function RoundBlock(props: { round: () => DeliberationRoundDto }) {
  const r = () => props.round();
  const doneCount = () => r().speeches.filter((s) => s.state === "done").length;
  return (
    <View testID={`delib-round-${r().index}`} class="gap-3">
      <View class="flex-row items-baseline gap-2.5 pt-1">
        <View class="h-5 min-w-5 items-center justify-center rounded-md bg-secondary px-1">
          <Text class="text-caption font-semibold tabular-nums text-foreground">{String(r().index)}</Text>
        </View>
        <Text class="shrink-0 text-body font-semibold text-foreground">{r().title}</Text>
        <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">{r().subtitle}</Text>
        <Text class="shrink-0 text-caption tabular-nums text-faint">{`${doneCount()}/${r().speeches.length}`}</Text>
      </View>
      <Each of={r().speeches} key={(s) => s.id}>
        {(s) => <SpeechCard speech={s} />}
      </Each>
    </View>
  );
}

export function RoundtablePanel(props: { task: () => Task }) {
  const delib = () => props.task().deliberation;
  const finalText = () => delib()?.finalText ?? null;
  // finalText 还没产出时把第 3 轮中枢的实时发言也摆出来；产出后由 FinalCard 接管，避免同一段长文出现两遍
  const visibleRounds = () => {
    const list = delib()?.rounds ?? [];
    return finalText() ? list.filter((r) => r.phase !== "synthesize").map((r, i) => ({ r, i })) : list.map((r, i) => ({ r, i }));
  };
  const seats = () => (delib()?.participants ?? []).slice(0, 5).map((p, i) => ({ ...p, i }));
  const isRunning = () => delib()?.status === "running";
  const statusLine = () => {
    const d = delib();
    if (!d) return "";
    if (d.status === "running") {
      const cur = d.rounds.find((r) => r.index === d.currentRound);
      return `第 ${d.currentRound}/${d.roundsPlanned} 轮 · ${cur?.title ?? "交锋"}进行中`;
    }
    if (d.status === "failed") return "圆桌未跑完";
    return `${d.roundsPlanned} 轮交锋已收敛 · 可直接按建议行动派下一步`;
  };

  return (
    <View testID="delib-panel" class="gap-5">
      <View class="flex-row items-center gap-3 border-t border-border pt-5">
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row items-center gap-2">
            <Text class="text-body font-semibold text-foreground">圆桌探讨</Text>
            {isRunning() ? <View class="size-2 rounded-full bg-signal animate-pulse" /> : null}
          </View>
          <Text class="text-caption text-muted-foreground">{statusLine()}</Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <Each of={seats()} key={(p) => p.botId}>
            {(p) => <BotAvatar hue={p().hue} mood="idle" name={p().name} botId={p().botId} size="sm" pixelSize={28} />}
          </Each>
          <BotAvatar hue={5} mood="idle" name="中枢" size="sm" pixelSize={28} />
        </View>
      </View>

      <Each of={visibleRounds()} key={(item) => String(item.r.index)}>
        {(item) => <RoundBlock round={() => item().r} />}
      </Each>

      {finalText() ? <FinalCard text={() => finalText() ?? ""} task={props.task} /> : null}
    </View>
  );
}
