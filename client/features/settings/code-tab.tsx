import { effect, signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { MONO } from "../../ui/foundation/type";
import { settingsHydrated, closeCoderKeyDialog, coderCredentials, coderKeyBaseUrl, coderKeyDialogEngine, coderKeyError, coderKeyInput, coderKeyModel, coderKeySaving, coderKeyClearing, coders, codeCwd, codeDefaultsError, codeDefaultsSaving, codeEngine, codeMode, codeSummaryLabel, openCoderKeyDialog, projectOptions, removeCoderKey, resetCodeDefaults, setCodeCwd, setCodeEngine, setCodeMode, submitCoderKey } from "../state/store";
import { FIELD, ENGINES, ENGINE_FALLBACK, ChoiceChip } from "./shared";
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
} from "../state/router-config";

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
  const candidateModelPick = signal<Record<string, string>>({});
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
    <View class="gap-4 rounded-[20px] border border-border/60 bg-card p-5" style={{ boxShadow: SHADOW_CARD }} testID="router-model-card">
      <View class="gap-1">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-body font-semibold text-foreground">主模型与派活大脑</Text>
          <View class={`size-2 rounded-full ${config()?.configured ? "bg-done" : "bg-approval"}`} />
          <Text class="text-caption text-muted-foreground">{config()?.configured ? `已配置 ${config()?.preview ?? ""}` : "尚未配置"}</Text>
          <If when={config()?.sourceLabel != null}>
            <Text class="text-caption text-faint">· {config()?.sourceLabel}</Text>
          </If>
        </View>
        <Text class="text-caption leading-relaxed text-muted-foreground">
          负责理解你的一句话并分派专员。支持 Anthropic 与 OpenAI 兼容接口（含本机 LM Studio / Ollama / vLLM）；保存前会真实测试，失败不会覆盖当前可用配置。
        </Text>
      </View>
      <View class="gap-1.5">
        <Text class="text-small font-medium text-foreground">接口协议</Text>
        <View class="flex-row flex-wrap items-center gap-2">
          <ChoiceChip testID="router-proto-anthropic" label="Anthropic（/v1/messages）" on={routerProtocolInput() === "anthropic"} onPress={() => setProtocol("anthropic")} />
          <ChoiceChip testID="router-proto-openai" label="OpenAI 兼容（/v1/chat/completions）" on={routerProtocolInput() === "openai"} onPress={() => setProtocol("openai")} />
        </View>
        <If when={routerProtocolInput() === "openai"}>
          <Text class="text-caption text-muted-foreground">本机回环地址（127.0.0.1 / localhost）的 OpenAI 服务可免 API Key；本地模型按 0 成本计入价格表，预算仍由 token 硬顶兜底。</Text>
        </If>
      </View>
      <View class="gap-1.5">
        <Text class="text-small font-medium text-foreground">API Key</Text>
        <Input
          testID="router-key-input"
          masked
          value={routerKeyInput()}
          onChange={({ value }) => routerKeyInput.set(value)}
          placeholder={config()?.configured ? "留空沿用当前密钥" : routerProtocolInput() === "openai" ? "本机服务可留空免密钥；云端粘贴 API Key" : "粘贴主模型 API Key"}
          autoComplete="off"
          class={FIELD}
        />
      </View>
      <View class="w-full flex-row items-start gap-3">
        <View class="min-w-0 flex-1 gap-1.5">
          <View class="h-7 w-full flex-row items-center justify-between gap-2">
            <Text class="shrink-0 text-small font-medium text-foreground">主模型</Text>
            <Button
              testID="router-fetch-models"
              label={routerModelsLoading() ? "读取中…" : "读取模型"}
              variant="ghost"
              size="sm"
              class="shrink-0"
              disabled={routerModelsLoading()}
              onPress={() => void loadRouterModels()}
            />
          </View>
          <Input testID="router-model-input" value={routerModelInput()} onChange={({ value }) => routerModelInput.set(value)} class={FIELD} />
        </View>
        <View class="min-w-0 flex-1 gap-1.5">
          <View class="h-7 w-full flex-row items-center">
            <Text class="shrink-0 text-small font-medium text-foreground">备用模型（逗号分隔）</Text>
          </View>
          <Input testID="router-fallback-input" value={routerFallbackInput()} onChange={({ value }) => routerFallbackInput.set(value)} placeholder="限流或网关失败时自动切换" class={FIELD} />
        </View>
      </View>
      <If when={routerModels().length > 0}>
        <View class="flex-row flex-wrap items-center gap-2" testID="router-models-list">
          <Each of={routerModels()} key={(m) => m}>
            {(m, i) => (
              <ChoiceChip
                testID={`router-model-chip-${i()}`}
                label={m()}
                on={routerModelInput() === m()}
                onPress={() => routerModelInput.set(m())}
              />
            )}
          </Each>
        </View>
      </If>
      <View class="gap-1.5">
        <Text class="text-small font-medium text-foreground">{routerProtocolInput() === "openai" ? "OpenAI 兼容接口地址（根地址或 /v1 均可）" : "Anthropic 兼容接口地址"}</Text>
        <Input
          testID="router-baseurl-input"
          value={routerBaseUrlInput()}
          onChange={({ value }) => routerBaseUrlInput.set(value)}
          placeholder="https://api.anthropic.com"
          autoComplete="off"
          class={FIELD}
        />
      </View>

      <View class="gap-2.5 rounded-2xl border border-border/50 bg-secondary/30 p-3.5" testID="router-discover-section">
        <View class="flex-row items-center justify-between gap-2">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-small font-semibold text-foreground">本机配置自动发现</Text>
            <Text class="text-caption leading-relaxed text-muted-foreground">
              自动读取环境变量、Claude Code 配置、shell 配置文件与本地模型服务；未手动保存时启动会自动采用可用配置，密钥不离开本机服务。
            </Text>
          </View>
          <Button
            testID="router-discover-refresh"
            label={discoverLoading() ? "扫描中…" : "重新扫描"}
            variant="ghost"
            size="sm"
            disabled={discoverLoading() || discoverApplyingId() !== null}
            onPress={() => void loadDiscoveredModels(true)}
          />
        </View>
        <If when={discoveredCandidates().length === 0 && !discoverLoading()}>
          <Text testID="router-discover-empty" class="text-caption text-faint">
            暂未发现可用的模型配置。可手动填写上方地址与 API Key，或在本地启动 Ollama / claude-code-router。
          </Text>
        </If>
        <Each of={discoveredCandidates()} key={(c) => c.id}>
          {(c) => (
            <View
              testID={`router-discovered-${c().id}`}
              class="gap-2 rounded-xl border border-border/40 bg-background/70 p-3"
            >
              <View class="flex-row items-center justify-between gap-3">
                <View class="min-w-0 flex-1 gap-0.5">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-small font-medium text-foreground">{c().label}</Text>
                    <Text class="text-caption text-faint">{c().protocol === "openai" ? "OpenAI 协议" : c().protocol === "anthropic" ? "Anthropic" : ""}</Text>
                    <Text class="text-caption text-faint">
                      {c().hasKey ? `密钥 ${c().keyPreview ?? ""}` : (c().keyPreview ?? "未检测到密钥")}
                    </Text>
                  </View>
                  <Text class="text-caption text-muted-foreground">{c().origin}</Text>
                  <Text class="text-caption text-faint">{c().baseUrl} · {c().model}</Text>
                </View>
                <If when={normUrl(c().baseUrl) === normUrl(config()?.baseUrl)}>
                  <Text testID={`router-current-${c().id}`} class="shrink-0 text-caption text-done">当前使用</Text>
                </If>
                <If when={normUrl(c().baseUrl) !== normUrl(config()?.baseUrl) && c().usableForRouter}>
                  <Button
                    testID={`router-apply-${c().id}`}
                    label={discoverApplyingId() === c().id ? "测试中…" : "使用"}
                    variant="secondary"
                    size="sm"
                    disabled={discoverApplyingId() !== null}
                    onPress={() => void applyDiscoveredCandidate(c().id, candidateModelPick()[c().id])}
                  />
                </If>
              </View>
              <If when={c().models && c().models!.length > 1}>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Each of={c().models!.slice(0, 6)} key={(m) => m}>
                    {(m) => (
                      <ChoiceChip
                        testID={`router-candidate-model-${c().id}-${m()}`}
                        label={m().length > 24 ? `${m().slice(0, 24)}…` : m()}
                        on={(candidateModelPick()[c().id] ?? c().model) === m()}
                        onPress={() => candidateModelPick.set({ ...candidateModelPick(), [c().id]: m() })}
                      />
                    )}
                  </Each>
                </View>
              </If>
              <If when={!c().usableForRouter && c().note}>
                <Text class="text-caption leading-relaxed text-muted-foreground">{c().note}</Text>
              </If>
            </View>
          )}
        </Each>
      </View>
      <If when={routerConfigError() !== null}>
        <Text testID="router-config-error" class="text-small leading-relaxed text-destructive">{routerConfigError() ?? ""}</Text>
      </If>
      <If when={routerConfigMessage() !== null}>
        <Text testID="router-config-message" class="text-small text-done">{routerConfigMessage() ?? ""}</Text>
      </If>
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-caption text-faint">密钥保存在本机 router-config.json（0600），接口只回显尾号；保存后无需重启。</Text>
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
      </View>
    </View>
  );
}

function CodeDefaultsCard() {
  const selectedCwdPath = () => projectOptions().find((p) => p.path === codeCwd())?.path ?? codeCwd();
  return (
    <View
      testID="code-options-panel"
      class="gap-4 rounded-[20px] border border-border/60 bg-card p-5"
      style={{ boxShadow: SHADOW_CARD }}
    >
      <View class="flex-row items-center gap-3 border-b border-border/60 pb-3.5">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-body font-semibold text-foreground">默认编程参数</Text>
          <Text class="text-caption text-muted-foreground">自动保存，重开 App 沿用；中枢仍按任务内容与放权规则执行</Text>
        </View>
        <Text class={`shrink-0 text-caption ${codeDefaultsError() !== null ? "font-medium text-destructive" : "text-faint"}`}>
          {codeDefaultsSaving() ? "保存中…" : codeDefaultsError() !== null ? "保存失败" : settingsHydrated() ? "已自动保存" : "读取中…"}
        </Text>
        <If when={codeSummaryLabel() !== null}>
          <BaseButton
            testID="code-reset-defaults"
            onPress={resetCodeDefaults}
            class="flex-row items-center justify-center h-7 shrink-0 rounded-lg px-2.5 transition-colors hover:bg-secondary"
          >
            <Text class="text-caption font-medium text-muted-foreground">恢复默认</Text>
          </BaseButton>
        </If>
      </View>

      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="w-[72px] shrink-0 text-small font-medium text-foreground">默认引擎</Text>
        <Each of={ENGINES} key={(e) => e.id}>
          {(e) => (
            <ChoiceChip
              testID={`code-engine-${e().id}`}
              label={e().label}
              on={codeEngine() === e().id}
              onPress={() => setCodeEngine(e().id)}
            />
          )}
        </Each>
      </View>

      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="w-[72px] shrink-0 text-small font-medium text-foreground">默认模式</Text>
        <ChoiceChip testID="code-mode-edit" label="直接改" on={codeMode() === "edit"} onPress={() => setCodeMode("edit")} />
        <ChoiceChip testID="code-mode-plan" label="只读方案" on={codeMode() === "plan"} onPress={() => setCodeMode("plan")} />
        <Text class="text-caption text-faint">只读方案只给分析建议，不改文件</Text>
      </View>

      <View class="gap-2.5 border-t border-border/50 pt-3.5">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="w-[72px] shrink-0 text-small font-medium text-foreground">默认目录</Text>
          <ChoiceChip testID="code-cwd-auto" label="自动选目录" on={codeCwd() === ""} onPress={() => setCodeCwd("")} />
          <Each of={projectOptions().slice(0, 12)} key={(p) => p.path}>
            {(p, i) => (
              <ChoiceChip
                testID={`code-cwd-${i()}`}
                label={p().name}
                on={codeCwd() === p().path}
                onPress={() => setCodeCwd(p().path)}
              />
            )}
          </Each>
        </View>
        <If when={codeDefaultsError() !== null}>
          <Text testID="code-defaults-error" class="text-caption text-destructive">{codeDefaultsError() ?? ""}</Text>
        </If>
        <If when={codeCwd() !== ""}>
          <Text class="pl-[80px] truncate text-caption text-faint" style={{ fontFamily: MONO }}>
            {selectedCwdPath()}
          </Text>
        </If>
      </View>
    </View>
  );
}

function EngineList() {
  const rows = () => {
    const list = coders();
    return ENGINE_FALLBACK.map((fb) => {
      const found = list.find((c) => c.id === fb.id);
      return { id: fb.id, label: found?.label ?? fb.label, kind: found?.kind ?? fb.kind, model: found?.model ?? null, ready: found?.ready ?? false, note: found?.note ?? null };
    });
  };
  const credFor = (id: string) => {
    if (id !== "kimi" && id !== "deepseek") return null;
    return coderCredentials()?.[id] ?? null;
  };
  const readyCount = () => rows().filter((r) => r.ready).length;

  return (
    <View class="gap-3 rounded-[20px] border border-border/60 bg-card p-5" style={{ boxShadow: SHADOW_CARD }} testID="coder-engines-card">
      <View class="flex-row items-baseline gap-2.5">
        <Text class="text-body font-semibold text-foreground">引擎与密钥</Text>
        <Text class="text-caption text-faint">{`${readyCount()} 个就绪`}</Text>
        <View class="flex-1" />
        <Text class="text-caption text-muted-foreground">CLI 走本机订阅 · API 用密钥即时启用</Text>
      </View>
      <View class="gap-2.5">
        <Each of={rows()} key={(r) => r.id}>
          {(r) => {
            const cred = () => credFor(r().id);
            const isApi = () => r().kind === "api";
            return (
              <View class="gap-2 rounded-2xl border border-border/60 bg-background/40 px-4 py-3" testID={`coder-row-${r().id}`}>
                <View class="flex-row items-center gap-2.5">
                  <View class={`size-2 shrink-0 rounded-full ${r().ready ? "bg-done" : "bg-border"}`} />
                  <Text class="text-small font-semibold text-foreground">{r().label}</Text>
                  <View class="rounded-md bg-secondary/80 px-1.5 py-0.5">
                    <Text class="text-caption text-muted-foreground">{isApi() ? "内置 Agent" : "本机 CLI"}</Text>
                  </View>
                  <If when={r().model !== null}>
                    <Text class="text-caption text-faint" style={{ fontFamily: MONO }}>{r().model ?? ""}</Text>
                  </If>
                  <View class="flex-1" />
                  {r().ready ? <Text class="text-caption font-medium text-done">已就绪</Text> : null}
                  {isApi() ? (
                    <Button
                      testID={`coder-key-open-${r().id}`}
                      label={cred()?.source === "saved" ? "更换密钥" : "配置密钥"}
                      variant="secondary"
                      size="sm"
                      onPress={() => openCoderKeyDialog(r().id as "deepseek" | "kimi")}
                    />
                  ) : null}
                  {cred()?.source === "saved" ? (
                    <Button
                      testID={`coder-key-clear-${r().id}`}
                      label={coderKeyClearing() === r().id ? "清除中…" : "清除"}
                      variant="ghost"
                      size="sm"
                      disabled={coderKeyClearing() !== null}
                      onPress={() => void removeCoderKey(r().id as "deepseek" | "kimi")}
                    />
                  ) : null}
                </View>
                <Text class="pl-[18px] text-caption leading-relaxed text-muted-foreground">
                  {cred()?.source === "saved"
                    ? `本机已存密钥 ${cred()?.preview ?? ""} · 对所有指定该引擎的编程任务立即生效`
                    : cred()?.source === "env"
                      ? `使用环境变量密钥 ${cred()?.preview ?? ""} · 保存界面密钥可覆盖，清除后自动回退`
                      : r().ready
                        ? "本机已安装并登录，直接调用你的订阅额度"
                        : r().note ?? (isApi() ? "未配置 API Key，点右侧「配置密钥」即可启用（无需安装 CLI）" : "未就绪")}
                </Text>
              </View>
            );
          }}
        </Each>
      </View>
      <If when={coderKeyError() !== null && coderKeyDialogEngine() === null}>
        <Text testID="coder-key-card-error" class="text-small text-destructive">{coderKeyError() ?? ""}</Text>
      </If>
    </View>
  );
}

function KeyEditor() {
  const engine = () => coderKeyDialogEngine();
  const isDeepSeek = () => engine() === "deepseek";
  const title = () => (isDeepSeek() ? "配置 DeepSeek 密钥" : "配置 Kimi Code 密钥");
  const cred = () => {
    const e = engine();
    return e ? coderCredentials()?.[e] ?? null : null;
  };
  return (
    <View class="w-full gap-4 rounded-[20px] border border-border/60 bg-card p-5" style={{ boxShadow: SHADOW_CARD }}>
      <View class="gap-2">
        <BaseButton
          testID="coder-key-back"
          onPress={closeCoderKeyDialog}
          class="justify-center h-7 self-start flex-row items-center gap-1 rounded-lg px-2 transition-colors hover:bg-secondary"
        >
          <Icon name="breeze-chevron-left" class="size-3.5 tint-muted-foreground" />
          <Text class="text-caption font-medium text-muted-foreground">返回引擎设置</Text>
        </BaseButton>
        <Text class="text-title font-semibold tracking-[-0.02em] text-foreground">{title()}</Text>
        <Text class="text-small leading-relaxed text-muted-foreground">
          密钥只保存在本机 coder-keys.json（0600 权限），界面和接口只回显尾号，保存后立即生效、不用重启后端。
        </Text>
      </View>
      <If when={cred()?.source === "saved"}>
        <View class="rounded-xl bg-secondary/60 px-3 py-2">
          <Text class="text-caption text-muted-foreground">当前已保存密钥 {cred()?.preview ?? ""}；密钥框留空点保存可只改模型或接口地址。</Text>
        </View>
      </If>
      <If when={cred()?.source === "env"}>
        <View class="rounded-xl bg-secondary/60 px-3 py-2">
          <Text class="text-caption text-muted-foreground">当前环境变量已提供密钥（{cred()?.preview ?? ""}）。在这里保存会优先使用界面保存的密钥，清除后自动回退环境变量。</Text>
        </View>
      </If>
      <View class="gap-1.5">
        <Text class="text-small font-medium text-foreground">API Key</Text>
        <Input
          testID="coder-key-input"
          masked
          value={coderKeyInput()}
          onChange={({ value }) => coderKeyInput.set(value)}
          onSubmit={() => void submitCoderKey()}
          submitBehavior="submit"
          placeholder={cred()?.source === "saved" ? "留空沿用已存密钥" : "粘贴 sk-… 密钥"}
          autoComplete="off"
          class={FIELD}
        />
      </View>
      <View class="flex-row gap-3">
        <View class="flex-1 gap-1.5">
          <Text class="text-small font-medium text-foreground">模型</Text>
          <Input
            testID="coder-key-model"
            value={coderKeyModel()}
            onChange={({ value }) => coderKeyModel.set(value)}
            placeholder={isDeepSeek() ? "deepseek-chat" : "kimi-k2.5"}
            autoComplete="off"
            class={FIELD}
          />
        </View>
        <View class="flex-[1.4] gap-1.5">
          <Text class="text-small font-medium text-foreground">接口地址（可选）</Text>
          <Input
            testID="coder-key-baseurl"
            value={coderKeyBaseUrl()}
            onChange={({ value }) => coderKeyBaseUrl.set(value)}
            placeholder={isDeepSeek() ? "https://api.deepseek.com" : "默认 Anthropic 兼容地址"}
            autoComplete="off"
            class={FIELD}
          />
        </View>
      </View>
      <If when={coderKeyError() !== null}>
        <Text testID="coder-key-error" class="text-small text-destructive">{coderKeyError() ?? ""}</Text>
      </If>
      <View class="flex-row items-center justify-end gap-2 pt-1">
        <Button testID="coder-key-cancel" label="取消" variant="ghost" size="sm" disabled={coderKeySaving()} onPress={closeCoderKeyDialog} />
        <Button
          testID="coder-key-save"
          label={coderKeySaving() ? "保存中…" : "保存并启用"}
          variant="primary"
          size="sm"
          disabled={coderKeySaving()}
          onPress={() => void submitCoderKey()}
        />
      </View>
    </View>
  );
}

export function CodeTab() {
  return (
    <View class="gap-4 px-6 py-5">
      <If when={coderKeyDialogEngine() === null} else={<KeyEditor />}>
        <CodeDefaultsCard />
        <EngineList />
      </If>
    </View>
  );
}
