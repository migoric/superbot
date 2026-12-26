import { effect, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere";
import { Button } from "../../ui/button";
import { fetchAppSettings, patchAppSettings } from "../core/api";
import { isCollabOwner } from "../state/store";
import { routerConfig } from "../state/router-config";
import { RouterModelCard } from "./code-tab";
import { McpReverseCard, McpServersCard } from "./mcp-cards";

function MemberModelCard() {
  const cfg = () => routerConfig();
  return (
    <View testID="model-member-readonly" class="gap-3 rounded-[20px] border border-border/60 bg-card p-5" style={{ boxShadow: SHADOW_CARD }}>
      <Text class="text-body font-semibold text-foreground">当前主模型（只读）</Text>
      <If when={cfg()} else={<Text class="text-small text-muted-foreground">正在读取模型配置…</Text>}>
        <View class="gap-1.5 rounded-xl bg-secondary/40 p-3.5">
          <Text class="text-small text-foreground">模型：{cfg()?.model || "未配置"}</Text>
          <Text class="text-caption text-muted-foreground">接口地址：{cfg()?.baseUrl || "默认"}</Text>
          <Text class="text-caption text-faint">密钥：{cfg()?.preview ?? "未配置"}（{cfg()?.sourceLabel ?? "本机配置"}）</Text>
        </View>
      </If>
      <Text class="text-caption leading-relaxed text-muted-foreground">
        主模型接口与 API 密钥仅空间负责人可修改，密钥不会下发给成员。如需更换模型或排查连接问题，请联系负责人。
      </Text>
    </View>
  );
}


function UtilityGuardCard() {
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
      .then(() => msg.set("已保存 ✓ 新派任务立即生效"))
      .catch((e) => msg.set(e instanceof Error && e.message ? e.message : "保存失败"))
      .finally(() => saving.set(false));
  };
  return (
    <View testID="utility-guard-card" class="gap-3 rounded-[20px] border border-border/60 bg-card p-5" style={{ boxShadow: SHADOW_CARD }}>
      <View class="gap-1">
        <Text class="text-body font-semibold text-foreground">后台轻量模型与 token 硬顶</Text>
        <Text class="text-caption leading-relaxed text-muted-foreground">
          经验提炼、手艺蒸馏等后台活可用便宜的 Utility Model（留空时后台自动任务走零 token 规则降级，不偷花主模型钱）。单次任务累计 token 硬顶（含所有子代理）默认交互 50 万 / 自动化 40 万。
        </Text>
      </View>
      <View class="gap-1.5">
        <Text class="text-caption text-muted-foreground">后台轻量模型名（如 kimi-k2.5-flash / deepseek-chat，可留空）</Text>
        <Input
          testID="utility-model-input"
          value={utilModel()}
          onChange={({ value }) => utilModel.set(value)}
          placeholder="留空 = 后台自动任务不额外调用模型"
          class="h-9 rounded-xl border border-border/70 bg-background px-3 text-small text-foreground placeholder:text-faint"
        />
      </View>
      <View class="gap-1.5">
        <Text class="text-caption text-muted-foreground">单次任务 token 上限（填 0 或留空恢复默认 50 万）</Text>
        <Input
          testID="max-run-tokens-input"
          value={maxTokens()}
          onChange={({ value }) => maxTokens.set(value)}
          placeholder="500000"
          class="h-9 rounded-xl border border-border/70 bg-background px-3 text-small text-foreground placeholder:text-faint"
        />
      </View>
      <View class="flex-row items-center justify-between">
        <Text testID="utility-save-msg" class="min-w-0 flex-1 text-caption text-signal-ink">{msg() ?? ""}</Text>
        <Button testID="utility-save-btn" label={saving() ? "保存中…" : "保存"} size="sm" disabled={saving()} onPress={save} />
      </View>
    </View>
  );
}

/** 「模型」独立页签：所有角色都能看懂当前大脑；负责人可改，成员只读不撞墙 */
export function ModelTab() {
  return (
    <View class="gap-4 px-6 py-5">
      <If when={isCollabOwner()} else={<MemberModelCard />}>
        <RouterModelCard />
        <UtilityGuardCard />
        <McpServersCard />
        <McpReverseCard />
      </If>
    </View>
  );
}
