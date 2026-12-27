import { Text, View } from "nsh";
import { Button as BaseButton, Input, Menu, MenuItem } from "nsh/base";
import { CARD, ENGINE_FALLBACK, ENGINES, FIELD, GroupSection, PopSelect, Segmented, SettingRow, SettingsButton as Button } from "../shared";
import { Icon } from "../../../ui/icon";
import { BrandIcon } from "../../../ui/brand/brand-icon";
import { MONO } from "../../../ui/foundation/type";
import {
  closeSettings,
  closeCoderKeyDialog,
  coderCredentials,
  coderKeyBaseUrl,
  coderKeyDialogEngine,
  coderKeyError,
  coderKeyInput,
  coderKeyModel,
  coderKeySaving,
  coderKeyClearing,
  coders,
  codeCwd,
  codeDefaultsError,
  codeDefaultsSaving,
  codeEngine,
  codeMode,
  codeSummaryLabel,
  gatewayPolicy,
  openCoderKeyDialog,
  openGovernance,
  projectOptions,
  removeCoderKey,
  resetCodeDefaults,
  setCodeCwd,
  setCodeEngine,
  setCodeMode,
  settingsHydrated,
  submitCoderKey,
} from "../../state/store";

function CodeDefaultsCard() {
  const currentDir = () => projectOptions().find((p) => p.path === codeCwd());
  const cwdLabel = () => (codeCwd() === "" ? "自动选择目录" : currentDir()?.name ?? codeCwd());
  return (
    <GroupSection
      title="默认编程行为"
      cardTestID="code-options-panel"
      action={
        <View class="flex-row items-center gap-2">
          <Text class={`text-caption ${codeDefaultsError() !== null ? "text-destructive" : "text-muted-foreground"}`}>
            {codeDefaultsSaving() ? "保存中…" : codeDefaultsError() !== null ? "保存失败" : settingsHydrated() ? "已自动保存" : "读取中…"}
          </Text>
          <If when={codeSummaryLabel() !== null}>
            <Button testID="code-reset-defaults" label="恢复默认" variant="ghost" size="xs" onPress={resetCodeDefaults} />
          </If>
        </View>
      }
    >
      <SettingRow
        divider={false}
        label="默认引擎"
        ctrl={
          <Segmented
            items={ENGINES.map((e) => ({
              id: e.id,
              label: e.label,
              testID: `code-engine-${e.id}`,
              ...(e.id !== "auto" ? { icon: <BrandIcon engine={e.id} size={14} /> } : {}),
            }))}
            selected={codeEngine()}
            onSelect={setCodeEngine}
          />
        }
      />
      <SettingRow
        label="工作模式"
        tip="只读方案只做分析与改动建议，绝不修改文件"
        ctrl={
          <Segmented
            items={[
              { id: "edit", label: "直接修改", testID: "code-mode-edit" },
              { id: "plan", label: "只读方案", testID: "code-mode-plan" },
            ]}
            selected={codeMode()}
            onSelect={(id) => setCodeMode(id as "edit" | "plan")}
          />
        }
      />
      <SettingRow
        label="默认项目目录"
        ctrl={
          <PopSelect
            testID="code-cwd-select"
            label={cwdLabel()}
            selectedId={codeCwd()}
            tooltip={codeCwd() !== "" ? codeCwd() : "自动选择常用项目目录"}
            minWidth={190}
            items={[
              { id: "", label: "自动选择目录", testID: "code-cwd-auto" },
              ...projectOptions().slice(0, 20).map((p, idx) => ({ id: p.path, label: p.name, testID: `code-cwd-${idx}` })),
            ]}
            onSelect={(id) => setCodeCwd(id)}
          />
        }
      />
      <If when={codeDefaultsError() !== null}>
        <View class="border-t border-border/40 px-3.5 py-2">
          <Text testID="code-defaults-error" class="text-caption text-destructive">{codeDefaultsError() ?? ""}</Text>
        </View>
      </If>
    </GroupSection>
  );
}

function EngineList() {
  const rows = () => {
    const list = coders();
    return ENGINE_FALLBACK.map((fb) => {
      const found = list.find((c) => c.id === fb.id);
      return { id: fb.id, label: found?.label ?? fb.label, kind: found?.kind ?? fb.kind, model: found?.model ?? null, available: found?.available ?? false, ready: found?.ready ?? false, note: found?.note ?? null };
    });
  };
  const credFor = (id: string) => {
    if (id !== "kimi" && id !== "deepseek") return null;
    return coderCredentials()?.[id] ?? null;
  };
  const readyCount = () => rows().filter((r) => r.ready).length;

  return (
    <GroupSection
      title="引擎与密钥"
      cardTestID="coder-engines-card"
      action={<Text class="text-caption text-muted-foreground">{`${readyCount()} 个已就绪`}</Text>}
    >
      <Each of={rows()} key={(r) => r.id}>
        {(r, i) => {
          const cred = () => credFor(r().id);
          const isApi = () => r().kind === "api";
          const subText = () => {
            if (cred()?.source === "saved") return `已保存密钥 ${cred()?.preview ?? ""}`;
            if (cred()?.source === "env") return `${r().model ?? ""} · 环境变量密钥 ${cred()?.preview ?? ""}`;
            if (isApi()) {
              const keyPart = r().ready ? "密钥已就绪" : "未配置密钥";
              return r().model ? `${r().model} · ${keyPart}` : keyPart;
            }
            if (r().id === "dsh") {
              return r().ready ? `${r().model ? `${r().model} · ` : ""}本机无头模式已就绪` : (r().note ?? "未找到 DeepSeek Harness");
            }
            return r().ready ? `${r().model ? `${r().model} · ` : ""}本机已登录订阅` : (r().note ?? "未在 PATH 找到命令");
          };
          return (
            <View testID={`coder-row-${r().id}`} class={`min-h-[50px] flex-row items-center justify-between gap-3 px-3.5 py-2 ${i() === 0 ? "" : "border-t border-border/40"}`}>
              <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
                <BrandIcon engine={r().id} size={30} testID={`coder-brand-${r().id}`} />
                <View class="min-w-0 flex-1 gap-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <Text class={`text-small font-medium ${r().ready ? "text-foreground" : "text-muted-foreground"}`}>{r().label}</Text>
                    <View class={`rounded px-1.5 py-0.5 ${isApi() ? "bg-primary/10" : "bg-secondary"}`}>
                      <Text class={`text-caption ${isApi() ? "text-primary" : "text-muted-foreground"}`}>{isApi() ? "内置" : "本机 CLI"}</Text>
                    </View>
                  </View>
                  <Text class="truncate text-caption text-muted-foreground">{subText()}</Text>
                </View>
              </View>
              <View class="shrink-0 flex-row items-center gap-2">
                {r().ready ? (
                  <View class="flex-row items-center gap-1">
                    <View class="size-1.5 rounded-full bg-done" />
                    <Text class="text-caption text-done">已就绪</Text>
                  </View>
                ) : (
                  <Text class="text-caption text-muted-foreground">{isApi() ? "未配置" : r().id === "dsh" && r().available ? "缺密钥" : "未安装"}</Text>
                )}
                {isApi() ? (
                  <Button
                    testID={`coder-key-open-${r().id}`}
                    label={cred()?.source === "saved" ? "更换密钥" : "配置密钥…"}
                    variant="secondary"
                    size="sm"
                    onPress={() => openCoderKeyDialog(r().id as "deepseek" | "kimi")}
                  />
                ) : null}
                {r().id === "dsh" && r().available && !r().ready ? (
                  <Button
                    testID="dsh-key-open"
                    label="配置密钥…"
                    variant="secondary"
                    size="sm"
                    onPress={() => openCoderKeyDialog("deepseek")}
                  />
                ) : null}
                <If when={cred()?.source === "saved"}>
                  <Menu
                    presentation="auto"
                    placement="bottom"
                    align="end"
                    offset={4}
                    popupClass="min-w-[140px] rounded-[10px] border border-border/70 bg-popover p-1 shadow-xl"
                    trigger={
                      <BaseButton
                        testID={`coder-more-${r().id}`}
                        accessibilityLabel={`${r().label} 更多操作`}
                        class="size-7 items-center justify-center rounded-md hover:bg-secondary"
                      >
                        <Icon name="breeze-more" class="size-4 tint-muted-foreground" />
                      </BaseButton>
                    }
                  >
                    <MenuItem
                      testID={`coder-key-clear-${r().id}`}
                      destructive
                      disabled={coderKeyClearing() !== null}
                      onSelect={() => void removeCoderKey(r().id as "deepseek" | "kimi")}
                      class="h-8 flex-row items-center rounded-md px-2.5 hover:bg-accent"
                    >
                      <Text class="text-small text-destructive">{coderKeyClearing() === r().id ? "清除中…" : "清除密钥"}</Text>
                    </MenuItem>
                  </Menu>
                </If>
              </View>
            </View>
          );
        }}
      </Each>
      <If when={coderKeyError() !== null && coderKeyDialogEngine() === null}>
        <View class="border-t border-border/40 px-3.5 py-2">
          <Text testID="coder-key-card-error" class="text-caption text-destructive">{coderKeyError() ?? ""}</Text>
        </View>
      </If>
    </GroupSection>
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
    <View class="gap-3">
      <BaseButton
        testID="coder-key-back"
        onPress={closeCoderKeyDialog}
        class="h-7 flex-row items-center gap-1 self-start rounded-md px-2 transition-colors hover:bg-secondary"
      >
        <Icon name="breeze-chevron-left" class="size-3.5 tint-muted-foreground" />
        <Text class="text-small font-medium text-foreground">返回引擎设置</Text>
      </BaseButton>
      <View class={CARD}>
        <View class="flex-row items-center gap-2">
          <BrandIcon engine={engine()} size={24} />
          <Text class="text-body font-semibold text-foreground">{title()}</Text>
        </View>
        <If when={cred()?.source === "saved"}>
          <View class="rounded-lg bg-secondary/60 px-3 py-2">
            <Text class="text-caption text-muted-foreground">已保存密钥 {cred()?.preview ?? ""}；密钥框留空可只改模型或接口地址。</Text>
          </View>
        </If>
        <If when={cred()?.source === "env"}>
          <View class="rounded-lg bg-secondary/60 px-3 py-2">
            <Text class="text-caption text-muted-foreground">环境变量已提供密钥（{cred()?.preview ?? ""}），界面保存后优先使用界面密钥。</Text>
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
              placeholder={isDeepSeek() ? "https://api.deepseek.com" : "默认兼容地址"}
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
          <Button testID="coder-key-save" label={coderKeySaving() ? "保存中…" : "保存并启用"} variant="primary" size="sm" disabled={coderKeySaving()} onPress={() => void submitCoderKey()} />
        </View>
      </View>
    </View>
  );
}

export function CodeTab() {
  const trustedCount = () => gatewayPolicy()?.trust?.codeCwds?.length ?? 0;
  return (
    <View class="gap-3.5 px-5 py-4">
      <If when={coderKeyDialogEngine() === null} else={<KeyEditor />}>
        <CodeDefaultsCard />
        <EngineList />
        <GroupSection title="目录信任">
          <SettingRow
            divider={false}
            label="编程目录免审批"
            tip="按项目目录单独放行编程 Agent 改代码与跑命令，其余目录仍每次询问"
            ctrl={
              <>
                <Text class="text-caption text-muted-foreground">{trustedCount() > 0 ? `已信任 ${trustedCount()} 个目录` : "未开启目录免审批"}</Text>
                <Button
                  testID="code-open-trust"
                  label="管理目录…"
                  variant="secondary"
                  size="sm"
                  onPress={() => {
                    closeSettings();
                    openGovernance();
                  }}
                />
              </>
            }
          />
        </GroupSection>
      </If>
    </View>
  );
}
