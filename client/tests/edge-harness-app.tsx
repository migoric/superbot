import { Text, View, effect, mount, signal } from "nsh";
import { EdgeCapsuleView } from "../features/edge/capsule-view";
import { EdgeWorkbenchPanel } from "../features/edge/workbench-panel";
import { edgeFollowUp, edgeHovered, edgeWorkbenchOpen, estimateCardHeight, pickEdgeApprovalTasks, pickEdgeDoneTasks, pickEdgeRunningTasks } from "../features/edge/edge-state";
import { refresh, tasks } from "../features/state/store";

/** 仅供 tests/edge-companion.test.tsx 使用：把胶囊与工作台挂在同一普通窗口里测试纯交互（不碰原生多窗口） */
function EdgeHarnessApp() {
  const mainOpenedCount = signal(0);
  const lastOpenedTaskId = signal("");

  effect(() => {
    void refresh();
  });

  return (
    <View class="flex-1 flex-row items-center justify-between gap-4 bg-[#0c1512] px-6 py-4">
      <View class="flex-row items-center gap-3">
        <View style={{ width: 240, height: 158 }}>
          <EdgeCapsuleView
            expanded={edgeHovered()}
            onOpenMain={() => mainOpenedCount.update((n) => n + 1)}
            onOpenWorkbench={(focusApprovals) => {
              if (focusApprovals) edgeWorkbenchOpen.set(true);
              else edgeWorkbenchOpen.set(true);
            }}
            onHoverChange={(h) => edgeHovered.set(h)}
          />
        </View>
        <View class="flex-col gap-1">
          <Text testID="harness-main-count" class="text-caption text-[#9ec0b1]">{String(mainOpenedCount())}</Text>
          <Text testID="harness-last-task" class="text-caption text-[#9ec0b1]">{lastOpenedTaskId() || "none"}</Text>
        </View>
      </View>

      <If
        when={edgeWorkbenchOpen()}
        else={
          <View testID="harness-closed-placeholder" style={{ width: 492, height: 120 }} class="items-center justify-center">
            <Text class="text-caption text-[#9ec0b1]">工作台已收起</Text>
          </View>
        }
      >
        <View
          style={{
            width: 492,
            height: estimateCardHeight(
              {
                runningCount: pickEdgeRunningTasks(tasks(), 3).length,
                approvalCount: pickEdgeApprovalTasks(tasks(), 4).length,
                doneCount: pickEdgeDoneTasks(tasks(), 2).length,
                hasFollowUp: edgeFollowUp() !== null,
              },
              680,
            ),
          }}
        >
          <EdgeWorkbenchPanel
            onClose={() => edgeWorkbenchOpen.set(false)}
            onOpenMain={() => mainOpenedCount.update((n) => n + 1)}
            onOpenTaskInMain={(id) => lastOpenedTaskId.set(id)}
          />
        </View>
      </If>
    </View>
  );
}

edgeWorkbenchOpen.set(true);

mount(() => <EdgeHarnessApp />);
