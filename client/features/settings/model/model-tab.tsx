import { effect, signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Icon } from "../../../ui/icon";
import { GroupSection, ROW_INPUT, SettingRow, SettingsButton as Button } from "../shared";
import { fetchAppSettings, fetchMcpOverview, patchAppSettings } from "../../core/api/client";
import { isCollabOwner } from "../../state/store";
import { routerConfig } from "../../state/settings/router-config";
import { RouterModelCard } from "./router-card";
import { McpReverseCard, McpServersCard } from "./mcp-cards";

function MemberModelCard() {
  const cfg = () => routerConfig();
  return (
    <GroupSection title="主模型服务" cardTestID="model-member-readonly" action={<Text class="text-caption text-muted-foreground">仅负责人可修改</Text>}>
      <If when={cfg()} else={<View class="px-3.5 py-3"><Text class="text-small text-muted-foreground">正在读取模型配置…</Text></View>}>
        <SettingRow divider={false} label="当前主模型" ctrl={<Text class="text-small text-foreground">{cfg()?.model || "未配置"}</Text>} />
        <SettingRow label="接口地址" ctrl={<Text class="max-w-[280px] truncate text-small text-muted-foreground">{cfg()?.baseUrl || "默认"}</Text>} />
        <SettingRow label="密钥与来源" ctrl={<Text class="text-small text-muted-foreground">{cfg()?.preview ?? "未配置"} · {cfg()?.sourceLabel ?? "本机配置"}</Text>} />
      </If>
    </GroupSection>
  );
}

export function ModelTab() {
  const mcpOpen = signal(false);
  const mcpCount = signal<number | null>(null);
  const loadMcpCount = () => {
    void fetchMcpOverview(false)
      .then((o) => mcpCount.set(o.servers.filter((s) => s.enabled).length))
      .catch(() => mcpCount.set(null));
  };
  effect(() => {
    const timer = setTimeout(loadMcpCount, 0);
    return () => clearTimeout(timer);
  });

  const utilModel = signal("");
  const maxTokens = signal("");
  const saving = signal(false);
  const msg = signal<string | null>(null);
  let loaded = false;
  effect(() => {
    if (loaded) return;
    loaded = true;
    void fetchAppSettings().then((s) => {
      utilModel.set(s.utilityModel ?? "");
      maxTokens.set(s.maxRunTokens && s.maxRunTokens > 0 ? String(s.maxRunTokens) : "");
    }).catch(() => undefined);
  });
  const save = () => {
    if (saving()) return;
    saving.set(true);
    msg.set(null);
    const raw = maxTokens().trim();
    const n = raw ? Number(raw) : 0;
    void patchAppSettings({ utilityModel: utilModel().trim(), maxRunTokens: Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0 })
      .then(() => msg.set("已保存 ✓"))
      .catch((e) => msg.set(e instanceof Error && e.message ? e.message : "保存失败"))
      .finally(() => saving.set(false));
  };

  return (
    <View class="gap-3.5 px-5 py-4">
      <If when={mcpOpen()}>
        <View class="gap-3">
          <View class="flex-row items-center gap-2">
            <BaseButton
              testID="mcp-back-btn"
              onPress={() => { mcpOpen.set(false); loadMcpCount(); }}
              class="h-7 flex-row items-center gap-1 rounded-md px-2 transition-colors hover:bg-secondary"
            >
              <Icon name="breeze-chevron-left" class="size-3.5 tint-muted-foreground" />
              <Text class="text-small font-medium text-foreground">返回模型设置</Text>
            </BaseButton>
            <Text class="text-caption text-muted-foreground">MCP 连接器管理</Text>
          </View>
          <McpServersCard />
        </View>
      </If>
      <If when={!mcpOpen()}>
        <If when={isCollabOwner()} else={<MemberModelCard />}>
          <RouterModelCard />
          <GroupSection
            title="后台模型与工具扩展"
            cardTestID="utility-guard-card"
            action={
              <View class="flex-row items-center gap-2">
                {msg() ? <Text testID="utility-save-msg" class="text-caption text-signal-ink">{msg()}</Text> : null}
                <Button testID="utility-save-btn" label={saving() ? "保存中…" : "保存"} variant="secondary" size="xs" disabled={saving()} onPress={save} />
              </View>
            }
          >
            <SettingRow
              divider={false}
              label="后台整理模型"
              tip="用于后台记忆提炼；留空则只走规则，不额外花模型费用"
              ctrl={
                <Input
                  testID="utility-model-input"
                  value={utilModel()}
                  onChange={({ value }) => utilModel.set(value)}
                  placeholder="可选，如 kimi-k2.5-flash"
                  class={`${ROW_INPUT} w-[220px]`}
                />
              }
            />
            <SettingRow
              label="单次任务 Token 上限"
              tip="含所有子任务，超出后自动停止以防跑飞"
              ctrl={
                <Input
                  testID="max-run-tokens-input"
                  value={maxTokens()}
                  onChange={({ value }) => maxTokens.set(value)}
                  placeholder="默认 500000"
                  class={`${ROW_INPUT} w-[130px]`}
                />
              }
            />
            <SettingRow
              testID="mcp-entry-row"
              label="外部工具（MCP）"
              ctrl={
                <>
                  {mcpCount() !== null ? <Text class="text-caption text-muted-foreground">{mcpCount() === 0 ? "未接入" : `已连接 ${mcpCount()} 个`}</Text> : null}
                  <Button testID="mcp-open-btn" label="管理…" variant="secondary" size="sm" onPress={() => mcpOpen.set(true)} />
                </>
              }
            />
            <McpReverseCard />
          </GroupSection>
        </If>
      </If>
    </View>
  );
}
