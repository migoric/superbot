import { createMotion, Text, View } from "nsh";
import { Button as BaseButton, Dialog, Input } from "nsh/base";
import { BotAvatar } from "../../ui/brand/avatar";
import { Button, IconButton } from "../../ui/controls/button";
import { Icon } from "../../ui/icon";
import { SHADOW_FLOAT } from "../../ui/foundation/atmosphere";
import { SPRING } from "../../ui/foundation/motion";
import {
  botById,
  botDraftBrief,
  botDraftEffort,
  botDraftHue,
  botDraftName,
  botDraftRole,
  botDraftSkills,
  botEditingId,
  botFormError,
  botFormOpen,
  botSaving,
  closeBotForm,
  openMarket,
  submitBot,
} from "../state/store";

/**
 * 新建 / 编辑专员对话框。
 * 只保留真实生效的设置：名字与角色（内置专员固定）、职责 brief、会的本事 skills、推理强度 effort、身份色。
 * 运行方式固定为内置模型专员（独立上下文，带只读材料工具）；写代码由内置鲁班走多引擎编程。
 * 内置专员允许改职责 / 本事 / 推理强度 / 身份色（服务端写入覆盖文件，不改名字）。
 */

const HUES: { hue: number; dot: string }[] = [
  { hue: 1, dot: "bg-tone-blue-ink" },
  { hue: 2, dot: "bg-tone-apricot-ink" },
  { hue: 3, dot: "bg-tone-rose-ink" },
  { hue: 4, dot: "bg-tone-lilac-ink" },
  { hue: 5, dot: "bg-tone-sage-ink" },
];

const FIELD =
  "h-9 w-full rounded-xl border border-border/70 bg-secondary/45 px-3 text-small text-foreground transition-colors duration-200 placeholder:text-faint focus:border-signal/40 focus:bg-card";

const BARE =
  "w-full bg-transparent px-0 text-foreground placeholder:text-faint";

const EFFORTS: { id: string; label: string }[] = [
  { id: "low", label: "低" },
  { id: "medium", label: "中" },
  { id: "high", label: "高" },
  { id: "xhigh", label: "极高" },
];

function ChipRow(props: {
  label: string;
  hint?: string;
  testPrefix: string;
  options: { id: string; label: string }[];
  value: () => string;
  onPick: (id: string) => void;
}) {
  return (
    <View class="gap-1.5">
      <View class="flex-row items-baseline gap-1.5">
        <Text class="text-small font-medium text-foreground">{props.label}</Text>
        <If when={props.hint !== undefined}>
          <Text class="text-caption text-faint">{props.hint ?? ""}</Text>
        </If>
      </View>
      <View class="flex-row flex-wrap gap-1.5">
        <Each of={props.options} key={(o) => o.id}>
          {(opt) => {
            const on = () => props.value() === opt().id;
            return (
              <BaseButton
                testID={`${props.testPrefix}-${opt().id}`}
                onPress={() => props.onPick(opt().id)}
                class={`justify-center shrink-0 h-7 flex-row items-center rounded-full px-3 transition-colors duration-150 ${
                  on() ? "bg-primary" : "border border-border/60 bg-secondary/40 hover:bg-secondary"
                }`}
              >
                <Text class={`text-small ${on() ? "font-medium text-primary-foreground" : "text-muted-foreground"}`}>{opt().label}</Text>
              </BaseButton>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

function HuePicker() {
  return (
    <View class="shrink-0 flex-row items-center gap-0.5">
      <Each of={HUES} key={(h) => String(h.hue)}>
        {(item) => {
          const selected = () => botDraftHue() === item().hue;
          return (
            <View
              testID={`bot-hue-${item().hue}`}
              accessibilityLabel={`身份色 ${item().hue}`}
              role="button"
              onPress={() => botDraftHue.set(item().hue)}
              class={`size-6 items-center justify-center rounded-full border transition-[border-color,transform] duration-150 ease-out active:scale-90 ${
                selected() ? "border-foreground" : "border-transparent hover:border-border"
              }`}
            >
              <View class={`size-3.5 rounded-full ${item().dot}`} />
            </View>
          );
        }}
      </Each>
    </View>
  );
}

export function BotForm() {
  const busy = () => botSaving();
  const editing = () => botEditingId() !== null;
  const editingBot = () => {
    const id = botEditingId();
    return id ? botById(id) : undefined;
  };
  const isBuiltin = () => editingBot()?.builtin === true;
  const isCoder = () => editingBot()?.id === "coder";
  const pop = createMotion({
    enter: {
      spring: SPRING.breeze,
      keyframes: [
        { opacity: 0, translateY: 16 },
        { opacity: 1, translateY: 0 },
      ],
    },
  });

  return (
    <Dialog
      open={botFormOpen()}
      animation="fade"
      onOpenChange={(e) => {
        if (!e.open) closeBotForm();
      }}
      backdropClass="bg-black/30"
      accessibilityLabel={editing() ? "编辑专员" : "新建 bot"}
      class="relative m-auto w-[560px] max-w-[94%]"
    >
      <View
        class="w-full gap-4 rounded-[26px] border border-border/60 bg-popover p-6"
        style={{ ...pop.style, boxShadow: SHADOW_FLOAT }}
      >
        <View class="absolute end-3 top-3">
          <IconButton icon="x" label="关闭" size="sm" onPress={closeBotForm} />
        </View>

        <View class="gap-1 pe-8">
          <Text class="text-title font-semibold tracking-[-0.025em] text-popover-foreground">
            {editing() ? "编辑专员" : "新建 bot"}
          </Text>
          <Text class="text-small leading-relaxed text-muted-foreground">
            {isBuiltin()
              ? "内置专员的名字与角色固定；职责、本事、推理强度和身份色可改，保存后立即生效。"
              : editing()
                ? "改它的职责、本事和推理强度——保存后中枢与专员名册立刻按新设置来。"
                : "一句话就够，建好直接用。以后跟它说「以后……」，它会自己记成规矩。"}
          </Text>
        </View>

        <View class="gap-3 rounded-2xl border border-border/60 bg-card p-4">
          <View class="flex-row items-center gap-3">
            <BotAvatar hue={botDraftHue()} mood="idle" name={botDraftName().trim() || "助"} botId={botEditingId() ?? undefined} size="lg" />
            <View class="min-w-0 flex-1 gap-0.5">
              <Input
                testID="bot-name"
                value={botDraftName()}
                readonly={isBuiltin()}
                onChange={({ value }) => botDraftName.set(value)}
                onSubmit={() => void submitBot()}
                submitBehavior="submit"
                placeholder="它的名字，比如 小译"
                class={`h-7 ${BARE} text-body font-medium ${isBuiltin() ? "opacity-60" : ""}`}
              />
              <Input
                testID="bot-role"
                value={botDraftRole()}
                readonly={isBuiltin()}
                onChange={({ value }) => botDraftRole.set(value)}
                onSubmit={() => void submitBot()}
                submitBehavior="submit"
                placeholder="角色标签（可选），比如 翻译"
                class={`h-6 ${BARE} text-small text-muted-foreground ${isBuiltin() ? "opacity-60" : ""}`}
              />
            </View>
            <HuePicker />
          </View>
          <View class="h-px bg-border/50" />
          <View class="gap-1.5">
            <View class="flex-row items-baseline gap-1.5">
              <Text class="text-small font-medium text-foreground">它帮你做什么</Text>
              <Text class="text-small text-faint">一句话，写进它的职责说明</Text>
            </View>
            <Input
              testID="bot-brief"
              value={botDraftBrief()}
              onChange={({ value }) => botDraftBrief.set(value)}
              onSubmit={() => void submitBot()}
              submitBehavior="submit"
              placeholder="比如：把中英文材料互译，保留术语不意译"
              class={FIELD}
            />
          </View>
        </View>

        <View class="gap-3 rounded-2xl border border-border/60 bg-card p-4">
          <View class="flex-row items-center gap-2">
            <Text class="text-small font-medium text-foreground">运行方式</Text>
            <View class="flex-1" />
            <View
              testID="bot-agent-agentia"
              class="h-7 flex-row items-center rounded-full bg-primary px-3"
            >
              <Text class="text-small font-medium text-primary-foreground">内置模型专员</Text>
            </View>
          </View>
          <Text class="text-caption leading-relaxed text-muted-foreground">
            {isCoder()
              ? "鲁班按任务自动或按指定引擎调度 Claude Code / Codex / Kimi / DeepSeek；推理强度真实控制它的迭代轮数与输出预算。"
              : "独立上下文运行，带只读材料工具（读文件、列目录、看 git 改动、抓网页），不改你的本机文件。"}
          </Text>
          <View class="h-px bg-border/50" />
          <ChipRow
            label="推理强度"
            hint="真实控制思考深度、输出篇幅与编程迭代预算"
            testPrefix="bot-effort"
            options={EFFORTS}
            value={botDraftEffort}
            onPick={(id) => botDraftEffort.set(id)}
          />
        </View>

        <View class="gap-1.5">
          <TextFieldSkills />
        </View>

        <If when={botFormError() !== null}>
          <Text class="text-small text-destructive" testID="bot-error">
            {botFormError() ?? ""}
          </Text>
        </If>

        <View class="flex-row items-center gap-2 border-t border-border pt-4">
          <View class="min-w-0 flex-1 gap-0.5">
            <View class="flex-row items-center gap-1">
              <BaseButton
                testID="bot-open-market"
                onPress={() => {
                  closeBotForm();
                  openMarket();
                }}
                class="justify-center h-6 flex-row items-center gap-1 rounded-sm px-1 transition-colors duration-150 hover:bg-foreground/5 active:bg-selected"
              >
                <Icon name="breeze-store" class="size-3.5 tint-signal-ink" />
                <Text class="text-small font-medium text-signal-ink">去助手市场挑现成的</Text>
              </BaseButton>
            </View>
            <Text class="text-caption text-faint">自建专员专注纯文本产出；改代码请交给内置的鲁班</Text>
          </View>
          <Button label="取消" variant="ghost" size="md" onPress={closeBotForm} disabled={busy()} />
          <Button
            label={botSaving() ? (editing() ? "保存中…" : "创建中…") : editing() ? "保存" : "创建"}
            size="md"
            onPress={() => void submitBot()}
            disabled={busy()}
          />
        </View>
      </View>
    </Dialog>
  );
}

function TextFieldSkills() {
  return (
    <View class="gap-1.5">
      <View class="flex-row items-baseline gap-1.5">
        <Text class="text-small font-medium text-foreground">会的本事</Text>
        <Text class="text-caption text-faint">可选，用逗号隔开，最多 6 个；写进分工名单，中枢按它派活</Text>
      </View>
      <Input
        testID="bot-skills"
        value={botDraftSkills()}
        onChange={({ value }) => botDraftSkills.set(value)}
        onSubmit={() => void submitBot()}
        submitBehavior="submit"
        placeholder="比如：中英互译，保留术语，润色"
        class={FIELD}
      />
    </View>
  );
}
