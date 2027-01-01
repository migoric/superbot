import { signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Button } from "../../ui/controls/button";
import { postGatewayTrust } from "../core/api/client";
import { gatewayPolicy, refresh, refreshGovernance, type Task } from "../state/store";

/**
 * 审批卡「顺手放权」：当场决定以后这类操作不再问。
 *
 * 产品纪律（与准则页的严格二段确认同源，不另开隐式放权口子）：
 * - code_agent 只对「当前精确项目目录 cwd」放权（不扩到整个机器）；没有精确 cwd 就不显示；
 * - screen_click / screen_set_text 按工具类型放权；
 * - 必须点一下展开范围说明 → 再点「确认放权」才真正 POST /gateway/trust；
 * - 后端开启放权后自动放行当前挂起的同类任务，这里绝不重复调 approve（避免双批准竞态）。
 */

export interface QuickTrustTarget {
  key: string;
  tool: "code_agent" | "screen_click" | "screen_set_text";
  cwd?: string;
  buttonLabel: string;
  scopeText: string;
}

export function trustTargetForTask(task: Task): QuickTrustTarget | null {
  const policy = gatewayPolicy();
  const candidates = policy?.trust?.candidates ?? [];
  const isToolOn = (tool: string) => candidates.find((c) => c.name === tool)?.autoApprove === true;
  const cwdOn = (cwd: string) => candidates.find((c) => c.name === "code_agent")?.cwds?.includes(cwd) === true;

  const codeItem = task.pending.find((p) => p.tool === "code_agent" && (p.cwd ?? "").trim().length > 0);
  if (codeItem) {
    const cwd = (codeItem.cwd ?? "").trim();
    if (!cwdOn(cwd)) {
      return {
        key: `code_agent:${cwd}`,
        tool: "code_agent",
        cwd,
        buttonLabel: "本目录以后免批",
        scopeText: `仅对项目目录「${cwd}」精确生效（子目录与其它目录仍然每次问你），适用于所有编程引擎`,
      };
    }
  }

  for (const name of ["screen_click", "screen_set_text"] as const) {
    const item = task.pending.find((p) => p.tool === name);
    if (!item || isToolOn(name)) continue;
    const label = name === "screen_click" ? "点击屏幕元素" : "向输入框写入文本";
    return {
      key: name,
      tool: name,
      buttonLabel: `「${label}」以后免批`,
      scopeText: `对整台 Mac 的「${label}」操作生效（不针对单个 App），开启后每次直接执行`,
    };
  }
  return null;
}

const openKey = signal<string | null>(null);
const busyKey = signal<string | null>(null);
const inlineError = signal<string | null>(null);

export function QuickTrustRow(props: { task: () => Task; testID?: string; touchFriendly?: boolean }) {
  const target = () => trustTargetForTask(props.task());
  const cardKey = () => `${props.task().id}:${target()?.key ?? ""}`;
  const isOpen = () => target() !== null && openKey() === cardKey();
  const isBusy = () => target() !== null && busyKey() === cardKey();
  const baseTestID = props.testID ?? "approval-quick-trust";
  const grant = (ttlMinutes?: number) => {
    const t = target();
    if (!t || busyKey() !== null) return;
    busyKey.set(cardKey());
    inlineError.set(null);
    void (async () => {
      try {
        await postGatewayTrust(t.tool, true, t.cwd, ttlMinutes);
        openKey.set(null);
        await Promise.all([refreshGovernance(), refresh()]);
      } catch (e) {
        inlineError.set(e instanceof Error ? e.message : String(e));
      } finally {
        busyKey.set(null);
      }
    })();
  };

  return (
    <If when={target() !== null}>
      <View class="gap-2">
        <If
          when={isOpen()}
          else={
            <View class="flex-row items-center justify-between">
              <Text class="text-caption text-faint">总是重复这一步？</Text>
              <BaseButton
                testID={baseTestID}
                onPress={() => {
                  inlineError.set(null);
                  openKey.set(cardKey());
                }}
                class={`flex-row items-center justify-center rounded-lg px-2 transition-colors hover:bg-approval/10 ${props.touchFriendly ? "min-h-[40px]" : "h-6"}`}
              >
                <Text class="text-caption font-medium text-signal-ink">{target()?.buttonLabel ?? ""}</Text>
              </BaseButton>
            </View>
          }
        >
          <View testID={`${baseTestID}-panel`} class="gap-2.5 rounded-md border border-signal/25 bg-card/95 p-3">
            <Text class="text-small font-semibold text-foreground">确认顺手放权（免审批）</Text>
            <Text class="text-caption leading-relaxed text-muted-foreground">{target()?.scopeText ?? ""}</Text>
            <Text class="text-caption leading-snug text-approval">
              开启后，当前正在等的这批同类任务也会立即接着跑；每次自动批准都会记入执行记录，随时可在「治理」页收回。也可选「仅 30 分钟免批」，到期自动恢复人工审批。
            </Text>
            <If when={inlineError() !== null}>
              <Text testID={`${baseTestID}-error`} class="text-caption text-destructive">{inlineError() ?? ""}</Text>
            </If>
            <View class="flex-row flex-wrap items-center justify-end gap-2">
              <Button
                testID={`${baseTestID}-cancel`}
                label="取消"
                variant="secondary"
                size="sm"
                disabled={isBusy()}
                onPress={() => {
                  openKey.set(null);
                  inlineError.set(null);
                }}
              />
              <Button
                testID={`${baseTestID}-confirm-30m`}
                label="仅 30 分钟免批"
                variant="secondary"
                size="sm"
                disabled={isBusy()}
                onPress={() => grant(30)}
              />
              <Button variant="primary"
                testID={`${baseTestID}-confirm`}
                label={isBusy() ? "放权中…" : "确认放权并继续"}
                size="sm"
                disabled={isBusy()}
                onPress={() => grant()}
              />
            </View>
          </View>
        </If>
      </View>
    </If>
  );
}
