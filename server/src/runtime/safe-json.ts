/**
 * 本地 JSON 文件安全读写：
 * - 写入一律 tmp + rename 原子替换并设 0600（含密钥/推送地址的文件也不裸奔）；
 * - 读取遇到 JSON 损坏时，先把原文件改名隔离为 `<file>.corrupt-<ts>.bak` 保留现场供人工抢救，
 *   绝不以空库静默起步后在下一次写入时把唯一副本覆盖灭失。
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function readJsonFileSafe(file: string): { ok: true; raw: unknown } | { ok: false; missing?: boolean } {
  if (!existsSync(file)) return { ok: false, missing: true };
  try {
    return { ok: true, raw: JSON.parse(readFileSync(file, 'utf8')) as unknown };
  } catch (e) {
    const backup = `${file}.corrupt-${Date.now()}.bak`;
    try {
      renameSync(file, backup);
    } catch {
      try {
        copyFileSync(file, backup);
      } catch {
        /* 保底尽力留副本 */
      }
    }
    process.stderr.write(`[safe-json] ${file} 解析失败，已隔离原文件到 ${backup}：${e instanceof Error ? e.message : String(e)}\n`);
    return { ok: false };
  }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows 等不支持 chmod 的平台忽略 */
  }
}
