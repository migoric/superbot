import { Clipboard, Text, View, effect, signal } from "nsh";
import { Input } from "nsh/base";
import { SHADOW_CARD } from "../../ui/foundation/atmosphere";
import { Button } from "../../ui/button";
import type { McpServerDto } from "../core/api";
import {
  createMcpServerApi,
  deleteMcpServerApi,
  fetchMcpOverview,
  importMcpServersApi,
  refreshMcpServerApi,
  setMcpReverseApi,
  toggleMcpServerApi,
} from "../core/api";
import { FIELD, ChoiceChip } from "./shared";

function statusLabel(s: McpServerDto): string {
  if (s.status === "ready") return `已连接 · ${s.toolCount} 个工具`;
  if (s.status === "connecting") return "连接中…";
  if (s.status === "error") return "连接失败";
  return "已停用";
}

function statusDot(s: McpServerDto): string {
  if (s.status === "ready") return "bg-done";
  if (s.status === "connecting") return "bg-approval";
  if (s.status === "error") return "bg-destructive";
  return "bg-faint";
}

function parseKeyValueLines(raw: string): Record<string, string> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) if (typeof v === "string") out[k] = v;
      return out;
    }
  } catch { /* 不是 JSON，按行 KEY=VALUE 解析 */ }
  const out: Record<string, string> = {};
  for (const line of trimmed.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) return undefined;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return out;
}

export function McpServersCard() {
  const servers = signal<McpServerDto[]>([]);
  const loading = signal(false);
  const busyId = signal<string | null>(null);
  const error = signal<string | null>(null);
  const msg = signal<string | null>(null);
  const formOpen = signal(false);
  const importMode = signal(false);
  const nameInput = signal("");
  const transport = signal<"stdio" | "http">("stdio");
  const commandInput = signal("");
  const argsInput = signal("");
  const urlInput = signal("");
  const envInput = signal("");
  const headersInput = signal("");
  const approvalInput = signal(false);
  const importText = signal("");
  const confirmDeleteId = signal<string | null>(null);
  const expandedId = signal<string | null>(null);

  const load = () => {
    if (loading()) return;
    loading.set(true);
    void fetchMcpOverview(false)
      .then((o) => { servers.set(o.servers); error.set(null); })
      .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
      .finally(() => loading.set(false));
  };

  effect(() => {
    const timer = setTimeout(load, 0);
    return () => clearTimeout(timer);
  });

  const addServer = () => {
    if (busyId()) return;
    error.set(null);
    msg.set(null);
    const env = transport() === "stdio" ? parseKeyValueLines(envInput()) : {};
    if (!env) { error.set("环境变量格式不对：请填 JSON 对象或每行 KEY=VALUE"); return; }
    const headers = transport() === "http" ? parseKeyValueLines(headersInput()) : {};
    if (!headers) { error.set("请求头格式不对：请填 JSON 对象或每行 KEY=VALUE"); return; }
    const args = argsInput().trim()
      ? argsInput().trim().startsWith("[")
        ? (() => { try { const a = JSON.parse(argsInput()); return Array.isArray(a) ? a.map(String) : null; } catch { return null; } })()
        : argsInput().trim().split(/\s+/).filter(Boolean)
      : [];
    if (!args) { error.set("启动参数请按空格分隔，或填 JSON 字符串数组"); return; }
    busyId.set("create");
    void createMcpServerApi({
      name: nameInput().trim(),
      transport: transport(),
      ...(transport() === "stdio" ? { command: commandInput().trim(), args } : { url: urlInput().trim() }),
      env,
      headers,
      requireApproval: approvalInput(),
    })
      .then((r) => {
        servers.set(r.servers);
        const created = r.server;
        msg.set(created.status === "ready" ? `已接入 ${created.name}（${created.toolCount} 个工具）` : `已保存 ${created.name}（${statusLabel(created)}${created.error ? `：${created.error}` : ""}）`);
        nameInput.set(""); commandInput.set(""); argsInput.set(""); urlInput.set(""); envInput.set(""); headersInput.set("");
        formOpen.set(false);
      })
      .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
      .finally(() => busyId.set(null));
  };

  const doImport = () => {
    if (busyId()) return;
    let parsed: Record<string, unknown>;
    try {
      const p = JSON.parse(importText()) as unknown;
      if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("not object");
      parsed = p as Record<string, unknown>;
    } catch {
      error.set("请输入合法的 JSON（例如 Claude Desktop 的 {\"mcpServers\": {...}} 片段）");
      return;
    }
    busyId.set("import");
    error.set(null);
    void importMcpServersApi(parsed)
      .then((r) => {
        servers.set(r.servers);
        msg.set(`成功导入/更新 ${r.imported.length} 个连接器${r.errors.length ? `，${r.errors.length} 个失败（${r.errors[0]?.name}：${r.errors[0]?.error}）` : ""}`);
        if (r.imported.length > 0 && r.errors.length === 0) importText.set("");
      })
      .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
      .finally(() => busyId.set(null));
  };

  const toggle = (s: McpServerDto) => {
    if (busyId()) return;
    busyId.set(s.id);
    void toggleMcpServerApi(s.id, !s.enabled)
      .then((r) => servers.set(r.servers))
      .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
      .finally(() => busyId.set(null));
  };

  const refresh = (s: McpServerDto) => {
    if (busyId()) return;
    busyId.set(s.id);
    error.set(null);
    void refreshMcpServerApi(s.id)
      .then((r) => {
        servers.set(r.servers);
        msg.set(r.server.status === "ready" ? `${r.server.name} 已刷新（${r.server.toolCount} 个工具）` : `${r.server.name} 重连结果：${statusLabel(r.server)}`);
      })
      .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
      .finally(() => busyId.set(null));
  };

  const remove = (s: McpServerDto) => {
    if (busyId()) return;
    if (confirmDeleteId() !== s.id) {
      confirmDeleteId.set(s.id);
      setTimeout(() => { if (confirmDeleteId() === s.id) confirmDeleteId.set(null); }, 4_000);
      return;
    }
    confirmDeleteId.set(null);
    busyId.set(s.id);
    void deleteMcpServerApi(s.id)
      .then((r) => { servers.set(r.servers); msg.set(`已移除 ${s.name} 并关闭其子进程`); })
      .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
      .finally(() => busyId.set(null));
  };

  return (
    <View testID="mcp-servers-card" class="gap-4 rounded-[20px] border border-border/60 bg-card p-5" style={{ boxShadow: SHADOW_CARD }}>
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <Text class="text-body font-semibold text-foreground">外部工具扩展（MCP 连接器）</Text>
          <Text class="text-caption leading-relaxed text-muted-foreground">
            接入 GitHub、Notion、Playwright 等标准 MCP 服务，工具以 mcp_ 前缀挂进中枢主菜单，与本地工具共用审计、防打转和预算。审批类工具会挂起等你拍板；连接在后台进行，失败不影响其它任务。
          </Text>
        </View>
        <Button testID="mcp-reload-btn" label={loading() ? "刷新中…" : "刷新状态"} variant="ghost" size="sm" disabled={loading()} onPress={load} />
      </View>

      <If when={servers().length > 0}>
        <View class="gap-2">
          <Each of={servers()} key={(s) => s.id}>
            {(s) => (
              <View testID={`mcp-item-${s().id}`} class="gap-2 rounded-xl border border-border/45 bg-background/70 p-3">
                <View class="flex-row items-center justify-between gap-3">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <View class={`size-2 rounded-full ${statusDot(s())}`} />
                      <Text class="text-small font-medium text-foreground">{s().name}</Text>
                      <Text class="text-caption text-faint">{s().transport.toUpperCase()}</Text>
                      <Text class="text-caption text-muted-foreground">{statusLabel(s())}</Text>
                      {s().requireApproval ? <Text class="text-caption text-approval">需审批</Text> : null}
                    </View>
                    <Text class="text-caption text-faint">
                      {s().transport === "stdio" ? `${s().command} ${s().args.join(" ")}` : s().url}
                    </Text>
                    <If when={s().status === "error" && s().error}>
                      <Text testID={`mcp-error-${s().id}`} class="text-caption text-destructive">{s().error}</Text>
                    </If>
                  </View>
                  <View class="shrink-0 flex-row items-center gap-1.5">
                    <Button testID={`mcp-toggle-${s().id}`} label={s().enabled ? "停用" : "启用"} variant="ghost" size="sm" disabled={busyId() !== null} onPress={() => toggle(s())} />
                    <Button testID={`mcp-refresh-${s().id}`} label="重连" variant="ghost" size="sm" disabled={busyId() !== null} onPress={() => refresh(s())} />
                    <Button
                      testID={`mcp-delete-${s().id}`}
                      label={confirmDeleteId() === s().id ? "确认删除" : "删除"}
                      variant="ghost"
                      size="sm"
                      disabled={busyId() !== null}
                      onPress={() => remove(s())}
                    />
                  </View>
                </View>
                <If when={s().toolCount > 0}>
                  <Button
                    label={expandedId() === s().id ? "收起工具清单 ▴" : `查看工具清单（${s().toolCount}）▾`}
                    variant="ghost"
                    size="sm"
                    onPress={() => expandedId.set(expandedId() === s().id ? null : s().id)}
                  />
                </If>
                <If when={expandedId() === s().id}>
                  <View class="gap-1 rounded-lg bg-secondary/40 p-2.5">
                    <Each of={s().tools.slice(0, 20)} key={(t) => t.name}>
                      {(t) => <Text class="text-caption text-muted-foreground">{t().name} · {t().description.slice(0, 48)}</Text>}
                    </Each>
                  </View>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>

      <View class="flex-row items-center gap-2">
        <Button
          testID="mcp-add-toggle"
          label={formOpen() ? "收起添加表单" : "+ 添加 MCP 服务"}
          variant="secondary"
          size="sm"
          onPress={() => formOpen.set(!formOpen())}
        />
        <If when={formOpen()}>
          <ChoiceChip testID="mcp-mode-manual" label="手动填写" on={!importMode()} onPress={() => importMode.set(false)} />
          <ChoiceChip testID="mcp-mode-import" label="粘贴配置 JSON" on={importMode()} onPress={() => importMode.set(true)} />
        </If>
      </View>

      <If when={formOpen()}>
        <If
          when={importMode()}
          else={
            <View class="gap-3 rounded-xl border border-border/40 bg-secondary/20 p-3.5">
              <View class="flex-row flex-wrap items-center gap-2">
                <Text class="text-small font-medium text-foreground">连接方式</Text>
                <ChoiceChip testID="mcp-transport-stdio" label="本机命令（stdio）" on={transport() === "stdio"} onPress={() => transport.set("stdio")} />
                <ChoiceChip testID="mcp-transport-http" label="远程地址（HTTP）" on={transport() === "http"} onPress={() => transport.set("http")} />
              </View>
              <Input testID="mcp-name-input" value={nameInput()} onChange={({ value }) => nameInput.set(value)} placeholder="名称（如 github、notion）" class={FIELD} />
              <If
                when={transport() === "stdio"}
                else={<Input testID="mcp-url-input" value={urlInput()} onChange={({ value }) => urlInput.set(value)} placeholder="https://mcp.example.com/mcp" class={FIELD} />}
              >
                <View class="w-full flex-row items-start gap-3">
                  <View class="min-w-0 flex-1 gap-1">
                    <Input testID="mcp-command-input" value={commandInput()} onChange={({ value }) => commandInput.set(value)} placeholder="启动命令，如 npx / uvx" class={FIELD} />
                  </View>
                  <View class="min-w-0 flex-1">
                    <Input testID="mcp-args-input" value={argsInput()} onChange={({ value }) => argsInput.set(value)} placeholder="参数，如 -y @modelcontextprotocol/server-github" class={FIELD} />
                  </View>
                </View>
              </If>
              {transport() === "stdio" ? (
                <Input testID="mcp-env-input" value={envInput()} onChange={({ value }) => envInput.set(value)} placeholder="环境变量（可选）：每行 KEY=VALUE 或 JSON 对象" class={FIELD} />
              ) : null}
              {transport() === "http" ? (
                <Input testID="mcp-headers-input" value={headersInput()} onChange={({ value }) => headersInput.set(value)} placeholder="请求头（可选）：如 Authorization=Bearer xxx，或 JSON 对象" class={FIELD} />
              ) : null}
              <View class="flex-row items-center justify-between gap-3">
                <Button
                  testID="mcp-approval-toggle"
                  label={approvalInput() ? "✓ 调用前需我批准（挂起审批）" : "调用前免审批（点按开启审批）"}
                  variant={approvalInput() ? "secondary" : "ghost"}
                  size="sm"
                  onPress={() => approvalInput.set(!approvalInput())}
                />
                <Button testID="mcp-submit-btn" label={busyId() === "create" ? "连接测试中…" : "保存并连接"} variant="primary" size="sm" disabled={busyId() !== null} onPress={addServer} />
              </View>
            </View>
          }
        >
          <View class="gap-2.5 rounded-xl border border-border/40 bg-secondary/20 p-3.5">
            <Text class="text-caption text-muted-foreground">直接粘贴 Claude Desktop / Cursor 的 {"{\"mcpServers\": { ... }}"} JSON 片段，同名会更新配置。</Text>
            <Input
              testID="mcp-import-json-input"
              multiline
              value={importText()}
              onChange={({ value }) => importText.set(value)}
              placeholder='{"mcpServers":{"time":{"command":"uvx","args":["mcp-server-time"]}}}'
              class={`${FIELD} h-24 py-2`}
            />
            <View class="flex-row justify-end">
              <Button testID="mcp-import-submit" label={busyId() === "import" ? "导入并连接中…" : "导入并连接"} variant="primary" size="sm" disabled={busyId() !== null} onPress={doImport} />
            </View>
          </View>
        </If>
      </If>

      <If when={error()}>
        <Text testID="mcp-error-msg" class="text-caption text-destructive">{error()}</Text>
      </If>
      <If when={msg()}>
        <Text testID="mcp-ok-msg" class="text-caption text-done">{msg()}</Text>
      </If>
    </View>
  );
}

export function McpReverseCard() {
  const enabled = signal(false);
  const url = signal("");
  const tools = signal<string[]>([]);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const msg = signal<string | null>(null);

  const load = () => {
    void fetchMcpOverview(false)
      .then((o) => {
        enabled.set(o.reverse.enabled);
        url.set(o.reverse.url);
        tools.set(o.reverse.exposedTools);
      })
      .catch((e) => error.set(e instanceof Error ? e.message : String(e)));
  };

  effect(() => {
    const timer = setTimeout(load, 0);
    return () => clearTimeout(timer);
  });

  const toggle = () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    msg.set(null);
    void setMcpReverseApi(!enabled())
      .then((r) => {
        enabled.set(r.enabled);
        url.set(r.url);
        msg.set(r.enabled ? "已开启 MCP 服务，外部客户端现在可以连接本机 SuperBot" : "已关闭 MCP 服务，/mcp 端点已摘除");
      })
      .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
      .finally(() => busy.set(false));
  };

  const copyConfig = () => {
    if (busy()) return;
    busy.set(true);
    void fetchMcpOverview(true)
      .then((o) => Clipboard.writeText(o.reverse.configJson))
      .then(() => msg.set("已复制完整 MCP 配置（含鉴权头），可直接粘贴进 Cursor / Claude Code 的 MCP 配置"))
      .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
      .finally(() => busy.set(false));
  };

  return (
    <View testID="mcp-reverse-card" class="gap-3 rounded-[20px] border border-border/60 bg-card p-5" style={{ boxShadow: SHADOW_CARD }}>
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <Text class="text-body font-semibold text-foreground">把 SuperBot 暴露给外部 Agent（MCP 服务）</Text>
          <Text class="text-caption leading-relaxed text-muted-foreground">
            开启后，Cursor / Claude Code 等 MCP 客户端可直接调用 SuperBot 的「提交派活（superbot_delegate）」和「查询结果（superbot_task_result）」两个工具。任务里的危险操作仍需在 SuperBot 内审批。
          </Text>
        </View>
        <Button
          testID="mcp-reverse-toggle"
          label={busy() ? "切换中…" : enabled() ? "已开启 · 点击关闭" : "开启服务"}
          variant={enabled() ? "secondary" : "primary"}
          size="sm"
          disabled={busy()}
          onPress={toggle}
        />
      </View>
      <If when={enabled()}>
        <View class="gap-1.5 rounded-xl bg-secondary/40 p-3">
          <Text class="text-small text-foreground">端点地址：{url()}</Text>
          <Text class="text-caption text-faint">暴露工具：{tools().join("、")}（鉴权要求与负责人 API Key 一致）</Text>
        </View>
        <View class="flex-row justify-end">
          <Button testID="mcp-reverse-copy" label="复制完整 MCP 配置 JSON" variant="ghost" size="sm" disabled={busy()} onPress={copyConfig} />
        </View>
      </If>
      <If when={error()}>
        <Text class="text-caption text-destructive">{error()}</Text>
      </If>
      <If when={msg()}>
        <Text testID="mcp-reverse-msg" class="text-caption text-done">{msg()}</Text>
      </If>
    </View>
  );
}
