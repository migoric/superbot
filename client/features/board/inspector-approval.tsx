/** 详情页审批拍板卡：命令/参数原文、风险提示、退回意见与顺手放权 */

import { Button } from "../../ui/button";
import { springRise } from "../../ui/foundation/motion";
import { MONO } from "../../ui/foundation/type";
import { Kbd } from "../../ui/kbd";
import { approvalBlockReason, approve, canApproveTask, isViewer, reject, rejectWithReason, type Task } from "../state/store";
import { QuickTrustRow } from "./quick-trust";
import { signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";

export function ApprovalCard(props: { task: () => Task }) {
  const task = () => props.task();
  const reasonOpen = signal(false);
  const reasonText = signal("");
  const enter = springRise({ distance: 10 });
  return (
    <View
      class="gap-4 rounded-2xl border border-approval/25 bg-approval/[0.05] p-5"
      style={enter.style}
    >
      <View class="flex-row items-center gap-2">
        <View class="size-2 rounded-full bg-approval" />
        <Text class="text-body font-semibold text-approval">{canApproveTask(task()) ? "需要你批准" : isViewer() ? "等待有权限的成员批准" : "等待他人拍板"}</Text>
        <View class="flex-1" />
        <If when={canApproveTask(task())}>
          <Kbd label="⌘⏎" />
        </If>
      </View>

      <Each of={task().pending} key={(a) => a.id}>
        {(approval) => (
          <View class="gap-2.5">
            <Text class="text-subhead font-semibold leading-snug text-foreground">{approval().action}</Text>
            <If when={approval().command !== undefined}>
              <View class="gap-1.5 rounded-2xl bg-card/90 px-3.5 py-3 border border-border/50">
                <Text class="text-caption font-medium text-muted-foreground">{approval().rawTextLabel ?? "将执行的命令原文"}</Text>
                <View class="flex-row items-start gap-2">
                  <Text class="shrink-0 text-small leading-5 text-signal-ink" style={{ fontFamily: MONO }}>
                    $
                  </Text>
                  <Text
                    testID="approval-raw-command"
                    class="min-w-0 flex-1 text-small leading-5 text-foreground"
                    style={{ fontFamily: MONO }}
                  >
                    {approval().command ?? ""}
                  </Text>
                </View>
                <If when={(approval().cwd ?? "").length > 0}>
                  <View class="flex-row items-start gap-2">
                    <Text class="shrink-0 text-caption text-faint">cwd</Text>
                    <Text class="min-w-0 flex-1 text-caption text-muted-foreground" style={{ fontFamily: MONO }}>
                      {approval().cwd ?? ""}
                    </Text>
                  </View>
                </If>
              </View>
            </If>
            <If when={approval().command === undefined && approval().rawText !== undefined}>
              <View class="gap-1 rounded-2xl bg-card/90 px-3.5 py-3 border border-border/50">
                <Text class="text-caption font-medium text-muted-foreground">{approval().rawTextLabel ?? "原始参数"}</Text>
                <Text testID="approval-raw-text" class="text-small leading-relaxed text-foreground" style={{ fontFamily: MONO }}>
                  {approval().rawText ?? ""}
                </Text>
              </View>
            </If>
            <If when={approval().command === undefined && approval().rawText === undefined && approval().detail.length > 0}>
              <Text class="text-small leading-relaxed text-muted-foreground">{approval().detail}</Text>
            </If>
            <If when={approval().why !== undefined}>
              <Text testID="approval-model-why" class="text-caption leading-relaxed text-muted-foreground">
                {`模型说明（仅供参考）：${approval().why ?? ""}`}
              </Text>
            </If>
            <If when={approval().externalContentSeen === true}>
              <View testID="approval-external-risk-hint" class="rounded-xl border border-approval/35 bg-approval/10 px-3 py-2">
                <Text class="text-caption leading-relaxed text-approval">
                  安全提示：本轮执行链读取过外部网页内容。请核对上方原始命令或写入内容是否与你的本意一致，不要只看模型说明；若有网页夹带指令的迹象请拒绝。
                </Text>
              </View>
            </If>
          </View>
        )}
      </Each>

      <If
        when={canApproveTask(task())}
        else={
          <Text testID="approval-readonly-hint" class="text-caption leading-relaxed text-muted-foreground">
            {approvalBlockReason(task())}
          </Text>
        }
      >
        <View class="flex-row items-center gap-2 pt-0.5">
          <Text class="min-w-0 flex-1 truncate text-caption text-muted-foreground">批准后继续执行挂起的那一步</Text>
          <Button label="拒绝" variant="secondary" size="sm" onPress={() => reject(task().id)} />
          <Button label="批准" size="sm" onPress={() => approve(task().id)} />
        </View>

        <QuickTrustRow task={task} />

        <If when={reasonOpen()} else={
          <View class="flex-row justify-end">
            <BaseButton testID="reject-reason-toggle" onPress={() => reasonOpen.set(true)} class="flex-row items-center justify-center rounded-md px-1.5 py-0.5 hover:bg-secondary/60">
              <Text class="text-caption text-muted-foreground">不想这么办？附修改意见退回</Text>
            </BaseButton>
          </View>
        }>
          <View class="gap-2 rounded-xl bg-card/80 p-3 border border-border/50">
            <Input
              testID="reject-reason-input"
              value={reasonText()}
              onChange={({ value }) => reasonText.set(value)}
              placeholder="哪里不对、希望怎么改？模型续跑会读到这句意见"
              class="h-9 bg-transparent text-small text-foreground placeholder:text-faint"
            />
            <View class="flex-row items-center justify-between">
              <Text class="text-caption text-faint">退回后会以「拒绝原因」回传给模型重新规划，不是原地重试</Text>
              <Button
                testID="reject-with-reason"
                label="按意见退回"
                size="xs"
                disabled={reasonText().trim().length === 0}
                onPress={() => {
                  rejectWithReason(task().id, reasonText());
                  reasonText.set("");
                  reasonOpen.set(false);
                }}
              />
            </View>
          </View>
        </If>
      </If>
    </View>
  );
}
