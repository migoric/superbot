import { Clipboard, Text, View, effect, signal } from "nsh";
import { formatMemberInviteText } from "../core/pairing";
import { Input } from "nsh/base";
import { fetchRemoteAccess, setApiKey, updateRemoteAccess, type ApprovalPolicy, type MemberRole, type PublicMemberDto, type RemoteAccessDto } from "../core/api";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere";
import { CARD, SettingsButton as Button } from "./shared";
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
} from "../state/collab";
import { refresh, resetRefreshCaches } from "../state/store";
import { FIELD, ChoiceChip } from "./shared";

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
  const lanBusy = signal(false);
  const lanMsg = signal<string | null>(null);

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
    if (isCollabOwner() && !lan()) void loadLan();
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

  const toggleLan = async () => {
    if (lanBusy()) return;
    lanBusy.set(true);
    lanMsg.set(null);
    try {
      const nextEnabled = !(lan()?.enabled ?? false);
      const result = await updateRemoteAccess({ enabled: nextEnabled });
      lan.set(result.remoteAccess);
      if (nextEnabled && result.apiKey) {
        await setApiKey(result.apiKey);
        lanMsg.set("已开启局域网监听。本机已自动保存访问密钥；把成员令牌发给其他成员，他们用自己的令牌连接。");
      } else {
        await setApiKey(null);
        lanMsg.set("已关闭局域网监听，其他设备将无法连接本机后端。");
      }
      resetRefreshCaches();
      setTimeout(() => void refresh(), 650);
    } catch (e) {
      lanMsg.set(e instanceof Error ? e.message : "切换局域网监听失败");
    } finally {
      lanBusy.set(false);
    }
  };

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

  return (
    <View testID="collab-tab" class="gap-4 px-5 py-4">
      <If when={collabLoadError() !== null}>
        <View class="rounded-[10px] border border-approval/30 bg-approval/[0.06] px-3.5 py-2.5">
          <Text class="text-caption text-muted-foreground">协作状态暂未同步：{collabLoadError()}</Text>
        </View>
      </If>

      {/* 1. 当前身份（紧凑两行，不重复解释角色权限长句） */}
      <View testID="collab-me-card" class={CARD}>
        <View class="flex-row items-center gap-2">
          <Text testID="collab-me-name" class="text-subhead font-semibold text-foreground">{me()?.name ?? "本机负责人"}</Text>
          <Text class="text-caption text-muted-foreground">· {identityViaLabel(me()?.via ?? "loopback")}</Text>
          <View class="flex-1" />
          <View class="rounded-md bg-primary/10 px-2 py-0.5">
            <Text testID="collab-me-role" class="text-caption font-medium text-primary">{roleLabel(me()?.role ?? "owner")}</Text>
          </View>
        </View>
        <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/40 pt-2.5">
          <Text testID="collab-me-space" class="text-caption text-muted-foreground">{`当前空间：${currentSpaceName()}`}</Text>
          <Text class="text-caption text-faint">·</Text>
          <Text testID="collab-me-usage" class="text-caption text-muted-foreground">
            {collabState()?.myUsage?.limit != null
              ? `本月已用 ${collabState()?.myUsage?.tokens ?? 0} / 上限 ${collabState()?.myUsage?.limit} tokens`
              : `本月已用 ${collabState()?.myUsage?.tokens ?? 0} tokens（不限额度）`}
          </Text>
        </View>
      </View>

      {/* 2. 成员与邀请（核心动线前置；表单拆行杜绝挤压裁切） */}
      <If when={isCollabOwner()}>
        <View class={CARD}>
          <View class="gap-0.5">
            <Text class="text-body font-semibold text-foreground">成员与邀请</Text>
            <Text class="text-caption text-muted-foreground">添加成员后把邀请配对串发给对方，粘贴即可加入对应空间。</Text>
          </View>

          <View class="gap-2.5 border-t border-border/40 pt-3" testID="collab-invite-form">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-small text-muted-foreground">加入空间</Text>
            <Each of={spaces()} key={(sp) => sp.id}>
              {(sp) => (
                <ChoiceChip testID={`collab-invite-space-${sp().id}`} label={sp().name} on={inviteSpaceId() === sp().id} onPress={() => inviteSpaceId.set(sp().id)} />
              )}
            </Each>
          </View>

          {/* 输入框与提交按钮独占一行，绝不与角色芯片抢宽度 */}
          <View class="flex-row items-center gap-2">
            <View class="min-w-0 flex-1">
              <Input
                testID="collab-member-name-input"
                value={memberName()}
                onChange={({ value }) => memberName.set(value)}
                placeholder="成员姓名或昵称，如 小李"
                autoComplete="off"
                class={FIELD}
              />
            </View>
            <Button
              testID="collab-member-add"
              label={collabBusy() ? "处理中…" : "添加成员"}
              size="sm"
              disabled={collabBusy() || !memberName().trim()}
              onPress={() => void submitNewMember()}
            />
          </View>
          {/* 角色 chips 单独一行，横向可换行、左侧永不裁切 */}
          <View class="flex-row items-center gap-2">
            <Text class="w-10 shrink-0 text-caption text-muted-foreground">角色</Text>
            <View class="flex-row flex-wrap gap-2">
              <Each of={ROLES} key={(r) => r.id}>
                {(r) => (
                  <ChoiceChip
                    testID={`collab-role-${r().id}`}
                    label={r().label}
                    on={memberRole() === r().id}
                    onPress={() => memberRole.set(r().id)}
                  />
                )}
              </Each>
            </View>
          </View>
          </View>

          <If when={issued() !== null}>
            <View testID="collab-invite-box" class="gap-2.5 rounded-[10px] border border-primary/30 bg-primary/[0.04] p-3.5">
              <Text class="text-small font-semibold text-foreground">请立即保存「{issued()?.memberName}」的令牌（仅显示这一次）</Text>
              <View class="flex-row flex-wrap items-center gap-2">
                <Text testID="collab-invite-role" class="rounded-md bg-primary/10 px-2 py-0.5 text-caption font-medium text-primary">{`角色：${roleLabel(issued()?.role ?? "member")}`}</Text>
                <If when={lan()?.enabled !== true}>
                  <Text testID="collab-invite-url-warning" class="text-caption text-approval">未开启局域网共享，对方暂时无法连到这台 Mac</Text>
                </If>
              </View>
              <Text testID="collab-invite-token" class="select-text text-small font-semibold text-foreground">{issued()?.token ?? ""}</Text>
              <Text class="text-caption text-faint">关闭此卡片后无法再查看完整令牌；如遗失请使用「轮换令牌」重新签发。</Text>
              <View class="flex-row items-center justify-end gap-2">
                <Button testID="collab-dismiss-invite" label="知道了" size="sm" variant="ghost" onPress={() => issued.set(null)} />
                <Button testID="collab-copy-invite" label={copied() ? "已复制配对串" : "复制邀请配对串"} size="sm" variant="secondary" onPress={copyInvite} />
              </View>
            </View>
          </If>

          <If when={collabError() !== null}>
            <Text testID="collab-error" class="text-small text-destructive">{collabError()}</Text>
          </If>
          <If when={collabNotice() !== null}>
            <Text testID="collab-notice" class="text-small text-done">{collabNotice()}</Text>
          </If>

          <View testID="collab-members-list" class="gap-3 pt-1">
            <Each of={members()} key={(m) => m.id}>
              {(m, i) => (
                <View testID={`collab-member-row-${m().id}`} class={`gap-2.5 pb-3 ${i() === 0 ? "border-t border-border/40 pt-3" : "border-t border-border/40 pt-3"}`}>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <View class={`size-1.5 rounded-full ${m().active ? "bg-done" : "bg-faint"}`} />
                    <Text class="text-small font-semibold text-foreground">{m().name}</Text>
                    <If when={m().isHost}>
                      <Text class="text-caption text-faint">本机负责人</Text>
                    </If>
                    <If when={!m().isHost}>
                      <Text class="text-caption text-faint">令牌 {m().preview ?? ""}{m().active ? "" : " · 已停用"}</Text>
                    </If>
                    <View class="flex-1" />
                    <If when={!m().isHost}>
                      <View class="flex-row items-center gap-1">
                        <Button
                          testID={`collab-member-rename-btn-${m().id}`}
                          label={renamingId() === m().id ? "收起" : "改名"}
                          size="xs"
                          variant="ghost"
                          disabled={collabBusy()}
                          onPress={() => {
                            if (renamingId() === m().id) {
                              renamingId.set(null);
                            } else {
                              renamingId.set(m().id);
                              renameDraft.set(m().name);
                            }
                          }}
                        />
                        <Button testID={`collab-member-rotate-${m().id}`} label="轮换令牌" size="xs" variant="ghost" disabled={collabBusy()} onPress={() => void rotateMember(m())} />
                        <Button
                          testID={`collab-member-toggle-${m().id}`}
                          label={m().active ? "停用" : "启用"}
                          size="xs"
                          variant="ghost"
                          disabled={collabBusy()}
                          onPress={() => void changeCollabMember(m().id, { active: !m().active })}
                        />
                        <Button
                          testID={`collab-member-remove-${m().id}`}
                          label={confirmRemoveId() === m().id ? "确认移除" : "移除"}
                          size="xs"
                          variant={confirmRemoveId() === m().id ? "primary" : "ghost"}
                          disabled={collabBusy()}
                          onPress={() => {
                            if (confirmRemoveId() !== m().id) {
                              confirmRemoveId.set(m().id);
                              return;
                            }
                            confirmRemoveId.set(null);
                            void removeCollabMemberAction(m());
                          }}
                        />
                      </View>
                    </If>
                  </View>
                  <If when={renamingId() === m().id && !m().isHost}>
                    <View class="flex-row items-center gap-2">
                      <Input
                        testID={`collab-member-rename-input-${m().id}`}
                        value={renameDraft()}
                        onChange={({ value }) => renameDraft.set(value)}
                        onSubmit={() => void saveRename(m())}
                        submitBehavior="submit"
                        class={FIELD}
                      />
                      <Button
                        testID={`collab-member-rename-save-${m().id}`}
                        label="保存名字"
                        size="sm"
                        disabled={collabBusy() || !renameDraft().trim()}
                        onPress={() => void saveRename(m())}
                      />
                    </View>
                  </If>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="w-14 shrink-0 text-caption text-muted-foreground">角色</Text>
                    <View class="flex-row flex-wrap gap-1.5">
                      <Each of={ROLES} key={(r) => r.id}>
                        {(r) => (
                          <ChoiceChip
                            testID={`collab-member-role-${r().id}-${m().id}`}
                            label={r().label}
                            on={m().role === r().id}
                            onPress={() => {
                              if (m().isHost || m().role === r().id) return;
                              void changeCollabMember(m().id, { role: r().id });
                            }}
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                  <If when={!m().isHost}>
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Text class="w-14 shrink-0 text-caption text-muted-foreground">空间</Text>
                      <Each of={spaces()} key={(sp) => sp.id}>
                        {(sp) => (
                          <ChoiceChip
                            testID={`collab-member-space-${sp().id}-${m().id}`}
                            label={sp().name}
                            on={(m().spaceId ?? "default") === sp().id}
                            onPress={() => {
                              if ((m().spaceId ?? "default") !== sp().id) void changeCollabMember(m().id, { spaceId: sp().id });
                            }}
                          />
                        )}
                      </Each>
                    </View>
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Text class="w-14 shrink-0 text-caption text-muted-foreground">额度</Text>
                      <View class="w-32 shrink-0">
                        <Input
                          testID={`collab-member-quota-input-${m().id}`}
                          value={quotaDraftValue(m())}
                          onChange={({ value }) => setQuotaDraftValue(m().id, value)}
                          placeholder="不限 tokens"
                          autoComplete="off"
                          class={FIELD}
                        />
                      </View>
                      <Button
                        testID={`collab-member-quota-save-${m().id}`}
                        label="保存额度"
                        size="sm"
                        variant="secondary"
                        disabled={collabBusy()}
                        onPress={() => void saveMemberQuota(m())}
                      />
                      <Text class="min-w-0 flex-1 text-caption text-faint">
                        {`本月已用 ${m().usageTokens ?? 0}${m().monthlyTokenLimit != null ? ` / ${m().monthlyTokenLimit}` : ""}`}
                      </Text>
                    </View>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* 3. 空间管理（合并原工作空间与空间设置两张重复卡） */}
      <View testID="collab-spaces-card" class={CARD}>
        <View class="gap-0.5">
          <Text class="text-body font-semibold text-foreground">空间管理</Text>
          <Text class="text-caption text-muted-foreground">{isCollabOwner() ? "各空间的任务、自动化与审批规则相互独立" : "你只能访问所在空间的任务"}</Text>
        </View>
        <View class="flex-row flex-wrap items-center gap-2 border-t border-border/40 pt-3">
          <Text class="text-small text-muted-foreground">切换空间</Text>
          <Each of={spaces()} key={(sp) => sp.id}>
            {(sp) => (
              <ChoiceChip
                testID={`collab-space-switch-${sp().id}`}
                label={sp().name}
                on={currentSpaceId() === sp().id}
                onPress={() => {
                  if (currentSpaceId() !== sp().id) void switchCollabSpaceAction(sp().id);
                }}
              />
            )}
          </Each>
        </View>
        <If when={isCollabOwner()}>
          <View class="gap-2">
            <View class="flex-row items-center gap-2">
              <View class="min-w-0 flex-1">
                <Input testID="collab-space-new-input" value={newSpaceName()} onChange={({ value }) => newSpaceName.set(value)} placeholder="新空间名称，如 研发一组" autoComplete="off" class={FIELD} />
              </View>
              <Button
                testID="collab-space-create"
                label="新建空间"
                size="sm"
                disabled={collabBusy() || !newSpaceName().trim()}
                onPress={() => {
                  void createSpaceAction(newSpaceName(), newSpacePolicy()).then((ok) => {
                    if (ok) newSpaceName.set("");
                  });
                }}
              />
            </View>
            <View class="flex-row flex-wrap items-center gap-2">
              <Text class="text-caption text-muted-foreground">新空间审批权限</Text>
              <ChoiceChip testID="collab-space-new-policy-members" label="成员可审批" on={newSpacePolicy() === "members"} onPress={() => newSpacePolicy.set("members")} />
              <ChoiceChip testID="collab-space-new-policy-owner" label="仅负责人审批" on={newSpacePolicy() === "owner_only"} onPress={() => newSpacePolicy.set("owner_only")} />
            </View>
          </View>
          <View class="gap-3">
            <Each of={spaces()} key={(sp) => sp.id}>
              {(sp) => (
                <View testID={`collab-space-row-${sp().id}`} class="gap-2 border-t border-border/40 pt-3">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-small font-semibold text-foreground">{sp().name}</Text>
                    <Text class="text-caption text-faint">{sp().isDefault ? "默认空间" : `${sp().memberCount} 位成员`}</Text>
                    <View class="flex-1" />
                    <Button
                      testID={`collab-space-rename-btn-${sp().id}`}
                      label={renamingSpaceId() === sp().id ? "收起" : "改名"}
                      size="xs"
                      variant="ghost"
                      onPress={() => {
                        if (renamingSpaceId() === sp().id) renamingSpaceId.set(null);
                        else {
                          renamingSpaceId.set(sp().id);
                          spaceRenameDraft.set(sp().name);
                        }
                      }}
                    />
                    <If when={!sp().isDefault}>
                      <Button testID={`collab-space-delete-${sp().id}`} label="删除" size="xs" variant="ghost" disabled={collabBusy()} onPress={() => void deleteSpaceAction(sp().id)} />
                    </If>
                  </View>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="w-14 shrink-0 text-caption text-muted-foreground">审批</Text>
                    <ChoiceChip
                      testID={`collab-space-policy-members-${sp().id}`}
                      label="成员可审批"
                      on={sp().approvalPolicy === "members"}
                      onPress={() => {
                        if (sp().approvalPolicy !== "members") void saveSpaceAction(sp().id, { approvalPolicy: "members" });
                      }}
                    />
                    <ChoiceChip
                      testID={`collab-space-policy-owner-${sp().id}`}
                      label="仅负责人审批"
                      on={sp().approvalPolicy === "owner_only"}
                      onPress={() => {
                        if (sp().approvalPolicy !== "owner_only") void saveSpaceAction(sp().id, { approvalPolicy: "owner_only" });
                      }}
                    />
                  </View>
                  <If when={renamingSpaceId() === sp().id}>
                    <View class="flex-row items-center gap-2">
                      <Input testID={`collab-space-rename-input-${sp().id}`} value={spaceRenameDraft()} onChange={({ value }) => spaceRenameDraft.set(value)} class={FIELD} />
                      <Button
                        testID={`collab-space-rename-save-${sp().id}`}
                        label="保存名称"
                        size="sm"
                        disabled={collabBusy() || !spaceRenameDraft().trim()}
                        onPress={() => {
                          void saveSpaceAction(sp().id, { name: spaceRenameDraft() }).then((ok) => {
                            if (ok) renamingSpaceId.set(null);
                          });
                        }}
                      />
                    </View>
                  </If>
                </View>
              )}
            </Each>
          </View>

          {/* 默认空间名称与负责人（保留 collab-policy-* 与空间名/负责人 testID 供现有流程使用） */}
          <View class="gap-3 border-t border-border/40 pt-3">
            <Text class="text-small font-semibold text-foreground">空间信息</Text>
            <View class="flex-row gap-3">
              <View class="min-w-0 flex-1 gap-1.5">
                <Text class="text-small text-muted-foreground">空间名称</Text>
                <Input testID="collab-space-name-input" value={spaceName()} onChange={({ value }) => spaceName.set(value)} class={FIELD} />
              </View>
              <View class="min-w-0 flex-1 gap-1.5">
                <Text class="text-small text-muted-foreground">负责人显示名</Text>
                <Input testID="collab-owner-name-input" value={ownerName()} onChange={({ value }) => ownerName.set(value)} class={FIELD} />
              </View>
            </View>
            <View class="flex-row flex-wrap items-center gap-2">
              <Text class="text-small text-muted-foreground">默认空间审批</Text>
              <ChoiceChip testID="collab-policy-members" label="成员也可审批" on={policy() === "members"} onPress={() => policy.set("members")} />
              <ChoiceChip testID="collab-policy-owner" label="仅负责人审批" on={policy() === "owner_only"} onPress={() => policy.set("owner_only")} />
              <View class="flex-1" />
              <Button
                testID="collab-space-save"
                label={collabBusy() ? "保存中…" : "保存设置"}
                size="sm"
                disabled={collabBusy() || !spaceName().trim() || !ownerName().trim()}
                onPress={() => void saveCollabWorkspace({ name: spaceName(), ownerName: ownerName(), approvalPolicy: policy() })}
              />
            </View>
          </View>
        </If>
        <If when={collabError() !== null}>
          <Text testID="collab-space-error" class="text-small text-destructive">{collabError()}</Text>
        </If>
      </View>

      {/* 4. 局域网共享入口 */}
      <If when={isCollabOwner()}>
        <View class={CARD}>
          <View class="flex-row items-center gap-3">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-body font-semibold text-foreground">局域网共享入口</Text>
              <Text class="text-caption text-muted-foreground">开启后，同一局域网内的成员可通过配对连接这台 Mac。</Text>
            </View>
            <Button
              testID="collab-lan-toggle"
              label={lanBusy() ? "切换中…" : lan()?.enabled ? "关闭局域网共享" : "开启局域网共享"}
              size="sm"
              variant={lan()?.enabled ? "secondary" : "primary"}
              disabled={lanBusy()}
              onPress={() => void toggleLan()}
            />
          </View>
          <If when={lan()?.enabled}>
            <View class="gap-1 border-t border-border/40 pt-2.5" testID="collab-lan-urls">
              <Each of={lan()?.urls ?? []} key={(u) => u}>
                {(u) => <Text class="text-small text-foreground">{u()}</Text>}
              </Each>
            </View>
          </If>
          <If when={lanMsg() !== null}>
            <Text class="text-caption text-muted-foreground">{lanMsg()}</Text>
          </If>
        </View>
      </If>

      {/* 5. 我的远程推送 */}
      <View testID="collab-my-push-card" class={CARD}>
        <View class="gap-0.5">
          <Text class="text-body font-semibold text-foreground">我的远程推送</Text>
          <Text class="text-caption text-muted-foreground">只推给你个人的 Bark、企业微信或 Webhook，独立于全局推送开关。</Text>
        </View>
        <View class="flex-row flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/40 pt-3">
          <View class="flex-row items-center gap-2">
            <Text class="text-small text-muted-foreground">开关</Text>
            <ChoiceChip testID="collab-mypush-enabled" label={pushEnabled() ? "已开启" : "已关闭"} on={pushEnabled()} onPress={() => pushEnabled.set(!pushEnabled())} />
          </View>
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-small text-muted-foreground">范围</Text>
            <ChoiceChip testID="collab-mypush-events-attention" label="仅待审批与失败" on={pushEvents() === "attention"} onPress={() => pushEvents.set("attention")} />
            <ChoiceChip testID="collab-mypush-events-all" label="包含任务完成" on={pushEvents() === "all"} onPress={() => pushEvents.set("all")} />
          </View>
        </View>
        <View class="gap-2">
          <Input
            testID="collab-mypush-bark"
            value={pushBark()}
            onChange={({ value }) => pushBark.set(value)}
            placeholder={myPush()?.bark.configured ? `Bark 已配置（${myPush()?.bark.host ?? ""}），留空保持不变` : "Bark 地址，如 https://api.day.app/你的Key"}
            autoComplete="off"
            class={FIELD}
          />
          <Input
            testID="collab-mypush-wechat"
            value={pushWechat()}
            onChange={({ value }) => pushWechat.set(value)}
            placeholder={myPush()?.wechat.configured ? `企业微信已配置（${myPush()?.wechat.host ?? ""}），留空保持不变` : "企业微信机器人 Webhook（可选）"}
            autoComplete="off"
            class={FIELD}
          />
          <Input
            testID="collab-mypush-webhook"
            value={pushWebhook()}
            onChange={({ value }) => pushWebhook.set(value)}
            placeholder={myPush()?.webhook.configured ? `Webhook 已配置（${myPush()?.webhook.host ?? ""}），留空保持不变` : "自定义 Webhook 地址（可选）"}
            autoComplete="off"
            class={FIELD}
          />
        </View>
        <Text class="text-caption text-faint">提示：清空输入框后保存不会删除原地址；如需删除请点「清除并关闭」。</Text>
        <View class="flex-row flex-wrap items-center gap-2">
          <Button testID="collab-mypush-save" label={pushBusy() ? "处理中…" : "保存我的推送"} size="sm" disabled={pushBusy()} onPress={() => void doSaveMyPush()} />
          <Button testID="collab-mypush-test" label="发送测试推送" size="sm" variant="secondary" disabled={pushBusy()} onPress={() => void doTestMyPush()} />
          <Button testID="collab-mypush-clear" label="清除并关闭" size="sm" variant="ghost" disabled={pushBusy()} onPress={() => void doClearMyPushUrls()} />
        </View>
        <If when={pushMsg() !== null}>
          <Text testID="collab-mypush-msg" class={`text-small ${pushMsgOk() ? "text-done" : "text-destructive"}`}>{pushMsg()}</Text>
        </If>
      </View>
    </View>
  );
}
