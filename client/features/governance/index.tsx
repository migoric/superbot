import { Clipboard, effect, Scroll, signal, Text, View } from "nsh";
import { revealPath } from "nsh/desktop";
import { Button as BaseButton, Input, Switch } from "nsh/base";
import { MONO } from "../../ui/type";
import { SHADOW_CARD } from "../../ui/atmosphere";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import {
  addMemoryFact,
  memoryAdding,
  auditData,
  cancelTrustConfirm,
  confirmCodeCwdEnable,
  confirmTrustEnable,
  gatewayPolicy,
  governanceError,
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
import { postDataBackup, type AuditDto, type GatewayPolicyDto, type MemoryDto, type TrustCandidateDto } from "../core/api";

const LEVEL_TEXT: Record<string, string> = {
  L0: "text-done",
  L1: "text-foreground",
  L2: "text-approval",
  L3: "text-destructive",
};

const TIER_LABEL: Record<string, string> = {
  working: "工作",
  episodic: "情景",
  semantic: "语义",
  profile: "画像",
};

const DECISION_LABEL: Record<string, string> = {
  allow: "放行",
  confirm: "待确认",
  deny: "拒绝",
  record: "记录",
};

function SectionCard(props: { index: string; label: string; note: string; testID?: string; children?: ReturnType<typeof View> }) {
  return (
    <View
      testID={props.testID}
      class="rounded-[22px] border border-border/50 bg-card p-5"
      style={{ boxShadow: SHADOW_CARD }}
    >
      <View class="mb-4 flex-row items-baseline gap-2.5 border-b border-border/60 pb-3">
        <Text class="text-caption font-medium tabular-nums text-faint" style={{ fontFamily: MONO }}>{props.index}</Text>
        <Text class="text-body font-semibold text-foreground">{props.label}</Text>
        <View class="flex-1" />
        <Text class="text-caption text-faint">{props.note}</Text>
      </View>
      {props.children}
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

function ToolTrustRow(props: { item: () => TrustCandidateDto }) {
  const t = props.item;
  const open = () => trustConfirmTool() === t().name;
  const busy = () => trustSaving() === t().name;
  return (
    <View
      testID={`trust-row-${t().name}`}
      class={`gap-3 rounded-2xl border px-4 py-3.5 transition-colors ${t().autoApprove ? "border-signal/35 bg-accent/45" : "border-border/55 bg-secondary/25"}`}
    >
      <View class="flex-row items-center gap-4">
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-small font-semibold text-foreground">{t().label}</Text>
            <Text class="text-caption text-faint" style={{ fontFamily: MONO }}>{t().name}</Text>
            <If when={t().autoApprove}>
              <View class="rounded-full bg-accent px-2 py-0.5">
                <Text class="text-caption font-medium text-signal-ink">{busy() ? "收回中…" : "免审批中"}</Text>
              </View>
            </If>
          </View>
          <Text class="text-caption leading-snug text-muted-foreground">{t().description}</Text>
        </View>
        <Switch
          testID={`trust-toggle-${t().name}`}
          accessibilityLabel={t().autoApprove ? `收回${t().label}免审批` : `开启${t().label}免审批`}
          checked={t().autoApprove}
          onChange={() => requestTrustToggle(t().name, t().autoApprove)}
          class="shrink-0"
          trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
          thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
          thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }}
        />
      </View>

      <If when={open()}>
        <View class="gap-2.5 rounded-xl border border-approval/35 bg-card px-3.5 py-3" testID={`trust-confirm-card-${t().name}`}>
          <Text class="text-small font-semibold text-foreground">确认开启「{t().label}」免审批？</Text>
          <Text class="text-small leading-relaxed text-muted-foreground">{t().warning}</Text>
          <Text class="text-caption leading-relaxed text-faint">
            开启后，正在等这批工具审批的任务也会立即接着跑。每次自动批准都会写进下方执行记录，详情里标注「放权自动批准」。随时可拨回开关收回。
          </Text>
          <View class="flex-row items-center justify-end gap-2 pt-0.5">
            <Button
              testID={`trust-cancel-${t().name}`}
              label="再想想"
              variant="ghost"
              size="sm"
              disabled={busy()}
              onPress={() => cancelTrustConfirm()}
            />
            <Button
              testID={`trust-confirm-${t().name}`}
              label={busy() ? "开启中…" : "确认放权"}
              variant="primary"
              size="sm"
              disabled={trustSaving() !== null}
              onPress={() => void confirmTrustEnable(t().name)}
            />
          </View>
        </View>
      </If>
    </View>
  );
}

function CodeDirTrustCard(props: { item: () => TrustCandidateDto; projects: () => Array<{ name: string; path: string }> }) {
  const t = props.item;
  const expanded = signal(false);
  const cwds = () => t().cwds ?? [];
  const dirList = () => {
    const out: Array<{ name: string; path: string }> = [];
    const seen = new Set<string>();
    for (const p of props.projects()) {
      if (!seen.has(p.path)) {
        seen.add(p.path);
        out.push({ name: p.name, path: p.path });
      }
    }
    for (const cwd of cwds()) {
      if (!seen.has(cwd)) {
        seen.add(cwd);
        out.push({ name: cwd.split("/").filter(Boolean).pop() ?? cwd, path: cwd });
      }
    }
    return out;
  };
  const summary = () => {
    if (cwds().length === 0) return "尚未放权任何项目目录。点右侧「项目目录」勾选要免审批的目录。";
    const names = cwds().map((p) => p.split("/").filter(Boolean).pop() ?? p);
    const shown = names.slice(0, 4).join("、");
    return `已放权目录：${shown}${names.length > 4 ? ` 等 ${names.length} 个` : ""}`;
  };

  return (
    <View
      testID={`trust-row-${t().name}`}
      class={`gap-3 rounded-2xl border px-4 py-3.5 transition-colors ${cwds().length > 0 ? "border-signal/35 bg-accent/45" : "border-border/55 bg-secondary/25"}`}
    >
      <View class="gap-1">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-small font-semibold text-foreground">{t().label}</Text>
          <Text class="text-caption text-faint" style={{ fontFamily: MONO }}>{t().name}</Text>
          <If when={cwds().length > 0}>
            <View class="rounded-full bg-accent px-2 py-0.5">
              <Text class="text-caption font-medium text-signal-ink">已放权 {cwds().length} 个目录</Text>
            </View>
          </If>
        </View>
        <Text class="text-caption leading-snug text-muted-foreground">
          按项目目录精确放权：只对勾选目录本身生效，子目录与其他目录里的编程任务（Claude Code / Codex / Kimi / DeepSeek）仍然每次问你。
        </Text>
      </View>

      <View class="flex-row items-center gap-3 rounded-xl bg-card/85 px-3.5 py-2.5">
        <Text class={`min-w-0 flex-1 truncate text-caption ${cwds().length > 0 ? "text-signal-ink" : "text-faint"}`}>{summary()}</Text>
        <Button
          testID="trust-code-expand"
          label={expanded() ? "收起目录" : `项目目录（${dirList().length}）`}
          variant="secondary"
          size="xs"
          onPress={() => expanded.set(!expanded())}
        />
      </View>

      <If when={expanded()}>
      <View class="gap-2" testID="trust-code-dirs">
        <Each of={dirList()} key={(d) => d.path}>
          {(d) => {
            const on = () => cwds().includes(d().path);
            const key = () => trustCwdTestKey(d().path);
            const confirmOpen = () => trustConfirmCwd() === d().path;
            const busy = () => trustSaving() === `code_agent:${d().path}`;
            return (
              <View class={`rounded-xl border px-3.5 py-2.5 ${confirmOpen() || on() ? "border-signal/25 bg-card" : "border-border/45 bg-card/80"}`}>
                <View class="flex-row items-center gap-3">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-small font-medium text-foreground">{d().name}</Text>
                    <Text class="truncate text-caption text-faint" style={{ fontFamily: MONO }}>{d().path}</Text>
                  </View>
                  <Switch
                    testID={`trust-cwd-toggle-${key()}`}
                    accessibilityLabel={on() ? `收回 ${d().name} 的编程任务免审批` : `开启 ${d().name} 的编程任务免审批`}
                    checked={on()}
                    onChange={() => requestCodeCwdToggle(d().path, on())}
                    class="shrink-0"
                    trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary"
                    thumbClass="size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]"
                    thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }}
                  />
                </View>

                <If when={confirmOpen()}>
                  <View class="mt-2.5 gap-2 rounded-lg border border-approval/35 bg-secondary/40 p-3" testID={`trust-cwd-card-${key()}`}>
                    <Text class="text-small font-semibold text-foreground">只对「{d().name}」开启编程任务免审批？</Text>
                    <Text class="text-caption leading-relaxed text-muted-foreground">
                      仅当调用的工作目录精确等于下面这个目录时才自动批准，其他目录与它的子目录仍然逐次问你：
                    </Text>
                    <Text class="text-caption text-signal-ink" style={{ fontFamily: MONO }}>{d().path}</Text>
                    <Text class="text-caption leading-relaxed text-faint">{t().warning}正在等审批的同目录任务也会立即接着跑。</Text>
                    <View class="flex-row items-center justify-end gap-2 pt-0.5">
                      <Button
                        testID={`trust-cwd-cancel-${key()}`}
                        label="再想想"
                        variant="ghost"
                        size="sm"
                        disabled={busy()}
                        onPress={() => cancelTrustConfirm()}
                      />
                      <Button
                        testID={`trust-cwd-confirm-${key()}`}
                        label={busy() ? "开启中…" : "确认放权"}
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
        <If when={dirList().length === 0}>
          <Text class="text-caption text-faint">本机暂未扫到可选的项目目录，稍后再打开准则页刷新。</Text>
        </If>
      </View>
      </If>
    </View>
  );
}

function TrustCandidateRow(props: { item: () => TrustCandidateDto; projects: () => Array<{ name: string; path: string }> }) {
  return (
    <If when={props.item().name === "code_agent"} else={<ToolTrustRow item={props.item} />}>
      <CodeDirTrustCard item={props.item} projects={props.projects} />
    </If>
  );
}

function GatewaySection(props: { policy: () => GatewayPolicyDto | null }) {
  const p = () => props.policy();
  const candidates = () => p()?.trust?.candidates ?? [];
  const enabledCount = () => p()?.trust?.autoApprove.length ?? 0;
  return (
    <SectionCard testID="gov-gateway" index="01" label="工具权限分级" note="默认逐项批准 · 放权需亲手确认">
      <If when={p() !== null}>
        <View class="gap-5">
          <View class="gap-4">
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={(p()?.tools ?? []).slice()} key={(t) => t.name}>
                {(t) => <ToolChip name={t().name} level={t().level} />}
              </Each>
            </View>
            <View class="gap-2 rounded-2xl bg-secondary/40 px-3.5 py-3">
              <Each of={Object.entries(p()?.levels ?? {}).slice()} key={(row) => row[0]}>
                {(row) => (
                  <View class="flex-row items-center gap-3">
                    <Text class={`w-6 text-caption font-semibold ${LEVEL_TEXT[row()[0]] ?? "text-foreground"}`} style={{ fontFamily: MONO }}>{row()[0]}</Text>
                    <Text class="min-w-0 flex-1 text-small leading-snug text-muted-foreground">{row()[1]}</Text>
                  </View>
                )}
              </Each>
            </View>
          </View>

          <View class="gap-3 border-t border-border/50 pt-4" testID="trust-section">
            <View class="flex-row items-center gap-3">
              <Text class="text-body font-semibold text-foreground">按工具免审批放权</Text>
              <View class="flex-1" />
              <Text class={`text-caption font-medium ${enabledCount() > 0 ? "text-signal-ink" : "text-faint"}`}>
                {enabledCount() > 0 ? `已放权 ${enabledCount()} 项` : "当前全部需要人工批准"}
              </Text>
            </View>
            <Text class="text-caption leading-relaxed text-muted-foreground">
              只有你亲手开启并确认的工具类型才会自动执行；其余工具一律逐次等你批准。放权设置保存在本机，重启服务依然有效。
            </Text>

            <If when={p()?.trust !== undefined}>
              <View class="gap-2.5">
                <Each of={candidates().slice()} key={(c) => c.name}>
                  {(c) => <TrustCandidateRow item={c} projects={() => p()?.trust?.projects ?? []} />}
                </Each>
              </View>
            </If>
            <If when={p()?.trust === undefined}>
              <Text class="text-small text-faint">当前连接的本地服务还没有放权接口，重启升级到最新服务后即可在这里逐项放权。</Text>
            </If>

            <If when={governanceError() !== null}>
              <Text testID="trust-error" class="text-small text-destructive">{governanceError() ?? ""}</Text>
            </If>
          </View>
        </View>
      </If>
      <If when={p() === null}>
        <Text class="text-small text-faint">正在读取权限配置；若一直空白，请确认本地服务已升级到当前版本。</Text>
      </If>
    </SectionCard>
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

function MemorySection(props: { data: () => MemoryDto | null }) {
  const entries = () => (props.data()?.entries ?? []).filter((e) => !e.revoked);
  const newFact = signal("");
  return (
    <SectionCard testID="gov-memory" index="02" label="长期规矩与记忆" note="落盘保存 · 撤销立即生效">
      <View class="mb-3 gap-2 rounded-xl border border-border/60 bg-background/60 p-3">
        <View class="flex-row items-center gap-2">
          <Input
            testID="memory-add-input"
            value={newFact()}
            onChange={({ value }) => newFact.set(value)}
            placeholder="记一条偏好或事实，比如：汇报默认用简体中文、控制在三段内"
            class="h-8 min-w-0 flex-1 bg-transparent text-small text-foreground placeholder:text-faint"
          />
          <Button
            testID="memory-add-submit"
            label={memoryAdding() ? "记下中…" : "记下"}
            size="sm"
            disabled={memoryAdding() || newFact().trim().length === 0}
            onPress={() => {
              void addMemoryFact(newFact()).then((ok) => {
                if (ok) newFact.set("");
              });
            }}
          />
        </View>
        <Text class="text-caption leading-snug text-faint">
          非「以后……」的长期背景/偏好写在这里，后续相关任务会自动回忆并注入上下文；卡号、密钥等敏感内容会被自动拦截。
        </Text>
      </View>
      <If when={entries().length > 0}>
        <View class="gap-1.5">
          <Each of={entries().slice()} key={(e) => e.key}>
            {(e) => (
              <View class="flex-row items-center gap-3 rounded-xl bg-secondary/35 px-3 py-2.5">
                <Text class="w-10 shrink-0 text-caption font-medium text-signal-ink">{TIER_LABEL[e().tier] ?? e().tier}</Text>
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-small font-medium leading-snug text-foreground">{e().value}</Text>
                  <Text class="truncate text-caption text-faint">
                    {e().key.startsWith("rule:") ? "长期规矩 · 每次开工都会带给对应专员" : `${ORIGIN_LABEL[e().origin] ?? e().origin} · ${e().source}`}
                  </Text>
                </View>
                <BaseButton
                  testID={`memory-revoke-${safeTestIdKey(e().key)}`}
                  accessibilityLabel={`撤销 ${e().value}`}
                  onPress={() => void revokeMemoryEntry(e().key)}
                  class="h-7 shrink-0 flex-row items-center rounded-lg border border-border/70 bg-card px-2.5 transition-colors hover:border-destructive/40"
                >
                  <Text class="text-caption font-medium text-muted-foreground">{memoryRevoking() === e().key ? "撤销中" : "撤销"}</Text>
                </BaseButton>
              </View>
            )}
          </Each>
        </View>
        <Text class="mt-3 text-caption leading-relaxed text-faint">
          长期规矩和专员档案里的是同一份真值：点「撤销」会同步从专员身上移除、停止注入，并记进下方执行记录。
        </Text>
      </If>
      <If when={entries().length === 0}>
        <Text class="text-small text-faint">还没有长期记忆或规矩。在上面直接记一条，或派活时说一句「以后……」。</Text>
      </If>
      <If when={governanceError() !== null}>
        <Text testID="gov-error" class="mt-2 text-small text-destructive">{governanceError() ?? ""}</Text>
      </If>
    </SectionCard>
  );
}

function AuditSection(props: { data: () => AuditDto | null }) {
  const events = () => (props.data()?.events ?? []).slice().reverse();
  return (
    <SectionCard testID="gov-audit" index="03" label="执行记录" note="只增不改 · 重启后仍保留">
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
    <View class="flex-row items-center gap-3.5 rounded-[20px] border border-border/50 bg-card px-5 py-4" style={{ boxShadow: SHADOW_CARD }}>
      <View class="size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10">
        <Icon name="terminal" class="size-[18px] tint-primary" />
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-small font-semibold text-foreground">编程引擎与 API 密钥</Text>
        <Text class="text-caption text-muted-foreground">默认引擎、工作目录与 DeepSeek / Kimi 密钥已收进设置弹窗统一管理</Text>
      </View>
      <Button testID="governance-open-settings" label="打开设置" variant="secondary" size="sm" onPress={() => openSettings("code")} />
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
  return (
    <View class="gap-2 rounded-[20px] border border-border/50 bg-card px-5 py-4" style={{ boxShadow: SHADOW_CARD }} testID="data-backup-card">
      <View class="flex-row items-center gap-3.5">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-small font-semibold text-foreground">任务与偏好数据备份</Text>
          <Text class="text-caption text-muted-foreground">生成 tar.gz 到下载目录的 SuperBot/backups，包含任务、规矩、记忆、自动化和设置；不含任何密钥。</Text>
        </View>
        <Button testID="data-backup-create" label={busy() ? "正在备份…" : "立即备份"} variant="secondary" size="sm" disabled={busy()} onPress={() => void run()} />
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

export function GovernancePanel() {
  const section = signal<"all" | "trust" | "memory" | "audit">("all");
  const show = (id: "trust" | "memory" | "audit") => section() === "all" || section() === id;
  effect(() => {
    void refreshGovernance();
  });
  return (
    <Scroll class="min-h-0 flex-1 bg-transparent" testID="governance-scroll">
      <View class="mx-auto w-full max-w-[880px] gap-4 px-8 pb-14 pt-5">
        <View class="mb-2 gap-2">
          <Text class="text-caption text-faint">权限记忆 · 放权、长期记忆、执行记录与备份</Text>
          <Text class="text-hero font-semibold tracking-[-0.03em] text-foreground">权限、记忆与备份</Text>
          <Text class="text-body leading-relaxed text-muted-foreground">
            哪些操作可以直接跑、哪些必须你点头，你定下的长期规矩，以及每一次派活和拍板的真实记录。
          </Text>
        </View>
        <If when={isCollabOwner()}>
          <View class="flex-row flex-wrap items-center gap-2 pb-1">
            <Each
              of={[
                { id: "all" as const, label: "全部" },
                { id: "trust" as const, label: "工具权限与放权" },
                { id: "memory" as const, label: "长期规矩与记忆" },
                { id: "audit" as const, label: "执行记录与备份" },
              ]}
              key={(x) => x.id}
            >
              {(x) => (
                <BaseButton
                  testID={`gov-view-${x().id}`}
                  onPress={() => section.set(x().id)}
                  class={`h-8 flex-row items-center rounded-full border px-3.5 transition-colors ${
                    section() === x().id
                      ? "border-primary bg-primary"
                      : "border-border/70 bg-card hover:bg-secondary"
                  }`}
                >
                  <Text class={`text-small font-medium ${section() === x().id ? "text-primary-foreground" : "text-foreground"}`}>
                    {x().label}
                  </Text>
                </BaseButton>
              )}
            </Each>
          </View>
        </If>
        <If when={!isCollabOwner()}>
          <View testID="governance-owner-only-hint" class="rounded-xl border border-border/60 bg-secondary/40 px-4 py-3">
            <Text class="text-small leading-relaxed text-muted-foreground">
              全量审计记录、长期记忆与全局放权仅空间负责人可查看和管理；你仍可浏览任务、认领跟进并添加协作备注。
            </Text>
          </View>
        </If>
        <If when={isCollabOwner()}>
          <If when={section() === "all" || section() === "memory"}>
            <MemorySection data={memoryData} />
          </If>
          <If when={show("trust")}>
            <GatewaySection policy={gatewayPolicy} />
          </If>
          <If when={section() === "all"}>
            <CoderEnginesEntry />
            <DataBackupCard />
          </If>
          <If when={show("audit")}>
            <If when={section() === "audit"}>
              <DataBackupCard />
            </If>
            <AuditSection data={auditData} />
          </If>
        </If>
      </View>
    </Scroll>
  );
}
