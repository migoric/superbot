/** 手机「管理」页：专员规矩、定时任务、权限放权与连接配置 */

import { BotAvatar } from "../../ui/avatar";
import { Button } from "../../ui/button";
import { API_BASE, API_KEY, probeBackend, setApiBase, setApiKey } from "../core/api";
import { auditData, authError, automations, bots, cancelTrustConfirm, collabState, confirmCodeCwdEnable, confirmTrustEnable, connection, detailOpen, gatewayPolicy, governanceError, identityViaLabel, phoneManageOpen, refresh, refreshAutomationsNow, refreshCollabState, refreshGovernance, removeAutomation, removeBotRule, requestCodeCwdToggle, requestTrustToggle, roleLabel, runAutomationNow, setTargetBot, tasks, toggleAutomation, trustConfirmCwd, trustConfirmTool, trustSaving } from "../state/store";
import { phoneConnectionRequested, phoneSection } from "./phone-state";
import { cleanup, colorScheme, effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Input, Switch } from "nsh/base";

function PhoneConnectionPanel() {
  const base = signal(API_BASE);
  const key = signal(API_KEY);
  const busy = signal(false);
  const feedback = signal("");
  const failed = signal(false);

  const save = async () => {
    if (busy()) return;
    const target = base().trim().replace(/\/+$/, "");
    const secret = key().trim();
    busy.set(true);
    feedback.set("");
    try {
      const result = await probeBackend(target, secret);
      if (!result.ok) {
        failed.set(true);
        feedback.set(`未连接：${result.error ?? "目标服务不可达"}`);
        return;
      }
      await setApiKey(secret || null);
      await setApiBase(target);
      feedback.set("");
      failed.set(false);
      await refreshCollabState();
      await refresh();
      feedback.set(`已连接 ${target}，地址和密钥已保存在这台手机。`);
    } catch (error) {
      failed.set(true);
      feedback.set(error instanceof Error ? error.message : "连接失败");
    } finally {
      busy.set(false);
    }
  };

  return (
    <View class="gap-3.5 p-3.5 pb-6" testID="phone-connection-panel">
      <View class="gap-2 rounded-2xl border border-border/50 bg-card p-4">
        <Text class="text-body font-semibold text-foreground">连接 Mac 上的 SuperBot</Text>
        <Text class="text-caption leading-relaxed text-muted-foreground">
          在 Mac 的「设置 → 通用 → 手机局域网配对」开启配对，复制局域网地址和访问密钥。多人协同时，粘贴负责人发给你的成员令牌（sbt_…）即可按自己的角色接入；手机与 Mac 需在同一 Wi-Fi，外网建议用 Tailscale。
        </Text>
        <Text class="text-caption leading-relaxed text-faint">
          远程提醒说明：锁屏或 App 退到后台时的提醒由 Mac 端通过 Bark 或企业微信机器人发送，不是 SuperBot 手机端自建的常驻后台推送。收不到提醒时请检查 Mac 的「设置 → 通用 → 远程推送」与手机上 Bark / 企微的通知权限。
        </Text>
        <If when={collabState() !== null}>
          <View testID="phone-collab-identity" class="flex-row items-center gap-2 rounded-xl bg-secondary/50 px-3 py-2">
            <Text class="min-w-0 flex-1 text-small font-medium text-foreground">
              {`${collabState()?.me.name ?? ""} · ${roleLabel(collabState()?.me.role ?? "owner")}`}
            </Text>
            <Text class="text-caption text-muted-foreground">{identityViaLabel(collabState()?.me.via ?? "loopback")}</Text>
          </View>
        </If>
        <Text class="pt-1 text-small font-medium text-foreground">Mac 服务地址</Text>
        <Input
          testID="phone-api-base-input"
          value={base()}
          onChange={({ value }) => base.set(value)}
          placeholder="http://192.168.1.20:8788"
          autoComplete="off"
          class="h-10 rounded-xl bg-secondary/60 px-3 text-small text-foreground"
        />
        <Text class="text-small font-medium text-foreground">访问密钥</Text>
        <Input
          testID="phone-api-key-input"
          masked
          value={key()}
          onChange={({ value }) => key.set(value)}
          placeholder="粘贴开启配对时生成的密钥"
          autoComplete="off"
          class="h-10 rounded-xl bg-secondary/60 px-3 text-small text-foreground"
        />
        <Button testID="phone-connection-save" label={busy() ? "正在测试连接…" : "测试并保存连接"} disabled={busy()} onPress={() => void save()} />
        <If when={authError() !== null}>
          <Text testID="phone-auth-error-hint" class="text-caption leading-snug text-destructive">{`当前已保存凭据未通过验证：${authError() ?? ""}`}</Text>
        </If>
        <If when={feedback().length > 0}>
          <Text testID="phone-connection-feedback" class={`text-caption leading-snug ${failed() ? "text-destructive" : "text-done"}`}>{feedback()}</Text>
        </If>
      </View>
      <Text class="px-1 text-caption leading-relaxed text-faint">手机填的 127.0.0.1 指向手机自己，不是 Mac；只有 iOS 模拟器与宿主机共享回环时才可直接用默认地址。</Text>
    </View>
  );
}

const LAST_STATUS_SHORT: Record<string, string> = {
  succeeded: "上次成功",
  failed: "上次失败",
  cancelled: "上次取消",
  suspended: "上次待批",
  running: "正在运行",
  queued: "排队中",
};

function lastStatusLabel(st?: string | null): string {
  return st ? (LAST_STATUS_SHORT[st] ?? "已跑过一次") : "已跑过一次";
}

export function PhoneManage() {
  const seg = signal<"bots" | "auto" | "gov" | "conn">(phoneConnectionRequested() ? "conn" : "bots");
  const openRulesFor = signal<string | null>(null);
  effect(() => {
    phoneManageOpen.set(true);
    if (phoneConnectionRequested()) {
      seg.set("conn");
      phoneConnectionRequested.set(false);
    }
    void refreshAutomationsNow();
    void refreshGovernance();
    cleanup(() => phoneManageOpen.set(false));
  });

  const segs: Array<{ id: "bots" | "auto" | "gov" | "conn"; label: string; testID: string }> = [
    { id: "bots", label: "专员与规矩", testID: "phone-manage-seg-bots" },
    { id: "auto", label: "定时", testID: "phone-manage-seg-auto" },
    { id: "gov", label: "权限记录", testID: "phone-manage-seg-gov" },
    { id: "conn", label: "连接", testID: "phone-manage-seg-conn" },
  ];

  return (
    <View class="flex-1">
      <View class="border-b border-border/60 px-4 pb-3 pt-3" style={{ backgroundColor: colorScheme() === "dark" ? "#141816" : "#fbfcfb" }}>
        <Text class="text-title font-semibold text-foreground">团队与规则</Text>
        <View class="mt-3 flex-row gap-1.5 rounded-xl bg-muted p-1">
          <Each of={segs} key={(s) => s.id}>
            {(s) => (
              <BaseButton
                testID={s().testID}
                onPress={() => seg.set(s().id)}
                class={`flex-row h-8 flex-1 items-center justify-center rounded-lg ${seg() === s().id ? "bg-card" : ""}`}
              >
                <Text class={`text-small ${seg() === s().id ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{s().label}</Text>
              </BaseButton>
            )}
          </Each>
        </View>
      </View>

      <Scroll testID="phone-manage-scroll" class="min-h-0 flex-1" fadingEdgeLength={12}>
        <If when={seg() === "conn"}>
          <PhoneConnectionPanel />
        </If>
        <If when={seg() === "bots"}>
          <View class="gap-2.5 p-3.5 pb-6">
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
                        phoneSection.set("tasks");
                        phoneManageOpen.set(false);
                      }}
                      class="flex-row h-8 items-center justify-center rounded-lg bg-secondary px-2.5"
                    >
                      <Text class="text-small font-medium text-foreground">点名派活</Text>
                    </BaseButton>
                    <BaseButton
                      testID={`phone-bot-rules-${b().id}`}
                      onPress={() => openRulesFor.set(openRulesFor() === b().id ? null : b().id)}
                      class="flex-row h-8 items-center justify-center rounded-lg bg-secondary px-2.5"
                    >
                      <Text class="text-small text-foreground">{`规矩 ${b().rules?.length ?? 0}`}</Text>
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
                              class="flex-row h-6 items-center justify-center rounded-md px-2"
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
        </If>

        <If when={seg() === "auto"}>
          <View class="gap-2.5 p-3.5 pb-6">
            <If when={automations().length === 0}>
              <Text class="px-2 pt-6 text-center text-small text-faint">还没有定时任务，在任务页说「每天早上 9 点……」即可创建。</Text>
            </If>
            <Each of={automations().slice()} key={(a) => a.id}>
              {(a) => (
                <View class="gap-2.5 rounded-2xl border border-border/50 bg-card p-3.5">
                  <View class="flex-row items-start gap-2">
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-body font-medium text-foreground">{a().title}</Text>
                      <Text class="text-caption text-muted-foreground">
                        {`${a().human} · ${a().enabled ? "启用中" : "已暂停"}`}
                      </Text>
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
                      {lastStatusLabel(a().lastStatus)}
                    </Text>
                  </If>
                  <View class="flex-row items-center justify-end gap-2">
                    <BaseButton
                      testID={`phone-auto-run-${a().id}`}
                      onPress={() => {
                        void runAutomationNow(a().id);
                        detailOpen.set(true);
                        phoneSection.set("tasks");
                        phoneManageOpen.set(false);
                      }}
                      class="flex-row h-7 rounded-lg bg-secondary px-2.5 items-center justify-center"
                    >
                      <Text class="text-caption font-medium text-foreground">跑一次</Text>
                    </BaseButton>
                    <BaseButton
                      testID={`phone-auto-del-${a().id}`}
                      onPress={() => void removeAutomation(a().id)}
                      class="flex-row h-7 rounded-lg px-2.5 items-center justify-center"
                    >
                      <Text class="text-caption font-medium text-destructive">删除</Text>
                    </BaseButton>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={seg() === "gov"}>
          <View class="gap-3 p-3.5 pb-6">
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
              <Text class="text-caption leading-snug text-muted-foreground">
                只有你亲手确认开启的工具才自动批准；每次自动批准都会记入下方执行记录。
              </Text>
              <Each of={(gatewayPolicy()?.trust?.candidates ?? []).slice()} key={(c) => c.name}>
                {(c) => (
                  <If
                    when={c().name !== "code_agent"}
                    else={
                      <View class="gap-2 rounded-xl bg-secondary/30 px-3 py-2.5">
                        <View class="gap-0.5">
                          <Text class="text-small font-semibold text-foreground">{c().label}</Text>
                          <Text class="text-caption leading-snug text-faint">
                            按项目目录放权（已放权 {(c().cwds ?? []).length} 个目录），对目录下各编程引擎生效，其他目录仍需人工批准。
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
                                    thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }}
                                  />
                                </View>
                                <If when={trustConfirmCwd() === d().path}>
                                  <View class="gap-2 rounded-lg bg-secondary/40 p-2">
                                    <Text class="text-caption leading-snug text-muted-foreground">
                                      只对 {d().path} 精确匹配的调用免审批，其他目录与它的子目录仍需你批准。
                                    </Text>
                                    <View class="flex-row items-center justify-end gap-2">
                                      <Button testID={`phone-trust-cwd-cancel-${key()}`} label="再想想" variant="ghost" size="sm" onPress={() => cancelTrustConfirm()} />
                                      <Button
                                        testID={`phone-trust-cwd-confirm-${key()}`}
                                        label="确认放权"
                                        variant="primary"
                                        size="sm"
                                        disabled={trustSaving() !== null}
                                        onPress={() => void confirmCodeCwdEnable(d().path)}
                                      />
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
                <Text testID="phone-trust-error" class="text-caption text-destructive">{governanceError() ?? ""}</Text>
              </If>
            </View>
            <View class="gap-2 rounded-2xl border border-border/50 bg-card p-3.5">
              <Text class="text-body font-semibold text-foreground">最近执行记录</Text>
              <Each of={(auditData()?.events ?? []).slice().reverse().slice(0, 10)} key={(e) => e.seq}>
                {(e) => (
                  <View class="gap-0.5 border-b border-border/40 py-1.5 last:border-b-0">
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
        </If>
      </Scroll>
    </View>
  );
}
