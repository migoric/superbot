import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "../../../ui/icon";
import { attachmentChipLabel, attachmentError, draftAttachments, removeAttachmentItem } from "../../core/api/attachments";
import type { RoutePlanDto } from "../../core/api/client";
import { acceptDeliberateSuggestion, deliberateMode } from "../../state/store";

/**
 * 派活框共用的两块轻量辅助 UI（主派活框与 ⇧⌘Space 快捷浮层复用）：
 * - AttachmentBar：已附带文件 chip（文件名 + 字数 + × 删除）与容量/格式提示；
 * - DeliberateSuggestBar：/route 预判为「需要权衡取舍」时给出的一键开圆桌建议条（不擅自替用户开）。
 */
export function AttachmentBar(props: { testPrefix: string }) {
  return (
    <View class="gap-1.5">
      <If when={draftAttachments().length > 0}>
        <View testID={`${props.testPrefix}-chips`} class="flex-row flex-wrap items-center gap-1.5">
          <Each of={draftAttachments()} key={(a) => a.id}>
            {(a) => (
              <View
                testID={`${props.testPrefix}-chip-${a().id}`}
                class="h-6 flex-row items-center gap-1 rounded-md border border-border/60 bg-secondary/60 ps-2 pe-1"
              >
                <Icon name="terminal" class="size-3 shrink-0 tint-muted-foreground" />
                <Text class="max-w-[220px] truncate text-caption font-medium text-foreground">{attachmentChipLabel(a())}</Text>
                <BaseButton
                  testID={`${props.testPrefix}-remove-${a().id}`}
                  accessibilityLabel={`移除附件 ${a().name}`}
                  onPress={() => removeAttachmentItem(a().id)}
                  class="flex-row size-4 items-center justify-center rounded hover:bg-foreground/10"
                >
                  <Icon name="breeze-x" class="size-3 tint-muted-foreground" />
                </BaseButton>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={attachmentError() !== null}>
        <Text testID={`${props.testPrefix}-error`} class="text-caption leading-snug text-approval">
          {attachmentError() ?? ""}
        </Text>
      </If>
    </View>
  );
}

export function DeliberateSuggestBar(props: { source: "composer" | "quick"; plan: () => RoutePlanDto | null }) {
  const suggest = () => (props.plan()?.deliberateSuggestion && !deliberateMode() ? props.plan()!.deliberateSuggestion! : null);

  return (
    <If when={suggest() !== null}>
      <View testID={`${props.source}-deliberate-suggest`} class="flex-row items-center gap-2.5 rounded-xl bg-accent/65 px-3 py-2">
        <View class="size-1.5 shrink-0 rounded-full bg-signal" />
        <Text class="min-w-0 flex-1 text-caption leading-snug text-foreground">
          {`${suggest()?.names.join("、") ?? "几位专员"} 可以先交锋一轮再定稿——这题有取舍`}
        </Text>
        <BaseButton
          testID={`${props.source}-deliberate-accept`}
          onPress={() => acceptDeliberateSuggestion(props.source)}
          class="justify-center h-6 shrink-0 flex-row items-center rounded-md bg-primary px-2 transition-opacity hover:opacity-90"
        >
          <Text class="text-caption font-medium text-primary-foreground">开圆桌</Text>
        </BaseButton>
      </View>
    </If>
  );
}
