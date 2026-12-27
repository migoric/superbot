import { Clipboard, Scroll, Text, View, signal } from "nsh";
import { AlertDialog, Button as BaseButton, Input, Switch } from "nsh/base";
import { Icon } from "../../../ui/icon";
import {
  deleteWebhook,
  fetchWebhooks,
  patchWebhook,
  postWebhook,
  rotateWebhook,
  type WebhookDto,
} from "../../core/api/client";
import { bots, isCollabOwner } from "../../state/store";

const SWITCH_TRACK = "h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] transition-colors duration-200 checked:bg-primary";
const SWITCH_THUMB = "size-[20px] rounded-full bg-white transition-transform duration-200 checked:translate-x-[20px]";

/** 手机 Webhook 管理（复用桌面同一套 API，交互改为 44pt 触控行与原生底部确认） */
export function PhoneWebhooksPanel() {
  const list = signal<WebhookDto[]>([]);
  const name = signal("");
  const task = signal("");
  const botId = signal<string | null>(null);
  const busy = signal(false);
  const loading = signal(true);
  const error = signal<string | null>(null);
  const issued = signal<{ id: string; name: string; path: string; token: string } | null>(null);
  const feedback = signal<string | null>(null);

  void (async () => {
    try {
      list.set(await fetchWebhooks());
      error.set(null);
    } catch (e) {
      error.set(e instanceof Error ? e.message : "读取 Webhook 失败");
    } finally {
      loading.set(false);
    }
  })();

  const replace = (next: WebhookDto) => list.update((all) => all.map((x) => (x.id === next.id ? next : x)));

  const create = async () => {
    if (busy()) return;
    if (name().trim().length < 2 || task().trim().length < 2) {
      error.set("请填写名称和收到事件后要执行的任务");
      return;
    }
    busy.set(true);
    error.set(null);
    feedback.set(null);
    try {
      const result = await postWebhook({ name: name(), task: task(), botId: botId() });
      list.update((all) => [result.webhook, ...all]);
      issued.set({ id: result.webhook.id, name: result.webhook.name, path: result.webhook.path, token: result.token });
      name.set("");
      task.set("");
    } catch (e) {
      error.set(e instanceof Error ? e.message : "创建失败");
    } finally {
      busy.set(false);
    }
  };

  const copyCurl = async (item: { path: string }, token: string) => {
    const base = item.path.startsWith("http") ? item.path : `http://127.0.0.1:8788${item.path}`;
    const curl = `curl -X POST '${base}' -H 'content-type: application/json' -H 'x-webhook-token: ${token}' -d '{"event":"test","summary":"替换为真实事件"}'`;
    await Clipboard.writeText(curl).then(
      () => feedback.set("调用示例已复制到手机剪贴板（含完整 token，请只发给可信方）。"),
      () => feedback.set("复制失败，请重试。"),
    );
  };

  return (
    <View class="gap-3 px-4 pb-8 pt-2" testID="phone-webhooks-panel">
      <If when={!isCollabOwner()}>
        <View class="rounded-2xl border border-border/50 bg-card p-4">
          <Text class="text-small leading-relaxed text-muted-foreground">Webhook 属于外部触发配置，仅限负责人查看与管理。</Text>
        </View>
      </If>

      <If when={isCollabOwner()}>
        <If when={issued() !== null}>
          <View testID="phone-webhook-issued" class="gap-2 rounded-[20px] border border-primary/30 bg-primary/[0.06] p-3.5">
            <View class="flex-row items-center gap-2">
              <Text class="flex-1 text-small font-semibold text-foreground">「{issued()?.name ?? ""}」的访问令牌（仅显示这一次）</Text>
            </View>
            <Text class="rounded-lg bg-card px-2.5 py-2 font-mono text-xs text-foreground">{issued()?.token ?? ""}</Text>
            <View class="flex-row gap-2">
              <BaseButton
                testID="phone-webhook-copy-curl"
                onPress={() => {
                  const i = issued();
                  if (i) void copyCurl(i, i.token);
                }}
                class="h-10 flex-1 items-center justify-center rounded-xl bg-primary"
              >
                <Text class="text-caption font-semibold text-primary-foreground">复制调用 curl 示例</Text>
              </BaseButton>
              <BaseButton
                testID="phone-webhook-dismiss-token"
                onPress={() => issued.set(null)}
                class="h-10 items-center justify-center rounded-xl bg-secondary px-3"
              >
                <Text class="text-caption text-foreground">我已保存</Text>
              </BaseButton>
            </View>
          </View>
        </If>

        {/* 新建表单 */}
        <View class="gap-2.5 rounded-[20px] border border-border/50 bg-card p-3.5">
          <Text class="text-body font-semibold text-foreground">接入外部事件</Text>
          <Text class="text-caption leading-relaxed text-muted-foreground">让 GitHub、CI、监控或脚本主动派活；每条 Webhook 用独立 token，外部内容只作为数据读取。</Text>
          <Input
            testID="phone-wh-name"
            value={name()}
            onChange={({ value }) => name.set(value)}
            placeholder="名称，例如：线上报错分析"
            class="h-11 rounded-xl border border-border bg-background/60 px-3 text-small text-foreground placeholder:text-faint"
          />
          <Input
            testID="phone-wh-task"
            value={task()}
            onChange={({ value }) => task.set(value)}
            placeholder="收到事件后做什么，例如：总结报错并给排查顺序"
            class="h-11 rounded-xl border border-border bg-background/60 px-3 text-small text-foreground placeholder:text-faint"
          />
          <Scroll horizontal class="w-full">
            <View class="flex-row items-center gap-1.5 py-0.5">
              <BaseButton
                testID="phone-wh-bot-auto"
                onPress={() => botId.set(null)}
                class={`h-8 items-center justify-center rounded-full px-3 ${botId() === null ? "bg-primary" : "bg-secondary"}`}
              >
                <Text class={`text-caption ${botId() === null ? "text-primary-foreground" : "text-foreground"}`}>自动分工</Text>
              </BaseButton>
              <Each of={bots().filter((b) => b.kind === "text")} key={(b) => b.id}>
                {(b) => (
                  <BaseButton
                    testID={`phone-wh-bot-${b().id}`}
                    onPress={() => botId.set(b().id)}
                    class={`h-8 items-center justify-center rounded-full px-3 ${botId() === b().id ? "bg-primary" : "bg-secondary"}`}
                  >
                    <Text class={`text-caption ${botId() === b().id ? "text-primary-foreground" : "text-foreground"}`}>{b().name}</Text>
                  </BaseButton>
                )}
              </Each>
            </View>
          </Scroll>
          <BaseButton
            testID="phone-wh-create"
            disabled={busy()}
            onPress={() => void create()}
            class="h-11 w-full items-center justify-center rounded-xl bg-primary"
          >
            <Text class="text-small font-semibold text-primary-foreground">{busy() ? "创建中…" : "生成 Webhook"}</Text>
          </BaseButton>
        </View>

        <If when={error() !== null}>
          <Text testID="phone-webhook-error" class="text-caption text-destructive">{error() ?? ""}</Text>
        </If>
        <If when={feedback() !== null}>
          <Text testID="phone-webhook-feedback" class="text-caption text-done">{feedback() ?? ""}</Text>
        </If>
        <If when={loading()}>
          <Text class="py-3 text-center text-caption text-muted-foreground">正在读取 Webhook…</Text>
        </If>

        <Each of={list()} key={(w) => w.id}>
          {(w) => (
            <View testID={`phone-wh-row-${w().id}`} class="gap-2.5 rounded-[20px] border border-border/50 bg-card p-3.5">
              <View class="flex-row items-center gap-2.5">
                <View class="min-w-0 flex-1">
                  <Text class="text-body font-semibold text-foreground">{w().name}</Text>
                  <Text class="mt-0.5 text-caption text-muted-foreground" style={{ numberOfLines: 2 }}>{w().task}</Text>
                  <Text class="mt-1 font-mono text-[11px] text-faint">{`${w().path} · 令牌 ${w().tokenPreview} · 触发 ${w().triggerCount} 次`}</Text>
                </View>
                <Switch
                  testID={`phone-wh-toggle-${w().id}`}
                  checked={w().enabled}
                  onChange={(e) => void patchWebhook(w().id, { enabled: e.checked }).then(replace).catch(() => undefined)}
                  trackClass={SWITCH_TRACK}
                  thumbClass={SWITCH_THUMB}
                />
              </View>
              <View class="flex-row items-center justify-end gap-2">
                <BaseButton
                  testID={`phone-wh-rotate-${w().id}`}
                  onPress={() => {
                    void rotateWebhook(w().id).then((r) => {
                      replace(r.webhook);
                      issued.set({ id: r.webhook.id, name: r.webhook.name, path: r.webhook.path, token: r.token });
                    }).catch(() => error.set("轮换令牌失败"));
                  }}
                  class="h-10 items-center justify-center rounded-xl bg-secondary px-3"
                >
                  <Text class="text-caption text-foreground">轮换令牌</Text>
                </BaseButton>
                <BaseButton
                  testID={`phone-wh-del-${w().id}`}
                  onPress={() => {
                    void AlertDialog.show({
                      title: `删除 Webhook「${w().name}」？`,
                      description: "删除后外部再用旧地址和令牌触发会立即失效。",
                      presentation: "actionSheet",
                      actions: [
                        { id: "del", label: "删除 Webhook", role: "destructive" },
                        { id: "cancel", label: "取消", role: "cancel" },
                      ],
                    }).then(async (res) => {
                      if (res.action !== "del") return;
                      await deleteWebhook(w().id);
                      list.update((all) => all.filter((x) => x.id !== w().id));
                      if (issued()?.id === w().id) issued.set(null);
                    }).catch(() => undefined);
                  }}
                  class="h-10 items-center justify-center rounded-xl bg-destructive/10 px-3"
                >
                  <Icon name="x" class="size-3.5 tint-destructive" />
                  <Text class="ml-1 text-caption font-medium text-destructive">删除</Text>
                </BaseButton>
              </View>
            </View>
          )}
        </Each>
        <If when={!loading() && list().length === 0}>
          <Text class="py-4 text-center text-caption text-muted-foreground">还没有 Webhook，填上方表单即可生成第一条。</Text>
        </If>
      </If>
    </View>
  );
}
