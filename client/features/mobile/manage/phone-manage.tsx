import { cleanup, Clipboard, colorScheme, effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Input, Switch } from "nsh/base";
import { BotAvatar } from "../../../ui/brand/avatar";
import { Button } from "../../../ui/controls/button";
import { Icon } from "../../../ui/icon";
import type { IconName } from "../../../ui/icon";
import { API_BASE, API_KEY, probeBackend, setApiBase, setApiKey } from "../../core/api/client";
import { parsePairingText } from "../../core/connection/pairing";
import { saveVerifiedConnection } from "../../core/connection/connection-profile";
import {
  auditData,
  automations,
  bots,
  cancelTrustConfirm,
  confirmCodeCwdEnable,
  confirmTrustEnable,
  detailOpen,
  gatewayPolicy,
  governanceError,
  phoneManageOpen,
  refresh,
  requestCodeCwdToggle,
  requestTrustToggle,
  trustConfirmCwd,
  trustConfirmTool,
  trustSaving,
  refreshAutomationsNow,
  refreshGovernance,
  removeBotRule,
  runAutomationNow,
  setTargetBot,
  toggleAutomation,
  authError,
  connection,
  collabState,
  identityViaLabel,
  isCollabOwner,
  memoryData,
  refreshCollabState,
  roleLabel,
} from "../../state/store";
import { postDataBackup } from "../../core/api/client";
import { openPhoneManageSubpage, openPhoneDispatch, phoneManageSubpage, phoneSection } from "../model/phone-state";
import { confirmRemoveAutomation } from "../phone-sections";
import { PhoneMemorySection, PhoneRsiSection, PhoneSpaceSection } from "./phone-manage-extra";
import { pendingMemoryCount } from "../../state/governance/rsi";
import type { PhoneManageSubpage } from "../model/phone-state";

/** 分组行左侧彩色圆角图标块（iOS inset 风格） */
function IconTile(props: { icon: IconName; tint: string; bg: string }) {
  return (
    <View class="size-8 shrink-0 items-center justify-center rounded-[9px]" style={{ backgroundColor: props.bg }}>
      <Icon name={props.icon} class={`size-4 ${props.tint}`} />
    </View>
  );
}

function ManageRow(props: {
  icon: IconName;
  tint: string;
  bg: string;
  title: string;
  sub?: string;
  right?: string;
  testID?: string;
  onPress: () => void;
}) {
  return (
    <BaseButton
      testID={props.testID}
      onPress={props.onPress}
      class="flex-row h-auto w-full items-center justify-start gap-3 border-b border-border/40 px-3.5 py-2.5"
    >
      <IconTile icon={props.icon} tint={props.tint} bg={props.bg} />
      <View class="min-w-0 flex-1">
        <Text class="text-left text-body font-medium text-foreground">{props.title}</Text>
        <If when={props.sub !== undefined && props.sub.length > 0}>
          <Text class="text-left text-caption text-muted-foreground">{props.sub ?? ""}</Text>
        </If>
      </View>
      <If when={props.right !== undefined && (props.right ?? "").length > 0}>
        <Text class="text-small text-muted-foreground">{props.right ?? ""}</Text>
      </If>
      <Icon name="chevron-right" class="size-4 tint-faint" />
    </BaseButton>
  );
}

function GroupCard(props: { title?: string; children?: ReturnType<typeof View> }) {
  return (
    <View class="px-4 pb-3.5">
      <If when={props.title !== undefined && props.title.length > 0}>
        <Text class="px-2 pb-1.5 text-xs font-semibold text-muted-foreground">{props.title ?? ""}</Text>
      </If>
      <View class="gap-0 overflow-hidden rounded-[24px] border border-border/50 bg-card">
        {props.children}
      </View>
    </View>
  );
}

function PhoneConnectionPanel() {
  const base = signal(API_BASE);
  const key = signal(API_KEY);
  const busy = signal(false);
  const feedback = signal("");
  const failed = signal(false);
  const keyVisible = signal(false);
  const helpOpen = signal(false);

  const save = async (preset?: { base: string; key: string }) => {
    if (busy()) return;
    const target = (preset?.base ?? base()).trim().replace(/\/+$/, "");
    const secret = (preset?.key ?? key()).trim();
    busy.set(true);
    feedback.set("");
    try {
      // 与桌面设置共用先探测再落盘、同服务换密钥保留当前空间的连接保存流程
      const result = await saveVerifiedConnection(
        { base: target, key: secret },
        {
          onSaved: async () => {
            await refreshCollabState();
            await refresh();
          },
        },
      );
      if (!result.ok) {
        failed.set(true);
        feedback.set(`未连接：${result.error ?? "目标服务不可达"}`);
        return;
      }
      failed.set(false);
      base.set(API_BASE);
      if (secret.startsWith("sbt_")) {
        const me = collabState()?.me;
        feedback.set(me ? `已作为「${me.name}」接入协作空间（角色：${roleLabel(me.role)}），权限已按你的角色生效。` : `已凭成员令牌接入 ${target}，权限已按你的角色生效。`);
      } else {
        feedback.set(`已连接 ${target}，地址和密钥已保存在这台手机。`);
      }
    } catch (error) {
      failed.set(true);
      feedback.set(error instanceof Error ? error.message : "连接失败");
    } finally {
      busy.set(false);
    }
  };

  return (
    <View class="gap-3 px-4 pb-6 pt-3" testID="phone-connection-panel">
      <View class="flex-row items-center gap-2.5 rounded-2xl border border-primary/20 bg-primary/10 px-3.5 py-2.5">
        <View class={`size-2 rounded-full ${connectionOnline() ? "bg-done" : "bg-approval"}`} />
        <View class="flex-1">
          <Text class="text-small font-semibold text-primary">{connectionOnline() ? "当前连接正常" : "尚未连接或凭据待验证"}</Text>
          <Text class="text-caption text-muted-foreground">{authError() !== null ? "已保存凭据未通过验证，请重新输入" : "Mac 与手机建议在同一 Wi-Fi"}</Text>
        </View>
      </View>

      <BaseButton
        testID="phone-pair-paste"
        disabled={busy()}
        onPress={() => void (async () => {
          if (busy()) return;
          const clip = await Clipboard.readText().catch(() => "");
          const parsed = parsePairingText(clip);
          if (!parsed) {
            failed.set(true);
            feedback.set("剪贴板里没识别到配对信息：请先在 Mac「设置 → 通用 → 手机局域网配对」点「复制配对」，再回这里粘贴。");
            return;
          }
          base.set(parsed.base);
          if (parsed.key) key.set(parsed.key);
          await save(parsed);
        })()}
        class="h-11 flex-row items-center justify-center rounded-2xl border border-primary/25 bg-primary/10 px-4"
      >
        <Text class="text-small font-semibold text-primary">{busy() ? "正在测试连接…" : "粘贴配对 / 成员邀请串连接（自动填地址与密钥）"}</Text>
      </BaseButton>

      <Text class="px-2 text-xs font-semibold text-muted-foreground">服务参数</Text>
      <View class="gap-0 overflow-hidden rounded-[22px] border border-border/50 bg-card">
        <View class="gap-1.5 px-3.5 py-3">
          <Text class="text-caption text-muted-foreground">Mac 服务地址</Text>
          <Input
            testID="phone-api-base-input"
            value={base()}
            onChange={({ value }) => base.set(value)}
            placeholder="http://192.168.1.20:8788"
            autoComplete="off"
            class="h-10 bg-transparent font-mono text-small text-foreground"
          />
          <If when={base().includes("127.0.0.1") || base().includes("localhost")}>
            <Text class="text-caption leading-snug text-approval">回环地址在真机上指向手机自己；请改填 Mac 局域网 IP，或用上方「粘贴配对信息」。</Text>
          </If>
        </View>
        <View class="gap-1.5 px-3.5 py-3">
          <View class="flex-row items-center justify-between">
            <Text class="text-caption text-muted-foreground">访问密钥（成员令牌填 sbt_…）</Text>
            <BaseButton
              testID="phone-key-visibility"
              onPress={() => keyVisible.set(!keyVisible())}
              class="flex-row h-9 items-center justify-center rounded-lg bg-secondary/60 px-2.5"
            >
              <Text class="text-caption font-medium text-primary">{keyVisible() ? "隐藏" : "显示"}</Text>
            </BaseButton>
          </View>
          <Input
            testID="phone-api-key-input"
            masked={!keyVisible()}
            value={key()}
            onChange={({ value }) => key.set(value)}
            placeholder="粘贴开启配对时生成的密钥"
            autoComplete="off"
            class="h-10 bg-transparent font-mono text-small text-foreground"
          />
        </View>
      </View>

      <Button testID="phone-connection-save" label={busy() ? "正在测试连接…" : "测试并保存连接"} disabled={busy()} class="h-11 w-full rounded-2xl" onPress={() => void save()} />
      <Text class="text-center text-caption text-faint">先真实探测连通性，验证通过后才写入本机存储</Text>

      <If when={collabState() !== null}>
        <View testID="phone-collab-identity" class="flex-row items-center gap-2 rounded-xl border border-border/50 bg-card px-3 py-2.5">
          <Text class="min-w-0 flex-1 text-small font-medium text-foreground">
            {`${collabState()?.me.name ?? ""} · ${roleLabel(collabState()?.me.role ?? "owner")}`}
          </Text>
          <Text class="text-caption text-muted-foreground">{identityViaLabel(collabState()?.me.via ?? "loopback")}</Text>
        </View>
      </If>
      <If when={authError() !== null}>
        <Text testID="phone-auth-error-hint" class="text-caption leading-snug text-destructive">{`当前已保存凭据未通过验证：${authError() ?? ""}`}</Text>
      </If>
      <If when={feedback().length > 0}>
        <Text testID="phone-connection-feedback" class={`text-caption leading-snug ${failed() ? "text-destructive" : "text-done"}`}>{feedback()}</Text>
      </If>

      <View class="overflow-hidden rounded-[22px] border border-border/50 bg-card">
        <BaseButton
          testID="phone-conn-help-toggle"
          onPress={() => helpOpen.set(!helpOpen())}
          class="flex-row h-auto w-full items-center justify-between px-3.5 py-3"
        >
          <Text class="text-small font-medium text-foreground">连接说明与远程提醒（点开查看）</Text>
          <Text class="text-xs text-muted-foreground">{helpOpen() ? "收起" : "展开"}</Text>
        </BaseButton>
        <If when={helpOpen()}>
          <View class="gap-2 border-t border-border/60 px-3.5 py-3">
            <Text class="text-caption leading-relaxed text-muted-foreground">
              在 Mac「设置 → 通用 → 手机局域网配对」开启配对，复制局域网地址和访问密钥。多人协同时粘贴负责人发给你的成员令牌（sbt_…）即可按角色接入；外网建议使用 Tailscale。
            </Text>
            <Text class="text-caption leading-relaxed text-muted-foreground">
              手机填的 127.0.0.1 指向手机自己（仅 iOS 模拟器与 Mac 共享回环时可用默认地址）。锁屏或后台提醒由 Mac 通过 Bark / 企业微信发送，请在 Mac 远程推送里配置。
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}

function connectionOnline(): boolean {
  return connection() === "online" && authError() === null;
}

function BotsRulesSection() {
  const openRulesFor = signal<string | null>(null);
  return (
    <View class="gap-2.5 px-4 pb-6 pt-3">
      <Each of={bots().slice()} key={(b) => b.id}>
        {(b) => (
          <View class="gap-2 rounded-2xl border border-border/50 bg-card p-3.5">
            <View class="flex-row items-center gap-2.5">
              <BotAvatar hue={b().hue} mood="idle" name={b().name} botId={b().id} size="sm" />
              <View class="min-w-0 flex-1">
                <Text class="text-body font-semibold text-foreground">{b().name}</Text>
                <Text class="text-caption text-muted-foreground">{b().role}</Text>
              </View>
              <BaseButton
                testID={`phone-bot-target-${b().id}`}
                onPress={() => {
                  setTargetBot(b().id);
                  detailOpen.set(false);
                  openPhoneDispatch("fan");
                }}
                class="flex-row h-10 items-center justify-center rounded-xl bg-secondary px-3"
              >
                <Text class="text-caption font-medium text-foreground">派活</Text>
              </BaseButton>
              <BaseButton
                testID={`phone-bot-rules-${b().id}`}
                onPress={() => openRulesFor.set(openRulesFor() === b().id ? null : b().id)}
                class="flex-row h-10 items-center justify-center rounded-xl bg-secondary px-3"
              >
                <Text class="text-caption text-foreground">{`规矩 ${b().rules?.length ?? 0}`}</Text>
              </BaseButton>
            </View>
            <If when={openRulesFor() === b().id}>
              <View class="gap-2 border-t border-border/50 pt-2.5">
                <If when={(b().rules?.length ?? 0) === 0}>
                  <Text class="text-caption text-faint">还没有规矩，可以在任务页说「以后……」记一条。</Text>
                </If>
                <Each of={(b().rules ?? []).slice()} key={(r) => r.id}>
                  {(r) => (
                    <View class="flex-row items-center gap-2 rounded-xl bg-secondary/40 px-3 py-2">
                      <Text class="min-w-0 flex-1 text-small leading-snug text-foreground">{r().text}</Text>
                      <BaseButton
                        testID={`phone-rule-del-${r().id}`}
                        accessibilityLabel={`删除规矩 ${r().text}`}
                        onPress={() => void removeBotRule(b().id, r().id)}
                        class="flex-row h-10 items-center justify-center rounded-lg bg-destructive/10 px-3"
                      >
                        <Text class="text-caption font-medium text-destructive">删除</Text>
                      </BaseButton>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}

function AutomationsSection() {
  return (
    <View class="gap-2.5 px-4 pb-6 pt-3">
      <If when={automations().length === 0}>
        <Text class="px-2 pt-6 text-center text-small text-faint">还没有定时任务，在工作台说「每天早上 9 点……」即可创建。</Text>
      </If>
      <Each of={automations().slice()} key={(a) => a.id}>
        {(a) => (
          <View class="gap-2.5 rounded-2xl border border-border/50 bg-card p-3.5">
            <View class="flex-row items-start gap-2">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-body font-medium text-foreground">{a().title}</Text>
                <Text class="text-caption text-muted-foreground">{a().human}</Text>
              </View>
              <Switch
                testID={`phone-auto-toggle-${a().id}`}
                checked={a().enabled}
                accessibilityLabel={a().enabled ? "暂停" : "启用"}
                onChange={(e) => void toggleAutomation(a().id, e.checked)}
                trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
                thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
              />
            </View>
            <If when={a().lastRunAt !== null}>
              <Text class={`text-caption ${a().lastStatus === "failed" ? "text-destructive" : "text-faint"}`}>
                {a().lastStatus === "succeeded" ? "上次成功" : a().lastStatus === "failed" ? "上次失败" : "跑过一次"}
              </Text>
            </If>
            <View class="flex-row items-center justify-end gap-2.5 pt-0.5">
              <BaseButton
                testID={`phone-auto-run-${a().id}`}
                onPress={() => {
                  void runAutomationNow(a().id);
                  detailOpen.set(true);
                  phoneManageOpen.set(false);
                  phoneSubpageResetToTasks();
                }}
                class="flex-row h-10 items-center justify-center rounded-xl bg-secondary px-4"
              >
                <Text class="text-caption font-medium text-foreground">立即跑一次</Text>
              </BaseButton>
              <BaseButton
                testID={`phone-auto-del-${a().id}`}
                onPress={() => void confirmRemoveAutomation(a())}
                class="flex-row h-10 items-center justify-center rounded-xl bg-destructive/10 px-4"
              >
                <Text class="text-caption font-semibold text-destructive">删除</Text>
              </BaseButton>
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}

function phoneSubpageResetToTasks(): void {
  // 跑一次后跳到工作台看最新任务
  phoneManageSubpage.set(null);
  phoneSection.set("tasks");
}

function GovernanceSection() {
  return (
    <View class="gap-3 px-4 pb-6 pt-3">
      <View class="gap-2 rounded-2xl border border-border/50 bg-card p-3.5">
        <Text class="text-body font-semibold text-foreground">工具权限分级</Text>
        <Each of={Object.entries(gatewayPolicy()?.levels ?? {}).slice()} key={(row) => row[0]}>
          {(row) => (
            <Text class="text-small leading-snug text-muted-foreground">{`${row()[0]} · ${row()[1]}`}</Text>
          )}
        </Each>
        <If when={gatewayPolicy() === null}>
          <Text class="text-caption text-faint">正在读取权限配置…</Text>
        </If>
      </View>

      <View class="gap-2.5 rounded-2xl border border-border/50 bg-card p-3.5" testID="phone-trust-section">
        <View class="flex-row items-center gap-2">
          <Text class="text-body font-semibold text-foreground">免审批放权</Text>
          <View class="flex-1" />
          <Text class={`text-caption ${(gatewayPolicy()?.trust?.autoApprove.length ?? 0) > 0 ? "text-signal-ink" : "text-faint"}`}>
            {`${gatewayPolicy()?.trust?.autoApprove.length ?? 0} 项已放权`}
          </Text>
        </View>
        <Text class="text-caption leading-snug text-muted-foreground">只有你亲手确认开启的工具才自动批准；每次自动批准都会记入下方执行记录。</Text>
        <Each of={(gatewayPolicy()?.trust?.candidates ?? []).slice()} key={(c) => c.name}>
          {(c) => (
            <If
              when={c().name !== "code_agent"}
              else={
                <View class="gap-2 rounded-xl bg-secondary/30 px-3 py-2.5">
                  <View class="gap-0.5">
                    <Text class="text-small font-semibold text-foreground">{c().label}</Text>
                    <Text class="text-caption leading-snug text-faint">
                      {`按项目目录放权（已放权 ${(c().cwds ?? []).length} 个目录），对目录下各编程引擎生效。`}
                    </Text>
                  </View>
                  <Each
                    of={(() => {
                      const cwds = c().cwds ?? [];
                      const list: Array<{ name: string; path: string }> = [];
                      const seen = new Set<string>();
                      for (const p of gatewayPolicy()?.trust?.projects ?? []) {
                        if (!seen.has(p.path)) {
                          seen.add(p.path);
                          list.push({ name: p.name, path: p.path });
                        }
                      }
                      for (const path of cwds) {
                        if (!seen.has(path)) {
                          seen.add(path);
                          list.push({ name: path.split("/").filter(Boolean).pop() ?? path, path });
                        }
                      }
                      return list;
                    })()}
                    key={(d) => d.path}
                  >
                    {(d) => {
                      const on = () => (c().cwds ?? []).includes(d().path);
                      const key = () => d().path.replace(/[^a-zA-Z0-9_-]/g, "_");
                      return (
                        <View class="gap-2 rounded-lg border border-border/45 bg-card px-3 py-2">
                          <View class="flex-row items-center gap-3">
                            <View class="min-w-0 flex-1 gap-0.5">
                              <Text class="text-small font-medium text-foreground">{d().name}</Text>
                              <Text class="truncate text-caption text-faint">{d().path}</Text>
                            </View>
                            <Switch
                              testID={`phone-trust-cwd-toggle-${key()}`}
                              checked={on()}
                              accessibilityLabel={on() ? `收回 ${d().name}` : `开启 ${d().name}`}
                              onChange={() => requestCodeCwdToggle(d().path, on())}
                              class="shrink-0"
                              trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
                              thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
                            />
                          </View>
                          <If when={trustConfirmCwd() === d().path}>
                            <View class="gap-2 rounded-lg bg-secondary/40 p-2">
                              <Text class="text-caption leading-snug text-muted-foreground">只对 {d().path} 精确匹配的调用免审批。</Text>
                              <View class="flex-row items-center justify-end gap-2">
                                <Button testID={`phone-trust-cwd-cancel-${key()}`} label="再想想" variant="ghost" size="sm" onPress={() => cancelTrustConfirm()} />
                                <Button testID={`phone-trust-cwd-confirm-${key()}`} label="确认放权" variant="primary" size="sm" disabled={trustSaving() !== null} onPress={() => void confirmCodeCwdEnable(d().path)} />
                              </View>
                            </View>
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              }
            >
              <View class="gap-2 rounded-xl bg-secondary/30 px-3 py-2.5">
                <View class="flex-row items-center gap-3">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-small font-semibold text-foreground">{c().label}</Text>
                    <Text class="text-caption leading-snug text-faint">{c().autoApprove ? "免审批中 · 拨回立即恢复人工批准" : c().description}</Text>
                  </View>
                  <Switch
                    testID={`phone-trust-toggle-${c().name}`}
                    accessibilityLabel={c().autoApprove ? `收回${c().label}免审批` : `开启${c().label}免审批`}
                    checked={c().autoApprove}
                    onChange={() => requestTrustToggle(c().name, c().autoApprove)}
                    class="shrink-0"
                    trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
                    thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
                    thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }}
                  />
                </View>
                <If when={trustConfirmTool() === c().name}>
                  <View class="gap-2 rounded-lg border border-approval/35 bg-card p-2.5">
                    <Text class="text-caption leading-snug text-muted-foreground">{c().warning}</Text>
                    <View class="flex-row items-center justify-end gap-2">
                      <Button testID={`phone-trust-cancel-${c().name}`} label="再想想" variant="ghost" size="sm" onPress={() => cancelTrustConfirm()} />
                      <Button
                        testID={`phone-trust-confirm-${c().name}`}
                        label={trustSaving() === c().name ? "开启中…" : "确认放权"}
                        variant="primary"
                        size="sm"
                        disabled={trustSaving() !== null}
                        onPress={() => void confirmTrustEnable(c().name)}
                      />
                    </View>
                  </View>
                </If>
              </View>
            </If>
          )}
        </Each>
        <If when={governanceError() !== null}>
          <Text testID="phone-trust-error" class="text-caption text-destructive">{governanceError()}</Text>
        </If>
      </View>

      <View class="gap-2 rounded-2xl border border-border/50 bg-card p-3.5">
        <Text class="text-body font-semibold text-foreground">最近执行记录</Text>
        <Each of={(auditData()?.events ?? []).slice().reverse().slice(0, 10)} key={(e) => e.seq}>
          {(e) => (
            <View class="gap-0.5 border-b border-border/40 py-1.5">
              <Text class="text-small leading-snug text-foreground">{e().action}</Text>
              <Text class="text-caption text-faint">{e().decision === "allow" ? "已放行" : e().decision === "deny" ? "已拒绝" : e().decision === "confirm" ? "待确认" : "记录"}</Text>
            </View>
          )}
        </Each>
        <If when={(auditData()?.events.length ?? 0) === 0}>
          <Text class="text-caption text-faint">还没有记录。</Text>
        </If>
      </View>
    </View>
  );
}


function HelpSection() {
  const items = [
    { title: "手机填 127.0.0.1 还是局域网 IP？", body: "手机上的 127.0.0.1 指向手机自己。只有 iOS 模拟器与 Mac 共享回环时可直接用默认地址；真机请在 Mac「设置 → 通用 → 手机局域网配对」复制局域网地址。" },
    { title: "成员令牌和配对密钥有什么区别？", body: "负责人使用配对生成的访问密钥；协作成员粘贴负责人邀请的成员令牌（sbt_…）接入，会按负责人分配的只读 / 成员角色限制权限。" },
    { title: "锁屏或退到后台收不到提醒？", body: "手机端不自建常驻后台推送。锁屏提醒由 Mac 端通过 Bark 或企业微信机器人发送，请在 Mac「设置 → 通用 → 远程推送」配置并检查手机通知权限。" },
    { title: "外网不在同一 Wi-Fi 怎么用？", body: "推荐在两台设备安装并登录 Tailscale，然后把 Mac 的 Tailscale 地址（100.x.x.x）填到「连接 Mac 服务」里。" },
  ];
  return (
    <View class="gap-3 px-4 pb-6 pt-3">
      <Each of={items} key={(it) => it.title}>
        {(it) => (
          <View class="gap-1.5 rounded-2xl border border-border/50 bg-card p-3.5">
            <Text class="text-small font-semibold text-foreground">{it().title}</Text>
            <Text class="text-caption leading-relaxed text-muted-foreground">{it().body}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

const SUB_TITLES: Record<PhoneManageSubpage, string> = {
  bots: "专员与规矩",
  auto: "定时自动化",
  gov: "权限与免审批",
  conn: "连接 Mac 服务",
  help: "使用帮助与排障",
  space: "协作空间与成员",
  memory: "长期记忆",
  rsi: "自进化（RSI）概览",
};

function BackupRow() {
  const busy = signal(false);
  const msg = signal("");
  const isErr = signal(false);
  const run = async () => {
    if (busy()) return;
    busy.set(true);
    msg.set("");
    try {
      const r = await postDataBackup();
      isErr.set(false);
      msg.set(`已备份到 Mac：${r.filename}（不含密钥）`);
    } catch (e) {
      isErr.set(true);
      msg.set(e instanceof Error ? e.message : "备份失败");
    } finally {
      busy.set(false);
    }
  };
  return (
    <View class="gap-1">
      <ManageRow
        icon="archive"
        tint="text-emerald-700"
        bg="rgba(53,201,172,0.15)"
        title={busy() ? "正在备份到 Mac…" : "备份数据到 Mac"}
        sub="任务、规则与记忆打包（自动跳过密钥文件）"
        testID="phone-manage-backup"
        onPress={() => void run()}
      />
      <If when={msg().length > 0}>
        <Text testID="phone-backup-feedback" class={`px-3.5 pb-2 text-caption ${isErr() ? "text-destructive" : "text-done"}`}>{msg()}</Text>
      </If>
    </View>
  );
}

export function PhoneManage() {
  effect(() => {
    const active = phoneSection() === "manage";
    phoneManageOpen.set(active);
    if (active) {
      void refreshAutomationsNow();
      void refreshGovernance();
    }
    cleanup(() => phoneManageOpen.set(false));
  });

  const sub = () => phoneManageSubpage();
  const dark = () => colorScheme() === "dark";
  const enabledAutoCount = () => automations().filter((a) => a.enabled).length;
  const trustCount = () => gatewayPolicy()?.trust?.autoApprove.length ?? 0;

  return (
    <View class="flex-1 bg-transparent">
      <If when={sub() !== null} else={
        <Scroll class="flex-1" fadingEdgeLength={14}>
          <View class="pb-2.5">
          <View class="px-5 pb-3 pt-3">
            <Text class="text-[28px] font-bold tracking-tight text-foreground">管理</Text>
          </View>

          {/* iOS 设置风格首组：连接状态一行收起（不再铺深绿大横幅与原始 IP） */}
          <GroupCard title="Mac 服务">
            <View class="gap-0">
              <ManageRow
                icon="wifi"
                tint="text-emerald-700"
                bg={dark() ? "rgba(53,201,172,0.18)" : "#dff3ec"}
                title={connectionOnline() ? "已连接 Mac" : "连接 Mac 服务"}
                sub={`角色：${roleLabel(collabState()?.me.role ?? "owner")}`}
                right={authError() === null ? (connectionOnline() ? "正常" : "待连接") : "凭据失效"}
                testID="phone-manage-row-conn"
                onPress={() => openPhoneManageSubpage("conn")}
              />
              <ManageRow
                icon="breeze-shield"
                tint="text-amber-700"
                bg={dark() ? "rgba(245,182,109,0.18)" : "#fbeedd"}
                title="权限与免审批"
                sub="工具放权与自动批准记录"
                right={`${trustCount()} 项`}
                testID="phone-manage-row-gov"
                onPress={() => openPhoneManageSubpage("gov")}
              />
            </View>
          </GroupCard>

          <GroupCard title="规矩与调度配置">
            <View class="gap-0">
              <ManageRow
                icon="users"
                tint="text-emerald-700"
                bg={dark() ? "rgba(53,201,172,0.18)" : "#dff3ec"}
                title="专员长期规矩"
                sub="「以后……」记下的长期约束"
                right={`${bots().length} 位`}
                testID="phone-manage-row-bots"
                onPress={() => openPhoneManageSubpage("bots")}
              />
              <ManageRow
                icon="calendar"
                tint="text-blue-600"
                bg={dark() ? "rgba(96,165,250,0.18)" : "#e2eefb"}
                title="自动化规则"
                sub="定时任务的运行与清理"
                right={`${enabledAutoCount()} 个启用`}
                testID="phone-manage-row-auto"
                onPress={() => openPhoneManageSubpage("auto")}
              />
            </View>
          </GroupCard>

          <GroupCard title="协作、记忆与自进化">
            <View class="gap-0">
              <ManageRow
                icon="users"
                tint="text-indigo-600"
                bg={dark() ? "rgba(129,140,248,0.18)" : "#e5e7fb"}
                title="协作空间与成员"
                sub="切换工作空间、邀请成员拿令牌"
                testID="phone-manage-row-space"
                onPress={() => openPhoneManageSubpage("space")}
              />
              <If when={isCollabOwner()}>
                <ManageRow
                  icon="inbox"
                  tint="text-amber-700"
                  bg={dark() ? "rgba(245,182,109,0.18)" : "#fbeedd"}
                  title="长期记忆"
                  sub="查看、补充或撤销已记住的内容"
                  right={memoryData() !== null ? (pendingMemoryCount() > 0 ? `${pendingMemoryCount()} 条待确认` : `${memoryData()?.count ?? 0} 条`) : undefined}
                  testID="phone-manage-row-memory"
                  onPress={() => openPhoneManageSubpage("memory")}
                />
              </If>
              <ManageRow
                icon="sparkles"
                tint="text-emerald-700"
                bg={dark() ? "rgba(53,201,172,0.18)" : "#dff3ec"}
                title="自进化（RSI）概览"
                sub="沉淀技能版本、灰度比例与交付好评反馈"
                testID="phone-manage-row-rsi"
                onPress={() => openPhoneManageSubpage("rsi")}
              />
            </View>
          </GroupCard>

          <GroupCard title="支持">
            <View class="gap-0">
              <If when={isCollabOwner()}>
                <BackupRow />
              </If>
              <ManageRow
                icon="breeze-command"
                tint="text-muted-foreground"
                bg={dark() ? "rgba(148,163,184,0.16)" : "#ecece7"}
                title="使用帮助与排障"
                sub="配对、成员令牌、后台提醒说明"
                testID="phone-manage-row-help"
                onPress={() => openPhoneManageSubpage("help")}
              />
            </View>
          </GroupCard>
          </View>
        </Scroll>
      }>
        <View class="flex-1">
          <View class="relative h-12 flex-row items-center border-b border-border/40 px-3">
            <BaseButton
              testID="phone-manage-back"
              onPress={() => phoneManageSubpage.set(null)}
              class="min-h-[44px] flex-row items-center justify-center gap-0.5 rounded-xl pr-3"
            >
              <Icon name="chevron-left" class="size-5 tint-primary" />
              <Text class="text-small font-medium text-primary">管理</Text>
            </BaseButton>
            <View class="pointer-events-none absolute inset-x-0 items-center">
              <Text class="text-body font-semibold text-foreground">{SUB_TITLES[sub() ?? "conn"]}</Text>
            </View>
          </View>
          <Scroll testID="phone-manage-scroll" class="min-h-0 flex-1" fadingEdgeLength={12}>
            <If when={sub() === "conn"}>
              <PhoneConnectionPanel />
            </If>
            <If when={sub() === "bots"}>
              <BotsRulesSection />
            </If>
            <If when={sub() === "auto"}>
              <AutomationsSection />
            </If>
            <If when={sub() === "gov"}>
              <GovernanceSection />
            </If>
            <If when={sub() === "help"}>
              <HelpSection />
            </If>
            <If when={sub() === "space"}>
              <PhoneSpaceSection />
            </If>
            <If when={sub() === "memory"}>
              <PhoneMemorySection />
            </If>
            <If when={sub() === "rsi"}>
              <PhoneRsiSection />
            </If>
          </Scroll>
        </View>
      </If>
    </View>
  );
}
