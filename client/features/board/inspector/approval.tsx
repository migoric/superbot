/** 详情页审批拍板卡（v3）：奶油杏细条标题 + 全量编号命令原文 + 顺手放权 + 附意见退回 */

import { Button } from "../../../ui/controls/button";
import { Icon } from "../../../ui/icon";
import { MONO } from "../../../ui/foundation/type";
import { approvalBlockReason, approve, canApproveTask, decisionBusyId, elapsed, isViewer, reject, rejectWithReason, type Task } from "../../state/store";
import { QuickTrustRow } from "../quick-trust";
import { signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";

export function ApprovalCard(props: { task: () => Task }) {
  const task = () => props.task();
  const reasonOpen = signal(false);
  const reasonText = signal("");
  const busy = () => decisionBusyId() === task().id;
  const count = () => task().pending.length;
  return (
    <View class="overflow-hidden rounded-[10px] border border-approval/30 bg-card">
      <View class="flex-row items-center gap-2 border-b border-approval/20 bg-[#fdf8ee] px-3.5 py-2.5">
        <Icon name="breeze-alert" class="size-4 shrink-0 tint-approval" />
        <Text class="text-[13px] font-semibold text-foreground">
          {canApproveTask(task()) ? "需要你批准" : isViewer() ? "等待有权限的成员批准" : "等待他人拍板"}
        </Text>
        <View class="flex-1" />
        <Text class="text-caption tabular-nums text-approval">{`已等 ${elapsed(task())}`}</Text>
      </View>

      <View class="gap-2.5 p-3.5">
        <If when={count() > 1}>
          <Text class="text-caption font-medium text-muted-foreground">{`${count()} 项操作挂起中 · 全部列出供你核对`}</Text>
        </If>
        <Each of={task().pending} key={(a) => a.id}>
          {(approval, idx) => (
            <View class="gap-1.5">
              <View class="flex-row items-start gap-2">
                <If when={count() > 1}>
                  <Text class="shrink-0 text-small font-semibold text-muted-foreground" style={{ fontFamily: MONO }}>{`${idx() + 1}`}</Text>
                </If>
                <Text class="min-w-0 flex-1 text-small font-medium leading-5 text-foreground">{approval().action}</Text>
              </View>
              <If when={approval().command !== undefined}>
                <View class="rounded-[8px] bg-secondary/50 px-3 py-2">
                  <Text
                    testID="approval-raw-command"
                    class="select-text text-small leading-5 text-foreground"
                    style={{ fontFamily: MONO }}
                  >
                    {approval().command ?? ""}
                  </Text>
                  <If when={(approval().cwd ?? "").length > 0}>
                    <View class="mt-1 flex-row items-center gap-1.5"><Text class="text-caption text-faint">cwd:</Text><Text class="min-w-0 flex-1 truncate text-caption text-faint" style={{ fontFamily: MONO }}>{approval().cwd}</Text></View>
                  </If>
                </View>
              </If>
              <If when={approval().command === undefined && approval().rawText !== undefined}>
                <View class="rounded-[8px] bg-secondary/50 px-3 py-2">
                  <Text class="text-caption text-muted-foreground">{approval().rawTextLabel ?? "原始参数"}</Text>
                  <Text testID="approval-raw-text" class="mt-0.5 text-small leading-relaxed text-foreground" style={{ fontFamily: MONO }}>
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
                <View testID="approval-external-risk-hint" class="flex-row items-center gap-1.5 rounded-lg bg-approval/[0.08] px-2.5 py-1.5">
                  <Icon name="info" class="size-3.5 shrink-0 tint-approval" />
                  <Text class="min-w-0 flex-1 text-caption leading-relaxed text-approval">
                    本轮读取过外部网页内容，批准前请核对上方原始命令与目录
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
          <View class="flex-row items-center gap-3 border-t border-border/50 pt-2.5">
            <BaseButton
              testID="reject-reason-toggle"
              onPress={() => reasonOpen.set(!reasonOpen())}
              class="h-7 flex-row items-center rounded-md px-1.5 hover:bg-secondary"
            >
              <Text class="text-caption font-medium text-muted-foreground">附意见退回</Text>
            </BaseButton>
            <View class="flex-1" />
            <Button label="拒绝" variant="secondary" size="sm" disabled={busy()} onPress={() => reject(task().id)} />
            <Button
              testID="approval-approve-btn"
              label={busy() ? "处理中…" : count() > 1 ? `批准这 ${count()} 条` : "批准"}
              size="sm"
              disabled={busy()}
              onPress={() => approve(task().id)}
            />
          </View>

          <QuickTrustRow task={task} />

          <If when={reasonOpen()}>
            <View class="gap-2 rounded-[10px] bg-secondary/40 p-2.5">
              <Input
                testID="reject-reason-input"
                value={reasonText()}
                onChange={({ value }) => reasonText.set(value)}
                placeholder="哪里不对、希望怎么改？模型续跑会读到这句意见"
                class="h-8 rounded-md bg-card px-2.5 text-small text-foreground placeholder:text-faint"
              />
              <View class="flex-row items-center justify-between gap-2">
                <Text class="min-w-0 flex-1 text-caption text-faint">退回后按你的意见重新规划，不是原地重试</Text>
                <Button
                  testID="reject-with-reason"
                  label="按意见退回"
                  size="xs"
                  disabled={reasonText().trim().length === 0 || busy()}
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
    </View>
  );
}
