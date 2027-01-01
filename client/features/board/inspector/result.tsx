/** 详情页结果区：导出/分享/反馈、计划执行横幅、交付验收与 Markdown 正文 */

import { Button, IconButton } from "../../../ui/controls/button";
import { springRise } from "../../../ui/foundation/motion";
import { showToast } from "../../../ui/overlays/toast";
import { postTaskExport } from "../../core/api/client";
import { rateTaskDelivery, taskRatingBusy, taskRatingFeedback, taskRatingMap } from "../../state/governance/rsi";
import { botById, canExecutePlan, executePlan, formatClock, isViewer, query, sending, type Task } from "../../state/store";
import { AgentActionCards } from "../content/agent-action-cards";
import { MarkdownBody } from "../content/markdown-body";
import { copied } from "../views/session";
import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { Icon } from "../../../ui/icon";
import { revealPath } from "nsh/desktop";

export const exportBusy = signal(false);

export async function exportMarkdownFile(taskId: string): Promise<void> {
  if (exportBusy()) return;
  exportBusy.set(true);
  try {
    const saved = await postTaskExport(taskId);
    showToast({ kind: "success", title: `已导出 ${saved.filename}` });
    await revealPath(saved.path).catch(() => undefined);
  } catch (error) {
    showToast({ kind: "error", title: error instanceof Error ? `导出失败：${error.message}` : "导出失败" });
  } finally {
    exportBusy.set(false);
  }
}

export function ResultSection(props: { task: () => Task; copied: () => boolean; onCopy: () => void }) {
  const task = () => props.task();
  const criteria = () => task().acceptanceCriteria ?? [];
  const verification = () => task().verification;
  const issues = () => task().verification?.issues ?? [];
  const bot = () => botById(task().botId);
  const enter = springRise({ distance: 10 });
  const noteOpen = signal(false);
  const noteDraft = signal("");
  const submitNote = async () => {
    const ok = await rateTaskDelivery(task().id, "down", noteDraft());
    if (ok) {
      noteDraft.set("");
      noteOpen.set(false);
    }
  };
  return (
    <View
      testID="result-section"
      class="gap-3"
      style={enter.style}
    >
      <View class="flex-row items-center gap-1">
        <Text class="min-w-0 flex-1 text-small font-semibold tracking-wide text-foreground">结果</Text>
        <IconButton
          testID="task-praise-btn"
          icon="thumbs-up"
          label={taskRatingMap()[task().id] === "up" ? "已赞" : "干得不错"}
          iconClass={taskRatingMap()[task().id] === "up" ? "tint-signal-ink" : "tint-muted-foreground"}
          size="sm"
          onPress={() => void rateTaskDelivery(task().id, "up")}
        />
        <IconButton
          testID="task-criticize-btn"
          icon="thumbs-down"
          label={taskRatingMap()[task().id] === "down" ? "已记 · 补充" : "要改进"}
          iconClass={taskRatingMap()[task().id] === "down" ? "tint-signal-ink" : "tint-muted-foreground"}
          size="sm"
          onPress={() => {
            if (taskRatingMap()[task().id] === "down") {
              noteOpen.set(!noteOpen());
              return;
            }
            noteOpen.set(true);
            void rateTaskDelivery(task().id, "down");
          }}
        />
        <View class="mx-1 h-3.5 w-px bg-border/70" />
        {/* 结果区只留一个主操作：复制正文（导出 .md 在右上「更多」里） */}
        <Button variant="secondary"
          testID="copy-result"
          icon="copy"
          label={props.copied() ? "已复制" : "复制正文"}
          size="xs"
          onPress={props.onCopy}
        />
      </View>
      <If when={noteOpen()}>
        <View class="gap-1.5 rounded-md border border-border/60 bg-background/60 px-3 py-2">
          <View class="flex-row items-center gap-2">
            <Input
              testID="task-feedback-note-input"
              value={noteDraft()}
              onChange={({ value }) => noteDraft.set(value)}
              placeholder="可选：补一句具体哪里不对，会自动沉淀为避坑记忆…"
              class="h-8 min-w-0 flex-1 bg-transparent text-small text-foreground"
            />
            <Button variant="secondary" testID="task-feedback-submit" label="提交说明" size="xs" disabled={taskRatingBusy() !== null} onPress={() => void submitNote()} />
          </View>
          <Text testID="task-feedback-note-hint" class="text-caption leading-snug text-faint">
            改进说明只用于记住偏好、改进下次表现，不会修改当前交付；要修改这份结果请用下方「接着交代」。
          </Text>
        </View>
      </If>
      <If when={taskRatingFeedback()?.taskId === task().id}>
        <Text testID="task-rating-feedback" class={`text-caption leading-snug ${taskRatingFeedback()?.ok ? "text-muted-foreground" : "text-destructive"}`}>
          {taskRatingFeedback()?.text ?? ""}
        </Text>
      </If>
      <If when={canExecutePlan(task()) && !isViewer()}>
        <View testID="execute-plan-banner" class="flex-row flex-wrap items-center gap-2.5 rounded-md border border-border bg-muted/20 px-3 py-2.5">
          <Button variant="primary"
            testID="execute-plan-button"
            label={sending() ? "派活中…" : "按此计划执行"}
            size="sm"
            disabled={sending()}
            onPress={() => void executePlan(task().id)}
          />
          <Text class="min-w-0 flex-1 text-caption leading-relaxed text-muted-foreground">
            切为修改模式（edit），沿用当前目录与上下文继续落地
          </Text>
        </View>
      </If>
      <If when={task().verification || criteria().length > 0}>
        <View testID="task-verification-card" class="gap-2 rounded-md border border-border/70 bg-secondary/35 px-3.5 py-2.5">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-small font-semibold text-foreground">交付验收</Text>
            <View class="flex-row items-center gap-1.5">
              <If when={verification()?.status === "passed" || verification()?.status === "issues_found"}>
                <Icon
                  name={verification()?.status === "passed" ? "check-circle" : "alert"}
                  class={`size-3.5 ${verification()?.status === "passed" ? "tint-signal-ink" : "tint-approval"}`}
                />
              </If>
              <Text
                testID="task-verification-status"
                class={`text-caption font-medium ${verification()?.status === "passed" ? "text-signal-ink" : verification()?.status === "issues_found" ? "text-approval" : "text-muted-foreground"}`}
              >
                {verification()?.status === "passed"
                  ? verification()?.revised
                    ? "已复核并自动修订"
                    : "自检通过"
                  : verification()?.status === "issues_found"
                    ? "有疑点待你确认"
                    : verification()?.status === "unverified"
                      ? "未完整复核（自检模型异常）"
                      : "待交付自检"}
              </Text>
            </View>
            <If when={task().deliveryLevel}>
              <Text testID="task-delivery-level" class="text-caption text-faint">
                {task().deliveryLevel === "L0" ? "· L0 静默归档" : task().deliveryLevel === "L2" ? "· L2 主动提醒" : "· L1 看板更新"}
              </Text>
            </If>
          </View>
          <If when={criteria().length > 0}>
            <View class="gap-1">
              {criteria().map((c) => (
                <Text class="text-caption leading-snug text-muted-foreground">
                  {`· ${c}`}
                </Text>
              ))}
            </View>
          </If>
          <If when={issues().length > 0}>
            <View class="gap-1">
              {issues().map((issue) => (
                <Text testID="task-verification-issue" class="text-caption leading-snug text-foreground">
                  {String(issue).replace(/^⚠️\s*/u, "")}
                </Text>
              ))}
            </View>
          </If>
          <If when={Boolean(verification()?.notes)}>
            <Text class="text-caption leading-snug text-faint">{verification()!.notes!}</Text>
          </If>
        </View>
      </If>
      <MarkdownBody testID="result-markdown" text={task().resultText} quote highlight={query()} taskCheckKey={task().id} />
      <AgentActionCards task={task} markdown={task().resultText} />
      <View class="flex-row items-center pt-1">
        <Text class="min-w-0 flex-1 truncate text-caption text-faint">
          {`由 ${bot()?.name ?? "助手"} 生成 · ${formatClock(task().finishedAt ?? task().createdAt)}`}
        </Text>
      </View>
    </View>
  );
}
