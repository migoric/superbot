import { signal, Storage } from "nsh";

/**
 * 结果正文任务清单（`- [ ]` / `- [x]`）勾选支持与本地持久化：
 * - `TextView` 的 `onTaskPress` 只回调 `{ index, checked }`，文档本身不变，由我们把回写后的 Markdown 传回去；
 * - 只改方括号里的字符，不增删任务项，因此按序号记录覆盖值在多轮切换下始终对齐原序号；
 * - 跳过围栏代码块里的 `[ ]` 字样；用户改回原状态时清掉对应覆盖项，保持存储干净。
 */

const CHECK_LINE_RE = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\]\s+)/;

interface CheckedPosition {
  lineIndex: number;
  checked: boolean;
}

function findTaskPositions(markdown: string): { lines: string[]; items: CheckedPosition[] } {
  const lines = markdown.split("\n");
  const items: CheckedPosition[] = [];
  let fenceMarker: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      const marker = fence[1]![0]!;
      if (fenceMarker === null) fenceMarker = marker;
      else if (fenceMarker === marker) fenceMarker = null;
      continue;
    }
    if (fenceMarker !== null) continue;
    const m = line.match(CHECK_LINE_RE);
    if (m) items.push({ lineIndex: i, checked: m[2]!.toLowerCase() === "x" });
  }
  return { lines, items };
}

/** 读取第 index 个任务项当前的原始勾选状态；不存在返回 null */
export function taskCheckedAtIndex(markdown: string, index: number): boolean | null {
  if (index < 0) return null;
  const { items } = findTaskPositions(markdown);
  const hit = items[index];
  return hit ? hit.checked : null;
}

/** 把第 index 个任务项改成 checked（越界或找不到时原样返回） */
export function toggleMarkdownTaskAtIndex(markdown: string, index: number, checked: boolean): string {
  if (index < 0) return markdown;
  const { lines, items } = findTaskPositions(markdown);
  const hit = items[index];
  if (!hit) return markdown;
  const line = lines[hit.lineIndex]!;
  const nextLine = line.replace(CHECK_LINE_RE, (_all, head: string, _mark: string, tail: string) => `${head}${checked ? "x" : " "}${tail}`);
  if (nextLine === line) return markdown;
  const copy = lines.slice();
  copy[hit.lineIndex] = nextLine;
  return copy.join("\n");
}

/** 按序号从小到大套用覆盖表（每次只改勾选字符，序号不会漂移） */
export function applyTaskCheckOverrides(markdown: string, overrides: Record<number, boolean>): string {
  const keys = Object.keys(overrides)
    .map((k) => Number(k))
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b);
  let out = markdown;
  for (const idx of keys) {
    out = toggleMarkdownTaskAtIndex(out, idx, overrides[idx]!);
  }
  return out;
}

const STORAGE_PREFIX = "superbot.taskChecks.v1.";
const storageKeyOf = (key: string) => `${STORAGE_PREFIX}${encodeURIComponent(key)}`;

const overridesMap = signal<Record<string, Record<number, boolean>>>({});
const loadedKeys = new Set<string>();
const inflight = new Map<string, Promise<void>>();

function ensureLoaded(key: string): void {
  if (loadedKeys.has(key) || inflight.has(key)) return;
  const p = Storage.getItem(storageKeyOf(key))
    .then((raw) => {
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw) as Record<string, boolean>;
        const clean: Record<number, boolean> = {};
        for (const [k, v] of Object.entries(parsed)) {
          const n = Number(k);
          if (Number.isInteger(n) && n >= 0 && typeof v === "boolean") clean[n] = v;
        }
        // 合并时以用户在本轮已经点过的值为准（避免异步读取覆盖刚点击的结果）
        const local = overridesMap()[key] ?? {};
        overridesMap.set({ ...overridesMap(), [key]: { ...clean, ...local } });
      } catch {
        // 损坏的缓存直接忽略
      }
    })
    .catch(() => undefined)
    .then(() => {
      loadedKeys.add(key);
      inflight.delete(key);
    });
  inflight.set(key, p);
}

/** 读取某个任务结果（按 taskCheckKey）的勾选覆盖表；首次访问自动从 Storage 恢复 */
export function taskCheckOverridesFor(key: string): Record<number, boolean> {
  if (!loadedKeys.has(key)) ensureLoaded(key);
  return overridesMap()[key] ?? {};
}

export function toggleTaskCheckOverride(key: string, baseMarkdown: string, index: number, checked: boolean): void {
  const current = taskCheckOverridesFor(key);
  const next: Record<number, boolean> = { ...current };
  const original = taskCheckedAtIndex(baseMarkdown, index);
  if (original === checked) delete next[index];
  else next[index] = checked;
  overridesMap.set({ ...overridesMap(), [key]: next });
  // 落盘只存非默认项；空表也写入空 JSON，确保重开时不会恢复旧勾选
  void Storage.setItem(storageKeyOf(key), JSON.stringify(next)).catch(() => undefined);
}

/** 测试辅助：清空内存缓存与对应 key 的持久化值 */
export async function resetTaskCheckCacheForTests(keys?: string[]): Promise<void> {
  if (!keys) {
    overridesMap.set({});
    loadedKeys.clear();
    inflight.clear();
    return;
  }
  const next = { ...overridesMap() };
  for (const k of keys) {
    delete next[k];
    loadedKeys.delete(k);
    await Storage.removeItem(storageKeyOf(k)).catch(() => undefined);
  }
  overridesMap.set(next);
}
