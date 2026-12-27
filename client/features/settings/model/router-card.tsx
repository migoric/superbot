import { effect, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { MONO } from "../../../ui/foundation/type";
import { GroupSection, ROW_INPUT, Segmented, SettingRow, SettingsButton as Button } from "../shared";
import {
  applyDiscoveredCandidate,
  clearSavedRouterConfig,
  discoverApplyingId,
  discoveredCandidates,
  discoverLoading,
  loadDiscoveredModels,
  loadRouterModels,
  refreshRouterConfig,
  routerBaseUrlInput,
  routerConfig,
  routerConfigError,
  routerConfigMessage,
  routerConfigSaving,
  routerFallbackInput,
  routerKeyInput,
  routerModelInput,
  routerProtocolInput,
  routerModels,
  routerModelsLoading,
  submitRouterConfig,
} from "../../state/settings/router-config";

/** 模型服务配置卡 + 本机配置自动发现分组（原生 macOS 分组行布局） */
export function RouterModelCard() {
  effect(() => {
    // 放到宏任务里执行，避免 loadDiscoveredModels 读取 discoverLoading 被 effect 追踪成反复重跑
    const timer = setTimeout(() => {
      void refreshRouterConfig();
      void loadDiscoveredModels(false);
    }, 0);
    return () => clearTimeout(timer);
  });
  const config = () => routerConfig();
  const normUrl = (u?: string) => (u ?? "").trim().replace(/\/+$/, "");
  const setProtocol = (p: "anthropic" | "openai") => {
    if (routerProtocolInput() === p) return;
    routerProtocolInput.set(p);
    routerModels.set([]);
    if (p === "openai") {
      if (!routerBaseUrlInput().trim() || /api\.anthropic\.com/i.test(routerBaseUrlInput())) {
        routerBaseUrlInput.set("http://127.0.0.1:1234");
      }
    } else if (/127\.0\.0\.1:1234/.test(routerBaseUrlInput())) {
      routerBaseUrlInput.set("https://api.anthropic.com");
    }
  };

  return (
    <>
      <GroupSection
        title="主模型服务"
        cardTestID="router-model-card"
        action={
          <View class="flex-row items-center gap-1.5">
            <View class={`size-1.5 rounded-full ${config()?.configured ? "bg-done" : "bg-approval"}`} />
            <Text class="text-caption text-muted-foreground">{config()?.configured ? `已配置 ${config()?.preview ?? ""}` : "尚未配置"}</Text>
          </View>
        }
      >
        <SettingRow
          divider={false}
          label="接口协议"
          ctrl={
            <Segmented
              items={[
                { id: "anthropic", label: "Anthropic", testID: "router-proto-anthropic" },
                { id: "openai", label: "OpenAI 兼容", testID: "router-proto-openai" },
              ]}
              selected={routerProtocolInput()}
              onSelect={(id) => setProtocol(id === "openai" ? "openai" : "anthropic")}
            />
          }
        />
        <SettingRow
          label="API Key"
          titleSuffix={
            <If when={config()?.configured}>
              <View class="rounded bg-primary/10 px-1.5 py-0.5">
                <Text class="text-caption text-primary">已保存</Text>
              </View>
            </If>
          }
          ctrl={
            <Input
              testID="router-key-input"
              masked
              value={routerKeyInput()}
              onChange={({ value }) => routerKeyInput.set(value)}
              placeholder={config()?.configured ? "留空沿用当前密钥" : routerProtocolInput() === "openai" ? "本机服务可免密钥" : "粘贴 API Key"}
              autoComplete="off"
              class={`${ROW_INPUT} w-[250px]`}
            />
          }
        />
        <SettingRow
          label="主模型"
          ctrl={
            <>
              <Input testID="router-model-input" value={routerModelInput()} onChange={({ value }) => routerModelInput.set(value)} class={`${ROW_INPUT} w-[210px]`} />
              <Button
                testID="router-fetch-models"
                label={routerModelsLoading() ? "读取中…" : "选择模型"}
                variant="secondary"
                size="sm"
                disabled={routerModelsLoading()}
                onPress={() => void loadRouterModels()}
              />
            </>
          }
        />
        <If when={routerModels().length > 0}>
          <View class="border-t border-border/40 bg-secondary/30 px-3.5 py-2" testID="router-models-list">
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={routerModels().slice(0, 16)} key={(m) => m}>
                {(m, i) => (
                  <BaseButton
                    testID={`router-model-chip-${i()}`}
                    onPress={() => routerModelInput.set(m())}
                    class={`h-6 flex-row items-center gap-1 rounded-[5px] border px-2 ${
                      routerModelInput() === m() ? "border-primary/40 bg-primary/10" : "border-border/70 bg-card hover:bg-secondary"
                    }`}
                  >
                    <Text class="text-caption text-foreground">{m()}</Text>
                  </BaseButton>
                )}
              </Each>
            </View>
          </View>
        </If>
        <SettingRow
          label="备用模型"
          tip="主模型限流或失败时自动切换；多个模型用英文逗号分隔"
          ctrl={
            <Input
              testID="router-fallback-input"
              value={routerFallbackInput()}
              onChange={({ value }) => routerFallbackInput.set(value)}
              placeholder="可选，多个用逗号分隔"
              class={`${ROW_INPUT} w-[220px]`}
            />
          }
        />
        <SettingRow
          label="接口地址"
          ctrl={
            <Input
              testID="router-baseurl-input"
              value={routerBaseUrlInput()}
              onChange={({ value }) => routerBaseUrlInput.set(value)}
              placeholder={routerProtocolInput() === "openai" ? "http://127.0.0.1:1234 或 https://api.openai.com/v1" : "https://api.anthropic.com"}
              autoComplete="off"
              class={`${ROW_INPUT} w-[260px]`}
              style={{ fontFamily: MONO }}
            />
          }
        />
        <SettingRow
          label="连接与保存"
          ctrl={
            <>
              <If when={config()?.source === "saved"}>
                <Button testID="router-config-clear" label="清除界面配置" variant="ghost" size="sm" disabled={routerConfigSaving()} onPress={() => void clearSavedRouterConfig()} />
              </If>
              <Button
                testID="router-config-save"
                label={routerConfigSaving() ? "正在测试…" : "测试并保存"}
                variant="primary"
                size="sm"
                disabled={routerConfigSaving()}
                onPress={() => void submitRouterConfig()}
              />
            </>
          }
        />
        <If when={routerConfigError() !== null}>
          <View class="border-t border-border/40 px-3.5 py-2">
            <Text testID="router-config-error" class="text-caption leading-snug text-destructive">{routerConfigError() ?? ""}</Text>
          </View>
        </If>
        <If when={routerConfigMessage() !== null}>
          <View class="border-t border-border/40 px-3.5 py-2">
            <Text testID="router-config-message" class="text-caption text-done">{routerConfigMessage() ?? ""}</Text>
          </View>
        </If>
      </GroupSection>

      <GroupSection
        title="本机配置发现"
        action={
          <Button
            testID="router-discover-refresh"
            label={discoverLoading() ? "扫描中…" : "重新扫描"}
            variant="ghost"
            size="xs"
            disabled={discoverLoading() || discoverApplyingId() !== null}
            onPress={() => void loadDiscoveredModels(true)}
          />
        }
      >
        <If when={discoveredCandidates().length === 0 && !discoverLoading()}>
          <View class="px-3.5 py-2.5">
            <Text testID="router-discover-empty" class="text-caption text-muted-foreground">暂未发现可用配置，可在上方手动填写。</Text>
          </View>
        </If>
        <Each of={discoveredCandidates()} key={(c) => c.id}>
          {(c, idx) => (
            <View testID={`router-discovered-${c().id}`} class={`gap-1.5 px-3.5 py-2 ${idx() === 0 ? "" : "border-t border-border/40"}`}>
              <View class="flex-row items-center justify-between gap-3">
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-small text-foreground">{c().label}</Text>
                  <Text class="text-caption text-muted-foreground">
                    {c().hasKey ? `${c().origin} · ${c().model} · 密钥 ${c().keyPreview ?? ""}` : `${c().origin} · ${c().model} · 无密钥`}
                  </Text>
                </View>
                <View class="shrink-0 flex-row items-center gap-2">
                  <If when={normUrl(c().baseUrl) === normUrl(config()?.baseUrl)}>
                    <View class="flex-row items-center gap-1">
                      <View class="size-1.5 rounded-full bg-done" />
                      <Text testID={`router-current-${c().id}`} class="text-small text-done">当前使用</Text>
                    </View>
                  </If>
                  <If when={normUrl(c().baseUrl) !== normUrl(config()?.baseUrl) && c().usableForRouter}>
                    <Button
                      testID={`router-apply-${c().id}`}
                      label={discoverApplyingId() === c().id ? "测试中…" : "使用"}
                      variant="secondary"
                      size="sm"
                      disabled={discoverApplyingId() !== null}
                      onPress={() => void applyDiscoveredCandidate(c().id)}
                    />
                  </If>
                </View>
              </View>
              <If when={!c().usableForRouter && !!c().note}>
                <Text class="text-caption leading-snug text-muted-foreground">{c().note ?? ""}</Text>
              </If>
            </View>
          )}
        </Each>
      </GroupSection>
    </>
  );
}
