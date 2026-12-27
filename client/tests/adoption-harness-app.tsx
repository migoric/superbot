import { Text, View, mount, signal } from "nsh";
import { MarkdownBody } from "../features/board/content/markdown-body";
import { ProgressLine } from "../ui/controls/progress";
import { Toaster, showToast, updateToast } from "../ui/overlays/toast";
import { ImagePreviewDialog } from "../ui/overlays/image-viewer";
import { draft, targetBotId } from "../features/state/store";

const SAMPLE_MD = [
  "# 本周落地计划",
  "",
  "- [ ] 第一项任务",
  "- [x] 第二项任务",
  "",
  "```text",
  "- [ ] 代码块里的不算任务",
  "```",
  "",
  "```ts",
  "const x = 1;",
  "```",
].join("\n");

function AdoptionHarness() {
  const log = signal("");
  const preview = signal<{ src: string; alt?: string } | null>(null);
  return (
    <View class="h-full w-full gap-3 bg-background p-4">
      <View
        testID="btn-open-img"
        role="button"
        onPress={() => preview.set({ src: "https://example.com/pic.png", alt: "架构示意图" })}
        class="h-7 w-28 flex-row items-center justify-center rounded-md bg-secondary"
      >
        <Text class="text-caption text-foreground">打开图片</Text>
      </View>
      <ImagePreviewDialog image={preview()} onClose={() => preview.set(null)} />
      <ProgressLine percent={() => 42} label="测试进度条" />
      <MarkdownBody testID="md-sample" taskCheckKey="adoption-test-task" text={SAMPLE_MD} quote />
      <View class="flex-row gap-2">
        <View
          testID="btn-toast-show"
          role="button"
          onPress={() => {
            log.set("");
            showToast({
              id: "demo-toast",
              kind: "success",
              title: "初始通知标题",
              description: "初始描述",
              duration: 30000,
              actionLabel: "撤销",
              onAction: () => log.set("acted-undo"),
            });
          }}
          class="h-7 flex-row items-center rounded-md bg-secondary px-2"
        >
          <Text class="text-caption text-foreground">弹出通知</Text>
        </View>
        <View
          testID="btn-toast-update"
          role="button"
          onPress={() => updateToast("demo-toast", { title: "更新后的标题", actionLabel: "重试" })}
          class="h-7 flex-row items-center rounded-md bg-secondary px-2"
        >
          <Text class="text-caption text-foreground">更新通知</Text>
        </View>
      </View>
      <Text testID="harness-log">{log()}</Text>
      <Text testID="harness-draft">{draft()}</Text>
      <Text testID="harness-bot">{targetBotId() ?? ""}</Text>
      <Toaster />
    </View>
  );
}

mount(() => <AdoptionHarness />);
