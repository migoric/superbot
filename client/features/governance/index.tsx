import { Clipboard, effect, Scroll, signal, Text, View } from "nsh";
import { revealPath } from "nsh/desktop";
import { Button as BaseButton, Input, Switch } from "nsh/base";
import { MONO } from "../../ui/foundation/type";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere";
import { Button } from "../../ui/controls/button";
import { Icon } from "../../ui/icon";
import {
  addMemoryFact,
  memoryAdding,
  auditData,
  cancelTrustConfirm,
  confirmCodeCwdEnable,
  confirmTrustEnable,
  connection,
  gatewayPolicy,
  governanceError,
  governanceLoadError,
  memoryData,
  memoryRevoking,
  isCollabOwner,
  openSettings,
  refreshGovernance,
  requestCodeCwdToggle,
  requestTrustToggle,
  revokeMemoryEntry,
  trustConfirmCwd,
  trustConfirmTool,
  trustSaving,
} from "../state/store";
import { postDataBackup, fetchDataBackups, postRestoreDataBackup, type AuditDto, type GatewayPolicyDto, type MemoryDto, type TrustCandidateDto } from "../core/api/client";
import { MemoryManagerCard, SkillWorkshopCard, SourceReachabilityCard, FeedbackLedgerCard, ExternalSessionsCard, refreshGovernanceAll } from "./rsi-sections";
import { pendingMemoryCount } from "../state/governance/rsi";

const LEVEL_TEXT: Record<string, string> = {
  L0: "text-done",
  L1: "text-foreground",
  L2: "text-approval",
  L3: "text-destructive",
};

const DECISION_LABEL: Record<string, string> = {
  allow: "放行",
  confirm: "待确认",
  deny: "拒绝",
  record: "记录",
};

function SectionCard(props: { label: string; note?: string; testID?: string; children?: ReturnType<typeof View> }) {
  return (
    <View testID={props.testID} class="overflow-hidden rounded-[10px] border border-border/60 bg-card">
      <View class="flex-row items-center justify-between gap-3 border-b border-border/45 px-4 py-2.5">
        <Text class="text-[12.5px] font-semibold text-foreground">{props.label}</Text>
        <If when={props.note !== undefined}>
          <Text class="text-caption text-faint">{props.note ?? ""}</Text>
        </If>
      </View>
      <View class="p-4">{props.children}</View>
    </View>
  );
}

function ToolChip(props: { name: string; level: string }) {
  const tone = () => LEVEL_TEXT[props.level] ?? "text-foreground";
  return (
    <View class="flex-row items-center gap-1.5 rounded-md border border-border/70 bg-card px-2 py-1">
      <Text class={`text-caption font-semibold ${tone()}`} style={{ fontFamily: MONO }}>{props.level}</Text>
      <Text class="text-caption text-muted-foreground">{props.name}</Text>
    </View>
  );
}

export function trustCwdTestKey(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function tempMinutesLeft(p: GatewayPolicyDto | null, tool: string): number {
  const tg = (p?.trust as { tempGrants?: Record<string, number> } | undefined)?.tempGrants;
  const exp = tg?.[tool];
  if (typeof exp !== "number" || exp <= Date.now()) return 0;
  return Math.max(1, Math.ceil((exp - Date.now()) / 60000));
}

const TOOL_CN: Record<string, string> = {
  screen_click: "点击屏幕元素",
  screen_set_text: "向输入框写入文本",
};

function ToolTrustRow(props: { item: () => TrustCandidateDto; first?: boolean }) {
  const t = props.item;
  const open = () => trustConfirmTool() === t().name;
  const busy = () => trustSaving() === t().name;
  const cn = () => TOOL_CN[t().name] ?? t().label;
  const tempMin = () => tempMinutesLeft(gatewayPolicy(), t().name);
  return (
    <View testID={`trust-row-${t().name}`} class={`px-4 py-3 ${props.first ? "" : "border-t border-border/40"}`}>
      <View class="flex-row items-center gap-3">
        <View class="min-w-0 flex-1 flex-row items-baseline gap-2">
          <Text class="text-[13px] text-foreground">{cn()}</Text>
          <Text class="text-[11px] text-faint" style={{ fontFamily: MONO }}>{t().name}</Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-3">
          <Text class={`text-caption ${tempMin() > 0 ? "text-approval font-medium" : "text-muted-foreground"}`}>
            {tempMin() > 0 ? `限时免批 · 剩 ${tempMin()} 分钟` : t().autoApprove ? (busy() ? "收回中…" : "免审批") : ""}
          </Text>
          <Switch
            testID={`trust-toggle-${t().name}`}
            accessibilityLabel={t().autoApprove ? `收回${cn()}免审批` : `开启${cn()}免审批`}
            checked={t().autoApprove}
            disabled={!isCollabOwner()}
            onChange={() => requestTrustToggle(t().name, t().autoApprove)}
            class="shrink-0"
            trackClass="h-[24px] w-[42px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
            thumbClass="size-[18px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[18px]"
            thumbStyle={{ boxShadow: "0 1px 2px rgba(0,0,0,0.18)" }}
          />
        </View>
      </View>

      <If when={open()}>
        <View class="mt-2.5 gap-2 rounded-[10px] border border-approval/35 bg-[#fdf8ee] px-3 py-2.5" testID={`trust-confirm-card-${t().name}`}>
          <Text class="text-small font-semibold text-foreground">确认开启「{t().label}」免审批？</Text>
          <Text class="text-caption leading-relaxed text-muted-foreground">{t().warning}</Text>
          <View class="flex-row items-center justify-end gap-2 pt-0.5">
            <Button testID={`trust-cancel-${t().name}`} label="再想想" variant="ghost" size="sm" disabled={busy()} onPress={() => cancelTrustConfirm()} />
            <Button testID={`trust-confirm-${t().name}`} label={busy() ? "开启中…" : "确认放权"} variant="primary" size="sm" disabled={trustSaving() !== null} onPress={() => void confirmTrustEnable(t().name)} />
          </View>
        </View>
      </If>
    </View>
  );
}

function CodeDirTrustCard(props: { item: () => TrustCandidateDto; projects: () => Array<{ name: string; path: string }>; first?: boolean }) {
  const t = props.item;
  const expanded = signal(false);
  const cwds = () => t().cwds ?? [];
  const dirList = () => {
    const out: Array<{ name: string; path: string }> = [];
    const seen = new Set<string>();
    for (const p of props.projects()) {
      if (!seen.has(p.path)) { seen.add(p.path); out.push({ name: p.name, path: p.path }); }
    }
    for (const cwd of cwds()) {
      if (!seen.has(cwd)) { seen.add(cwd); out.push({ name: cwd.split("/").filter(Boolean).pop() ?? cwd, path: cwd }); }
    }
    return out;
  };

  return (
    <View testID={`trust-row-${t().name}`} class={`px-4 py-3 ${props.first ? "" : "border-t border-border/40"}`}>
      <View class="flex-row items-center justify-between gap-3">
        <View class="min-w-0 flex-1 flex-row items-baseline gap-2">
          <Text class="text-[13px] text-foreground">编程引擎改文件</Text>
          <Text class="text-[11px] text-faint" style={{ fontFamily: MONO }}>{t().name}</Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-3">
          <If when={cwds().length > 0} else={
            <Text class="text-caption text-faint">按目录放权</Text>
          }>
            <Text class="text-caption text-muted-foreground">{`已放权 ${cwds().length} 个目录`}</Text>
          </If>
          <BaseButton
            testID="trust-code-expand"
            onPress={() => expanded.set(!expanded())}
            class="h-7 flex-row items-center rounded-md px-2 hover:bg-secondary"
          >
            <Text class="text-caption font-medium text-primary">{expanded() ? "收起目录" : "管理目录 ›"}</Text>
          </BaseButton>
        </View>
      </View>

      <If when={expanded()}>
        <View class="mt-2.5 gap-1 rounded-[10px] bg-secondary/35 p-2" testID="trust-code-dirs">
          <Each of={dirList()} key={(d) => d.path}>
            {(d) => {
              const on = () => cwds().includes(d().path);
              const key = () => trustCwdTestKey(d().path);
              const confirmOpen = () => trustConfirmCwd() === d().path;
              const busy = () => trustSaving() === `code_agent:${d().path}`;
              return (
                <View class="rounded-[8px] bg-card px-3 py-2">
                  <View class="flex-row items-center gap-3">
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-small font-medium text-foreground">{d().name}</Text>
                      <Text class="truncate text-caption text-faint" style={{ fontFamily: MONO }}>{d().path}</Text>
                    </View>
                    <Switch
                      testID={`trust-cwd-toggle-${key()}`}
                      accessibilityLabel={on() ? `收回 ${d().name} 的编程任务免审批` : `开启 ${d().name} 的编程任务免审批`}
                      checked={on()}
                      disabled={!isCollabOwner()}
                      onChange={() => requestCodeCwdToggle(d().path, on())}
                      class="shrink-0"
                      trackClass="h-[24px] w-[42px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
                      thumbClass="size-[18px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[18px]"
                      thumbStyle={{ boxShadow: "0 1px 2px rgba(0,0,0,0.18)" }}
                    />
                  </View>
                  <If when={confirmOpen()}>
                    <View class="mt-2 gap-2 rounded-lg bg-secondary/50 p-2.5" testID={`trust-cwd-card-${key()}`}>
                      <Text class="text-small font-semibold text-foreground">只对「{d().name}」开启编程任务免审批？</Text>
                      <Text class="text-caption text-foreground" style={{ fontFamily: MONO }}>{d().path}</Text>
                      <Text class="text-caption leading-relaxed text-muted-foreground">{t().warning}仅精确匹配该目录本身生效，子目录仍逐次问你。</Text>
                      <View class="flex-row items-center justify-end gap-2">
                        <Button testID={`trust-cwd-cancel-${key()}`} label="再想想" variant="ghost" size="sm" disabled={busy()} onPress={() => cancelTrustConfirm()} />
                        <Button testID={`trust-cwd-confirm-${key()}`} label={busy() ? "开启中…" : "确认放权"} variant="primary" size="sm" disabled={trustSaving() !== null} onPress={() => void confirmCodeCwdEnable(d().path)} />
                      </View>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
          <If when={dirList().length === 0}>
            <Text class="px-2 py-1 text-caption text-faint">本机暂未扫到可选的项目目录。</Text>
          </If>
        </View>
      </If>
    </View>
  );
}

function TrustCandidateRow(props: { item: () => TrustCandidateDto; projects: () => Array<{ name: string; path: string }>; first?: boolean }) {
  return (
    <If when={props.item().name === "code_agent"} else={<ToolTrustRow item={props.item} first={props.first} />}>
      <CodeDirTrustCard item={props.item} projects={props.projects} first={props.first} />
    </If>
  );
}

function GatewaySection(props: { policy: () => GatewayPolicyDto | null }) {
  const p = () => props.policy();
  const candidates = () => p()?.trust?.candidates ?? [];
  const nonCodeTools = () => (p()?.trust?.autoApprove ?? []).filter((x) => x !== "code_agent").length;
  const levelsOpen = signal(false);
  return (
    <View class="gap-4">
      <View testID="gov-gateway" class="gap-3">
        <View class="flex-row items-center justify-between px-1">
          <View class="flex-row items-center gap-1.5">
            <Text class="text-[12.5px] font-semibold text-foreground">工具权限分级</Text>
            <Icon name="info" class="size-3.5 tint-faint" />
          </View>
          <Text class={`text-caption ${nonCodeTools() > 0 ? "text-muted-foreground" : "text-faint"}`}>
            {nonCodeTools() > 0 ? `已放权 ${nonCodeTools()} 项` : "当前全部需要人工批准"}
          </Text>
        </View>

        <If when={p() !== null}>
          <View class="overflow-hidden rounded-[10px] border border-border/60 bg-card">
            <Each of={candidates().slice()} key={(c) => c.name}>
              {(c, i) => <TrustCandidateRow item={c} projects={() => p()?.trust?.projects ?? []} first={i() === 0} />}
            </Each>
            <View class="flex-row items-center justify-between border-t border-border/40 px-4 py-3">
              <Text class="text-[13px] text-foreground">只读与检索工具（L0 / L1）</Text>
              <View class="flex-row items-center gap-3">
                <Text class="text-caption text-faint">默认自动放行</Text>
                <BaseButton onPress={() => levelsOpen.set(!levelsOpen())} class="h-7 rounded-md px-2 hover:bg-secondary">
                  <Text class="text-caption font-medium text-primary">{levelsOpen() ? "收起清单" : "L0–L3 分级清单 ›"}</Text>
                </BaseButton>
              </View>
            </View>
          </View>

          <If when={levelsOpen()}>
            <View class="gap-2.5 rounded-[10px] border border-border/60 bg-card px-4 py-3">
              <Text class="text-small font-semibold text-foreground">工具权限分级</Text>
              <Each of={Object.entries(p()?.levels ?? {})} key={(row) => row[0]}>
                {(row) => (
                  <View class="flex-row items-start gap-3">
                    <Text class="w-6 text-caption font-semibold text-muted-foreground" style={{ fontFamily: MONO }}>{row()[0]}</Text>
                    <Text class="min-w-0 flex-1 text-small text-muted-foreground">{row()[1]}</Text>
                  </View>
                )}
              </Each>
              <View class="flex-row flex-wrap gap-1.5 border-t border-border/40 pt-2">
                <Each of={(p()?.tools ?? []).slice()} key={(t) => t.name}>
                  {(t) => <ToolChip name={t().name} level={t().level} />}
                </Each>
              </View>
            </View>
          </If>
          <Text class="px-1 text-caption leading-relaxed text-faint">终端命令（bash）不在全局免批清单，通过上方目录精确放权或逐次批准管理；开启免批会弹出影响面确认。</Text>
        </If>

        <If when={p() === null}>
          <If when={governanceLoadError() !== null} else={<Text class="text-small text-faint">正在读取权限配置…</Text>}>
            <View class="flex-row items-center gap-3">
              <Text class="min-w-0 flex-1 text-small text-muted-foreground">权限配置加载失败，请检查服务连接后重试。</Text>
              <Button testID="gateway-load-retry" label="重试" variant="secondary" size="xs" onPress={() => void refreshGovernance()} />
            </View>
          </If>
        </If>
        <If when={governanceError() !== null}>
          <Text testID="trust-error" class="text-small text-destructive">{governanceError() ?? ""}</Text>
        </If>
      </View>
      <CoderEnginesEntry />
    </View>
  );
}

const ORIGIN_LABEL: Record<string, string> = {
  user: "你定的",
  tool: "工具产生",
  web: "外部读取",
  inferred: "推断",
};

function safeTestIdKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function AuditSection(props: { data: () => AuditDto | null }) {
  const events = () => (props.data()?.events ?? []).slice().reverse();
  return (
    <SectionCard testID="gov-audit" label="执行记录" note="只增不改 · 重启后仍保留">
      <If when={events().length > 0}>
        <View class="gap-1">
          <Each of={events().slice(0, 40)} key={(e) => e.seq}>
            {(e) => (
              <View class="flex-row items-start gap-3 rounded-xl px-2 py-2 hover:bg-secondary/40">
                <Text class="w-7 shrink-0 text-caption text-faint" style={{ fontFamily: MONO }}>{String(e().seq).padStart(3, "0")}</Text>
                <Text class={`w-12 shrink-0 text-caption font-semibold ${e().decision === "deny" ? "text-failed" : e().decision === "confirm" ? "text-approval" : "text-done"}`}>
                  {DECISION_LABEL[e().decision] ?? e().decision}
                </Text>
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-small leading-snug text-foreground">{e().action}</Text>
                  <If when={typeof e().detail?.reason === "string" && (e().detail?.reason as string).length > 0}>
                    <Text class="truncate text-caption text-faint">{e().detail?.reason as string}</Text>
                  </If>
                </View>
                <Text class="shrink-0 text-caption text-faint" style={{ fontFamily: MONO }}>{e().traceId.slice(0, 8)}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={events().length === 0}>
        <Text class="text-small text-faint">还没有执行记录。派活、批准、拒绝和网关判定都会记在这里。</Text>
      </If>
    </SectionCard>
  );
}

function CoderEnginesEntry() {
  return (
    <View class="flex-row items-center justify-between gap-3 rounded-[10px] border border-border/60 bg-card px-4 py-3">
      <Text class="text-small font-medium text-foreground">编程引擎与 API 密钥</Text>
      <View class="flex-row items-center gap-2.5">
        <Text class="text-caption text-faint">已收进设置统一管理</Text>
        <Button testID="governance-open-settings" label="打开设置 ›" variant="ghost" size="sm" onPress={() => openSettings("code")} />
      </View>
    </View>
  );
}

function DataBackupCard() {
  const busy = signal(false);
  const message = signal<string | null>(null);
  const lastPath = signal("");
  const run = async () => {
    if (busy()) return;
    busy.set(true);
    message.set(null);
    try {
      const backup = await postDataBackup();
      lastPath.set(backup.path);
      message.set(`已备份 ${backup.files.length} 个数据文件到 ${backup.filename}；密钥和配对凭据已自动排除。`);
    } catch (error) {
      message.set(error instanceof Error ? `备份失败：${error.message}` : "备份失败");
    } finally {
      busy.set(false);
    }
  };
  const restoreConfirm = signal(false);
  const runRestore = async () => {
    if (busy()) return;
    busy.set(true);
    message.set(null);
    try {
      const list = await fetchDataBackups();
      if (list.length === 0) {
        message.set("备份目录里还没有备份文件，请先点「立即备份」。");
        restoreConfirm.set(false);
        return;
      }
      const latest = list[0]!;
      const r = await postRestoreDataBackup(latest.filename);
      restoreConfirm.set(false);
      message.set(`已从 ${latest.filename} 恢复 ${r.restored.length} 个文件（覆盖前已自动快照到 restore-snapshots）。推送地址与 API Key 请在设置里确认；重启后端服务后全部缓存生效。`);
    } catch (error) {
      message.set(error instanceof Error ? `恢复失败：${error.message}` : "恢复失败");
    } finally {
      busy.set(false);
    }
  };
  return (
    <View class="gap-2 rounded-[10px] border border-border/60 bg-card px-4 py-3.5" testID="data-backup-card">
      <View class="flex-row items-center gap-3.5">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-small font-semibold text-foreground">任务与偏好数据备份</Text>
          <Text class="text-caption text-muted-foreground">生成 tar.gz 到下载目录的 SuperBot/backups，包含任务、规矩、记忆、手艺库、插话队列、自动化和设置；推送地址密钥自动脱敏，API Key 不入包。</Text>
        </View>
        <Button testID="data-backup-create" label={busy() ? "正在处理…" : "立即备份"} variant="secondary" size="sm" disabled={busy()} onPress={() => void run()} />
      </View>
      <View class="flex-row items-center gap-2">
        <If when={!restoreConfirm()}>
          <Button testID="data-backup-restore-open" label="从最近备份恢复" variant="ghost" size="xs" disabled={busy()} onPress={() => restoreConfirm.set(true)} />
        </If>
        <If when={restoreConfirm()}>
          <Button testID="data-backup-restore-confirm" label="确认覆盖本机并恢复" variant="secondary" size="xs" disabled={busy()} onPress={() => void runRestore()} />
          <Button testID="data-backup-restore-cancel" label="取消" variant="ghost" size="xs" disabled={busy()} onPress={() => restoreConfirm.set(false)} />
          <Text class="min-w-0 flex-1 text-caption text-faint">恢复前会自动备份当前数据</Text>
        </If>
      </View>
      <If when={message() !== null}>
        <View class="flex-row items-center gap-2">
          <Text testID="data-backup-feedback" class="min-w-0 flex-1 text-caption leading-snug text-muted-foreground">{message() ?? ""}</Text>
          <If when={lastPath().length > 0}>
            <Button
              testID="data-backup-reveal"
              label="在 Finder 显示"
              variant="ghost"
              size="xs"
              onPress={() => {
                void revealPath(lastPath()).catch(() => Clipboard.writeText(lastPath()).catch(() => undefined));
              }}
            />
          </If>
        </View>
      </If>
    </View>
  );
}

type GovSectionId = "trust" | "memory" | "skills" | "audit";

const GOV_SECTIONS: Array<{ id: GovSectionId; label: string; hint: string }> = [
  { id: "trust", label: "权限放权", hint: "工具分级与目录免审批" },
  { id: "memory", label: "长期记忆", hint: "规矩、偏好与来源记忆" },
  { id: "skills", label: "手艺与进化", hint: "手艺库、反馈账本与外部经验" },
  { id: "audit", label: "执行记录与备份", hint: "审计流水与数据备份" },
];

export function GovernancePanel() {
  const section = signal<GovSectionId>("trust");
  effect(() => {
    connection();
    section();
    void refreshGovernanceAll();
  });
  return (
    <Scroll class="min-h-0 flex-1 bg-background" testID="governance-scroll">
      <View class="mx-auto w-full max-w-[920px] gap-4 px-8 pb-14 pt-4">
        <View class="flex-row flex-wrap items-center justify-between gap-3">
          <View class="flex-row flex-wrap items-center rounded-[8px] bg-secondary p-0.5">
            <Each of={GOV_SECTIONS} key={(x) => x.id}>
              {(x) => (
                <BaseButton
                  testID={`gov-view-${x().id}`}
                  onPress={() => section.set(x().id)}
                  class={`h-7 flex-row items-center justify-center rounded-md px-3 transition-colors ${section() === x().id ? "bg-card shadow-sm" : ""}`}
                >
                  <Text class={`text-small leading-4 ${section() === x().id ? "font-semibold text-foreground" : "text-muted-foreground"}`}>
                    {x().id === "memory" && pendingMemoryCount() > 0 ? `${x().label} ${pendingMemoryCount()}` : x().label}
                  </Text>
                </BaseButton>
              )}
            </Each>
          </View>
          <View class="flex-row items-center gap-2">
            <View class="size-1.5 rounded-full bg-primary" />
            <Text class="text-caption text-faint">{isCollabOwner() ? "仅空间负责人可修改放权" : "成员只读"}</Text>
          </View>
        </View>

        <If when={isCollabOwner()}>
          <If when={governanceLoadError() !== null}>
            <View testID="gov-load-error" class="flex-row items-center gap-3 rounded-[10px] border border-approval/30 bg-approval/[0.07] px-3.5 py-2.5">
              <Text class="min-w-0 flex-1 text-caption leading-snug text-foreground">{governanceLoadError() ?? ""}</Text>
              <Button testID="gov-load-retry" label="重试" variant="secondary" size="xs" onPress={() => void refreshGovernanceAll()} />
            </View>
          </If>
          <View class="gap-4">
            <If when={section() === "trust"}>
              <GatewaySection policy={gatewayPolicy} />
            </If>
            <If when={section() === "memory"}>
              <MemoryManagerCard />
              <SourceReachabilityCard />
            </If>
            <If when={section() === "skills"}>
              <SkillWorkshopCard />
              <FeedbackLedgerCard />
              <ExternalSessionsCard />
            </If>
            <If when={section() === "audit"}>
              <DataBackupCard />
              <AuditSection data={auditData} />
            </If>
          </View>
        </If>
        <If when={!isCollabOwner()}>
          <View testID="governance-owner-only-hint" class="rounded-[10px] border border-border/60 bg-card px-4 py-3">
            <Text class="text-small leading-relaxed text-muted-foreground">全量审计记录、长期记忆与全局放权仅空间负责人可查看和管理；你仍可浏览任务、认领跟进并添加协作备注。</Text>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
