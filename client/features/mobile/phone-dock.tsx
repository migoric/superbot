import { Text, View, createMotion, effect, keyboardFrame } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { BotAvatar } from "../../ui/brand/avatar";
import { Icon, ToggleIcon } from "../../ui/icon";
import { SPRING, springRise } from "../../ui/foundation/motion";
import { glassStyle, hapticImpact, hapticSelection } from "../../ui/foundation/native";
import {
  botById,
  botFormOpen,
  bots,
  closeBotForm,
  closeMarket,
  composerRef,
  counts,
  dispatch,
  dispatchCastBotIds,
  draft,
} from "../state/store";
import {
  closePhoneDispatch,
  openPhoneDispatch,
  phoneDockMode,
  phoneDockOpen,
  phoneInputFocused,
  phoneSection,
  phoneBotProfileId,
  phoneManageSubpage,
} from "./model/phone-state";
import { detailOpen } from "../state/store";
import { PhoneDispatchInputBar } from "./phone-composer";
import type { PhoneSection } from "./model/phone-state";

/** 扇形两主钮 + 免打字速派气泡（键盘未弹时的默认非模态速派层） */
function PhoneFanArea() {
  const runCount = () => counts().running;
  const waitCount = () => counts().approval;
  const enterA = springRise({ distance: 10, preset: "snappy" });
  const enterB = springRise({ delay: 30, distance: 10, preset: "snappy" });

  const quickDispatch = (prompt: string) => {
    if (phoneDockOpen() === false) return;
    draft.set(prompt);
    dispatchCastBotIds.set([]);
    void dispatch().then(() => {
      if (!draft().trim()) closePhoneDispatch();
    });
  };

  return (
    <View class="w-full gap-2 px-3 pb-2" style={{ alignSelf: "stretch" }}>
      <If when={runCount() > 0 || waitCount() > 0}>
        <View class="flex-row flex-wrap items-center gap-1.5 pl-1">
          <If when={runCount() > 0}>
            <View
              testID="phone-quick-intent-0"
              onPress={() => quickDispatch("汇报一下正在跑的任务进度，每项一句话")}
              class="h-8 flex-row items-center gap-1.5 rounded-full border border-primary/15 bg-card/95 px-3 active:scale-95"
              style={{ boxShadow: "0 2px 8px rgba(20,30,26,0.06)" }}
            >
              <Icon name="check" class="size-3.5 tint-primary" />
              <Text class="text-xs font-medium text-foreground">{`汇报在跑的 ${runCount()} 单进度`}</Text>
            </View>
          </If>
          <If when={waitCount() > 0}>
            <View
              testID="phone-quick-intent-1"
              onPress={() => quickDispatch("把待批准的几条命令逐条用一句话说明在做什么、有没有风险")}
              class="h-8 flex-row items-center gap-1.5 rounded-full border border-approval/20 bg-card/95 px-3 active:scale-95"
              style={{ boxShadow: "0 2px 8px rgba(20,30,26,0.06)" }}
            >
              <View class="size-1.5 rounded-full bg-approval" />
              <Text class="text-xs font-medium text-foreground">{`汇总待批的 ${waitCount()} 条风险`}</Text>
            </View>
          </If>
        </View>
      </If>

      <View class="flex-row items-center gap-3 px-4 pt-1">
        <View class="flex-1" style={enterA.style}>
          <BaseButton
            testID="phone-fan-type"
            onPress={() => {
              hapticSelection();
              phoneDockMode.set("fan");
              phoneInputFocused.set(true);
              composerRef()?.focus();
            }}
            class="w-full flex-row h-12 items-center justify-center gap-1.5 rounded-full border border-primary/20 bg-card/95 px-4 active:scale-95"
            style={{ boxShadow: "0 4px 14px -6px rgba(20,30,26,0.18)" }}
          >
            <Icon name="terminal" class="size-4 tint-primary" />
            <Text class="text-small font-semibold text-primary">打字派活</Text>
          </BaseButton>
        </View>

        <View class="flex-1" style={enterB.style}>
          <BaseButton
            testID="phone-fan-team"
            onPress={() => {
              hapticSelection();
              phoneInputFocused.set(false);
              composerRef()?.blur();
              phoneDockMode.set("team");
            }}
            class="w-full flex-row h-12 items-center justify-center gap-1.5 rounded-full border border-primary/20 bg-card/95 px-4 active:scale-95"
            style={{ boxShadow: "0 4px 14px -6px rgba(20,30,26,0.18)" }}
          >
            <Icon name="users" class="size-4 tint-primary" />
            <Text class="text-small font-semibold text-primary">点将</Text>
          </BaseButton>
        </View>
      </View>
    </View>
  );
}

/** 玩偶点将卡：点选真实 botIds 组队（不弹键盘、执行组队而非圆桌辩论） */
function PhoneCastingCard() {
  const list = () => bots().filter((b) => b.id !== "assistant").slice(0, 6);
  const selected = () => dispatchCastBotIds();
  const selectedBots = () => selected().map((id) => botById(id)).filter((b) => b !== undefined);

  const toggle = (id: string) => {
    hapticImpact("light");
    const cur = selected();
    dispatchCastBotIds.set(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
  };

  return (
    <View
      testID="phone-casting-card"
      class="mx-3 mb-1 gap-2 rounded-[22px] border border-border/60 bg-card/95 p-3"
      style={{ alignSelf: "stretch", boxShadow: "0 8px 22px -12px rgba(20,30,26,0.16)" }}
    >
      <View class="min-h-[32px] flex-row items-center justify-between px-1">
        <Text class="text-small font-semibold text-foreground">
          {`点将组队 · 已选 ${selected().length} 位`}
        </Text>
        <If when={selected().length > 0}>
          <BaseButton testID="phone-cast-clear" onPress={() => dispatchCastBotIds.set([])} class="h-8 rounded-lg px-2.5" >
            <Text class="text-caption text-muted-foreground">清空</Text>
          </BaseButton>
        </If>
      </View>

      <View class="flex-row justify-between">
        <Each of={list()} key={(b) => b.id}>
          {(b) => {
            const on = () => selected().includes(b().id);
            return (
              <BaseButton
                testID={`phone-cast-${b().id}`}
                onPress={() => toggle(b().id)}
                class={`flex-1 flex-col items-center justify-center gap-1 rounded-xl py-1.5 ${on() ? "bg-primary/10" : "bg-transparent"}`}
              >
                <View class="relative items-center justify-center">
                  <BotAvatar botId={b().id} name={b().name} hue={b().hue} mood={on() ? "working" : "idle"} size="sm" />
                  <If when={on()}>
                    <View class="absolute -bottom-0.5 -right-0.5 size-3.5 items-center justify-center rounded-full bg-primary">
                      <Text class="text-[9px] font-bold text-primary-foreground">✓</Text>
                    </View>
                  </If>
                </View>
                <Text class={`text-[11px] ${on() ? "font-semibold text-primary" : "text-foreground"}`}>{b().name}</Text>
              </BaseButton>
            );
          }}
        </Each>
      </View>

      <View class="rounded-lg bg-secondary/60 px-3 py-2">
        <Text class="text-caption text-muted-foreground">
          {selectedBots().length >= 2
            ? `接力：${selectedBots().map((b) => b!.name).join(" → ")}`
            : selectedBots().length === 1
              ? `单派：交给 ${selectedBots()[0]!.name}`
              : "点玩偶组队，不选则由系统分派"}
        </Text>
      </View>
    </View>
  );
}

/** 键盘聚焦时展示在输入条上方的已选队员胶囊（可单个删除） */
function PhonePickedChips() {
  const picked = () => dispatchCastBotIds();
  return (
    <If when={picked().length > 0}>
      <View class="mx-3 flex-row flex-wrap items-center gap-1.5 rounded-2xl border border-border/50 bg-card/95 px-2.5 py-1.5">
        <Text class="text-caption text-muted-foreground">组队</Text>
        <Each of={picked()} key={(id) => id}>
          {(id) => {
            const b = () => botById(id());
            return (
              <BaseButton
                testID={`phone-chip-remove-${id()}`}
                onPress={() => dispatchCastBotIds.set(picked().filter((x) => x !== id()))}
                class="flex-row h-6 items-center justify-center gap-1 rounded-full bg-primary/10 px-2"
              >
                <Text class="text-caption font-semibold text-primary">{`${b()?.name ?? id()} ×`}</Text>
              </BaseButton>
            );
          }}
        </Each>
        <Text class="ml-auto text-caption text-faint">顺次接力</Text>
      </View>
    </If>
  );
}

/** 底部单条液态玻璃 Dock：工作台 / 专员 + 中央圆「+」（展开后旋转变「×」）+ 自动化 / 管理 */
function PhoneDockBar() {
  const rot = createMotion({ initial: { rotate: 0 } });
  effect(() => {
    void rot.play({ spring: SPRING.snappy, keyframes: [{ rotate: phoneDockOpen() ? 45 : 0 }] });
  });

  const tabItem = (id: PhoneSection, icon: "breeze-grid" | "users" | "calendar" | "sliders", label: string, testID: string) => {
    const on = () => phoneSection() === id;
    return (
      <BaseButton
        testID={testID}
        onPress={() => {
          hapticSelection();
          // 各 Tab 切换保留子页状态；重按当前 Tab 才 pop-to-root 回根页（iOS 原生 TabView 行为）
          if (phoneSection() === id) {
            detailOpen.set(false);
            phoneBotProfileId.set(null);
            phoneManageSubpage.set(null);
            closeBotForm();
            closeMarket();
          }
          phoneSection.set(id);
          if (id !== "tasks") closePhoneDispatch();
        }}
        class="h-12 flex-1 flex-col items-center justify-center gap-0.5 rounded-xl"
      >
        <ToggleIcon name={icon} on={on} pop />
        <Text class={`text-[10px] ${on() ? "font-bold text-primary" : "font-medium text-muted-foreground"}`}>{label}</Text>
      </BaseButton>
    );
  };

  return (
    <View class="px-3 pb-1 pt-1">
      <View
        class="h-[62px] flex-row items-center rounded-[31px] border border-white/40 px-2"
        style={{ ...glassStyle({ kind: "regular", blur: 24 }), boxShadow: "0 6px 20px -8px rgba(20,30,26,0.2)" }}
      >
        {tabItem("tasks", "breeze-grid", "工作台", "phone-nav-tasks")}
        {tabItem("bots", "users", "专员", "phone-nav-bots")}
        <View class="w-16 shrink-0 items-center justify-center">
          <BaseButton
            testID="phone-dock-plus"
            accessibilityLabel={phoneDockOpen() ? "收起派活面板" : "打开派活面板"}
            onPress={() => {
              hapticImpact("medium");
              if (phoneDockOpen()) closePhoneDispatch();
              else openPhoneDispatch(phoneDockMode());
            }}
            class="flex-row size-[52px] items-center justify-center rounded-full bg-primary"
            style={{ boxShadow: "0 6px 16px -4px rgba(11,127,107,0.45)" }}
          >
            <View style={{ transform: rot.transform }}>
              <Icon name="plus" class="size-6 tint-primary-foreground" />
            </View>
          </BaseButton>
        </View>
        {tabItem("automations", "calendar", "自动化", "phone-nav-automations")}
        {tabItem("manage", "sliders", "管理", "phone-nav-manage")}
      </View>
    </View>
  );
}

/**
 * 派活展开面板（扇形两钮/点将/已选胶囊 + 唯一派活输入条），不含底部 Tab 条。
 * 既可放底部横 Dock 上方，也可在 Duo 外屏右侧竖向 Tab 模式下放在主内容区底部。
 */
export function PhoneDispatchPanel() {
  const showInput = () => phoneDockOpen();
  const inputActive = () => phoneInputFocused() || keyboardFrame().height > 0;

  return (
    <View class="w-full gap-1.5 bg-transparent" style={{ alignSelf: "stretch" }}>
      <If when={showInput()}>
        <If when={phoneDockMode() === "team" && !inputActive()} else={
          <View class="w-full gap-1.5" style={{ alignSelf: "stretch" }}>
            <If when={phoneDockMode() === "fan"}>
              <PhoneFanArea />
            </If>
            <PhonePickedChips />
          </View>
        }>
          <PhoneCastingCard />
        </If>
        <PhoneDispatchInputBar onSent={() => closePhoneDispatch()} />
      </If>
    </View>
  );
}

/**
 * Duo 外屏右侧竖向玻璃 Tab Rail（遵循 Apple Duo HIG 侧边竖轴：prominent + 主钮在上、Tab 在下方拇指区）。
 * testID 与底部横 Dock 完全一致（phone-nav-* / phone-dock-plus），切换模式无重复节点。
 */
export function PhoneSideRail() {
  const rot = createMotion({ initial: { rotate: 0 } });
  effect(() => {
    void rot.play({ spring: SPRING.snappy, keyframes: [{ rotate: phoneDockOpen() ? 45 : 0 }] });
  });

  const railTab = (id: PhoneSection, icon: "breeze-grid" | "users" | "calendar" | "sliders", label: string, testID: string) => {
    const on = () => phoneSection() === id;
    return (
      <BaseButton
        testID={testID}
        onPress={() => {
          hapticSelection();
          // 各 Tab 切换保留子页状态；重按当前 Tab 才 pop-to-root 回根页（iOS 原生 TabView 行为）
          if (phoneSection() === id) {
            detailOpen.set(false);
            phoneBotProfileId.set(null);
            phoneManageSubpage.set(null);
            closeBotForm();
            closeMarket();
          }
          phoneSection.set(id);
          if (id !== "tasks") closePhoneDispatch();
        }}
        class={`h-[52px] w-full flex-col items-center justify-center gap-0.5 rounded-2xl ${on() ? "bg-primary/12" : "bg-transparent"}`}
      >
        <ToggleIcon name={icon} on={on} pop />
        <Text class={`text-[10px] ${on() ? "font-bold text-primary" : "font-medium text-muted-foreground"}`}>{label}</Text>
      </BaseButton>
    );
  };

  return (
    <View class="h-full w-full flex-col items-center justify-end pb-1">
      <View
        testID="phone-side-rail-capsule"
        class="w-[68px] flex-col items-center gap-1 rounded-[34px] border border-white/40 px-2 py-3"
        style={{ ...glassStyle({ kind: "regular", blur: 24 }), boxShadow: "0 8px 24px -10px rgba(20,30,26,0.22)" }}
      >
        <BaseButton
          testID="phone-dock-plus"
          accessibilityLabel={phoneDockOpen() ? "收起派活面板" : "打开派活面板"}
          onPress={() => {
            hapticImpact("medium");
            if (phoneDockOpen()) closePhoneDispatch();
            else {
              // 侧 Rail 的 + 始终发起新任务：从详情/子页回到工作台再展开派活面板
              detailOpen.set(false);
              openPhoneDispatch(phoneDockMode());
            }
          }}
          class="flex-row size-[46px] items-center justify-center rounded-full bg-primary"
          style={{ boxShadow: "0 6px 16px -4px rgba(11,127,107,0.45)" }}
        >
          <View style={{ transform: rot.transform }}>
            <Icon name="plus" class="size-5 tint-primary-foreground" />
          </View>
        </BaseButton>
        <View class="my-1 bg-border/60" style={{ height: 1, width: 32 }} />
        {railTab("tasks", "breeze-grid", "工作台", "phone-nav-tasks")}
        {railTab("bots", "users", "专员", "phone-nav-bots")}
        {railTab("automations", "calendar", "自动化", "phone-nav-automations")}
        {railTab("manage", "sliders", "管理", "phone-nav-manage")}
      </View>
    </View>
  );
}

/**
 * 手机底部合一派活区域（非模态、无黑遮罩）：
 * - 默认仅一条玻璃 Dock；点中央圆「+」后展开扇形与上方槽位；
 * - 唯一 PhoneDispatchInputBar 在 fan / team / 键盘聚焦之间常驻不卸载。
 */
export function PhoneDockArea() {
  return (
    <View class="gap-1.5 bg-transparent pt-1">
      <PhoneDispatchPanel />
      <PhoneDockBar />
    </View>
  );
}
