/** 详情页执行轨迹时间线行 */

import { springRise, waveDelay } from "../../../ui/foundation/motion";
import { MONO } from "../../../ui/foundation/type";
import { Icon } from "../../../ui/icon";
import { formatClock, type StepState } from "../../state/store";
import { signal, Text, View } from "nsh";

export type RailStep = { id: string; label: string; state: StepState; at: number | null; note: string | null; last: boolean };

const STEP_LABEL: Record<StepState, string> = {
  pending: "待执行",
  running: "执行中",
  done: "完成",
  blocked: "等你批准",
  skipped: "已跳过",
  failed: "失败",
};

const STEP_TEXT: Record<StepState, string> = {
  pending: "text-faint",
  running: "text-signal-ink font-medium",
  done: "text-muted-foreground",
  blocked: "text-approval font-medium",
  skipped: "text-faint",
  failed: "text-failed",
};

function StepNode(props: { state: StepState }) {
  const s = props.state;
  return (
    <View class="w-5 shrink-0 items-center">
      <If
        when={s === "done"}
        else={
          <If
            when={s === "running"}
            else={
              <If
                when={s === "blocked"}
                else={
                  <If
                    when={s === "failed"}
                    else={<View class="mt-1.5 size-2.5 rounded-full border border-faint/60 bg-transparent" />}
                  >
                    <View class="mt-1.5 size-2.5 rounded-full bg-destructive" />
                  </If>
                }
              >
                <View class="mt-1.5 size-2.5 rounded-full bg-approval" />
              </If>
            }
          >
            <View class="mt-1.5 size-2.5 rounded-full bg-signal animate-pulse" />
          </If>
        }
      >
        <Icon name="breeze-check" class="mt-1 size-3.5 tint-muted-foreground" />
      </If>
    </View>
  );
}

export function TimelineRow(props: { step: () => RailStep; index: number }) {
  const step = () => props.step();
  const state = () => step().state;
  const dim = () => state() === "pending" || state() === "skipped";
  const enter = springRise({ delay: waveDelay(props.index, 24), distance: 8 });
  return (
    <View class="flex-row items-start gap-2.5 py-1.5" style={enter.style}>
      <StepNode state={state()} />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`text-small leading-5 ${dim() ? "text-muted-foreground" : state() === "running" ? "font-medium text-foreground" : "text-muted-foreground"}`}>
          {step().label}
        </Text>
        <If when={step().note !== null}>
          <Text class="text-caption leading-4 text-muted-foreground" style={{ fontFamily: MONO, numberOfLines: 2 }}>
            {step().note ?? ""}
          </Text>
        </If>
      </View>
      <View class="shrink-0 flex-row items-center gap-2.5 pt-1">
        <If when={step().at !== null}>
          <Text class="text-caption leading-4 tabular-nums text-faint" style={{ fontFamily: MONO }}>
            {formatClock(step().at ?? 0)}
          </Text>
        </If>
        <Text class={`w-12 text-end text-caption leading-4 ${STEP_TEXT[state()]}`}>{STEP_LABEL[state()]}</Text>
      </View>
    </View>
  );
}
