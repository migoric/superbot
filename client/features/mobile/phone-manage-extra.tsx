import { Clipboard, Text, View, signal } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Icon } from "../../ui/icon";
import { fetchMemory, postMemoryFact, revokeMemory } from "../core/api";
import {
  activeSpaceId,
  addCollabMemberAction,
  collabBusy,
  collabError,
  collabNotice,
  collabState,
  createSpaceAction,
  isCollabOwner,
  memoryData,
  roleLabel,
  switchCollabSpaceAction,
} from "../state/store";
import { refreshRsiGovernance, skillsData, feedbackData } from "../state/rsi";
import type { MemberRole, MemoryEntryDto } from "../core/protocol-types";

/** 协作空间与成员：切换当前空间、查看成员与用量、负责人新建空间 / 邀请成员（一次性令牌可复制） */
export function PhoneSpaceSection() {
  const spaceName = signal("");
  const memberName = signal("");
  const memberRole = signal<MemberRole>("member");
  const issuedToken = signal<{ name: string; token: string } | null>(null);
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
      issuedToken.set({ name: res.member.name, token: res.token });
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
              <Text class="text-caption text-muted-foreground">{`「${issuedToken()?.name ?? ""}」的令牌（只显示一次，请发给本人）：`}</Text>
              <Text class="font-mono text-xs text-foreground">{issuedToken()?.token ?? ""}</Text>
              <BaseButton
                testID="phone-member-token-copy"
                onPress={() => {
                  const t = issuedToken()?.token;
                  if (t) void Clipboard.writeText(t).then(() => localMsg.set("令牌已复制到手机剪贴板"));
                }}
                class="h-10 items-center justify-center rounded-lg bg-primary"
              >
                <Text class="text-caption font-semibold text-primary-foreground">复制令牌</Text>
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

/** 长期记忆（负责人可见）：搜索、手动记一条、撤销删除（规矩记忆同步清理） */
export function PhoneMemorySection() {
  const query = signal("");
  const text = signal("");
  const busy = signal(false);
  const feedback = signal("");

  const load = async () => {
    try {
      memoryData.set(await fetchMemory());
    } catch {
      // 离线时保留缓存
    }
  };
  void load();

  const entries = () => {
    const q = query().trim().toLowerCase();
    return (memoryData()?.entries ?? []).filter((e) => !e.revoked && (!q || `${e.value} ${e.key}`.toLowerCase().includes(q))).slice(0, 80);
  };

  const add = async () => {
    if (busy() || text().trim().length < 2) return;
    busy.set(true);
    feedback.set("");
    try {
      await postMemoryFact(text().trim());
      text.set("");
      await load();
      feedback.set("已记入长期记忆");
    } catch (e) {
      feedback.set(e instanceof Error ? e.message : "写入失败");
    } finally {
      busy.set(false);
    }
  };

  const revoke = async (e: MemoryEntryDto) => {
    try {
      await revokeMemory(e.key);
      await load();
    } catch {
      feedback.set("撤销失败，请稍后重试");
    }
  };

  return (
    <View class="gap-3 px-4 pb-8 pt-3" testID="phone-memory-panel">
      <If when={!isCollabOwner()}>
        <Text class="rounded-2xl bg-card p-4 text-small text-muted-foreground">长期记忆仅限负责人查看与管理。</Text>
      </If>
      <If when={isCollabOwner()}>
        <View class="gap-2 rounded-[20px] border border-border/50 bg-card p-3.5">
          <Text class="text-body font-semibold text-foreground">记一条新记忆</Text>
          <Text class="text-caption text-faint">适合写稳定的偏好或事实（例如「汇报都用中文，先写结论」）；带 sk- 等敏感串会被服务端拦截。</Text>
          <View class="flex-row items-center gap-2">
            <Input
              testID="phone-memory-add-input"
              value={text()}
              onChange={({ value }) => text.set(value)}
              placeholder="要记住的内容…"
              class="h-11 min-w-0 flex-1 rounded-xl bg-secondary/50 px-3 text-small text-foreground"
            />
            <BaseButton
              testID="phone-memory-add"
              disabled={busy() || text().trim().length < 2}
              onPress={() => void add()}
              class="h-11 items-center justify-center rounded-xl bg-primary px-4"
            >
              <Text class="text-caption font-semibold text-primary-foreground">记住</Text>
            </BaseButton>
          </View>
          <If when={feedback().length > 0}>
            <Text testID="phone-memory-feedback" class="text-caption text-muted-foreground">{feedback()}</Text>
          </If>
        </View>

        <Input
          testID="phone-memory-search"
          value={query()}
          onChange={({ value }) => query.set(value)}
          placeholder="搜索记忆内容…"
          class="h-11 rounded-xl border border-border/50 bg-card px-3 text-small text-foreground"
        />

        <View class="gap-2">
          <Text class="px-1 text-caption text-faint">共 {entries().length} 条；专员规矩也会同步为长期记忆，撤销会同步从专员身上移除。</Text>
          <Each of={entries()} key={(e) => e.key}>
            {(e) => (
              <View testID={`phone-memory-item-${encodeURIComponent(e().key)}`} class="flex-row items-center gap-2 rounded-2xl border border-border/50 bg-card p-3">
                <View class="min-w-0 flex-1">
                  <Text class="text-small leading-snug text-foreground">{e().value}</Text>
                  <Text class="mt-0.5 text-[11px] text-faint">{e().key.startsWith("rule:") ? "专员长期规矩" : `来自 ${e().origin === "user" ? "你亲口交代" : "工具/对话沉淀"}`}</Text>
                </View>
                <BaseButton
                  testID={`phone-memory-revoke-${encodeURIComponent(e().key)}`}
                  onPress={() => void revoke(e())}
                  class="h-9 items-center justify-center rounded-lg bg-destructive/10 px-2.5"
                >
                  <Text class="text-caption text-destructive">撤销</Text>
                </BaseButton>
              </View>
            )}
          </Each>
          <If when={entries().length === 0}>
            <Text class="py-6 text-center text-small text-muted-foreground">还没有匹配的记忆</Text>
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
