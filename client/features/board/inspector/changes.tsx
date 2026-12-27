/** 详情页工作区改动卡：git 实测文件列表与原生 DiffView 展开 */

import { MONO } from "../../../ui/foundation/type";
import { showToast } from "../../../ui/overlays/toast";
import { fetchTaskChanges, fetchTaskDiff, type TaskChangesDto } from "../../core/api/client";
import { view, type Task } from "../../state/store";
import { Clipboard, effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Collapsible, DiffView } from "nsh/base";
import { revealPath } from "nsh/desktop";

const changesByTask = signal<Record<string, TaskChangesDto>>({});

const diffTextByKey = signal<Record<string, string>>({});

const diffOpenFile = signal<string | null>(null);

const diffLoadingFile = signal<string | null>(null);

const fetchedChangeKeys = new Set<string>();

let changesLastTaskId = "";

/** 判断是否为 unified diff 的 hunk 正文（区别于「超出容量」「未跟踪文本」等纯文本提示）。 */

export function isUnifiedDiffText(text: string): boolean {
  return /(^|\n)@@\s/.test(text) || text.startsWith("diff --git ");
}

function DiffFileBody(props: { text: string; fileIndex: number }) {
  // 原生 DiffView：词级改动高亮、语法着色、未变行折叠展开、行号与选行；非 patch 提示退回纯文本
  if (isUnifiedDiffText(props.text)) {
    return (
      <DiffView
        testID={`diff-view-${props.fileIndex}`}
        patch={props.text}
        layout="unified"
        fontSize={11.5}
        lineHeight={17}
        softWrap
        class="max-h-[260px] w-full"
      />
    );
  }
  return (
    <Scroll class="max-h-[260px]">
      <Text class="px-3 py-2 text-caption leading-5 text-muted-foreground" style={{ fontFamily: MONO }}>
        {props.text}
      </Text>
    </Scroll>
  );
}

export function ChangesCard(props: { task: () => Task }) {
  const task = () => props.task();
  const snapshot = () => changesByTask()[task().id];
  const visible = () => {
    const s = snapshot();
    return s !== undefined && s.available && s.files.length > 0;
  };
  effect(() => {
    const t = task();
    const id = t.id;
    if (id !== changesLastTaskId) {
      changesLastTaskId = id;
      diffOpenFile.set(null);
    }
    const key = `${id}:${t.state}:${t.finishedAt ?? ""}`;
    if (fetchedChangeKeys.has(key)) return;
    fetchedChangeKeys.add(key);
    void fetchTaskChanges(id)
      .then((res) => {
        if (res && res.available && res.files && res.files.length > 0) {
          changesByTask.update((m) => ({ ...m, [id]: res }));
        }
      })
      .catch(() => {});
  });

  const toggleFile = (path: string) => {
    const id = task().id;
    if (diffOpenFile() === path) {
      diffOpenFile.set(null);
      return;
    }
    diffOpenFile.set(path);
    const key = `${id}:${path}`;
    if (diffTextByKey()[key] !== undefined) return;
    diffLoadingFile.set(path);
    void fetchTaskDiff(id, path)
      .then((r) => diffTextByKey.update((m) => ({ ...m, [key]: r.diff || "（没有可显示的文本 diff）" })))
      .catch(() => diffTextByKey.update((m) => ({ ...m, [key]: "（diff 快照不存在或已被清理）" })))
      .finally(() => {
        if (diffLoadingFile() === path) diffLoadingFile.set(null);
      });
  };

  const reveal = (file: string) => {
    const s = snapshot();
    const cwd = s?.cwd ?? "";
    const abs = file.startsWith("/") || !cwd ? file : `${cwd.replace(/\/+$/, "")}/${file}`;
    void revealPath(abs).catch(() => {
      void Clipboard.writeText(abs)
        .then(() => showToast({ kind: "info", title: "已复制文件路径", description: `未授予 Finder 权限，已复制绝对路径：${abs}` }))
        .catch(() => showToast({ kind: "info", title: "文件路径", description: abs }));
    });
  };

  return (
    <If when={visible()}>
      <View testID="changes-card" class="gap-3 rounded-2xl border border-border/70 bg-secondary/20 p-4">
        <View class="flex-row items-baseline gap-2">
          <Text class="text-body font-semibold text-foreground">工作区改动</Text>
          <Text class="text-caption tabular-nums text-faint">{`${snapshot()?.files.length ?? 0} 个文件`}</Text>
          <View class="flex-1" />
          <Text class="text-caption text-muted-foreground">git 实测</Text>
        </View>
        <Text class="text-caption leading-snug text-faint">
          {`相对 HEAD 统计，可能包含本次任务之前的未提交改动${snapshot()?.cwd ? ` · ${snapshot()?.cwd}` : ""}`}
        </Text>
        <View class="gap-1">
          <Each of={snapshot()?.files ?? []} key={(f) => f.path}>
            {(f, i) => {
              const open = () => diffOpenFile() === f().path;
              const statusText = () => (f().status === "added" ? "新增" : f().status === "deleted" ? "删除" : "修改");
              return (
                <Collapsible
                  open={open()}
                  reveal
                  class="w-full"
                  content={
                    <View class="pt-1.5">
                      <View class="overflow-hidden rounded-xl border border-border/60 bg-background/80">
                        <If when={diffLoadingFile() === f().path}>
                          <Text class="p-3 text-caption text-muted-foreground">读取 diff…</Text>
                        </If>
                        <If when={diffTextByKey()[`${task().id}:${f().path}`] !== undefined}>
                          <DiffFileBody text={diffTextByKey()[`${task().id}:${f().path}`] ?? ""} fileIndex={i()} />
                        </If>
                      </View>
                    </View>
                  }
                >
                  <View class="flex-row items-center gap-1">
                    <BaseButton
                      testID={`diff-file-${i()}`}
                      onPress={() => toggleFile(f().path)}
                      class={`h-9 min-w-0 flex-1 flex-row items-center gap-2 rounded-lg px-2.5 text-left transition-colors ${
                        open() ? "bg-secondary" : "hover:bg-secondary/70"
                      }`}
                    >
                      <Text class="w-7 shrink-0 text-caption font-medium text-signal-ink">{statusText()}</Text>
                      <Text class="min-w-0 flex-1 truncate text-small text-foreground" style={{ fontFamily: MONO, numberOfLines: 1 }}>
                        {f().path}
                      </Text>
                      <Text class="shrink-0 text-caption tabular-nums text-muted-foreground" style={{ fontFamily: MONO }}>
                        {`+${f().added} -${f().removed}`}
                      </Text>
                    </BaseButton>
                    <BaseButton
                      testID={`diff-reveal-${i()}`}
                      accessibilityLabel="在 Finder 中显示"
                      onPress={() => reveal(f().path)}
                      class="flex-row h-9 shrink-0 items-center justify-center rounded-lg px-2 hover:bg-secondary"
                    >
                      <Text class="text-caption text-muted-foreground">Finder</Text>
                    </BaseButton>
                  </View>
                </Collapsible>
              );
            }}
          </Each>
        </View>

      </View>
    </If>
  );
}
