/**
 * 派活附件（主派活框与 ⇧⌘Space 快捷浮层共用）：
 * - 支持原生选择文件、粘贴文件内容、从 Finder 复制/拖入 `file:` 路径（经后端 /context/file 安全只读读取）；
 * - 只接受真实可读的文本类内容（文本/代码/Markdown/日志/JSON/CSV 等），图片与二进制如实提示不假装能读；
 * - 上限：最多 5 份、单份 20,000 字符、合计 45,000 字符（与后端 /dispatch 校验一致）；
 * - 派活失败保留附件草稿，成功派发后由调用方 clearAttachments()。
 */
import { Picker, signal } from "nsh";
import { readContextFile } from "./client";

export interface AttachmentItem {
  id: string;
  name: string;
  text: string;
  path?: string;
}

const MAX_FILES = 5;
const MAX_SINGLE_CHARS = 20_000;
const MAX_TOTAL_CHARS = 45_000;
const MAX_BYTES = 512 * 1024;

const TEXT_EXT_RE =
  /\.(txt|md|markdown|json|jsonl|csv|tsv|log|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|swift|kt|kts|c|cc|cpp|h|hpp|css|scss|html|htm|xml|svg|yaml|yml|toml|ini|conf|cfg|env\.example|sh|bash|zsh|fish|sql|vue|svelte|rb|php|lua|dart|gradle|properties|gitignore)$/i;

export const draftAttachments = signal<AttachmentItem[]>([]);
export const attachmentError = signal<string | null>(null);
export const attachmentsBusy = signal(false);

export function isTextLikeFile(name: string, type?: string): boolean {
  const t = (type ?? "").toLowerCase();
  if (t.startsWith("text/")) return true;
  if (t === "application/json" || t === "application/xml" || t === "application/javascript" || t === "application/x-yaml") return true;
  if (t.startsWith("image/") || t.startsWith("audio/") || t.startsWith("video/") || t === "application/pdf" || t === "application/zip") return false;
  return TEXT_EXT_RE.test(name);
}

function shortError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 加一份已读到的文本附件；返回是否加入成功（失败原因写进 attachmentError） */
export function addAttachmentEntry(entry: { name: string; text: string; path?: string }): boolean {
  const name = entry.name.trim() || "未命名文件";
  const list = draftAttachments();
  if (entry.path) {
    const existing = list.find((a) => a.path === entry.path);
    if (existing) {
      attachmentError.set(`「${name}」已经加过了`);
      return false;
    }
  }
  if (list.length >= MAX_FILES) {
    attachmentError.set(`最多同时附带 ${MAX_FILES} 个文件，先移除一个再加`);
    return false;
  }
  let text = entry.text;
  if (text.length === 0 || text.trim().length === 0) {
    attachmentError.set(`「${name}」是空文件，已跳过`);
    return false;
  }
  let truncated = false;
  if (text.length > MAX_SINGLE_CHARS) {
    text = text.slice(0, MAX_SINGLE_CHARS);
    truncated = true;
  }
  const totalNow = list.reduce((s, a) => s + a.text.length, 0);
  if (totalNow + text.length > MAX_TOTAL_CHARS) {
    const remain = MAX_TOTAL_CHARS - totalNow;
    if (remain < 500) {
      attachmentError.set(`附件总字数已达上限（${MAX_TOTAL_CHARS} 字），请先移除部分附件`);
      return false;
    }
    text = text.slice(0, remain);
    truncated = true;
  }
  attachmentError.set(
    truncated ? `「${name}」内容较长，已截取前 ${text.length} 字符作为参考` : null,
  );
  const item: AttachmentItem = {
    id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    name,
    text,
    ...(entry.path ? { path: entry.path } : {}),
  };
  draftAttachments.set([...list, item]);
  return true;
}

export function removeAttachmentItem(id: string): void {
  draftAttachments.set(draftAttachments().filter((a) => a.id !== id));
  if (draftAttachments().length === 0) attachmentError.set(null);
}

export function clearAttachments(): void {
  draftAttachments.set([]);
  attachmentError.set(null);
}

export function attachmentsPayload(): Array<{ name: string; text: string; path?: string }> {
  return draftAttachments().map((a) => ({ name: a.name, text: a.text, ...(a.path ? { path: a.path } : {}) }));
}

function attachmentItemToPayloadLabel(a: AttachmentItem): string {
  return a.name.length > 18 ? `${a.name.slice(0, 9)}…${a.name.slice(-7)}` : a.name;
}

export function attachmentChipLabel(a: AttachmentItem): string {
  return `${attachmentItemToPayloadLabel(a)} · ${a.text.length >= 1000 ? `${(a.text.length / 1000).toFixed(1)}k` : a.text.length}字`;
}

async function addOneBrowserFile(name: string, type: string, size: number, file: File | null): Promise<boolean> {
  if (!file) {
    attachmentError.set(`「${name}」超过大小上限，没有读取字节`);
    return false;
  }
  if (size > MAX_BYTES) {
    attachmentError.set(`「${name}」超过 512KB，请只粘贴关键片段或换小文件`);
    return false;
  }
  if (!isTextLikeFile(name, type)) {
    attachmentError.set(`「${name}」不是文本类文件；图片/PDF/二进制暂不直接附带（可先转成文字）`);
    return false;
  }
  try {
    const text = await file.text();
    return addAttachmentEntry({ name, text });
  } catch (e) {
    attachmentError.set(`读取「${name}」失败：${shortError(e)}`);
    return false;
  }
}

/** 调原生文件选择器选文件（支持多选，权限不足或用户取消均安静处理） */
export async function pickAndAddAttachments(): Promise<void> {
  if (attachmentsBusy()) return;
  attachmentError.set(null);
  attachmentsBusy.set(true);
  try {
    const picked = await Picker.pickFiles({ multiple: true, limit: MAX_FILES, maxSize: MAX_BYTES });
    for (const p of picked.slice(0, MAX_FILES)) {
      await addOneBrowserFile(p.name, p.type, p.size, p.file);
    }
  } catch (e) {
    attachmentError.set(`打开文件选择器失败：${shortError(e)}`);
  } finally {
    attachmentsBusy.set(false);
  }
}

export function pathFromFileUri(uri: string): string | null {
  if (!uri.startsWith("file:")) return null;
  try {
    const rest = uri.replace(/^file:\/\//, "");
    return decodeURIComponent(rest.startsWith("/") ? rest : `/${rest}`);
  } catch {
    return uri.replace(/^file:\/\//, "");
  }
}

export async function addFileUris(uris: string[]): Promise<void> {
  const local = uris.map(pathFromFileUri).filter((p): p is string => Boolean(p));
  if (local.length === 0) return;
  attachmentsBusy.set(true);
  try {
    for (const p of local.slice(0, 3)) {
      try {
        const r = await readContextFile(p);
        addAttachmentEntry({ name: r.name || p.split("/").pop() || p, text: r.content, path: r.path || p });
      } catch (e) {
        attachmentError.set(`读取「${p.split("/").pop() ?? p}」失败：${shortError(e)}`);
      }
    }
  } finally {
    attachmentsBusy.set(false);
  }
}

/**
 * Input onPaste 回调（保持默认 pasteBehavior="insert"，所以纯文本粘贴照常进输入框）：
 * 额外把剪贴板里的本地文件 URI、或文本类文件字节收进附件栏。
 */
export function handleComposerPaste(e: { text: string; files: File[]; tooLarge: Array<{ name: string }>; uris: string[] }): void {
  if (e.uris.length > 0) void addFileUris(e.uris);
  for (const f of e.files.slice(0, 3)) {
    void addOneBrowserFile(f.name || "粘贴的文件", f.type, f.size, f);
  }
  if (e.tooLarge.length > 0) {
    attachmentError.set(`「${e.tooLarge[0]?.name ?? "文件"}」等超过 512KB 未读取，可精简后粘贴文本`);
  }
}

/** 拖入文件到派活框容器（桌面端 file: URI 走后端安全只读接口） */
export function handleComposerDrop(e: { uris: string[] }): void {
  if (e.uris.length > 0) void addFileUris(e.uris);
}
