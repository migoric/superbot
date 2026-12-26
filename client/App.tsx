import { cleanup, createMotion, effect, mount, Notifications, platform, signal, Storage, Text, View } from "nsh";
import { Application, GlobalShortcut, Tray, Window } from "nsh/desktop";
import { Button as BaseButton, HoverCard, ResizablePanel, ResizablePanelGroup, TitleBar } from "nsh/base";
import hexagonIcon from "./assets/icons/hexagon.svg";
import { API_BASE } from "./features/core/api";
import {
  autoEnsureLocalBackend,
  localBackendMessage,
  localBackendPhase,
  wakeLocalBackend,
} from "./features/core/local-backend";
import { refreshRouterConfig, routerConfig } from "./features/state/router-config";
import { UpdateDialog } from "./features/update/update-dialog";
import { EdgeCompanionHost } from "./features/edge/edge-companion";
import { startAutoUpdateLoop } from "./features/update/update-controller";
import { startCollabEventLoop } from "./features/state/collab";
import { AutomationsView } from "./features/automations/index";
import { BotForm } from "./features/bots/bot-form";
import { installCommands } from "./features/dispatch/commands";
import { Composer } from "./features/dispatch/composer";
import { GovernancePanel } from "./features/governance/index";
import { HiveView } from "./features/bots/hive";
import { Inspector } from "./features/board/inspector";
import { MarketPanel } from "./features/bots/market";
import { NowView } from "./features/board/now";
import { Palette } from "./features/dispatch/palette";
import { PhoneApp } from "./features/mobile/phone";
import { QuickPanel } from "./features/dispatch/quick";
import { Rail } from "./features/board/rail";
import { SettingsPanel } from "./features/settings/index";
import { TaskList } from "./features/board/task-list";
import { Toolbar } from "./features/board/toolbar";
import { Button } from "./ui/button";
import { BotAvatar } from "./ui/avatar";
import { Icon } from "./ui/icon";
import { Toaster } from "./ui/toast";
import { SHADOW_CARD } from "./ui/foundation/atmosphere";
import { CSS_SPRING, SPRING } from "./ui/foundation/motion";
import { hapticImpact, hapticSelection } from "./ui/foundation/native";
import {
  bindNotificationPress,
  botFilter,
  botFormOpen,
  bots,
  coderHint,
  connection,
  counts,
  ensureNotificationPermission,
  hydrateCodeDefaults,
  marketOpen,
  openBotForm,
  openMarket,
  openQuick,
  openSettings,
  paletteOpen,
  settingsOpen,
  quickOpen,
  authError,
  refresh,
  startSearchSync,
  tasks,
  tick,
  view,
} from "./features/state/store";

/**
 * SuperBot —— 一个入口派活，superdesk 在背后分派给一群 bot。
 *
 * 桌面（v32「清风」）：薄雾青白底 + 晨雾环境光晕，左侧 84px 磨砂 Rail（弹簧白瓷导航胶囊），
 * 右侧上方是轻量上下文栏，主体任务工作台是两张浮起的白瓷板（左派活与任务流，右详情画布）。
 * 专员页是莫兰迪角色卡画廊，定时是时刻表卡，此刻是指挥台；全站以可中断弹簧物理做动效。
 */

function OfflineBanner() {
  const waking = signal(false);
  const wakeMsg = signal<string | null>(null);
  const busy = () => localBackendPhase() === "checking" || localBackendPhase() === "installing";
  const wakeService = async () => {
    if (waking() || busy()) return;
    waking.set(true);
    wakeMsg.set(null);
    try {
      const res = await wakeLocalBackend();
      if (res.action === "legacy-wake" || res.action === "installed" || res.action === "upgraded" || res.action === "up-to-date") {
        wakeMsg.set("本地服务已恢复连接。");
      } else {
        wakeMsg.set(res.message ?? localBackendMessage() ?? "拉起失败，请确认本机后端已安装。");
      }
    } catch (e) {
      wakeMsg.set(e instanceof Error ? `拉起失败：${e.message}` : "拉起失败");
    } finally {
      waking.set(false);
    }
  };
  return (
    <View
      testID="offline-banner"
      class={`mx-5 mb-2 shrink-0 gap-1.5 rounded-xl border px-3.5 py-2 ${
        busy() ? "border-primary/25 bg-primary/[0.07]" : "border-destructive/20 bg-destructive/[0.07]"
      }`}
    >
      <View class="flex-row items-center gap-2.5">
        <View class={`size-2 shrink-0 rounded-full ${busy() ? "bg-primary" : "bg-failed"}`} />
        <Text class={`min-w-0 flex-1 truncate text-small ${busy() ? "text-foreground" : "text-destructive"}`}>
          {busy() ? `正在准备本地引擎（${API_BASE}）…` : `未连接本地服务（${API_BASE}）`}
        </Text>
        <If when={platform.os === "macos"}>
          <Button
            testID="offline-wake-service"
            label={busy() || waking() ? "初始化中…" : localBackendPhase() === "error" ? "重试初始化" : "拉起本地服务"}
            variant="secondary"
            size="sm"
            disabled={busy() || waking()}
            onPress={() => void wakeService()}
          />
        </If>
        <Button label="重试" variant="ghost" size="sm" onPress={() => void refresh()} />
      </View>
      <If when={busy()}>
        <Text testID="local-backend-init-progress" class="text-caption leading-snug text-primary">
          {localBackendMessage() ?? "正在自动安装内置本地引擎，首次约需几秒，无需单独安装后端…"}
        </Text>
      </If>
      <If when={!busy() && (wakeMsg() !== null || localBackendMessage() !== null)}>
        <Text testID="offline-wake-msg" class="text-caption leading-snug text-muted-foreground">{wakeMsg() ?? localBackendMessage() ?? ""}</Text>
      </If>
    </View>
  );
}

function AuthErrorBanner() {
  return (
    <View testID="auth-error-banner" class="mx-5 mb-2 shrink-0 flex-row items-center gap-3 rounded-xl border border-approval/30 bg-approval/[0.08] px-3.5 py-2.5">
      <View class="size-2 shrink-0 rounded-full bg-approval" />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-small font-medium text-foreground">访问凭据已失效或权限不足（服务在线）</Text>
        <Text class="text-caption text-muted-foreground">成员令牌可能已被轮换或停用，请到「通用 → 访问密钥」重新粘贴负责人发给你的令牌。</Text>
      </View>
      <Button testID="auth-error-open-settings" label="重新填写凭据" size="sm" onPress={() => openSettings("general")} />
    </View>
  );
}

function RouterSetupBanner() {
  return (
    <View testID="router-setup-banner" class="mx-5 mb-2 shrink-0 flex-row items-center gap-3 rounded-xl border border-primary/20 bg-primary/[0.06] px-3.5 py-2.5">
      <View class="size-2 shrink-0 rounded-full bg-primary" />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-small font-medium text-foreground">先配置派活大脑，再开始第一项任务</Text>
        <Text class="text-caption text-muted-foreground">填写主模型 API Key，测试通过后即可使用；密钥只保存在本机。</Text>
      </View>
      <Button testID="router-setup-open" label="配置主模型" size="sm" onPress={() => openSettings("model")} />
    </View>
  );
}

function showMain() {
  const w = Window.get("main");
  if (!w) return;
  w.show();
  w.focus();
}

const SECTION_NAME: Record<string, string> = {
  tasks: "全部任务",
  now: "此刻",
  hive: "专员团队",
  automations: "自动化",
  governance: "治理",
};

function ContextAction(props: {
  testID: string;
  label: string;
  onPress: () => void;
  kind?: "plain" | "outline" | "primary";
}) {
  const kind = () => props.kind ?? "plain";
  return (
    <BaseButton
      testID={props.testID}
      onPress={() => {
        if (kind() === "primary") hapticImpact("medium");
        props.onPress();
      }}
      class={`h-8 flex-row items-center justify-center px-3.5 transition-all ${
        kind() === "primary"
          ? "rounded-full bg-primary hover:opacity-95"
          : kind() === "outline"
            ? "rounded-lg border border-border bg-card hover:bg-secondary/70"
            : "rounded-lg hover:bg-foreground/[0.05]"
      }`}
      style={{ transitionTimingFunction: CSS_SPRING.press }}
    >
      <Text
        class={`text-small font-medium ${
          kind() === "primary" ? "text-primary-foreground" : kind() === "plain" ? "text-muted-foreground" : "text-foreground"
        }`}
      >
        {props.label}
      </Text>
    </BaseButton>
  );
}

function ContextBar() {
  const section = () => SECTION_NAME[view()] ?? "任务工作台";
  return (
    <TitleBar
      class="h-[52px] shrink-0 flex-row items-center gap-2 px-5"
      macos={{ backdrop: { material: "headerView", blending: "withinWindow", state: "followsWindowActiveState" } }}
      style={{ backgroundColor: platform.os === "macos" ? "transparent" : undefined }}
    >
      <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
        <Text class="text-subhead font-semibold tracking-[-0.01em] text-foreground">{section()}</Text>
      </View>

      <ContextAction testID="market-open" label="助手市场" onPress={() => openMarket()} />
      <If when={view() === "hive" || view() === "tasks" || view() === "now"}>
        <ContextAction testID="bot-new" label="新专员" kind="outline" onPress={() => openBotForm()} />
      </If>
      <If when={view() === "tasks"} else={<ContextAction testID="quick-open-top" label="快捷派活" kind="primary" onPress={() => openQuick()} />}>
        <BaseButton
          testID="quick-open-top"
          accessibilityLabel="快捷派活（⇧⌘Space）"
          onPress={() => openQuick()}
          class="size-8 flex-row items-center justify-center rounded-full hover:bg-foreground/[0.06] active:scale-95"
        >
          <Icon name="zap" class="size-4 tint-muted-foreground" />
        </BaseButton>
      </If>
    </TitleBar>
  );
}

const LEFT_PANE_WIDTH_KEY = "superbot.leftPaneWidth";
const userLeftPaneW = signal<number | null>(null);
let leftPaneHydrated = false;

/** 任务工作区：左浮板（派活 + 筛选 + 任务流 + 专员筛选脚）与右浮板（详情画布）用原生可拖分栏连接 */
function TasksWorkspace() {
  const roster = () => bots().filter((b) => b.kind !== "router").slice(0, 6);
  // 未拖动过随工作区宽度在 284–360px 自适应；拖动后固定用户宽度并用 Storage 持久化
  const wsW = signal(1100);
  const leftW = () => userLeftPaneW() ?? Math.round(Math.min(360, Math.max(284, wsW() * 0.31)));
  const activeCountOf = (botId: string) =>
    tasks().filter((t) => t.botId === botId && (t.state === "running" || t.state === "needs_approval")).length;

  effect(() => {
    if (leftPaneHydrated) return;
    leftPaneHydrated = true;
    void Storage.getItem(LEFT_PANE_WIDTH_KEY)
      .then((v) => {
        const n = Number(v);
        if (v !== null && Number.isFinite(n) && n >= 284 && n <= 480) userLeftPaneW.set(Math.round(n));
      })
      .catch(() => undefined);
  });

  return (
    <View
      testID="tasks-workspace"
      class="min-h-0 flex-1 flex-row px-5 pb-5 pt-0.5"
      onLayout={(e) => {
        const w = e.bounds.size.width;
        if (w > 0 && Math.abs(wsW() - w) > 0.5) wsW.set(w);
      }}
    >
      <ResizablePanelGroup
        axis="horizontal"
        class="min-h-0 flex-1"
        handleClass="bg-transparent transition-colors group-hover:bg-signal/15 group-active:bg-signal/30"
        handleAccessibilityLabel="拖动调整任务列表宽度"
        onResize={({ sizes }) => {
          const first = sizes[0];
          if (first === undefined || !Number.isFinite(first)) return;
          const rounded = Math.round(first);
          userLeftPaneW.set(rounded);
          void Storage.setItem(LEFT_PANE_WIDTH_KEY, String(rounded)).catch(() => undefined);
        }}
      >
        <ResizablePanel size={leftW()} minSize={284} maxSize={480} fixed class="h-full">
          <View
            testID="task-list-pane"
            class="h-full w-full flex-col overflow-hidden rounded-[18px] border border-border/70 bg-card"
            style={{ boxShadow: SHADOW_CARD }}
          >
            <Composer compact />
            <Toolbar />
            <TaskList />
            <View class="shrink-0 gap-1.5 border-t border-border/60 px-3 py-2.5">
              <View class="flex-row items-center justify-between px-1">
                <Text class="text-[10px] font-medium leading-3 text-faint">按专员筛选</Text>
                <If when={botFilter() !== null}>
                  <BaseButton testID="roster-filter-clear" onPress={() => botFilter.set(null)} class="h-4 px-1">
                    <Text class="text-[10px] leading-3 text-primary">取消筛选</Text>
                  </BaseButton>
                </If>
              </View>
              <View class="flex-row flex-wrap items-center gap-0.5">
                <Each of={roster()} key={(b) => b.id}>
                  {(b) => {
                    const active = () => botFilter() === b().id;
                    return (
                      <HoverCard
                        placement="top"
                        offset={8}
                        openDelay={350}
                        popupClass="w-56 rounded-2xl border border-border bg-popover p-3.5 shadow-xl"
                        trigger={
                          <BaseButton
                            testID={`roster-filter-${b().id}`}
                            onPress={() => {
                              hapticSelection();
                              botFilter.set(active() ? null : b().id);
                            }}
                            class={`justify-center h-7 flex-row items-center gap-1 rounded-full border px-1.5 transition-all ${
                              active() ? "border-primary/35 bg-primary/12" : "border-transparent hover:bg-secondary/70"
                            }`}
                            style={{ transitionTimingFunction: CSS_SPRING.press }}
                          >
                            <View class="size-4 items-center justify-center rounded-full overflow-hidden">
                              <BotAvatar hue={b().hue} mood="idle" name={b().name} botId={b().id} pixelSize={16} />
                            </View>
                            <Text class={`text-caption leading-4 ${active() ? "font-semibold text-primary" : "font-medium text-muted-foreground"}`}>
                              {b().name}
                            </Text>
                          </BaseButton>
                        }
                      >
                        <View class="w-full gap-1.5">
                          <View class="flex-row items-center justify-between">
                            <Text class="text-small font-semibold text-popover-foreground">{b().name}</Text>
                            <Text class="text-caption text-signal-ink">
                              {activeCountOf(b().id) > 0 ? `${activeCountOf(b().id)} 单在办` : "空闲"}
                            </Text>
                          </View>
                          <Text class="text-caption leading-4 text-muted-foreground">{b().role || "团队专员"}</Text>
                          <Text class="text-caption leading-4 text-faint">点击只看它的任务，再点一次恢复全部</Text>
                        </View>
                      </HoverCard>
                    );
                  }}
                </Each>
              </View>
              <If when={coderHint() !== null}>
                <Text testID="coder-hint" class="text-caption leading-4 text-approval">{coderHint() ?? ""}</Text>
              </If>
            </View>
          </View>
        </ResizablePanel>

        <ResizablePanel minSize={420} class="h-full">
          <View
            testID="inspector-pane"
            class="h-full w-full flex-col overflow-hidden rounded-[18px] border border-border/70 bg-card"
            style={{ boxShadow: SHADOW_CARD }}
          >
            <Inspector />
          </View>
        </ResizablePanel>
      </ResizablePanelGroup>
    </View>
  );
}

/**
 * 单个视图落位容器：每次挂载做一次干净的原生弹簧淡入上浮。
 * 旧分支在 view 变化时立即卸载，不做旧帧快照交叉溶解，避免两屏半透明叠印产生元素停留重影。
 */
function StagePane(props: { children: any }) {
  const enter = createMotion({
    enter: {
      spring: SPRING.snappy,
      keyframes: [
        { opacity: 0, translateY: 6 },
        { opacity: 1, translateY: 0 },
      ],
    },
  });
  return (
    <View class="min-h-0 flex-1 flex-col" style={enter.style}>
      {props.children}
    </View>
  );
}

/** 视图舞台：切页只对新视图做短促弹簧落位，旧视图立即撤下 */
function ViewStage() {
  return (
    <View class="min-h-0 flex-1 flex-col">
      <If when={view() === "hive"}>
        <StagePane>
          <HiveView />
        </StagePane>
      </If>
      <If when={view() === "automations"}>
        <StagePane>
          <AutomationsView />
        </StagePane>
      </If>
      <If when={view() === "governance"}>
        <StagePane>
          <GovernancePanel />
        </StagePane>
      </If>
      <If when={view() === "now"}>
        <StagePane>
          <NowView />
        </StagePane>
      </If>
      <If when={view() === "tasks"}>
        <StagePane>
          <TasksWorkspace />
        </StagePane>
      </If>
    </View>
  );
}

function DesktopApp() {
  installCommands();

  // 新到审批且窗口在后台时，Dock 图标轻弹跳一次提醒拍板（不循环轰炸）
  let lastApproval = -1;
  effect(() => {
    const n = counts().approval;
    const w = Window.get("main");
    const focused = w?.state()?.focused ?? true;
    if (lastApproval >= 0 && n > lastApproval && !focused) {
      w?.requestAttention({ critical: false });
    }
    lastApproval = n;
  });

  effect(() => {
    Application.setQuitMode("explicit");
    void GlobalShortcut.register("shift+mod+space", () => {
      showMain();
      openQuick();
    });
    cleanup(() => {
      GlobalShortcut.unregisterAll();
      Application.setQuitMode("platform");
    });
  });

  effect(() => {
    const c = counts();
    Tray.set({
      icon: hexagonIcon,
      tooltip: c.approval > 0 ? `SuperBot · ${c.approval} 个任务等你拍板` : "SuperBot · 超级入口",
      title: c.approval > 0 ? [{ text: `待批 ${c.approval}` }] : c.running > 0 ? [{ text: `在飞 ${c.running}` }] : [],
      onClick: showMain,
      menu: [
        {
          label: "快捷派活…",
          symbol: "sparkles",
          onSelect: () => {
            showMain();
            openQuick();
          },
        },
        { label: "打开 SuperBot", symbol: "square.grid.2x2", onSelect: showMain },
        {
          label: "设置…",
          symbol: "gearshape",
          onSelect: () => {
            showMain();
            openSettings();
          },
        },
        {
          label: "新建专员…",
          symbol: "person.badge.plus",
          onSelect: () => {
            showMain();
            openBotForm();
          },
        },
        { type: "separator" },
        { label: "退出 SuperBot", role: "quit" },
      ],
    });
    cleanup(() => Tray.set(null));
  });

  return (
    <View class="relative flex-1 flex-row bg-background">
      <Rail />
      <View class="relative min-w-0 flex-1 flex-col">
        <ContextBar />
        <If when={connection() === "offline"}>
          <OfflineBanner />
        </If>
        <If when={authError() !== null}>
          <AuthErrorBanner />
        </If>
        <If when={connection() === "online" && routerConfig()?.configured === false}>
          <RouterSetupBanner />
        </If>
        <ViewStage />
      </View>

      <If when={quickOpen()}>
        <QuickPanel />
      </If>

      <If when={marketOpen()}>
        <MarketPanel />
      </If>

      <If when={botFormOpen()}>
        <BotForm />
      </If>

      <If when={paletteOpen()}>
        <Palette />
      </If>

      <If when={settingsOpen()}>
        <SettingsPanel />
      </If>

      <EdgeCompanionHost />
    </View>
  );
}

const IS_PHONE = platform.os === "ios" || platform.os === "android";

export function Root() {
  startSearchSync();

  // 正式桌面 App 首启自动安装 / 拉起 / 热更新内嵌后端（开发运行与远程地址自动跳过）
  effect(() => {
    void autoEnsureLocalBackend();
  });

  // 启动时从 superdesk 恢复落盘的默认编程参数（每次挂载一次，不随看板轮询重刷）
  effect(() => {
    void hydrateCodeDefaults();
    void refreshRouterConfig();
  });

  // 系统通知：点横幅打开对应任务详情；首次询问权限，未签名包 / 不支持平台静默降级
  effect(() => {
    const unsub = bindNotificationPress(() => showMain());
    void ensureNotificationPermission();
    cleanup(() => unsub());
  });

  // Dock / 主屏幕图标角标跟随待批数量（用户清掉待批即归零；权限未授予时静默忽略）
  effect(() => {
    const pending = counts().approval;
    void Notifications.setBadge(pending).catch(() => {});
  });

  // 自适应轮询：有任务在跑 / 圆桌在交锋时 1.5s 一次；空闲降到 5s 一次（详情由 store 按 stale 补拉）
  effect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const loop = async () => {
      const { ensureApiBaseHydrated } = await import("./features/core/api");
      await ensureApiBaseHydrated();
      await refresh();
      if (!alive) return;
      const busy = counts().running > 0 || tasks().some((t) => t.state === "running" || t.state === "queued" || t.deliberation?.status === "running");
      timer = setTimeout(() => {
        void loop();
      }, busy ? 1500 : 5000);
    };
    void loop();
    // 仅在有进行中的任务时推进秒表，空闲时不唤醒任何订阅者
    const clock = setInterval(() => {
      if (tasks().some((t) => t.finishedAt == null && (t.state === "running" || t.state === "queued" || t.state === "needs_approval"))) {
        tick.update((n) => n + 1);
      }
    }, 1000);
    cleanup(() => {
      alive = false;
      if (timer) clearTimeout(timer);
      clearInterval(clock);
    });
  });

  // 远程应用更新：后台静默检查（24h 周期、自动检查开关与跳过版本均持久化）
  effect(() => {
    const stopAutoUpdate = startAutoUpdateLoop();
    cleanup(stopAutoUpdate);
  });

  // 协作事件长轮询：其他成员改动任务/审批/备注后秒级唤醒刷新（自适应轮询继续兜底）
  effect(() => {
    const stop = startCollabEventLoop();
    cleanup(stop);
  });

  return (
    <>
      {IS_PHONE ? <PhoneApp /> : <DesktopApp />}
      <UpdateDialog />
      <Toaster />
    </>
  );
}

mount(() => (
  <Window id="main">
    <Root />
  </Window>
));
