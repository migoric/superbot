import { BrandMark } from "../../ui/brand";
import { glassStyle, hapticSelection } from "../../ui/foundation/native";
import { Icon } from "../../ui/icon";
import { QuickPanel } from "../dispatch/quick";
import { authError, connection, counts, detailOpen, openQuick, phoneManageOpen, quickOpen, selectedTask, tasks } from "../state/store";
import { PhoneComposer } from "./phone-composer";
import { PhoneDetail } from "./phone-detail";
import { PhoneCard, phoneList, PhoneTab, TABS } from "./phone-list";
import { PhoneManage } from "./phone-manage";
import { phoneConnectionRequested, phoneSection } from "./phone-state";
import { colorScheme, keyboardFrame, safeArea, Scroll, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";

/**
 * 手机端（iOS / Android）：和桌面同一套 store、同一个 superdesk。
 *
 * 手机上的首要问题是「现在有什么在等我拍板」，不是浏览数据库：
 * 顶部是标题和连接状态，下面四个文字标签（当下划线），
 * 列表里待批准的任务把「批准 / 拒绝」直接放在卡片里，不用点进去找；
 * 点卡片进详情看步骤和结果。底部一条派活栏。
 */

function PhoneHeader() {
  const online = () => connection() === "online";
  const summary = () => {
    if (authError()) return "凭据失效";
    if (connection() === "connecting") return "连接中";
    if (!online()) return "未连接";
    const c = counts();
    return c.approval > 0 ? `${c.approval} 个待批准` : `${tasks().length} 个任务`;
  };
  return (
    <View class="h-12 flex-row items-center gap-2 px-4">
      <BrandMark tone="adaptive" size={30} />
      <Text class="text-subhead font-semibold tracking-tight text-foreground">SuperBot</Text>
      <View class="flex-1" />
      <BaseButton
        testID="phone-connection-open"
        accessibilityLabel="连接 Mac 服务"
        onPress={() => {
          phoneConnectionRequested.set(true);
          detailOpen.set(false);
          phoneSection.set("manage");
          phoneManageOpen.set(true);
        }}
        class="flex-row size-8 items-center justify-center rounded-full bg-secondary/70"
      >
        <Icon name="breeze-settings" class="size-4 tint-foreground" />
      </BaseButton>
      <View
        testID="phone-quick"
        accessibilityLabel="快捷派活"
        onPress={() => {
          hapticSelection();
          openQuick();
        }}
        class="h-8 flex-row items-center rounded-full border border-primary/15 px-3 transition-transform active:scale-95"
        style={glassStyle({
          kind: "regular",
          interactive: true,
          blur: 20,
          tint: "rgba(16, 148, 122, 0.82)",
          background: "rgba(16, 148, 122, 0.16)",
        })}
      >
        <Text class="text-small font-medium text-primary-foreground">快捷派活</Text>
      </View>
      <View
        class={`size-1.5 rounded-full ${
          connection() === "online" ? (counts().approval > 0 ? "bg-approval" : "bg-done") : connection() === "connecting" ? "animate-pulse bg-idle" : "bg-failed"
        }`}
      />
      <Text class={`text-xs ${online() ? "text-muted-foreground" : "text-failed"}`}>{summary()}</Text>
    </View>
  );
}

function PhoneList() {
  const list = () => phoneList();
  return (
    <View class="flex-1">
      <Scroll class="flex-1" fadingEdgeLength={16}>
        <Each of={list()} key={(t) => t.id}>
          {(task, index) => <PhoneCard task={task} index={index()} />}
        </Each>

        <If when={list().length === 0}>
          <View class="items-center gap-1.5 px-6 pt-20">
            <Text class="text-body font-medium text-foreground">
              {connection() === "offline" ? "连不上本地服务" : "这里还没有任务"}
            </Text>
            <Text class="text-center text-small leading-relaxed text-muted-foreground">
              {connection() === "offline" ? "确认本地服务已在运行（默认端口 8788）" : "在下面派一个活，它会出现在这里"}
            </Text>
          </View>
        </If>
      </Scroll>
    </View>
  );
}

function PhoneBody() {
  const task = () => (detailOpen() ? selectedTask() : undefined);
  return (
    <If when={task()} else={<PhoneHeaderAndList />}>
      {(t) => <PhoneDetail task={t} />}
    </If>
  );
}

function PhoneMainNav() {
  const items = [
    { id: "tasks" as const, label: "任务", testID: "phone-nav-main" },
    { id: "manage" as const, label: "管理", testID: "phone-nav-manage" },
  ];
  return (
    <View class="flex-row border-t border-border/60 bg-background/95">
      <Each of={items} key={(i) => i.id}>
        {(item) => {
          const on = () => phoneSection() === item().id;
          return (
            <BaseButton
              testID={item().testID}
              onPress={() => {
                phoneSection.set(item().id);
                phoneManageOpen.set(item().id === "manage");
              }}
              class="flex-row h-12 flex-1 items-center justify-center"
            >
              <Text class={`text-small font-semibold ${on() ? "text-primary" : "text-muted-foreground"}`}>{item().label}</Text>
            </BaseButton>
          );
        }}
      </Each>
    </View>
  );
}

export function PhoneApp() {
  const inDetail = () => phoneSection() === "tasks" && detailOpen() && selectedTask() !== undefined;
  // 底部让出 home indicator 和弹出的键盘（两个 env 不能相加，直接用读数）
  const bottom = () => safeArea().bottom + keyboardFrame().height;
  const showNav = () => !inDetail() && keyboardFrame().height <= 0;
  return (
    <View class="relative flex-1 bg-background pt-[env(safe-area-inset-top)]" style={{ paddingBottom: bottom() }}>
      <If when={phoneSection() === "tasks"} else={<PhoneManage />}>
        <PhoneBody />
      </If>
      <If when={phoneSection() === "tasks" && !inDetail()}>
        <PhoneComposer />
      </If>
      <If when={showNav()}>
        <PhoneMainNav />
      </If>
      <If when={quickOpen()}>
        <QuickPanel />
      </If>
    </View>
  );
}

function PhoneHeaderAndList() {
  return (
    <View class="flex-1">
      {/* iOS 原生 UIBlurEffect 系统材质顶栏（regular）+ 深浅色自适应半透明压色 */}
      <View
        ios={{ backdropMaterial: "regular" }}
        style={{
          backdropFilter: "blur(24px)",
          backgroundColor: colorScheme() === "dark" ? "rgba(20, 24, 22, 0.76)" : "rgba(250, 251, 250, 0.72)",
        }}
      >
        <PhoneHeader />
        <View class="flex-row items-center gap-7 border-b border-border/50 px-4">
          <Each of={TABS} key={(t) => t.id}>
            {(tab) => <PhoneTab id={tab().id} label={tab().label} />}
          </Each>
        </View>
      </View>
      <PhoneList />
    </View>
  );
}
