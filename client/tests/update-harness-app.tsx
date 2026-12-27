/**
 * 仅供 tests/update-panel.test.tsx 使用的测试入口（不会被 App.tsx 或打包产物引用）。
 * nsh/test 的 open() 在独立模块上下文执行 App，这里通过 nsh/test 的 network 拦截桥（fetch 打桩）与测试主文件双向通信。
 */
import { Text, View, mount } from "nsh";
import { Button } from "../ui/controls/button";
import { setUpdaterBackendForTests, checkManualUpdate } from "../features/update/update-controller";
import { UpdateDialog } from "../features/update/update-dialog";

interface BridgeScenario {
  mode: "found" | "notFound" | "networkFail";
  version?: string;
}

async function loadScenario(): Promise<BridgeScenario> {
  const res = await fetch("http://127.0.0.1:8788/__test/update-scenario");
  return (await res.json()) as BridgeScenario;
}

setUpdaterBackendForTests({
  shellInfo: () => ({ version: "0.0.7", build: 7 }),
  checkForUpdate: async () => {
    const cfg = await loadScenario();
    if (cfg.mode === "notFound") return null;
    if (cfg.mode === "networkFail") throw new Error("network unreachable: timeout");
    return {
      version: cfg.version ?? "9.9.9",
      notes: "### 本次更新\n- 新增远程自动更新面板\n- 支持跳过指定版本与断点续传",
      url: "https://migoric.github.io/superbot-releases/pkg.tar.gz",
      canInstall: true,
      shell: false,
    };
  },
  downloadUpdate: async (onProgress) => {
    for (const pct of [25, 50, 75, 100]) {
      onProgress?.({ received: pct * 1024 * 1024, total: 100 * 1024 * 1024 });
      await new Promise((r) => setTimeout(r, 30));
    }
  },
  installAndRestart: async () => {
    await fetch("http://127.0.0.1:8788/__test/update-restarted", { method: "POST" });
    return new Promise<void>(() => undefined);
  },
});

function UpdateHarness() {
  return (
    <View class="p-6 gap-4">
      <Text class="text-title">更新面板测试宿主</Text>
      <Button label="检查更新" testID="entry-check" onPress={() => void checkManualUpdate()} />
      <UpdateDialog />
    </View>
  );
}

mount(() => <UpdateHarness />);
