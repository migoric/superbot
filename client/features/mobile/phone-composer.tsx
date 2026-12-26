/** 手机底部常驻派活栏：实时分工预判、圆桌开关与发送 */

import { Button } from "../../ui/button";
import { API_BASE } from "../core/api";
import { composerRef, connection, deliberateMode, dispatch, dispatchError, draft, previewRouteSoon, routePlan, routePlanActive, routePreview, sending, targetBotId } from "../state/store";
import { colorScheme, effect, signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";

export function PhoneComposer() {
  const route = () => routePreview();
  const raw = () => routePlan();
  const plan = () => routePlanActive();
  const planText = () => (plan()?.steps ?? []).map((s) => s.name).join(" → ");
  const specialText = () =>
    raw()?.intent === "rule"
      ? `记成 ${raw()?.rule?.name ?? ""} 的长期规矩 · 以后每次开工都带上`
      : raw()?.intent === "automate"
        ? `定时自动化 · ${raw()?.automation?.human ?? ""} 到点自己开工`
        : "";
  const offline = () => connection() === "offline";
  // 和桌面同一套 /route 预判（手机也可以一句话拆给多位专员）
  effect(() => {
    previewRouteSoon(draft(), targetBotId());
  });
  return (
    <View
      class="gap-1.5 border-t border-border/60 px-3 pb-2 pt-2"
      ios={{ backdropMaterial: "thin" }}
      style={{
        backdropFilter: "blur(22px)",
        backgroundColor: colorScheme() === "dark" ? "rgba(20, 24, 22, 0.78)" : "rgba(250, 251, 250, 0.78)",
      }}
    >
      <If when={offline()}>
        <Text class="px-1 text-xs text-destructive">{`未连接本地服务（${API_BASE}）`}</Text>
      </If>
      <If when={!offline() && dispatchError() !== null}>
        <Text testID="dispatch-error" class="px-1 text-small text-destructive">{dispatchError() ?? ""}</Text>
      </If>
      <If when={specialText().length > 0}>
        <Text testID="phone-special" class="px-1 text-small font-medium text-signal-ink">{specialText()}</Text>
      </If>
      <If when={plan() !== null} else={
        <If when={route()}>
          {(bot) => (
            <Text class="px-1 text-small text-muted-foreground">
              {`大概交给 ${bot().name}${bot().acts === true ? " · 需要你批准" : ""}`}
            </Text>
          )}
        </If>
      }>
        <Text class="px-1 text-small text-muted-foreground">
          {`预计分工 ${planText()} · ${plan()?.intent === "swarm" ? "并行" : "顺次"}${(plan()?.approvals ?? 0) > 0 ? ` · 需 ${plan()?.approvals ?? 0} 次批准` : ""}`}
        </Text>
      </If>
      <View class="flex-row items-center justify-between px-1">
        <Text class="text-caption text-faint">{deliberateMode() ? "圆桌已开：多人交锋后中枢定稿" : "普通派活 · 中枢分派"}</Text>
        <BaseButton
          testID="phone-deliberate"
          onPress={() => {
            const next = !deliberateMode();
            deliberateMode.set(next);
            previewRouteSoon(draft(), targetBotId());
          }}
          class={`justify-center shrink-0 h-6 flex-row items-center rounded-full px-2.5 ${deliberateMode() ? "bg-primary" : "bg-secondary/80"}`}
        >
          <Text class={`text-caption font-medium ${deliberateMode() ? "text-primary-foreground" : "text-muted-foreground"}`}>圆桌</Text>
        </BaseButton>
      </View>
      <View class="flex-row items-center gap-2">
        <Input
          ref={composerRef}
          testID="dispatch"
          value={draft()}
          onChange={({ value }) => {
            draft.set(value);
            if (dispatchError() !== null) dispatchError.set(null);
          }}
          onSubmit={() => {
            void dispatch();
          }}
          submitBehavior="submit"
          returnKeyType="send"
          placeholder="派一个活…"
          class="h-10 min-w-0 flex-1 rounded-lg bg-muted px-3 text-body text-foreground placeholder:text-faint"
        />
        <Button
          label={sending() ? "派活中" : "派活"}
          size="lg"
          class="h-10 rounded-lg"
          disabled={draft().trim().length === 0 || sending()}
          onPress={() => {
            void dispatch();
          }}
        />
      </View>
    </View>
  );
}
