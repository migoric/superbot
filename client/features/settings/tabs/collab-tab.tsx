import { Clipboard, Text, View, effect, signal } from "nsh";
import { formatMemberInviteText } from "../../core/connection/pairing";
import { Input, Button as BaseButton, Menu, MenuItem } from "nsh/base";
import { fetchRemoteAccess, type ApprovalPolicy, type MemberRole, type PublicMemberDto, type RemoteAccessDto } from "../../core/api/client";
import { Icon } from "../../../ui/icon";
import { CARD, FIELD, GroupSection, PopSelect, ROW_INPUT, Segmented, SettingRow, SettingsButton as Button, SettingsSwitch } from "../shared";
import {
  activeSpaceId,
  addCollabMemberAction,
  changeCollabMember,
  collabBusy,
  collabError,
  collabLoadError,
  collabNotice,
  collabState,
  createSpaceAction,
  deleteSpaceAction,
  identityViaLabel,
  isCollabOwner,
  loadMyPush,
  myPush,
  refreshCollabState,
  removeCollabMemberAction,
  roleLabel,
  rotateCollabMemberAction,
  saveCollabWorkspace,
  saveMyPush,
  saveSpaceAction,
  switchCollabSpaceAction,
  testMyPushDraft,
} from "../../state/collab";
import { settingsTab } from "../../state/store";

const ROLES: Array<{ id: MemberRole; label: string }> = [
  { id: "member", label: "协作成员" },
  { id: "viewer", label: "只读成员" },
  { id: "owner", label: "负责人" },
];

export function CollabTab() {
  const spaceName = signal("");
  const ownerName = signal("");
  const policy = signal<ApprovalPolicy>("owner_only");
  let lastWorkspaceKey = "";

  const memberName = signal("");
  const memberRole = signal<MemberRole>("member");
  const issued = signal<{ memberName: string; role: MemberRole; token: string; memberSpaceId?: string } | null>(null);
  const copied = signal(false);
  const confirmRemoveId = signal<string | null>(null);
  const renamingId = signal<string | null>(null);
  const renameDraft = signal("");
  const newSpaceName = signal("");
  const newSpacePolicy = signal<ApprovalPolicy>("members");
  const renamingSpaceId = signal<string | null>(null);
  const spaceRenameDraft = signal("");
  const inviteSpaceId = signal<string>(activeSpaceId());
  const quotaDrafts = signal<Record<string, string>>({});

  const pushEnabled = signal(false);
  const pushEvents = signal<"attention" | "all">("attention");
  const pushBark = signal("");
  const pushWechat = signal("");
  const pushWebhook = signal("");
  const pushMsg = signal<string | null>(null);
  const pushMsgOk = signal(true);
  const pushBusy = signal(false);
  let lastPushSyncKey = "";

  const quotaDraftValue = (m: PublicMemberDto) =>
    quotaDrafts()[m.id] ?? (m.monthlyTokenLimit === null || m.monthlyTokenLimit === undefined ? "" : String(m.monthlyTokenLimit));
  const setQuotaDraftValue = (id: string, value: string) => quotaDrafts.update((prev) => ({ ...prev, [id]: value }));

  const lan = signal<RemoteAccessDto | null>(null);
  const inviteOpen = signal(false);
  const newSpaceOpen = signal(false);
  const spaceInfoOpen = signal(false);
  const memberEditor = signal<{ id: string; kind: "space" | "quota" } | null>(null);

  effect(() => {
    const w = collabState()?.workspace;
    if (!w) return;
    const key = `${w.name}\n${w.ownerName}\n${w.approvalPolicy}`;
    if (key !== lastWorkspaceKey) {
      lastWorkspaceKey = key;
      spaceName.set(w.name);
      ownerName.set(w.ownerName);
      policy.set(w.approvalPolicy);
    }
  });

  effect(() => {
    if (settingsTab() === "collab" && isCollabOwner()) void loadLan();
  });

  effect(() => {
    void refreshCollabState();
  });

  effect(() => {
    inviteSpaceId.set(activeSpaceId());
  });

  effect(() => {
    if (!myPush()) void loadMyPush();
  });

  effect(() => {
    const p = myPush();
    if (!p) return;
    const key = `${p.enabled}|${p.events}|${p.bark.host}|${p.wechat.host}|${p.webhook.host}`;
    if (key !== lastPushSyncKey) {
      lastPushSyncKey = key;
      pushEnabled.set(p.enabled);
      pushEvents.set(p.events);
    }
  });

  async function loadLan() {
    try {
      lan.set(await fetchRemoteAccess());
    } catch {
      // 非负责人或旧后端不支持时静默隐藏细节
    }
  }

  const submitNewMember = async () => {
    const name = memberName().trim();
    if (!name || collabBusy()) return;
    const res = await addCollabMemberAction(name, memberRole(), inviteSpaceId());
    if (res) {
      issued.set({ memberName: res.member.name, role: res.member.role, token: res.token, memberSpaceId: res.member.spaceId });
      copied.set(false);
      memberName.set("");
    }
  };

  const rotateMember = async (m: PublicMemberDto) => {
    const res = await rotateCollabMemberAction(m.id);
    if (res) {
      issued.set({ memberName: res.member.name, role: res.member.role, token: res.token, memberSpaceId: res.member.spaceId });
      copied.set(false);
    }
  };

  const saveRename = async (m: PublicMemberDto) => {
    const next = renameDraft().trim();
    if (!next || collabBusy()) return;
    if (await changeCollabMember(m.id, { name: next })) renamingId.set(null);
  };

  const copyInvite = () => {
    const current = issued();
    if (!current) return;
    const url = lan()?.enabled === true ? (lan()?.urls?.[0] ?? lan()?.bonjourUrl ?? "") : "";
    const spaceLabel = spaces().find((sp) => sp.id === current.memberSpaceId)?.name ?? collabState()?.workspace.name ?? "SuperBot 协作空间";
    const text = formatMemberInviteText({
      base: url,
      token: current.token,
      spaceName: spaceLabel,
      roleLabel: roleLabel(current.role),
    });
    void Clipboard.writeText(text).then(
      () => copied.set(true),
      () => collabError.set("复制失败，请手动选中文本复制"),
    );
  };

  const members = () => collabState()?.members ?? [];
  const me = () => collabState()?.me ?? null;
  const spaces = () => collabState()?.spaces ?? [{ id: "default", name: collabState()?.workspace.name ?? "默认空间", approvalPolicy: collabState()?.workspace.approvalPolicy ?? ("owner_only" as ApprovalPolicy), isDefault: true, createdAt: null, memberCount: 0 }];
  const currentSpaceId = () => activeSpaceId();
  const currentSpaceName = () => spaces().find((sp) => sp.id === currentSpaceId())?.name ?? (currentSpaceId() === "default" ? collabState()?.workspace.name ?? "默认空间" : currentSpaceId());

  const saveMemberQuota = async (m: PublicMemberDto) => {
    const raw = quotaDraftValue(m).trim();
    if (!raw) {
      if (await changeCollabMember(m.id, { monthlyTokenLimit: null })) collabNotice.set(`已将「${m.name}」月度 token 额度设为不限`);
      return;
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) {
      collabError.set("月度额度须为不小于 0 的整数（留空表示不限，0 表示暂停派活）");
      return;
    }
    if (await changeCollabMember(m.id, { monthlyTokenLimit: n })) {
      collabNotice.set(n === 0 ? `已将「${m.name}」月度额度设为 0（暂停派活）` : `已将「${m.name}」月度 token 上限设为 ${n.toLocaleString()}`);
    }
  };

  const pushDraftInput = () => ({
    enabled: pushEnabled(),
    events: pushEvents(),
    ...(pushBark().trim() ? { barkUrl: pushBark().trim() } : {}),
    ...(pushWechat().trim() ? { wechatWebhook: pushWechat().trim() } : {}),
    ...(pushWebhook().trim() ? { webhookUrl: pushWebhook().trim() } : {}),
  });

  const doSaveMyPush = async () => {
    if (pushBusy()) return;
    pushBusy.set(true);
    pushMsg.set(null);
    const ok = await saveMyPush(pushDraftInput());
    pushBusy.set(false);
    if (ok) {
      pushBark.set("");
      pushWechat.set("");
      pushWebhook.set("");
      pushMsgOk.set(true);
      pushMsg.set("本人推送设置已保存；留空的渠道会保持原有配置，不依赖全局推送开关。");
    } else {
      pushMsgOk.set(false);
      pushMsg.set(collabError() ?? "保存失败，请检查推送地址格式");
    }
  };

  const doTestMyPush = async () => {
    if (pushBusy()) return;
    pushBusy.set(true);
    pushMsg.set(null);
    const r = await testMyPushDraft(pushDraftInput());
    pushBusy.set(false);
    if (!r) {
      pushMsgOk.set(false);
      pushMsg.set(collabError() ?? "测试推送请求失败");
      return;
    }
    if (r.ok) {
      pushMsgOk.set(true);
      pushMsg.set("测试推送已送达，请在你的手机或接收端查收");
    } else {
      const failed = (r.results ?? []).filter((x) => !x.ok).map((x) => `${x.channel === "bark" ? "Bark" : x.channel === "wechat" ? "企业微信" : "Webhook"}${x.error ? `（${x.error}）` : ""}`);
      pushMsgOk.set(false);
      pushMsg.set(r.error ?? (failed.length ? `部分渠道未送达：${failed.join("、")}` : "没有可推送的渠道，请先填写推送地址"));
    }
  };

  const doClearMyPushUrls = async () => {
    if (pushBusy()) return;
    pushBusy.set(true);
    const ok = await saveMyPush({ enabled: false, barkUrl: "", wechatWebhook: "", webhookUrl: "" });
    pushBusy.set(false);
    pushBark.set("");
    pushWechat.set("");
    pushWebhook.set("");
    pushMsgOk.set(ok);
    pushMsg.set(ok ? "已清除并关闭本人推送通道" : (collabError() ?? "清除失败"));
  };

  const AVATAR_COLORS: Array<[string, string]> = [
    ["bg-tone-teal-bg", "text-tone-teal-ink"],
    ["bg-tone-blue-bg", "text-tone-blue-ink"],
    ["bg-tone-apricot-bg", "text-tone-apricot-ink"],
    ["bg-tone-lilac-bg", "text-tone-lilac-ink"],
  ];
  const avatarColor = (name: string, host?: boolean): [string, string] => {
    if (host) return AVATAR_COLORS[0]!;
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h + name.charCodeAt(i)) % 997;
    return AVATAR_COLORS[h % AVATAR_COLORS.length]!;
  };
  const memberSpaceName = (m: PublicMemberDto) => spaces().find((sp) => sp.id === (m.spaceId ?? "default"))?.name ?? "默认空间";
  const memberMetaLine = (m: PublicMemberDto) =>
    m.isHost
      ? `主访问密钥 · 本月已用 ${(m.usageTokens ?? 0).toLocaleString()} tokens`
      : `令牌 ${m.preview ?? ""} · ${memberSpaceName(m)} · 本月 ${(m.usageTokens ?? 0).toLocaleString()}${m.monthlyTokenLimit != null ? ` / ${m.monthlyTokenLimit.toLocaleString()}` : ""} tokens`;

  return (
    <View testID="collab-tab" class="gap-3.5 px-5 py-4">
      <If when={collabLoadError() !== null}>
        <View class="rounded-sm border border-approval/30 bg-approval/[0.06] px-3.5 py-2">
          <Text class="text-caption text-muted-foreground">协作状态暂未同步：{collabLoadError()}</Text>
        </View>
      </If>

      {/* 1. 成员 */}
      <GroupSection
        title="成员"
        cardTestID="collab-me-card"
        action={
          <View class="flex-row items-center gap-2">
            <Text class="text-caption text-muted-foreground">你的角色：{roleLabel(me()?.role ?? "owner")}</Text>
            <If when={isCollabOwner()}>
              <Button
                testID="collab-invite-toggle"
                label={inviteOpen() ? "收起邀请" : "+ 邀请成员"}
                variant="ghost"
                size="xs"
                onPress={() => inviteOpen.set(!inviteOpen())}
              />
            </If>
          </View>
        }
      >
        <If when={!isCollabOwner()}>
          <View class="flex-row items-center justify-between gap-3 px-3.5 py-2.5">
            <View class="min-w-0 flex-1 gap-0.5">
              <View class="flex-row items-center gap-1.5">
                <Text testID="collab-me-name" class="text-small font-medium text-foreground">{me()?.name ?? "本机用户"}</Text>
                <View class="rounded bg-secondary px-1.5 py-0.5"><Text class="text-caption text-muted-foreground">我</Text></View>
              </View>
              <View class="flex-row items-center gap-1.5">
                <Text testID="collab-me-space" class="text-caption text-muted-foreground">{currentSpaceName()}</Text>
                <Text class="text-caption text-faint">·</Text>
                <Text testID="collab-me-usage" class="text-caption text-muted-foreground">本月已用 {collabState()?.myUsage?.tokens ?? 0} tokens</Text>
              </View>
            </View>
            <Text testID="collab-me-role" class="text-small text-muted-foreground">{roleLabel(me()?.role ?? "owner")}</Text>
          </View>
        </If>

        <If when={isCollabOwner() && inviteOpen()}>
          <View class="gap-2.5 border-t border-border/40 bg-secondary/30 px-3.5 py-2.5" testID="collab-invite-form">
            <View class="flex-row items-center gap-2.5">
              <Text class="w-8 shrink-0 text-small text-muted-foreground">姓名</Text>
              <View class="min-w-0 flex-1">
                <Input testID="collab-member-name-input" value={memberName()} onChange={({ value }) => memberName.set(value)} placeholder="输入成员姓名，如 小李" autoComplete="off" class={FIELD} />
              </View>
            </View>
            <View class="flex-row items-center gap-2.5">
              <Text class="w-8 shrink-0 text-small text-muted-foreground">角色</Text>
              <Segmented
                items={ROLES.map((r) => ({ id: r.id, label: r.label, testID: `collab-role-${r.id}` }))}
                selected={memberRole()}
                onSelect={(id) => memberRole.set(id as MemberRole)}
              />
            </View>
            <View class="flex-row items-center gap-2.5">
              <Text class="w-8 shrink-0 text-small text-muted-foreground">空间</Text>
              <PopSelect
                testID="collab-invite-space-select"
                label={spaces().find((sp) => sp.id === inviteSpaceId())?.name ?? currentSpaceName()}
                selectedId={inviteSpaceId()}
                items={spaces().map((sp) => ({ id: sp.id, label: sp.name, testID: `collab-invite-space-${sp.id}` }))}
                onSelect={(id) => inviteSpaceId.set(id)}
                minWidth={170}
              />
              <View class="flex-1" />
              <Button
                testID="collab-member-add"
                label={collabBusy() ? "处理中…" : "生成邀请"}
                variant="primary"
                size="sm"
                disabled={collabBusy() || !memberName().trim()}
                onPress={() => void submitNewMember()}
              />
            </View>
          </View>
        </If>

        <If when={issued() !== null}>
          <View testID="collab-invite-box" class="gap-2 border-t border-border/40 bg-primary/[0.04] px-3.5 py-2.5">
            <View class="flex-row flex-wrap items-center gap-2">
              <Text class="text-small font-semibold text-foreground">「{issued()?.memberName}」的邀请令牌（仅显示一次）</Text>
              <Text testID="collab-invite-role" class="rounded bg-primary/10 px-1.5 py-0.5 text-caption text-primary">{`角色：${roleLabel(issued()?.role ?? "member")}`}</Text>
            </View>
            <Text testID="collab-invite-token" class="select-text text-small font-semibold text-foreground">{issued()?.token ?? ""}</Text>
            <If when={lan()?.enabled !== true}>
              <View class="flex-row items-center justify-between gap-2">
                <Text testID="collab-invite-url-warning" class="min-w-0 flex-1 text-caption text-approval">未开启局域网共享，对方暂时无法连到这台 Mac</Text>
                <Button testID="collab-invite-enable-lan" label="去开启" variant="ghost" size="xs" onPress={() => settingsTab.set("general")} />
              </View>
            </If>
            <View class="flex-row items-center justify-end gap-2">
              <Button testID="collab-dismiss-invite" label="知道了" size="sm" variant="ghost" onPress={() => issued.set(null)} />
              <Button testID="collab-copy-invite" label={copied() ? "已复制配对串" : "复制邀请配对串"} size="sm" variant="secondary" onPress={copyInvite} />
            </View>
          </View>
        </If>

        <If when={collabError() !== null}>
          <View class="border-t border-border/40 px-3.5 py-2">
            <Text testID="collab-error" class="text-caption text-destructive">{collabError()}</Text>
          </View>
        </If>
        <If when={collabNotice() !== null}>
          <View class="border-t border-border/40 px-3.5 py-2">
            <Text testID="collab-notice" class="text-caption text-done">{collabNotice()}</Text>
          </View>
        </If>

        <If when={isCollabOwner()}>
          <View testID="collab-members-list">
            <Each of={members()} key={(m) => m.id}>
              {(m) => {
                const [bg, fg] = avatarColor(m().name, m().isHost);
                return (
                  <View testID={`collab-member-row-${m().id}`} class="border-t border-border/40">
                    <View class="min-h-[50px] flex-row items-center justify-between gap-3 px-3.5 py-2">
                      <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
                        <View class={`size-7 shrink-0 items-center justify-center rounded-full ${bg}`}>
                          <Text class={`text-small font-semibold ${fg}`}>{m().name.slice(0, 1)}</Text>
                        </View>
                        <View class="min-w-0 flex-1 gap-0.5">
                          <View class="flex-row items-center gap-1.5">
                            <Text class={`text-small font-medium ${m().active ? "text-foreground" : "text-muted-foreground"}`}>{m().name}</Text>
                            <If when={!m().active}>
                              <Text class="text-caption text-approval">已停用</Text>
                            </If>
                          </View>
                          <Text class="truncate text-caption text-muted-foreground">{memberMetaLine(m())}</Text>
                        </View>
                      </View>
                      <View class="shrink-0 flex-row items-center gap-2">
                        <If when={!m().isHost} else={<Text class="text-small text-muted-foreground">{roleLabel(m().role)}</Text>}>
                          <PopSelect
                            testID={`collab-member-role-select-${m().id}`}
                            label={roleLabel(m().role)}
                            selectedId={m().role}
                            minWidth={104}
                            items={ROLES.map((r) => ({ id: r.id, label: r.label, testID: `collab-member-role-${r.id}-${m().id}` }))}
                            onSelect={(rid) => {
                              if (rid !== m().role) void changeCollabMember(m().id, { role: rid as MemberRole });
                            }}
                          />
                        </If>
                        <If when={!m().isHost}>
                          <Menu
                            presentation="auto"
                            placement="bottom"
                            align="end"
                            offset={4}
                            popupClass="min-w-[168px] rounded-sm border border-border/70 bg-popover p-1 shadow-xl"
                            trigger={
                              <BaseButton testID={`collab-member-more-${m().id}`} accessibilityLabel={`${m().name} 更多操作`} class="size-7 items-center justify-center rounded-md hover:bg-secondary">
                                <Icon name="breeze-more" class="size-4 tint-muted-foreground" />
                              </BaseButton>
                            }
                          >
                            <MenuItem testID={`collab-member-rename-btn-${m().id}`} onSelect={() => { renamingId.set(m().id); renameDraft.set(m().name); }} class="h-8 flex-row items-center rounded-md px-2.5 hover:bg-accent">
                              <Text class="text-small text-foreground">改名</Text>
                            </MenuItem>
                            <MenuItem
                              testID={`collab-menu-space-${m().id}`}
                              onSelect={() => memberEditor.set(memberEditor()?.id === m().id && memberEditor()?.kind === "space" ? null : { id: m().id, kind: "space" })}
                              class="h-8 flex-row items-center rounded-md px-2.5 hover:bg-accent"
                            >
                              <Text class="text-small text-foreground">调整所属空间</Text>
                            </MenuItem>
                            <MenuItem
                              testID={`collab-menu-quota-${m().id}`}
                              onSelect={() => memberEditor.set(memberEditor()?.id === m().id && memberEditor()?.kind === "quota" ? null : { id: m().id, kind: "quota" })}
                              class="h-8 flex-row items-center rounded-md px-2.5 hover:bg-accent"
                            >
                              <Text class="text-small text-foreground">调整月度额度</Text>
                            </MenuItem>
                            <MenuItem testID={`collab-member-rotate-${m().id}`} disabled={collabBusy()} onSelect={() => void rotateMember(m())} class="h-8 flex-row items-center rounded-md px-2.5 hover:bg-accent">
                              <Text class="text-small text-foreground">轮换令牌</Text>
                            </MenuItem>
                            <MenuItem testID={`collab-member-toggle-${m().id}`} disabled={collabBusy()} onSelect={() => void changeCollabMember(m().id, { active: !m().active })} class="h-8 flex-row items-center rounded-md px-2.5 hover:bg-accent">
                              <Text class="text-small text-foreground">{m().active ? "停用成员" : "启用成员"}</Text>
                            </MenuItem>
                            <MenuItem
                              testID={`collab-member-remove-${m().id}`}
                              disabled={collabBusy()}
                              destructive
                              onSelect={() => {
                                if (confirmRemoveId() !== m().id) {
                                  confirmRemoveId.set(m().id);
                                  collabNotice.set(`再次打开 ··· 菜单点「确认移除」以移除 ${m().name}`);
                                  setTimeout(() => { if (confirmRemoveId() === m().id) confirmRemoveId.set(null); }, 5000);
                                  return;
                                }
                                confirmRemoveId.set(null);
                                void removeCollabMemberAction(m());
                              }}
                              class="h-8 flex-row items-center rounded-md px-2.5 hover:bg-accent"
                            >
                              <Text class="text-small text-destructive">{confirmRemoveId() === m().id ? "确认移除成员" : "移除成员"}</Text>
                            </MenuItem>
                          </Menu>
                        </If>
                      </View>
                    </View>
                    <If when={renamingId() === m().id}>
                      <View class="flex-row items-center gap-2 border-t border-border/40 bg-secondary/20 px-3.5 py-2">
                        <Input testID={`collab-member-rename-input-${m().id}`} value={renameDraft()} onChange={({ value }) => renameDraft.set(value)} onSubmit={() => void saveRename(m())} submitBehavior="submit" class={FIELD} />
                        <Button variant="primary" testID={`collab-member-rename-save-${m().id}`} label="保存名字" size="sm" disabled={collabBusy() || !renameDraft().trim()} onPress={() => void saveRename(m())} />
                        <Button label="取消" variant="ghost" size="sm" onPress={() => renamingId.set(null)} />
                      </View>
                    </If>
                    <If when={memberEditor()?.id === m().id && memberEditor()?.kind === "space"}>
                      <View class="flex-row flex-wrap items-center gap-2 border-t border-border/40 bg-secondary/20 px-3.5 py-2">
                        <Text class="text-caption text-muted-foreground">所属空间</Text>
                        <Each of={spaces()} key={(sp) => sp.id}>
                          {(sp) => (
                            <Button
                              testID={`collab-member-space-${sp().id}-${m().id}`}
                              label={sp().name}
                              size="xs"
                              variant={((m().spaceId ?? "default") === sp().id) ? "primary" : "secondary"}
                              onPress={() => {
                                if ((m().spaceId ?? "default") !== sp().id) void changeCollabMember(m().id, { spaceId: sp().id });
                              }}
                            />
                          )}
                        </Each>
                      </View>
                    </If>
                    <If when={memberEditor()?.id === m().id && memberEditor()?.kind === "quota"}>
                      <View class="flex-row items-center gap-2 border-t border-border/40 bg-secondary/20 px-3.5 py-2">
                        <Text class="text-caption text-muted-foreground">月度额度</Text>
                        <Input testID={`collab-member-quota-input-${m().id}`} value={quotaDraftValue(m())} onChange={({ value }) => setQuotaDraftValue(m().id, value)} placeholder="不限 tokens" autoComplete="off" class={`${ROW_INPUT} w-[140px]`} />
                        <Button testID={`collab-member-quota-save-${m().id}`} label="保存额度" size="sm" variant="secondary" disabled={collabBusy()} onPress={() => void saveMemberQuota(m())} />
                        <Text class="text-caption text-faint">留空不限，0 暂停派活</Text>
                      </View>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </GroupSection>

      {/* 2. 空间 */}
      <GroupSection
        title="空间"
        cardTestID="collab-spaces-card"
        action={
          <If when={isCollabOwner()}>
            <View class="flex-row items-center gap-1">
              <Button testID="collab-rename-info-toggle" label={spaceInfoOpen() ? "收起" : "重命名"} variant="ghost" size="xs" onPress={() => spaceInfoOpen.set(!spaceInfoOpen())} />
              <Button testID="collab-new-space-toggle" label={newSpaceOpen() ? "收起" : "+ 新建空间"} variant="ghost" size="xs" onPress={() => newSpaceOpen.set(!newSpaceOpen())} />
            </View>
          </If>
        }
      >
        <SettingRow
          divider={false}
          label="当前空间"
          ctrl={
            <PopSelect
              testID="collab-space-current-select"
              label={currentSpaceName()}
              selectedId={currentSpaceId()}
              minWidth={180}
              items={spaces().map((sp) => ({ id: sp.id, label: sp.name, testID: `collab-space-switch-${sp.id}` }))}
              onSelect={(id) => {
                if (id !== currentSpaceId()) void switchCollabSpaceAction(id);
              }}
            />
          }
        />
        <Each of={spaces()} key={(sp) => sp.id}>
          {(sp) => (
            <View testID={`collab-space-row-${sp().id}`} class="border-t border-border/40">
              <View class="min-h-[40px] flex-row items-center justify-between gap-3 px-3.5 py-2">
                <View class="min-w-0 flex-1 flex-row items-center gap-2">
                  <Text class="truncate text-small text-foreground">{sp().name}</Text>
                  <If when={sp().isDefault} else={<Text class="text-caption text-muted-foreground">{`${sp().memberCount} 位成员`}</Text>}>
                    <View class="rounded bg-secondary px-1.5 py-0.5"><Text class="text-caption text-muted-foreground">默认</Text></View>
                  </If>
                </View>
                <View class="shrink-0 flex-row items-center gap-2">
                  <If when={isCollabOwner()} else={<Text class="text-caption text-muted-foreground">{sp().approvalPolicy === "members" ? "成员可审批" : "仅负责人审批"}</Text>}>
                    <PopSelect
                      testID={`collab-space-policy-select-${sp().id}`}
                      label={sp().approvalPolicy === "members" ? "成员可审批" : "仅负责人审批"}
                      selectedId={sp().approvalPolicy}
                      minWidth={124}
                      items={[
                        { id: "members", label: "成员可审批", testID: `collab-space-policy-members-${sp().id}` },
                        { id: "owner_only", label: "仅负责人审批", testID: `collab-space-policy-owner-${sp().id}` },
                      ]}
                      onSelect={(pol) => {
                        if (pol !== sp().approvalPolicy) void saveSpaceAction(sp().id, { approvalPolicy: pol as ApprovalPolicy });
                      }}
                    />
                    <Menu
                      presentation="auto"
                      placement="bottom"
                      align="end"
                      offset={4}
                      popupClass="min-w-[140px] rounded-sm border border-border/70 bg-popover p-1 shadow-xl"
                      trigger={
                        <BaseButton testID={`collab-space-more-${sp().id}`} accessibilityLabel={`${sp().name} 更多操作`} class="size-7 items-center justify-center rounded-md hover:bg-secondary">
                          <Icon name="breeze-more" class="size-4 tint-muted-foreground" />
                        </BaseButton>
                      }
                    >
                      <MenuItem
                        testID={`collab-space-rename-btn-${sp().id}`}
                        onSelect={() => {
                          if (renamingSpaceId() === sp().id) renamingSpaceId.set(null);
                          else { renamingSpaceId.set(sp().id); spaceRenameDraft.set(sp().name); }
                        }}
                        class="h-8 flex-row items-center rounded-md px-2.5 hover:bg-accent"
                      >
                        <Text class="text-small text-foreground">重命名空间</Text>
                      </MenuItem>
                      <If when={!sp().isDefault}>
                        <MenuItem testID={`collab-space-delete-${sp().id}`} destructive disabled={collabBusy()} onSelect={() => void deleteSpaceAction(sp().id)} class="h-8 flex-row items-center rounded-md px-2.5 hover:bg-accent">
                          <Text class="text-small text-destructive">删除空间</Text>
                        </MenuItem>
                      </If>
                    </Menu>
                  </If>
                </View>
              </View>
              <If when={renamingSpaceId() === sp().id && isCollabOwner()}>
                <View class="flex-row items-center gap-2 border-t border-border/40 bg-secondary/20 px-3.5 py-2">
                  <Input testID={`collab-space-rename-input-${sp().id}`} value={spaceRenameDraft()} onChange={({ value }) => spaceRenameDraft.set(value)} class={FIELD} />
                  <Button variant="primary" testID={`collab-space-rename-save-${sp().id}`} label="保存名称" size="sm" onPress={() => { void saveSpaceAction(sp().id, { name: spaceRenameDraft() }).then((ok) => { if (ok) renamingSpaceId.set(null); }); }} />
                </View>
              </If>
            </View>
          )}
        </Each>

        <If when={newSpaceOpen() && isCollabOwner()}>
          <View class="gap-2.5 border-t border-border/40 bg-secondary/20 px-3.5 py-2.5">
            <View class="flex-row items-center gap-2">
              <Input testID="collab-space-new-input" value={newSpaceName()} onChange={({ value }) => newSpaceName.set(value)} placeholder="新空间名称，如 研发一组" autoComplete="off" class={FIELD} />
              <Button testID="collab-space-create" label="新建空间" variant="secondary" size="sm" disabled={collabBusy() || !newSpaceName().trim()} onPress={() => { void createSpaceAction(newSpaceName(), newSpacePolicy()).then((ok) => { if (ok) { newSpaceName.set(""); newSpaceOpen.set(false); } }); }} />
            </View>
            <View class="flex-row items-center gap-2">
              <Text class="text-caption text-muted-foreground">审批权限</Text>
              <Segmented
                items={[
                  { id: "members", label: "成员可审批", testID: "collab-space-new-policy-members" },
                  { id: "owner_only", label: "仅负责人审批", testID: "collab-space-new-policy-owner" },
                ]}
                selected={newSpacePolicy()}
                onSelect={(id) => newSpacePolicy.set(id as ApprovalPolicy)}
              />
            </View>
          </View>
        </If>

        <If when={spaceInfoOpen() && isCollabOwner()}>
          <View class="gap-2.5 border-t border-border/40 bg-secondary/20 px-3.5 py-2.5">
            <View class="flex-row items-center gap-2.5">
              <Text class="w-16 shrink-0 text-small text-muted-foreground">空间名称</Text>
              <View class="min-w-0 flex-1"><Input testID="collab-space-name-input" value={spaceName()} onChange={({ value }) => spaceName.set(value)} class={FIELD} /></View>
            </View>
            <View class="flex-row items-center gap-2.5">
              <Text class="w-16 shrink-0 text-small text-muted-foreground">我的显示名</Text>
              <View class="min-w-0 flex-1"><Input testID="collab-owner-name-input" value={ownerName()} onChange={({ value }) => ownerName.set(value)} class={FIELD} /></View>
            </View>
            <View class="flex-row flex-wrap items-center gap-2.5">
              <Text class="w-16 shrink-0 text-small text-muted-foreground">审批策略</Text>
              <Segmented
                items={[
                  { id: "members", label: "成员也可审批", testID: "collab-policy-members" },
                  { id: "owner_only", label: "仅负责人审批", testID: "collab-policy-owner" },
                ]}
                selected={policy()}
                onSelect={(id) => policy.set(id as ApprovalPolicy)}
              />
              <View class="flex-1" />
              <Button variant="primary" testID="collab-space-save" label={collabBusy() ? "保存中…" : "保存设置"} size="sm" disabled={collabBusy() || !spaceName().trim() || !ownerName().trim()} onPress={() => void saveCollabWorkspace({ name: spaceName(), ownerName: ownerName(), approvalPolicy: policy() })} />
            </View>
          </View>
        </If>
        <If when={collabError() !== null}>
          <View class="border-t border-border/40 px-3.5 py-2">
            <Text testID="collab-space-error" class="text-caption text-destructive">{collabError()}</Text>
          </View>
        </If>
      </GroupSection>

      {/* 3. 共享与个人推送 */}
      <GroupSection title="共享与个人推送" cardTestID="collab-my-push-card">
        <SettingRow
          divider={false}
          label="我的个人推送"
          tip="只推给你个人的 Bark、企业微信或 Webhook，独立于全局推送开关；开启后展开地址设置"
          ctrl={
            <SettingsSwitch testID="collab-mypush-enabled" accessibilityLabel="我的个人推送开关" checked={pushEnabled()} onChange={() => pushEnabled.set(!pushEnabled())} />
          }
        />
        <If when={pushEnabled()}>
          <SettingRow
            label="推送范围"
            ctrl={
              <Segmented
                items={[
                  { id: "attention", label: "仅待审批与失败", testID: "collab-mypush-events-attention" },
                  { id: "all", label: "包含任务完成", testID: "collab-mypush-events-all" },
                ]}
                selected={pushEvents()}
                onSelect={(id) => pushEvents.set(id as "attention" | "all")}
              />
            }
          />
          <View class="gap-2 border-t border-border/40 bg-secondary/20 px-3.5 py-2.5">
            <Input testID="collab-mypush-bark" value={pushBark()} onChange={({ value }) => pushBark.set(value)} placeholder={myPush()?.bark.configured ? `Bark 已配置（${myPush()?.bark.host ?? ""}），留空保持不变` : "Bark 地址，如 https://api.day.app/你的Key"} autoComplete="off" class={FIELD} />
            <Input testID="collab-mypush-wechat" value={pushWechat()} onChange={({ value }) => pushWechat.set(value)} placeholder={myPush()?.wechat.configured ? `企业微信已配置（${myPush()?.wechat.host ?? ""}），留空保持不变` : "企业微信机器人 Webhook（可选）"} autoComplete="off" class={FIELD} />
            <Input testID="collab-mypush-webhook" value={pushWebhook()} onChange={({ value }) => pushWebhook.set(value)} placeholder={myPush()?.webhook.configured ? `Webhook 已配置（${myPush()?.webhook.host ?? ""}），留空保持不变` : "自定义 Webhook 地址（可选）"} autoComplete="off" class={FIELD} />
          </View>
          <View class="flex-row items-center justify-end gap-2 border-t border-border/40 px-3.5 py-2">
            <Button testID="collab-mypush-clear" label="清除并关闭" size="sm" variant="ghost" disabled={pushBusy()} onPress={() => void doClearMyPushUrls()} />
            <Button testID="collab-mypush-test" label="发送测试推送" size="sm" variant="secondary" disabled={pushBusy()} onPress={() => void doTestMyPush()} />
            <Button testID="collab-mypush-save" label={pushBusy() ? "处理中…" : "保存我的推送"} size="sm" variant="primary" disabled={pushBusy()} onPress={() => void doSaveMyPush()} />
          </View>
        </If>
        <If when={pushMsg() !== null}>
          <View class="border-t border-border/40 px-3.5 py-2">
            <Text testID="collab-mypush-msg" class={`text-caption ${pushMsgOk() ? "text-done" : "text-destructive"}`}>{pushMsg()}</Text>
          </View>
        </If>
        <If when={isCollabOwner()}>
          <SettingRow
            label="局域网连接与配对"
            ctrl={
              <>
                <Button testID="collab-lan-goto-general" label="前往通用设置" variant="ghost" size="sm" onPress={() => settingsTab.set("general")} />
                <Icon name="breeze-chevron-right" class="size-3.5 tint-muted-foreground" />
              </>
            }
          />
        </If>
      </GroupSection>
    </View>
  );
}
