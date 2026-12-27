import { signal } from "nsh";
import {
  applyDiscoveredModelConfig,
  deleteRouterConfig,
  fetchDiscoveredModels,
  fetchRouterConfig,
  fetchRouterModels,
  patchRouterConfig,
} from "../../core/api/client";

import type { DiscoveredModelCandidateDto, RouterConfigDto } from "../../core/api/client";
export const routerConfig = signal<RouterConfigDto | null>(null);
export const routerProtocolInput = signal<"anthropic" | "openai">("anthropic");
export const routerKeyInput = signal("");
export const routerModelInput = signal("kimi-k2.5");
export const routerBaseUrlInput = signal("");
export const routerFallbackInput = signal("");
export const routerConfigSaving = signal(false);
export const routerConfigError = signal<string | null>(null);
export const routerConfigMessage = signal<string | null>(null);
export const discoveredCandidates = signal<DiscoveredModelCandidateDto[]>([]);
export const discoverLoading = signal(false);
export const discoverApplyingId = signal<string | null>(null);
export const routerModels = signal<string[]>([]);
export const routerModelsLoading = signal(false);

function applyRouterConfig(config: RouterConfigDto): void {
  routerConfig.set(config);
  routerProtocolInput.set(config.protocol ?? "anthropic");
  routerModelInput.set(config.model);
  routerBaseUrlInput.set(config.baseUrl);
  routerFallbackInput.set(config.fallbackModels.join(", "));
}

let localActionEpoch = 0;

export async function refreshRouterConfig(): Promise<void> {
  const epochAtStart = localActionEpoch;
  try {
    const config = await fetchRouterConfig();
    if (epochAtStart !== localActionEpoch) return;
    applyRouterConfig(config);
    routerConfigError.set(null);
  } catch (error) {
    if (epochAtStart !== localActionEpoch) return;
    routerConfigError.set(error instanceof Error ? error.message : String(error));
  }
}

export async function loadDiscoveredModels(force = false): Promise<void> {
  if (discoverLoading()) return;
  discoverLoading.set(true);
  try {
    discoveredCandidates.set(await fetchDiscoveredModels(force));
  } catch (error) {
    routerConfigError.set(error instanceof Error ? error.message : String(error));
  } finally {
    discoverLoading.set(false);
  }
}

export async function applyDiscoveredCandidate(candidateId: string, model?: string): Promise<void> {
  if (discoverApplyingId()) return;
  localActionEpoch += 1;
  discoverApplyingId.set(candidateId);
  routerConfigError.set(null);
  routerConfigMessage.set(null);
  try {
    // 密钥只留在服务端由 candidateId 代取，前端不接触明文密钥
    const config = await applyDiscoveredModelConfig(candidateId, model);
    applyRouterConfig(config);
    routerKeyInput.set("");
    routerConfigMessage.set("已采用本机配置并通过连接测试，立即生效");
    await loadDiscoveredModels(true);
  } catch (error) {
    routerConfigError.set(error instanceof Error ? error.message : String(error));
  } finally {
    discoverApplyingId.set(null);
  }
}

export async function loadRouterModels(): Promise<void> {
  if (routerModelsLoading()) return;
  routerModelsLoading.set(true);
  routerConfigError.set(null);
  try {
    const models = await fetchRouterModels({ baseUrl: routerBaseUrlInput().trim() });
    routerModels.set(models);
    if (!models.length) routerConfigMessage.set("接口可用，但没有返回模型列表");
  } catch (error) {
    routerConfigError.set(error instanceof Error ? error.message : String(error));
  } finally {
    routerModelsLoading.set(false);
  }
}

export async function submitRouterConfig(): Promise<void> {
  localActionEpoch += 1;
  if (routerConfigSaving()) return;
  if (routerProtocolInput() !== "openai" && !routerConfig()?.configured && !routerKeyInput().trim()) {
    routerConfigError.set("请填写主模型 API Key");
    return;
  }
  routerConfigSaving.set(true);
  routerConfigError.set(null);
  routerConfigMessage.set(null);
  try {
    const config = await patchRouterConfig({
      ...(routerKeyInput().trim() ? { apiKey: routerKeyInput().trim() } : {}),
      baseUrl: routerBaseUrlInput().trim(),
      model: routerModelInput().trim(),
      fallbackModels: routerFallbackInput().split(/[,，]/).map((m) => m.trim()).filter(Boolean),
      protocol: routerProtocolInput(),
      test: true,
    });
    applyRouterConfig(config);
    routerKeyInput.set("");
    routerConfigMessage.set("连接测试通过，主模型已保存并立即生效");
  } catch (error) {
    routerConfigError.set(error instanceof Error ? error.message : String(error));
  } finally {
    routerConfigSaving.set(false);
  }
}

export async function clearSavedRouterConfig(): Promise<void> {
  localActionEpoch += 1;
  if (routerConfigSaving()) return;
  routerConfigSaving.set(true);
  routerConfigError.set(null);
  routerConfigMessage.set(null);
  try {
    applyRouterConfig(await deleteRouterConfig());
    routerKeyInput.set("");
    routerConfigMessage.set("已清除界面配置，恢复环境变量或默认值");
  } catch (error) {
    routerConfigError.set(error instanceof Error ? error.message : String(error));
  } finally {
    routerConfigSaving.set(false);
  }
}
