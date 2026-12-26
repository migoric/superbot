import { effect, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { API_BASE } from "../core/api";
import {
  composerRef,
  connection,
  deliberateMode,
  dispatch,
  dispatchError,
  dispatchCastBotIds,
  draft,
  previewRouteSoon,
  routePlan,
  routePlanActive,
  routePreview,
  sending,
  targetBotId,
} from "../state/store";
import { phoneInputFocused } from "./phone-state";
import { glassStyle } from "../../ui/foundation/native";

/**
 * 手机底部唯一派活 Input 实例：
 * 从点将组队、免打字速派到键盘打字全程不卸载重建（只切换上方浮层槽位）。
 * 点选好的组队 botIds 通过 dispatchCastBotIds 直接进入 /route 与 /dispatch。
 */
export function PhoneDispatchInputBar(props: { onSent?: () => void }) {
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
  const castIds = () => dispatchCastBotIds();

  effect(() => {
    previewRouteSoon(draft(), targetBotId());
  });

  const send = () => {
    void dispatch().then(() => {
      if (!draft().trim()) props.onSent?.();
    });
  };

  return (
    <View class="w-full gap-1 px-3" style={{ alignSelf: "stretch" }}>
      <If when={offline()}>
        <Text class="px-2 text-xs text-destructive">{`未连接本地服务（${API_BASE}）`}</Text>
      </If>
      <If when={!offline() && dispatchError() !== null}>
        <Text testID="dispatch-error" class="px-2 text-xs text-destructive">{dispatchError() ?? ""}</Text>
      </If>
      <If when={specialText().length > 0}>
        <Text testID="phone-special" class="px-2 text-xs font-medium text-signal-ink">{specialText()}</Text>
      </If>
      <If when={plan() !== null} else={
        <If when={route()}>
          {(bot) => (
            <Text class="px-2 text-xs text-muted-foreground">
              {`预计交给 ${bot().name}${bot().acts === true ? " · 需批准" : ""}`}
            </Text>
          )}
        </If>
      }>
        <Text class="px-2 text-xs text-muted-foreground">
          {`预计分工 ${planText()}${(plan()?.approvals ?? 0) > 0 ? ` · 需 ${plan()?.approvals ?? 0} 次批准` : ""}`}
        </Text>
      </If>

      <View
        class="w-full gap-2 rounded-[24px] border border-primary/15 p-2"
        style={{
          ...glassStyle({ kind: "regular", blur: 24 }),
          boxShadow: "0 8px 24px -12px rgba(20,30,26,0.22)",
        }}
      >
        <View class="flex-row items-center gap-2">
          <Input
            ref={composerRef}
            testID="dispatch"
            value={draft()}
            onChange={({ value }) => {
              draft.set(value);
              if (dispatchError() !== null) dispatchError.set(null);
            }}
            onFocus={() => phoneInputFocused.set(true)}
            onBlur={() => phoneInputFocused.set(false)}
            onSubmit={send}
            submitBehavior="submit"
            returnKeyType="send"
            placeholder={castIds().length > 0 ? "给点中的专员交代任务…" : "输入指令，或 @ 点名专员…"}
            class="h-10 min-w-0 flex-1 rounded-xl bg-secondary/70 px-3 text-small text-foreground placeholder:text-faint"
          />
          <Button
            testID="phone-dock-send"
            label={sending() ? "派活中" : "派活"}
            size="sm"
            class="h-9 rounded-full px-4"
            disabled={draft().trim().length === 0 || sending()}
            onPress={send}
          />
        </View>
        <View class="flex-row items-center justify-between pl-1 pr-1">
          <View class="flex-row items-center gap-2">
            <BaseButton
              testID="phone-deliberate"
              onPress={() => {
                const next = !deliberateMode();
                deliberateMode.set(next);
                // 圆桌辩论与点将组队互斥：开启辩论即清空已点名的队员，界面不再需要解释「谁不触发谁」
                if (next) dispatchCastBotIds.set([]);
                previewRouteSoon(draft(), targetBotId());
              }}
              class={`flex-row h-8 items-center justify-center gap-1 rounded-full px-3 ${deliberateMode() ? "bg-primary" : "bg-secondary/80"}`}
            >
              <Icon name="users" class={`size-3.5 ${deliberateMode() ? "tint-primary-foreground" : "tint-muted-foreground"}`} />
              <Text class={`text-caption font-medium ${deliberateMode() ? "text-primary-foreground" : "text-muted-foreground"}`}>圆桌辩论</Text>
            </BaseButton>
            <If when={castIds().length > 0}>
              <Text class="text-caption text-muted-foreground">{`已点名 ${castIds().length} 位专员`}</Text>
            </If>
          </View>
          <Text class="text-[11px] text-faint">{draft().trim().length > 0 ? `${draft().trim().length} 字` : ""}</Text>
        </View>
      </View>
    </View>
  );
}
