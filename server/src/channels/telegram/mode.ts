/**
 * Telegram 接入模式存储：'bot'（Bot Token 机器人，默认）或 'account'（个人账号 MTProto 扫码）。
 * 独立小文件存储，供 Bot 通道与个人账号通道共同读取避免循环依赖；:memory: 走内存便于测试隔离。
 */
import { siblingDataPath } from '../../paths.js';
import { readJsonFileSafe, writeJsonAtomic } from '../../runtime/safe-json.js';

export type TelegramMode = 'bot' | 'account';

let memoryMode: TelegramMode | null = null;

function filePath(): string {
  return siblingDataPath('SUPERDESK_TELEGRAM_MODE_FILE', 'telegram-mode.json');
}

export function getTelegramMode(): TelegramMode {
  const p = filePath();
  if (p === ':memory:') return memoryMode ?? 'bot';
  const r = readJsonFileSafe(p);
  const m = r.ok && r.raw && typeof r.raw === 'object' ? (r.raw as { mode?: unknown }).mode : undefined;
  return m === 'account' ? 'account' : 'bot';
}

export function setTelegramMode(mode: TelegramMode): void {
  const p = filePath();
  if (p === ':memory:') {
    memoryMode = mode;
    return;
  }
  writeJsonAtomic(p, { mode });
}

export function resetTelegramModeForTest(mode: TelegramMode = 'bot'): void {
  memoryMode = mode;
}
