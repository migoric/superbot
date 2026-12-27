import { Clipboard, Text, View, signal } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Icon } from "../../../ui/icon";
import { fetchMemory, API_BASE, type MemoryKind } from "../../core/api/client";
import { formatMemberInviteText } from "../../core/connection/pairing";
import {
  activeSpaceId,
  addCollabMemberAction,
  bots,
  collabBusy,
  collabError,
  collabNotice,
  collabState,
  createSpaceAction,
  governanceError,
  isCollabOwner,
  memoryData,
  roleLabel,
  switchCollabSpaceAction,
} from "../../state/store";
import { addMemoryFact, memoryAdding, memoryRevoking, revokeMemoryEntry } from "../../state/governance/governance-store";
import { confirmMemoryEntry, learnMemoryFromText, rejectMemoryEntry, rsiBusy } from "../../state/governance/rsi";
import { refreshRsiGovernance, skillsData, feedbackData } from "../../state/governance/rsi";
import {
  MEMORY_KIND_BADGE_CLS,
  MEMORY_KIND_LABEL,
  activeMemoryCount,
  filterMemoryList,
  memoryKeyOf,
  memoryKindOf,
  memoryScopeLabel,
  memorySourceSummary,
  pendingMemoryList,
} from "../../core/protocol/memory-model";
import type { MemberRole, MemoryEntryDto } from "../../core/protocol/protocol-types";

/** 协作空间与成员：切换当前空间、查看成员与用量、负责人新建空间 / 邀请成员（一次性令牌可复制） */
export function PhoneSpaceSection() {
  const spaceName = signal("");
  const memberName = signal("");
  const memberRole = signal<MemberRole>("member");
  const issuedToken = signal<{ name: string; token: string; role: MemberRole; spaceId: string } | null>(null);
  const localMsg = signal("");

  const spaces = () => collabState()?.spaces ?? [];
  const members = () => collabState()?.members ?? [];
  const currentSpace = () => activeSpaceId() || collabState()?.spaceId || "default";

  const addMember = async () => {
    const name = memberName().trim();
    if (!name || collabBusy()) return;
    localMsg.set("");
    const res = await addCollabMemberAction(name, memberRole(), currentSpace());
    if (res) {
      issuedToken.set({ name: res.member.name, token: res.token, role: res.member.role, spaceId: res.member.spaceId ?? currentSpace() });
      memberName.set("");
    }
  };

  return (
    <View class="gap-3 px-4 pb-8 pt-3" testID="phone-space-panel">
      <View class="gap-1.5 rounded-[20px] border border-border/50 bg-card p-3.5">
        <Text class="text-small font-semibold text-foreground">{collabState()?.workspace.name ?? "默认工作空间"}</Text>
        <Text class="text-caption text-muted-foreground">
          {`当前空间：${spaces().find((s) => s.id === currentSpace())?.name ?? currentSpace()} · 审批策略：${collabState()?.workspace.approvalPolicy === "owner_only" ? "仅负责人拍板" : "成员也可拍板"}`}
        </Text>
      </View>

      <Text class="px-2 text-xs font-semibold text-muted-foreground">切换空间</Text>
      <View class="gap-0 overflow-hidden rounded-[20px] border border-border/50 bg-card">
        <Each of={spaces()} key={(s) => s.id}>
          {(s) => {
            const on = () => currentSpace() === s().id;
            return (
              <BaseButton
                testID={`phone-space-switch-${s().id}`}
                onPress={() => void switchCollabSpaceAction(s().id)}
                class="min-h-[52px] w-full flex-row items-center justify-between border-b border-border/40 px-3.5"
              >
                <View class="min-w-0 flex-1 items-start">
                  <Text class="text-small font-medium text-foreground">{s().name}</Text>
                  <Text class="text-caption text-muted-foreground">{`${s().memberCount} 位成员${s().isDefault ? " · 默认空间" : ""}`}</Text>
                </View>
                <If when={on()}>
                  <Icon name="check" class="size-4 tint-primary" />
                </If>
              </BaseButton>
            );
          }}
        </Each>
        <If when={spaces().length === 0}>
          <Text class="px-3.5 py-4 text-small text-muted-foreground">正在读取空间列表…</Text>
        </If>
      </View>

      <Text class="px-2 text-xs font-semibold text-muted-foreground">成员与角色</Text>
      <View class="gap-0 overflow-hidden rounded-[20px] border border-border/50 bg-card">
        <Each of={members()} key={(m) => m.id}>
          {(m) => (
            <View class="min-h-[52px] flex-row items-center justify-between border-b border-border/40 px-3.5 py-2">
              <View class="min-w-0 flex-1">
                <Text class="text-small font-medium text-foreground">{m().name}</Text>
                <Text class="text-caption text-muted-foreground">{m().spaceName ?? "默认空间"}</Text>
              </View>
              <View class="rounded-full bg-secondary px-2.5 py-1">
                <Text class="text-caption text-muted-foreground">{roleLabel(m().role)}</Text>
              </View>
            </View>
          )}
        </Each>
      </View>

      <If when={isCollabOwner()}>
        <View class="gap-2.5 rounded-[20px] border border-border/50 bg-card p-3.5">
          <Text class="text-small font-semibold text-foreground">新建协作空间</Text>
          <View class="flex-row items-center gap-2">
            <Input
              testID="phone-space-name-input"
              value={spaceName()}
              onChange={({ value }) => spaceName.set(value)}
              placeholder="空间名称，例如：产品组"
              class="h-11 min-w-0 flex-1 rounded-xl bg-secondary/50 px-3 text-small text-foreground"
            />
            <BaseButton
              testID="phone-space-create"
              disabled={spaceName().trim().length === 0 || collabBusy()}
              onPress={() => {
                void createSpaceAction(spaceName(), "members").then(async (ok) => {
                  if (ok) spaceName.set("");
                });
              }}
              class="h-11 items-center justify-center rounded-xl bg-primary px-4"
            >
              <Text class="text-caption font-semibold text-primary-foreground">创建</Text>
            </BaseButton>
          </View>
        </View>

        <View class="gap-2.5 rounded-[20px] border border-border/50 bg-card p-3.5">
          <Text class="text-small font-semibold text-foreground">邀请成员（加入当前空间）</Text>
          <Input
            testID="phone-member-name-input"
            value={memberName()}
            onChange={({ value }) => memberName.set(value)}
            placeholder="成员名字"
            class="h-11 rounded-xl bg-secondary/50 px-3 text-small text-foreground"
          />
          <View class="flex-row gap-2">
            <Each of={["member", "viewer"] as MemberRole[]} key={(r) => r}>
              {(r) => (
                <BaseButton
                  testID={`phone-member-role-${r()}`}
                  onPress={() => memberRole.set(r())}
                  class={`h-9 flex-1 items-center justify-center rounded-lg ${memberRole() === r() ? "bg-primary" : "bg-secondary"}`}
                >
                  <Text class={`text-caption ${memberRole() === r() ? "text-primary-foreground" : "text-foreground"}`}>{roleLabel(r())}</Text>
                </BaseButton>
              )}
            </Each>
          </View>
          <BaseButton
            testID="phone-member-invite"
            disabled={memberName().trim().length === 0 || collabBusy()}
            onPress={() => void addMember()}
            class="h-11 w-full items-center justify-center rounded-xl bg-primary"
          >
            <Text class="text-small font-semibold text-primary-foreground">生成成员令牌</Text>
          </BaseButton>
          <If when={issuedToken() !== null}>
            <View testID="phone-member-token-box" class="gap-2 rounded-xl bg-primary/[0.06] p-2.5">
              <Text class="text-caption text-muted-foreground">{`「${issuedToken()?.name ?? ""}」的邀请（只显示一次令牌）：`}</Text>
              <Text class="font-mono text-xs text-foreground">{issuedToken()?.token ?? ""}</Text>
              <BaseButton
                testID="phone-member-token-copy"
                onPress={() => {
                  const cur = issuedToken();
                  if (!cur) return;
                  const base = API_BASE.includes("127.0.0.1") || API_BASE.includes("localhost") ? "" : API_BASE;
                  const spaceName = spaces().find((s) => s.id === cur.spaceId)?.name ?? collabState()?.workspace.name ?? "协作空间";
                  const text = formatMemberInviteText({ base, token: cur.token, spaceName, roleLabel: roleLabel(cur.role) });
                  void Clipboard.writeText(text).then(() =>
                    localMsg.set(base ? "邀请配对串已复制（含 Mac 地址与令牌），发给对方一键粘贴即入空间" : "邀请已复制（当前 Mac 地址为回环地址，对方需另问局域网地址）"),
                  );
                }}
                class="h-10 items-center justify-center rounded-lg bg-primary"
              >
                <Text class="text-caption font-semibold text-primary-foreground">复制邀请配对串</Text>
              </BaseButton>
              <BaseButton
                testID="phone-member-token-copy-raw"
                onPress={() => {
                  const t = issuedToken()?.token;
                  if (t) void Clipboard.writeText(t).then(() => localMsg.set("仅令牌已复制"));
                }}
                class="h-9 items-center justify-center rounded-lg bg-secondary"
              >
                <Text class="text-caption font-medium text-foreground">仅复制令牌</Text>
              </BaseButton>
            </View>
          </If>
        </View>
      </If>

      <If when={collabError() !== null}>
        <Text testID="phone-space-error" class="text-caption text-destructive">{collabError()}</Text>
      </If>
      <If when={collabNotice() !== null || localMsg().length > 0}>
        <Text testID="phone-space-notice" class="text-caption text-done">{localMsg() || collabNotice()}</Text>
      </If>
    </View>
  );
}

/** 长期记忆（负责人可见）：与桌面共用 memory-model 纯模型与 rsi/governance-store 共享动作，仅保留手机端 UI 布局 */
export function PhoneMemorySection() {
  const query = signal("");
  const text = signal("");
  const kind = signal<MemoryKind>("fact");
  const tab = signal<"all" | "pending" | "guardrail" | "preference" | "fact">("all");
  const feedback = signal("");

  const load = async () => {
    try {
      memoryData.set(await fetchMemory());
    } catch {
      // 离线时保留缓存
    }
  };
  void load();

  const pendingCount = () => pendingMemoryList(memoryData()).length;

  const entries = () => {
    const currentTab = tab();
    return filterMemoryList(memoryData(), {
      query: query(),
      kind: currentTab === "pending" ? "all" : currentTab,
      onlyPending: currentTab === "pending",
      excludePending: currentTab !== "pending" && currentTab !== "all",
    }).slice(0, 80);
  };

  const add = async () => {
    if (memoryAdding() || text().trim().length < 2) return;
    feedback.set("");
    const ok = await addMemoryFact(text().trim(), kind());
    if (ok) {
      text.set("");
      feedback.set("已记入长期记忆，后续相关任务会自动参考");
    } else {
      feedback.set(governanceError() ?? "写入失败，请稍后重试");
    }
  };

  const learn = async () => {
    const q = text().trim();
    if (rsiBusy() !== null || q.length < 4) {
      feedback.set("请输入至少 4 个字的材料，让 AI 提炼可复用偏好或避坑规矩");
      return;
    }
    feedback.set("");
    const ok = await learnMemoryFromText(q, undefined, false);
    if (ok) {
      text.set("");
      if (pendingCount() > 0) tab.set("pending");
    }
  };

  const confirmRow = async (e: MemoryEntryDto) => {
    feedback.set("");
    const ok = await confirmMemoryEntry(memoryKeyOf(e));
    if (!ok) feedback.set(governanceError() ?? "确认失败，请稍后重试");
  };

  const ignoreRow = async (e: MemoryEntryDto) => {
    feedback.set("");
    const ok = await rejectMemoryEntry(memoryKeyOf(e));
    if (!ok) feedback.set(governanceError() ?? "操作失败，请稍后重试");
  };

  const revoke = async (e: MemoryEntryDto) => {
    if (memoryRevoking()) return;
    feedback.set("");
    await revokeMemoryEntry(memoryKeyOf(e));
    if (governanceError()) feedback.set(governanceError() ?? "");
  };

  const filterTabs: Array<{ id: "all" | "pending" | "guardrail" | "preference" | "fact"; label: string }> = [
    { id: "all", label: "全部" },
    { id: "pending", label: "待确认" },
    { id: "preference", label: "偏好" },
    { id: "guardrail", label: "避坑规矩" },
    { id: "fact", label: "事实" },
  ];

  return (
    <View class="gap-3 px-4 pb-8 pt-3" testID="phone-memory-panel">
      <If when={!isCollabOwner()}>
        <Text class="rounded-2xl bg-card p-4 text-small text-muted-foreground">长期记忆仅限负责人查看与管理。</Text>
      </If>
      <If when={isCollabOwner()}>
        <View class="flex-row gap-2.5">
          <View class="flex-1 rounded-2xl border border-border/50 bg-card px-3.5 py-2.5">
            <Text testID="phone-memory-active-count" class="text-body font-bold text-foreground">{activeMemoryCount(memoryData())}</Text>
            <Text class="text-caption text-muted-foreground">已生效记忆</Text>
          </View>
          <View class="flex-1 rounded-2xl border border-border/50 bg-card px-3.5 py-2.5">
            <Text testID="phone-memory-pending-count" class={`text-body font-bold ${pendingCount() > 0 ? "text-approval" : "text-foreground"}`}>{pendingCount()}</Text>
            <Text class="text-caption text-muted-foreground">待你确认</Text>
          </View>
        </View>
        <Text class="px-1 text-caption leading-relaxed text-faint">专员完成任务和你的赞踩反馈会自动沉淀偏好与避坑经验；系统会自动去重、强化置信度并定期整理。敏感或不确定的内容先放进「待确认」，确认后才会影响后续任务。</Text>

        <View class="gap-2 rounded-[20px] border border-border/50 bg-card p-3.5">
          <Text class="text-body font-semibold text-foreground">记一条新记忆</Text>
          <Input
            testID="phone-memory-add-input"
            value={text()}
            onChange={({ value }) => text.set(value)}
            placeholder="直接写要记住的偏好，或粘贴一段对话让 AI 提炼…"
            class="h-11 rounded-xl bg-secondary/50 px-3 text-small text-foreground"
          />
          <View class="flex-row items-center gap-1.5">
            <Text class="mr-1 text-caption text-faint">分类</Text>
            {(["fact", "preference", "guardrail"] as const).map((k) => (
              <BaseButton
                testID={`phone-memory-kind-${k}`}
                onPress={() => kind.set(k)}
                class={`h-7 items-center justify-center rounded-full px-2.5 ${kind() === k ? "bg-primary" : "bg-secondary/60"}`}
              >
                <Text class={`text-caption ${kind() === k ? "font-semibold text-primary-foreground" : "text-muted-foreground"}`}>{MEMORY_KIND_LABEL[k]}</Text>
              </BaseButton>
            ))}
          </View>
          <View class="flex-row gap-2">
            <BaseButton
              testID="phone-memory-add"
              disabled={memoryAdding() || text().trim().length < 2}
              onPress={() => void add()}
              class="h-10 flex-1 items-center justify-center rounded-xl bg-primary px-4"
            >
              <Text class="text-caption font-semibold text-primary-foreground">{memoryAdding() ? "处理中…" : "直接记住"}</Text>
            </BaseButton>
            <BaseButton
              testID="phone-memory-learn"
              disabled={rsiBusy() !== null || text().trim().length < 4}
              onPress={() => void learn()}
              class="h-10 flex-1 items-center justify-center rounded-xl bg-secondary px-4"
            >
              <Text class="text-caption font-semibold text-foreground">{rsiBusy() === "learn-memory" ? "提炼中…" : "AI 提炼为候选"}</Text>
            </BaseButton>
          </View>
          <If when={feedback().length > 0 || governanceError() !== null}>
            <Text testID="phone-memory-feedback" class={`text-caption ${feedback().length === 0 ? "text-destructive" : "text-muted-foreground"}`}>{feedback() || governanceError()}</Text>
          </If>
        </View>

        <Input
          testID="phone-memory-search"
          value={query()}
          onChange={({ value }) => query.set(value)}
          placeholder="搜索记忆内容…"
          class="h-11 rounded-xl border border-border/50 bg-card px-3 text-small text-foreground"
        />

        <View class="flex-row flex-wrap gap-1.5">
          {filterTabs.map((f) => (
            <BaseButton
              testID={`phone-memory-tab-${f.id}`}
              onPress={() => tab.set(f.id)}
              class={`h-8 items-center justify-center rounded-full px-3 ${tab() === f.id ? "bg-primary" : "bg-secondary/70"}`}
            >
              <Text class={`text-caption font-medium ${tab() === f.id ? "text-primary-foreground" : "text-muted-foreground"}`}>
                {f.id === "pending" && pendingCount() > 0 ? `${f.label} ${pendingCount()}` : f.label}
              </Text>
            </BaseButton>
          ))}
        </View>

        <View class="gap-2">
          <Each of={entries()} key={(e) => memoryKeyOf(e)}>
            {(e) => (
              <View
                testID={`phone-memory-item-${encodeURIComponent(e().key)}`}
                class={`gap-2 rounded-2xl border p-3 ${e().needConfirm ? "border-approval/40 bg-approval/5" : "border-border/50 bg-card"}`}
              >
                <View class="gap-1">
                  <View class="flex-row items-center gap-1.5">
                    <Text class={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${e().needConfirm ? "bg-approval/15 text-approval" : MEMORY_KIND_BADGE_CLS[memoryKindOf(e())]}`}>
                      {e().needConfirm ? "待确认" : e().key.startsWith("rule:") ? "专员规矩" : MEMORY_KIND_LABEL[memoryKindOf(e())]}
                    </Text>
                    <Text class="text-[11px] text-faint">
                      {e().key.startsWith("rule:")
                        ? "专员规矩同步"
                        : `${memorySourceSummary(e()).split(" · ")[0]} · ${memoryScopeLabel(e().scope, (id) => bots().find((b) => b.id === id)?.name)}`}
                    </Text>
                  </View>
                  <Text class="text-small leading-snug text-foreground">{e().value}</Text>
                </View>
                <If when={e().needConfirm} else={
                  <View class="flex-row justify-end">
                    <BaseButton
                      testID={`phone-memory-revoke-${encodeURIComponent(e().key)}`}
                      disabled={memoryRevoking() !== null}
                      onPress={() => void revoke(e())}
                      class="h-9 items-center justify-center rounded-lg bg-destructive/10 px-3"
                    >
                      <Text class="text-caption text-destructive">{memoryRevoking() ? "撤销中…" : "撤销"}</Text>
                    </BaseButton>
                  </View>
                }>
                  <View class="flex-row justify-end gap-2">
                    <BaseButton
                      testID={`phone-memory-ignore-${encodeURIComponent(e().key)}`}
                      disabled={rsiBusy() !== null}
                      onPress={() => void ignoreRow(e())}
                      class="h-9 items-center justify-center rounded-lg bg-secondary px-3.5"
                    >
                      <Text class="text-caption text-muted-foreground">忽略</Text>
                    </BaseButton>
                    <BaseButton
                      testID={`phone-memory-confirm-${encodeURIComponent(e().key)}`}
                      disabled={rsiBusy() !== null}
                      onPress={() => void confirmRow(e())}
                      class="h-9 items-center justify-center rounded-lg bg-primary px-3.5"
                    >
                      <Text class="text-caption font-semibold text-primary-foreground">确认生效</Text>
                    </BaseButton>
                  </View>
                </If>
              </View>
            )}
          </Each>
          <If when={entries().length === 0}>
            <Text class="py-6 text-center text-small text-muted-foreground">{tab() === "pending" ? "没有待确认的记忆，自动学到的内容都已处理完毕" : "还没有匹配的记忆"}</Text>
          </If>
        </View>
      </If>
    </View>
  );
}

/** RSI 自进化概览：展示真实技能版本、验证分数与交付反馈统计，证明进化闭环在工作 */
export function PhoneRsiSection() {
  void refreshRsiGovernance().catch(() => undefined);

  const skills = () => (skillsData()?.skills ?? []).filter((s) => s.status !== "archived");
  const activeSkills = () => skills().filter((s) => s.status === "active" || s.status === "canary").length;
  const totals = () => feedbackData()?.summary7d.totals ?? {};

  return (
    <View class="gap-3 px-4 pb-8 pt-3" testID="phone-rsi-panel">
      <View class="gap-2 rounded-[20px] border border-border/50 bg-card p-3.5">
        <Text class="text-body font-semibold text-foreground">经验沉淀概览</Text>
        <View class="flex-row gap-2 pt-1">
          <View class="flex-1 items-center rounded-xl bg-secondary/50 py-2.5">
            <Text class="text-body font-bold text-foreground">{activeSkills()}</Text>
            <Text class="text-caption text-muted-foreground">生效技能</Text>
          </View>
          <View class="flex-1 items-center rounded-xl bg-secondary/50 py-2.5">
            <Text class="text-body font-bold text-foreground">{skills().filter((s) => s.status === "draft").length}</Text>
            <Text class="text-caption text-muted-foreground">待审草稿</Text>
          </View>
          <View class="flex-1 items-center rounded-xl bg-secondary/50 py-2.5">
            <Text class="text-body font-bold text-foreground">{totals().up ?? totals().praise ?? 0}</Text>
            <Text class="text-caption text-muted-foreground">7 天好评</Text>
          </View>
          <View class="flex-1 items-center rounded-xl bg-secondary/50 py-2.5">
            <Text class="text-body font-bold text-foreground">{totals().down ?? totals().criticism ?? 0}</Text>
            <Text class="text-caption text-muted-foreground">7 天改进</Text>
          </View>
        </View>
        <Text class="text-caption text-muted-foreground">反馈来自详情页的真实赞踩；技能草稿验证回放与晋级请在 Mac 端「进化」页执行。</Text>
      </View>

      <Each of={skills().slice(0, 20)} key={(s) => s.id}>
        {(s) => (
          <View class="gap-1.5 rounded-[20px] border border-border/50 bg-card p-3.5">
            <View class="flex-row items-center justify-between">
              <Text class="min-w-0 flex-1 text-small font-semibold text-foreground">{s().name}</Text>
              <Text class="text-caption text-muted-foreground">
                {s().status === "active" ? "已生效" : s().status === "canary" ? `灰度 ${Math.round((s().canaryRatio ?? 0) * 100)}%` : s().status === "draft" ? "草稿待审" : "已暂停"}
              </Text>
            </View>
            <Text class="text-caption leading-relaxed text-muted-foreground" style={{ numberOfLines: 2 }}>{s().description}</Text>
            <Text class="text-caption text-faint">
              {`v${s().liveVersion ?? s().latestVersion} · 使用 ${s().stats.uses} 次 · 赞 ${s().stats.praises ?? 0} / 改进 ${s().stats.criticisms ?? 0}`}
            </Text>
          </View>
        )}
      </Each>
      <If when={skills().length === 0}>
        <Text class="py-4 text-center text-caption text-muted-foreground">还没有沉淀出可复用技能；完成任务并给好评后，系统会从高分任务里提炼草稿。</Text>
      </If>
      <If when={(skillsData()?.catalog.length ?? 0) > 0}>
        <View class="gap-2 rounded-[20px] border border-border/50 bg-card p-3.5">
          <Text class="text-small font-semibold text-foreground">{`内置与外部技能目录 · ${skillsData()?.catalog.length ?? 0} 项`}</Text>
          <Text class="text-caption text-muted-foreground">这是系统预置与外部同步的方法库，与上方「从任务中自动沉淀的技能」分开统计。</Text>
          <Each of={(skillsData()?.catalog ?? []).slice(0, 10)} key={(c) => c.id}>
            {(c) => (
              <View class="gap-0.5 border-t border-border/40 pt-2">
                <Text class="text-small font-medium text-foreground">{c().name}</Text>
                <Text class="text-caption leading-relaxed text-muted-foreground" style={{ numberOfLines: 2 }}>{c().description}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}
