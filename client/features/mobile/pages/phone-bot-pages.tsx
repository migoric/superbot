import { AlertDialog, Button as BaseButton, Input } from "nsh/base";
import { Scroll, Text, View, signal } from "nsh";
import { BotAvatar } from "../../../ui/brand/avatar";
import { Icon } from "../../../ui/icon";
import { SHADOW_CARD } from "../../../ui/foundation/atmosphere";
import {
  addBotRule,
  botById,
  botDraftBrief,
  botDraftEffort,
  botDraftHue,
  botDraftName,
  botDraftRole,
  botDraftSkills,
  botEditingId,
  botFormError,
  botSaving,
  bots,
  closeBotForm,
  closeMarket,
  composerRef,
  detailOpen,
  installMarketItem,
  marketBusy,
  marketData,
  marketError,
  marketQuery,
  marketTab,
  openBotForm,
  removeBotRule,
  removeCustomBot,
  setTargetBot,
  submitBot,
  tasks,
  type Bot,
} from "../../state/store";
import { openPhoneDispatch, phoneBotProfileId, phoneSection } from "../model/phone-state";

const EFFORT_OPTIONS: Array<{ id: string; label: string }> = [
  { id: "low", label: "快速" },
  { id: "medium", label: "均衡" },
  { id: "high", label: "深入" },
  { id: "xhigh", label: "极限" },
];

function SubpageHeader(props: { title: string; backTestID: string; backLabel?: string; onBack: () => void }) {
  return (
    <View class="relative h-12 flex-row items-center justify-between border-b border-border/40 px-3">
      <BaseButton
        testID={props.backTestID}
        onPress={props.onBack}
        class="min-h-[44px] flex-row items-center justify-center gap-0.5 rounded-xl pr-3"
      >
        <Icon name="chevron-left" class="size-5 tint-primary" />
        <Text class="text-small font-medium text-primary">{props.backLabel ?? "返回"}</Text>
      </BaseButton>
      <View class="pointer-events-none absolute inset-x-0 items-center">
        <Text class="max-w-[200px] truncate text-body font-semibold text-foreground">{props.title}</Text>
      </View>
      <View class="w-12" />
    </View>
  );
}

function dispatchToBot(b: Bot): void {
  phoneBotProfileId.set(null);
  setTargetBot(b.id);
  detailOpen.set(false);
  phoneSection.set("tasks");
  openPhoneDispatch("fan");
  setTimeout(() => composerRef()?.focus(), 30);
}

/** 专员档案：职责/本事/可调用成员、长期规矩增删、编辑设置、派活给 TA、删除自建专员 */
export function PhoneBotProfilePage() {
  const bot = () => bots().find((b) => b.id === phoneBotProfileId());
  const ruleDraft = signal("");
  const ruleError = signal("");
  const ruleBusy = signal(false);
  const deleteError = signal("");

  const submitRule = async () => {
    const b = bot();
    if (!b || ruleBusy()) return;
    ruleBusy.set(true);
    ruleError.set("");
    const err = await addBotRule(b.id, ruleDraft());
    if (err) ruleError.set(err);
    else ruleDraft.set("");
    ruleBusy.set(false);
  };

  const confirmDelete = async (b: Bot) => {
    const res = await AlertDialog.show({
      title: `删除专员「${b.name}」？`,
      description: "它的长期规矩与「可以调用」关系会一并清理，历史任务记录保留。此操作不可撤销。",
      presentation: "actionSheet",
      actions: [
        { id: "del", label: "删除专员", role: "destructive" },
        { id: "cancel", label: "取消", role: "cancel" },
      ],
    }).catch(() => ({ action: null }));
    if (res.action !== "del") return;
    const err = await removeCustomBot(b.id);
    if (err) deleteError.set(err);
    else phoneBotProfileId.set(null);
  };

  return (
    <View class="flex-1 bg-transparent">
      <SubpageHeader title="专员档案" backTestID="phone-bot-profile-back" onBack={() => phoneBotProfileId.set(null)} />
      <If when={bot()} else={<Text class="p-8 text-center text-small text-muted-foreground">这位专员已不存在</Text>}>
        {(b) => (
          <View class="min-h-0 flex-1">
            <Scroll class="flex-1" fadingEdgeLength={12}>
              <View class="gap-3 px-4 pt-3.5 pb-4">
                {/* 主卡：头像、名字、职责与本领导 */}
                <View class="gap-3 rounded-[22px] border border-border/50 bg-card p-4" style={{ boxShadow: SHADOW_CARD }}>
                  <View class="flex-row items-center gap-3.5">
                    <BotAvatar botId={b().id} name={b().name} hue={b().hue} mood="idle" size="lg" />
                    <View class="min-w-0 flex-1 gap-1">
                      <View class="flex-row items-center gap-2">
                        <Text class="text-[20px] font-bold text-foreground">{b().name}</Text>
                        <Text class="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {b().id === "assistant" ? "统筹入口" : b().builtin ? "内置专员" : "自建专员"}
                        </Text>
                      </View>
                      <Text class="text-small text-muted-foreground">{b().role}</Text>
                      <Text class="text-caption text-faint">
                        {`${EFFORT_OPTIONS.find((e) => e.id === (b().effort ?? "medium"))?.label ?? "均衡"}推理 · ${b().kind === "ops" ? "本机操作（需审批）" : b().kind === "code" ? "编程专员" : b().kind === "router" ? "分派与统筹" : "纯文本任务"}`}
                      </Text>
                    </View>
                  </View>
                  <If when={(b().brief ?? "").length > 0}>
                    <Text class="text-small leading-relaxed text-foreground">{b().brief}</Text>
                  </If>
                  <If when={(b().skills?.length ?? 0) > 0}>
                    <View class="flex-row flex-wrap gap-1.5">
                      <Each of={b().skills ?? []} key={(s) => s}>
                        {(s) => (
                          <View class="rounded-full bg-primary/10 px-2.5 py-1">
                            <Text class="text-caption font-medium text-primary">{s()}</Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                  <If when={(b().canCall?.length ?? 0) > 0}>
                    <View class="gap-1 border-t border-border/40 pt-2.5">
                      <Text class="text-caption text-faint">协作时可以转交给</Text>
                      <View class="flex-row flex-wrap gap-1.5">
                        <Each of={(b().canCall ?? []).slice()} key={(id) => id}>
                          {(id) => (
                            <Text class="text-caption text-muted-foreground">{`@${botById(id())?.name ?? id()}`}</Text>
                          )}
                        </Each>
                      </View>
                    </View>
                  </If>
                  <View class="flex-row items-center gap-2 pt-0.5">
                    <BaseButton
                      testID="phone-bot-profile-dispatch"
                      onPress={() => dispatchToBot(b())}
                      class="h-11 flex-1 flex-row items-center justify-center gap-1.5 rounded-xl bg-primary"
                    >
                      <Icon name="breeze-send" class="size-4 tint-primary-foreground" />
                      <Text class="text-small font-semibold text-primary-foreground">派活给 TA</Text>
                    </BaseButton>
                    <If when={b().id !== "assistant"}>
                      <BaseButton
                        testID="phone-bot-profile-edit"
                        onPress={() => openBotForm(b())}
                        class="h-11 flex-row items-center justify-center rounded-xl border border-border bg-secondary/50 px-4"
                      >
                        <Text class="text-small font-medium text-foreground">编辑设置</Text>
                      </BaseButton>
                    </If>
                  </View>
                </View>

                {/* 长期规矩 */}
                <View class="gap-2.5 rounded-[22px] border border-border/50 bg-card p-4">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-body font-semibold text-foreground">长期规矩</Text>
                    <Text class="text-caption text-muted-foreground">{`${b().rules?.length ?? 0} 条`}</Text>
                  </View>
                  <Text class="text-caption leading-relaxed text-muted-foreground">每次给这位专员派活都会自动带上这些规矩，不用反复叮嘱。</Text>
                  <If when={(b().rules?.length ?? 0) === 0}>
                    <Text class="text-caption text-faint">还没有长期规矩。</Text>
                  </If>
                  <Each of={(b().rules ?? []).slice()} key={(r) => r.id}>
                    {(r) => (
                      <View class="flex-row items-center gap-2 rounded-xl bg-secondary/40 px-3 py-2">
                        <Text class="min-w-0 flex-1 text-small leading-snug text-foreground">{r().text}</Text>
                        <BaseButton
                          testID={`phone-profile-rule-del-${r().id}`}
                          onPress={() => void removeBotRule(b().id, r().id)}
                          class="h-9 items-center justify-center rounded-lg bg-destructive/10 px-2.5"
                        >
                          <Text class="text-caption font-medium text-destructive">删除</Text>
                        </BaseButton>
                      </View>
                    )}
                  </Each>
                  <If when={b().id === "assistant"} else={
                    <View class="gap-2 pt-1">
                      <View class="flex-row items-center gap-2">
                        <Input
                          testID="phone-profile-rule-input"
                          value={ruleDraft()}
                          onChange={({ value }) => ruleDraft.set(value)}
                          onSubmit={() => void submitRule()}
                          submitBehavior="submit"
                          placeholder="例如：交付先给结论，再给依据"
                          class="h-11 min-w-0 flex-1 rounded-xl border border-border/60 bg-background/60 px-3 text-small text-foreground placeholder:text-faint"
                        />
                        <BaseButton
                          testID="phone-profile-rule-add"
                          disabled={ruleDraft().trim().length < 3 || ruleBusy()}
                          onPress={() => void submitRule()}
                          class={`h-11 items-center justify-center rounded-xl px-4 ${ruleDraft().trim().length >= 3 ? "bg-primary" : "bg-secondary"}`}
                        >
                          <Text class={`text-small font-semibold ${ruleDraft().trim().length >= 3 ? "text-primary-foreground" : "text-muted-foreground"}`}>记住</Text>
                        </BaseButton>
                      </View>
                      <If when={ruleError().length > 0}>
                        <Text testID="phone-profile-rule-error" class="text-caption text-destructive">{ruleError()}</Text>
                      </If>
                    </View>
                  }>
                    <Text class="text-caption text-faint">给中枢立规矩：在派活框直接说「以后……」，会自动记入中枢规矩。</Text>
                  </If>
                </View>

                {/* 删除自建专员 */}
                <If when={!b().builtin && b().id !== "assistant"}>
                  <View class="gap-2 pt-1 pb-4">
                    <BaseButton
                      testID="phone-bot-delete"
                      onPress={() => void confirmDelete(b())}
                      class="h-11 w-full flex-row items-center justify-center rounded-2xl border border-destructive/25 bg-card"
                    >
                      <Text class="text-small font-semibold text-destructive">删除这位自建专员</Text>
                    </BaseButton>
                    <If when={deleteError().length > 0}>
                      <Text testID="phone-bot-delete-error" class="text-caption text-destructive">{deleteError()}</Text>
                    </If>
                  </View>
                </If>
              </View>
            </Scroll>
          </View>
        )}
      </If>
    </View>
  );
}

/** 新建 / 编辑专员表单：复用 bots-store 的 draft 与 submitBot（内置名字角色锁定，职责/标签/推理可改） */
export function PhoneBotFormPage() {
  const editingBot = () => bots().find((b) => b.id === botEditingId());
  const isBuiltin = () => editingBot()?.builtin === true;
  return (
    <View class="flex-1 bg-transparent">
      <SubpageHeader
        title={botEditingId() ? "编辑专员" : "新建专员"}
        backTestID="phone-bot-form-cancel"
        backLabel="取消"
        onBack={() => closeBotForm()}
      />
      <Scroll class="flex-1">
        <View class="gap-3.5 px-4 pt-3.5 pb-8">
          <View class="gap-3 rounded-[22px] border border-border/50 bg-card p-4">
            <View class="gap-1.5">
              <Text class="text-caption font-medium text-muted-foreground">{isBuiltin() ? "名字（内置专员固定）" : "名字"}</Text>
              <If when={isBuiltin()} else={
                <Input
                  testID="phone-bot-name"
                  value={botDraftName()}
                  onChange={({ value }) => botDraftName.set(value)}
                  placeholder="2~6 个字，例如：观澜"
                  maxLength={12}
                  class="h-11 rounded-xl border border-border/60 bg-background/60 px-3 text-small text-foreground placeholder:text-faint"
                />
              }>
                <View class="h-11 justify-center rounded-xl bg-secondary/40 px-3"><Text class="text-small text-muted-foreground">{botDraftName()}</Text></View>
              </If>
            </View>
            <View class="gap-1.5">
              <Text class="text-caption font-medium text-muted-foreground">角色标签</Text>
              <If when={isBuiltin()} else={
                <Input
                  testID="phone-bot-role"
                  value={botDraftRole()}
                  onChange={({ value }) => botDraftRole.set(value)}
                  placeholder="例如：事实核查 / 选题策划"
                  maxLength={8}
                  class="h-11 rounded-xl border border-border/60 bg-background/60 px-3 text-small text-foreground placeholder:text-faint"
                />
              }>
                <View class="h-11 justify-center rounded-xl bg-secondary/40 px-3"><Text class="text-small text-muted-foreground">{botDraftRole()}</Text></View>
              </If>
            </View>
            <View class="gap-1.5">
              <Text class="text-caption font-medium text-muted-foreground">一句话职责（brief）</Text>
              <Input
                testID="phone-bot-brief"
                value={botDraftBrief()}
                onChange={({ value }) => botDraftBrief.set(value)}
                placeholder="写清楚它帮你把什么活干成什么样"
                maxLength={160}
                class="h-11 rounded-xl border border-border/60 bg-background/60 px-3 text-small text-foreground placeholder:text-faint"
              />
            </View>
            <View class="gap-1.5">
              <Text class="text-caption font-medium text-muted-foreground">擅长标签（逗号分隔，最多 6 个）</Text>
              <Input
                testID="phone-bot-skills"
                value={botDraftSkills()}
                onChange={({ value }) => botDraftSkills.set(value)}
                placeholder="例如：查证，找来源，标风险"
                class="h-11 rounded-xl border border-border/60 bg-background/60 px-3 text-small text-foreground placeholder:text-faint"
              />
            </View>
          </View>

          <View class="gap-3 rounded-[22px] border border-border/50 bg-card p-4">
            <View class="gap-2">
              <Text class="text-caption font-medium text-muted-foreground">推理强度</Text>
              <View class="flex-row rounded-xl bg-secondary/80 p-1">
                <Each of={EFFORT_OPTIONS} key={(e) => e.id}>
                  {(e) => (
                    <BaseButton
                      testID={`phone-bot-effort-${e().id}`}
                      onPress={() => botDraftEffort.set(e().id)}
                      class={`h-9 flex-1 items-center justify-center rounded-lg ${botDraftEffort() === e().id ? "bg-card" : "bg-transparent"}`}
                    >
                      <Text class={`text-caption font-medium ${botDraftEffort() === e().id ? "text-foreground font-semibold" : "text-muted-foreground"}`}>{e().label}</Text>
                    </BaseButton>
                  )}
                </Each>
              </View>
            </View>
            <View class="gap-2">
              <Text class="text-caption font-medium text-muted-foreground">身份色</Text>
              <View class="flex-row gap-3">
                <Each of={[1, 2, 3, 4, 5]} key="index">
                  {(n) => {
                    const on = () => botDraftHue() === n();
                    return (
                      <BaseButton
                        testID={`phone-bot-hue-${n()}`}
                        onPress={() => botDraftHue.set(n())}
                        class="size-9 items-center justify-center rounded-full"
                        style={{
                          backgroundColor: ["#c46b4b", "#4b7f8c", "#6d6ac4", "#b05c88", "#4f8a68"][n() - 1] ?? "#4b7f8c",
                          boxShadow: on() ? "0 0 0 3px rgba(11,127,107,0.28)" : undefined,
                          opacity: on() ? 1 : 0.65,
                        }}
                      >
                        <If when={on()}>
                          <Icon name="check" class="size-4 tint-primary-foreground" />
                        </If>
                      </BaseButton>
                    );
                  }}
                </Each>
              </View>
            </View>
          </View>

          <If when={botFormError() !== null}>
            <Text testID="phone-bot-form-error" class="px-1 text-caption text-destructive">{botFormError()}</Text>
          </If>
          <BaseButton
            testID="phone-bot-form-save"
            disabled={botSaving()}
            onPress={() => void submitBot()}
            class="h-12 w-full items-center justify-center rounded-2xl bg-primary"
          >
            <Text class="text-body font-semibold text-primary-foreground">{botSaving() ? "保存中…" : "保存专员"}</Text>
          </BaseButton>
          <Text class="text-center text-caption text-faint">自建专员都是纯文本专员（统一跑内置模型循环），本机操作请用带审批闸的妙手或鲁班。</Text>
        </View>
      </Scroll>
    </View>
  );
}

/** 助手市场：助手团 / 单个助手分段、搜索、一键安装进蜂巢 */
export function PhoneBotMarketPage() {
  const q = () => marketQuery().trim().toLowerCase();
  const teams = () => (marketData()?.teams ?? []).filter((t) => !q() || `${t.name} ${t.tagline} ${t.bots.map((b) => b.name + b.role).join(" ")}`.toLowerCase().includes(q()));
  const singles = () => (marketData()?.singles ?? []).filter((s) => !q() || `${s.name} ${s.tagline} ${s.role}`.toLowerCase().includes(q()));

  return (
    <View class="flex-1 bg-transparent">
      <SubpageHeader title="助手市场" backTestID="phone-market-close" onBack={() => closeMarket()} />
      <View class="px-4 pt-3 pb-2 gap-2.5">
        <View class="flex-row rounded-full bg-secondary/80 p-1">
          <BaseButton
            testID="phone-market-tab-team"
            onPress={() => marketTab.set("team")}
            class={`h-8 flex-1 items-center justify-center rounded-full ${marketTab() === "team" ? "bg-card" : ""}`}
          >
            <Text class={`text-xs font-semibold ${marketTab() === "team" ? "text-foreground" : "text-muted-foreground"}`}>助手团</Text>
          </BaseButton>
          <BaseButton
            testID="phone-market-tab-single"
            onPress={() => marketTab.set("single")}
            class={`h-8 flex-1 items-center justify-center rounded-full ${marketTab() === "single" ? "bg-card" : ""}`}
          >
            <Text class={`text-xs font-semibold ${marketTab() === "single" ? "text-foreground" : "text-muted-foreground"}`}>单个助手</Text>
          </BaseButton>
        </View>
        <Input
          testID="phone-market-search"
          value={marketQuery()}
          onChange={({ value }) => marketQuery.set(value)}
          placeholder="搜名字、职责或成员…"
          class="h-10 rounded-xl border border-border/60 bg-card px-3 text-small text-foreground placeholder:text-faint"
        />
      </View>
      <Scroll class="flex-1">
        <View class="gap-3 px-4 pb-6 pt-1">
          <If when={marketError() !== null}>
            <Text testID="phone-market-error" class="text-caption text-destructive">{marketError() ?? ""}</Text>
          </If>
          <If when={marketData() === null && marketError() === null}>
            <Text class="py-10 text-center text-small text-muted-foreground">正在读取助手市场…</Text>
          </If>

          <If when={marketTab() === "team"} else={
            <View class="gap-3">
              <Each of={singles()} key={(s) => s.id}>
                {(s) => (
                  <View testID={`phone-market-single-${s().id}`} class="gap-2.5 rounded-[22px] border border-border/50 bg-card p-4" style={{ boxShadow: SHADOW_CARD }}>
                    <View class="flex-row items-center gap-3">
                      <BotAvatar name={s().name} hue={s().hue ?? 4} mood="idle" size="md" />
                      <View class="min-w-0 flex-1">
                        <Text class="text-body font-semibold text-foreground">{s().name}</Text>
                        <Text class="text-caption text-muted-foreground">{s().role}</Text>
                      </View>
                      <BaseButton
                        testID={`phone-market-install-single-${s().id}`}
                        disabled={s().installed || marketBusy() !== null}
                        onPress={() => void installMarketItem("single", s().id)}
                        class={`h-9 items-center justify-center rounded-full px-3.5 ${s().installed ? "bg-secondary/60" : "bg-primary"}`}
                      >
                        <Text class={`text-caption font-semibold ${s().installed ? "text-muted-foreground" : "text-primary-foreground"}`}>
                          {s().installed ? "已在蜂巢" : marketBusy() === `single:${s().id}` ? "添加中…" : "添加"}
                        </Text>
                      </BaseButton>
                    </View>
                    <Text class="text-caption leading-relaxed text-muted-foreground">{s().tagline}</Text>
                  </View>
                )}
              </Each>
            </View>
          }>
            <View class="gap-3">
              <Each of={teams()} key={(t) => t.id}>
                {(t) => (
                  <View testID={`phone-market-team-${t().id}`} class="gap-3 rounded-[22px] border border-border/50 bg-card p-4" style={{ boxShadow: SHADOW_CARD }}>
                    <View class="gap-1">
                      <Text class="text-body font-bold text-foreground">{t().name}</Text>
                      <Text class="text-caption text-muted-foreground">{t().tagline}</Text>
                    </View>
                    <Each of={t().bots} key={(b) => b.name}>
                      {(b) => (
                        <View class="flex-row items-center gap-2.5 rounded-xl bg-secondary/40 px-3 py-2">
                          <BotAvatar name={b().name} hue={b().hue ?? 4} mood="idle" size="sm" />
                          <View class="min-w-0 flex-1">
                            <Text class="text-small font-semibold text-foreground">{`${b().name} · ${b().role}`}</Text>
                            <Text class="text-caption text-muted-foreground" style={{ numberOfLines: 2 }}>{b().brief}</Text>
                          </View>
                        </View>
                      )}
                    </Each>
                    <BaseButton
                      testID={`phone-market-install-team-${t().id}`}
                      disabled={t().installed || marketBusy() !== null}
                      onPress={() => void installMarketItem("team", t().id)}
                      class={`h-11 w-full items-center justify-center rounded-xl ${t().installed ? "bg-secondary/60" : "bg-primary"}`}
                    >
                      <Text class={`text-small font-semibold ${t().installed ? "text-muted-foreground" : "text-primary-foreground"}`}>
                        {t().installed ? "已在蜂巢" : marketBusy() === `team:${t().id}` ? "添加中…" : `添加团队（${t().bots.length} 位）`}
                      </Text>
                    </BaseButton>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
