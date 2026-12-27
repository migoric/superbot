/**
 * 自定义中文更新面板（对标 Meditor UpdatePanelView）：
 * 不使用系统英文弹窗，而是复用 SuperBot 设计系统的 Dialog / 进度条 / Markdown 展示更新全流程。
 */
import { Scroll, Text, View } from "nsh";
import { Dialog, Switch } from "nsh/base";
import { SHADOW_FLOAT } from "../../ui/foundation/atmosphere";
import { Button } from "../../ui/controls/button";
import { MarkdownBody } from "../board/content/markdown-body";
import { riseIn } from "../../ui/foundation/motion";
import { ProgressLine } from "../../ui/controls/progress";
import { formatBytes, updateProgressPercent } from "./update-model";
import {
  autoCheckUpdates,
  cancelUpdateDownload,
  checkManualUpdate,
  closeUpdateDialog,
  installUpdateAndRestart,
  installUpdateOnQuit,
  setAutoCheckUpdates,
  skipCurrentVersion,
  startUpdateDownload,
  updateDialogOpen,
  updateState,
} from "./update-controller";

function phaseTitle(phase: string): string {
  switch (phase) {
    case "checking": return "正在检查更新";
    case "found": return "发现新版本";
    case "downloading": return "正在下载更新";
    case "ready": return "更新已就绪";
    case "installing": return "正在安装并重启";
    case "notFound": return "当前已是最新版本";
    case "failed": return "更新未完成";
    default: return "软件更新";
  }
}

export function UpdateDialog() {
  const pop = riseIn({ distance: 8, duration: 260 });
  const s = () => updateState();
  const percent = () => updateProgressPercent(s().receivedBytes, s().totalBytes);
  const sizeText = () =>
    s().totalBytes && s().totalBytes! > 0
      ? `${formatBytes(s().receivedBytes)} / ${formatBytes(s().totalBytes)}（${percent()}%）`
      : `已下载 ${formatBytes(s().receivedBytes)}`;

  return (
    <Dialog
      open={updateDialogOpen()}
      animation="fade"
      onOpenChange={(e) => {
        if (!e.open) closeUpdateDialog();
      }}
      backdropClass="bg-black/30"
      accessibilityLabel="软件更新"
      class="relative m-auto w-[480px] max-w-[94%]"
    >
      <View
        testID="update-dialog"
        class="w-full flex-col overflow-hidden rounded-[24px] border border-border/60 bg-popover"
        style={{ ...pop.style, boxShadow: SHADOW_FLOAT }}
      >
        {/* 头部 */}
        <View class="flex-row items-start justify-between gap-3 px-6 pb-3 pt-5">
          <View class="min-w-0 flex-1 gap-1">
            <Text testID="update-phase-title" class="text-title font-semibold tracking-[-0.02em] text-foreground">
              {phaseTitle(s().phase)}
            </Text>
            <Text testID="update-version-label" class="text-caption text-muted-foreground">
              {s().phase === "found" || s().phase === "downloading" || s().phase === "ready" || s().phase === "installing"
                ? `当前 ${s().currentVersion || "开发运行"}  →  新版本 ${s().newVersion}`
                : `当前版本 ${s().currentVersion || "开发运行"}${s().currentBuild ? `（build ${s().currentBuild}）` : ""}`}
            </Text>
          </View>
          <If when={s().phase !== "installing"}>
            <Button label="关闭" variant="ghost" size="sm" testID="update-dialog-close" onPress={() => closeUpdateDialog()} />
          </If>
        </View>

        {/* 主体按阶段切换 */}
        <View class="px-6 pb-4">
          <If when={s().phase === "checking"}>
            <View class="gap-3 py-3" testID="update-checking-body">
              <ProgressLine percent={() => 40} live={() => true} />
              <Text class="text-small text-muted-foreground">正在连接公开更新源 migoric.github.io 校验更新清单与签名…</Text>
            </View>
          </If>

          <If when={s().phase === "found"}>
            <View class="gap-3">
              <If when={s().shellOnly}>
                <Text class="text-caption text-muted-foreground">本次主要是应用壳与运行时更新，界面业务代码已是最新。</Text>
              </If>
              <View class="max-h-[220px] overflow-hidden rounded-xl border border-border/50 bg-background/50 px-3 py-2.5">
                <Scroll class="max-h-[208px]">
                  <View testID="update-notes">
                    <MarkdownBody text={s().notes || "本次更新包含体验优化、稳定性提升与问题修复。"} />
                  </View>
                </Scroll>
              </View>
              <If when={!s().canInstall}>
                <Text class="text-caption text-muted-foreground">当前安装位置不支持应用内替换，点击下方按钮前往下载页手动安装。</Text>
              </If>
            </View>
          </If>

          <If when={s().phase === "downloading"}>
            <View class="gap-3 py-2" testID="update-downloading-body">
              <ProgressLine percent={percent} live={() => true} />
              <View class="flex-row items-center justify-between">
                <Text testID="update-progress-label" class="text-caption font-medium text-foreground">{sizeText()}</Text>
                <Text class="text-caption text-muted-foreground">签名校验由系统在安装前自动完成</Text>
              </View>
            </View>
          </If>

          <If when={s().phase === "ready"}>
            <View class="gap-2.5 py-1" testID="update-ready-body">
              <Text class="text-small text-foreground">新版本 {s().newVersion} 已下载完成并通过完整性校验，重启后立即生效。</Text>
              <Text class="text-caption text-muted-foreground">本地引擎（后端运行时）会随新版本首启自动热更新，任务数据与设置保留。</Text>
              <If when={s().notice !== null}>
                <Text testID="update-notice" class="text-caption font-medium text-signal">{s().notice}</Text>
              </If>
            </View>
          </If>

          <If when={s().phase === "installing"}>
            <View class="gap-3 py-3" testID="update-installing-body">
              <ProgressLine percent={() => 70} live={() => true} />
              <Text class="text-small text-muted-foreground">正在替换应用并重启…新版本启动后会自动完成本地引擎热更新。</Text>
            </View>
          </If>

          <If when={s().phase === "notFound"}>
            <View class="py-2" testID="update-notfound-body">
              <Text class="text-small text-muted-foreground">
                你已在使用最新版本（{s().currentVersion || "当前版本"}）。更新源签名与哈希校验正常。
              </Text>
            </View>
          </If>

          <If when={s().phase === "failed"}>
            <View class="gap-2 py-1" testID="update-failed-body">
              <Text testID="update-error" class="text-small leading-5 text-destructive">{s().errorMessage ?? "操作未完成，请稍后重试"}</Text>
            </View>
          </If>
        </View>

        {/* 操作按钮区 */}
        <View class="flex-row flex-wrap items-center justify-between gap-2 border-t border-border/40 px-6 py-3.5">
          {/* 左侧第三按钮：跳过此版本 / 自动检查说明 */}
          <View class="min-w-0 flex-row items-center">
            <If when={s().phase === "found"}>
              <Button label="跳过此版本" variant="ghost" size="sm" testID="update-skip" onPress={() => void skipCurrentVersion()} />
            </If>
            <If when={s().phase !== "found"}>
              <View class="flex-row items-center gap-2">
                <Text class="text-caption text-muted-foreground">自动检查更新</Text>
                <Switch
                  testID="update-auto-check-switch"
                  accessibilityLabel="自动检查更新开关"
                  checked={autoCheckUpdates()}
                  onChange={() => void setAutoCheckUpdates(!autoCheckUpdates())}
                  class="shrink-0"
                  trackClass="h-[22px] w-[38px] flex-row items-center rounded-full bg-border px-[2px] transition-colors duration-200 checked:bg-primary"
                  thumbClass="size-[18px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[16px]"
                />
              </View>
            </If>
          </View>

          {/* 右侧主/次按钮 */}
          <View class="flex-row items-center gap-2">
            <If when={s().phase === "checking"}>
              <Button label="取消" variant="secondary" size="sm" testID="update-cancel-check" onPress={() => closeUpdateDialog()} />
            </If>
            <If when={s().phase === "found"}>
              <Button label="稍后提醒" variant="secondary" size="sm" testID="update-later" onPress={() => closeUpdateDialog()} />
              <Button
                label={s().canInstall ? "立即更新" : "前往下载"}
                variant="primary"
                size="sm"
                testID="update-install-now"
                onPress={() => void startUpdateDownload()}
              />
            </If>
            <If when={s().phase === "downloading"}>
              <Button label="取消下载" variant="secondary" size="sm" testID="update-cancel-download" onPress={() => cancelUpdateDownload()} />
            </If>
            <If when={s().phase === "ready"}>
              <Button label="稍后" variant="ghost" size="sm" testID="update-ready-later" onPress={() => closeUpdateDialog()} />
              <Button label="退出时安装" variant="secondary" size="sm" testID="update-install-quit" onPress={() => void installUpdateOnQuit()} />
              <Button label="安装并重启" variant="primary" size="sm" testID="update-install-restart" onPress={() => void installUpdateAndRestart()} />
            </If>
            <If when={s().phase === "notFound"}>
              <Button label="好" variant="primary" size="sm" testID="update-ok" onPress={() => closeUpdateDialog()} />
            </If>
            <If when={s().phase === "failed"}>
              <Button label="关闭" variant="ghost" size="sm" testID="update-failed-close" onPress={() => closeUpdateDialog()} />
              <Button
                label={s().newVersion && !updateErrorIsCheck(s().errorMessage) ? "重试下载" : "重新检查"}
                variant="primary"
                size="sm"
                testID="update-retry"
                onPress={() => {
                  if (s().newVersion && !updateErrorIsCheck(s().errorMessage)) void startUpdateDownload();
                  else void checkManualUpdate();
                }}
              />
            </If>
          </View>
        </View>
      </View>
    </Dialog>
  );
}

function updateErrorIsCheck(message: string | null): boolean {
  const m = message ?? "";
  return m.includes("检查更新失败") || m.includes("无法连接更新源") || m.includes("网络连接更新源失败");
}
