import { signal } from "nsh";
import {
  deleteRouterConfig,
  fetchRouterConfig,
  patchRouterConfig,
  type RouterConfigDto,
} from "../core/api";

export const routerConfig = signal<RouterConfigDto | null>(null);
export const routerKeyInput = signal("");
export const routerModelInput = signal("kimi-k2.5");
export const routerBaseUrlInput = signal("https://api.moonshot.cn/anthropic");
export const routerFallbackInput = signal("");
export const routerConfigSaving = signal(false);
export const routerConfigError = signal<string | null>(null);
export const routerConfigMessage = signal<string | null>(null);

function applyRouterConfig(config: RouterConfigDto): void {
  routerConfig.set(config);
  routerModelInput.set(config.model);
  routerBaseUrlInput.set(config.baseUrl);
  routerFallbackInput.set(config.fallbackModels.join(", "));
}

export async function refreshRouterConfig(): Promise<void> {
  try {
    applyRouterConfig(await fetchRouterConfig());
    routerConfigError.set(null);
  } catch (error) {
    routerConfigError.set(error instanceof Error ? error.message : String(error));
  }
}

export async function submitRouterConfig(): Promise<void> {
  if (routerConfigSaving()) return;
  if (!routerConfig()?.configured && !routerKeyInput().trim()) {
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
