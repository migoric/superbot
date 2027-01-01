import { Clipboard, effect, signal, Text, View } from "nsh";
import { Input, Switch } from "nsh/base";
import { Button } from "../../ui/controls/button";
import { MONO } from "../../ui/foundation/type";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere";
import { bots } from "../state/store";
import {
  deleteWebhook,
  fetchWebhooks,
  patchWebhook,
  postWebhook,
  rotateWebhook,
  type WebhookDto,
} from "../core/api/client";

export function WebhookPanel() {
  const list = signal<WebhookDto[]>([]);
  const name = signal("");
  const task = signal("");
  const targetTaskId = signal("");
  const botId = signal<string | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const issued = signal<{ id: string; token: string } | null>(null);
  const feedback = signal<string | null>(null);

  const load = async () => {
    try {
      list.set(await fetchWebhooks());
    } catch (e) {
      error.set(e instanceof Error ? e.message : "读取 Webhook 失败");
    }
  };

  effect(() => {
    void load();
  });

  const replace = (next: WebhookDto) => {
    list.update((all) => all.map((item) => (item.id === next.id ? next : item)));
  };

  const create = async () => {
    if (busy()) return;
    if (name().trim().length < 2 || (task().trim().length < 2 && !targetTaskId().trim())) {
      error.set("请填写名称和收到事件后要执行的任务");
      return;
    }
    busy.set(true);
    error.set(null);
    feedback.set(null);
    try {
      const result = await postWebhook({
        name: name(),
        task: task(),
        botId: botId(),
        ...(targetTaskId().trim() ? { targetTaskId: targetTaskId().trim() } : {}),
      });
      list.update((all) => [result.webhook, ...all]);
      issued.set({ id: result.webhook.id, token: result.token });
      name.set("");
      task.set("");
      targetTaskId.set("");
    } catch (e) {
      error.set(e instanceof Error ? e.message : "创建失败");
    } finally {
      busy.set(false);
    }
  };

  const toggle = async (item: WebhookDto) => {
    try {
      replace(await patchWebhook(item.id, { enabled: !item.enabled }));
    } catch (e) {
      error.set(e instanceof Error ? e.message : "更新失败");
    }
  };

  const rotate = async (item: WebhookDto) => {
    try {
      const result = await rotateWebhook(item.id);
      replace(result.webhook);
      issued.set({ id: result.webhook.id, token: result.token });
      feedback.set(null);
    } catch (e) {
      error.set(e instanceof Error ? e.message : "轮换失败");
    }
  };

  const remove = async (item: WebhookDto) => {
    try {
      await deleteWebhook(item.id);
      list.update((all) => all.filter((x) => x.id !== item.id));
      if (issued()?.id === item.id) issued.set(null);
    } catch (e) {
      error.set(e instanceof Error ? e.message : "删除失败");
    }
  };

  const copyCurl = async (item: WebhookDto, token: string) => {
    const command = `curl -X POST '${item.path.startsWith("http") ? item.path : "http://127.0.0.1:8788" + item.path}' -H 'content-type: application/json' -H 'x-webhook-token: ${token}' -d '{"event":"test","summary":"替换为真实事件"}'`;
    await Clipboard.writeText(command).then(
      () => feedback.set("调用示例已复制（内含完整 token，请只发给可信接收方）。"),
      () => feedback.set("复制失败，请手动复制 token。"),
    );
  };

  return (
    <View class="mt-8 gap-3" testID="webhook-panel">
      <View class="gap-1 px-1">
        <Text class="text-subhead font-semibold text-foreground">外部事件触发</Text>
        <Text class="text-small text-muted-foreground">让 GitHub、CI、监控或脚本主动派活。每条 Webhook 用独立 token，外部内容只作为数据读取。</Text>
      </View>

      <View class="gap-3 rounded-lg border border-border/50 bg-card p-4" style={{ boxShadow: SHADOW_CARD }}>
        <View class="flex-row gap-3">
          <Input testID="webhook-name-input" value={name()} onChange={({ value }) => name.set(value)} placeholder="名称，例如：线上报错分析" class="h-10 min-w-0 flex-1 rounded-md border border-border bg-background/50 px-3 text-body text-foreground" />
          <Input testID="webhook-task-input" value={task()} onChange={({ value }) => task.set(value)} placeholder="收到事件后做什么，例如：总结报错并给排查顺序" class="h-10 min-w-0 flex-[2] rounded-md border border-border bg-background/50 px-3 text-body text-foreground" />
        </View>
        <View class="flex-row items-center gap-3">
          <Input
            testID="webhook-target-task-input"
            value={targetTaskId()}
            onChange={({ value }) => targetTaskId.set(value)}
            placeholder="可选：要叫醒的挂起任务 ID（填入后不再新建任务，直接把事件投递给它并提前叫醒）"
            class="h-10 min-w-0 flex-1 rounded-md border border-border bg-background/50 px-3 text-caption text-foreground"
          />
        </View>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Text class="mr-1 text-caption text-muted-foreground">执行专员</Text>
          <Button testID="webhook-bot-auto" label="自动分工" size="xs" variant={botId() === null ? "primary" : "secondary"} onPress={() => botId.set(null)} />
          <Each of={bots().filter((b) => b.kind === "text")} key={(b) => b.id}>
            {(b) => <Button testID={`webhook-bot-${b().id}`} label={b().name} size="xs" variant={botId() === b().id ? "primary" : "secondary"} onPress={() => botId.set(b().id)} />}
          </Each>
          <View class="flex-1" />
          <Button variant="primary" testID="webhook-create" label={busy() ? "创建中…" : "生成 Webhook"} size="sm" disabled={busy()} onPress={() => void create()} />
        </View>
      </View>

      <If when={issued() !== null}>
        <View class="gap-2 rounded-lg border border-approval/30 bg-approval/[0.06] p-4" testID="webhook-issued-token-card">
          <Text class="text-small font-semibold text-foreground">请立即保存 token —— 完整值只显示这一次</Text>
          <Text testID="webhook-issued-token" class="text-caption text-foreground" style={{ fontFamily: MONO }}>{issued()?.token ?? ""}</Text>
          <Text class="text-caption text-muted-foreground">请求地址：POST {list().find((w) => w.id === issued()?.id)?.path ?? ""}，请求头：x-webhook-token。外部访问需让发送方能连到这台 Mac（局域网或 Tailscale）。</Text>
          <View class="flex-row justify-end">
            <Button
              testID="webhook-copy-curl"
              label="复制 curl 调用示例"
              size="xs"
              variant="secondary"
              onPress={() => {
                const current = issued();
                const item = list().find((w) => w.id === current?.id);
                if (current && item) void copyCurl(item, current.token);
              }}
            />
          </View>
        </View>
      </If>

      <If when={error() !== null}>
        <Text testID="webhook-error" class="text-small text-destructive">{error() ?? ""}</Text>
      </If>
      <If when={feedback() !== null}>
        <Text testID="webhook-feedback" class="text-caption text-muted-foreground">{feedback() ?? ""}</Text>
      </If>

      <View class="gap-2">
        <Each of={list()} key={(item) => item.id}>
          {(item) => (
            <View class="flex-row items-center gap-3 rounded-lg border border-border/50 bg-card px-4 py-3" testID={`webhook-row-${item().id}`}>
              <View class="min-w-0 flex-1 gap-1">
                <Text class="text-body font-medium text-foreground">{item().name}</Text>
                <Text class="truncate text-caption text-muted-foreground">{`${item().targetTaskId ? `叫醒 ${item().targetTaskId} · ` : ""}${item().task} · POST ${item().path}`}</Text>
                <Text class="text-caption text-faint">{`已触发 ${item().triggerCount} 次 · token ${item().tokenPreview}`}</Text>
              </View>
              <Switch testID={`webhook-toggle-${item().id}`} checked={item().enabled} onChange={() => void toggle(item())} trackClass="h-[26px] w-[46px] flex-row items-center rounded-full bg-border px-[3px] checked:bg-primary" thumbClass="size-[20px] rounded-full bg-white" />
              <Button testID={`webhook-rotate-${item().id}`} label="换 token" size="xs" variant="ghost" onPress={() => void rotate(item())} />
              <Button testID={`webhook-delete-${item().id}`} label="删除" size="xs" variant="ghost" onPress={() => void remove(item())} />
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}
