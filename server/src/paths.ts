/**
 * 统一数据目录与旧目录一次性迁移。
 *
 * 旧行为：默认 '.superdesk/...' 按进程 cwd 相对解析 —— 数据落在代码仓库子目录里，
 * 仓库移动/改名或换 cwd 启动就会静默分叉成空白库。
 *
 * 新行为：
 * - 默认数据目录固定在 ~/.superdesk/data（可用 SUPERDESK_DATA_DIR 覆盖）；
 * - 所有默认数据文件都跟随 TASKS_FILE 所在目录（显式传 SUPERDESK_TASKS=/tmp/x/tasks.jsonl 时，
 *   其余文件仍自动跟随临时目录，测试隔离语义不变）；
 * - 仅在未显式指定 SUPERDESK_TASKS / SUPERDESK_DATA_DIR 时，启动阶段把旧仓库 .superdesk
 *   下的已知数据文件「复制缺失项」到新目录（旧文件原样保留作备份，绝不覆盖新目录已有文件）。
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DATA_DIR = process.env.SUPERDESK_DATA_DIR?.trim() || join(homedir(), '.superdesk', 'data');
export const TASKS_FILE = process.env.SUPERDESK_TASKS?.trim() || join(DATA_DIR, 'tasks.jsonl');

/** 当前生效的 tasks 文件路径（优先读取运行时最新环境变量，避免模块 import 期一次性冻结后测试/配置变更不生效） */
export function currentTasksFile(): string {
  return process.env.SUPERDESK_TASKS?.trim() || TASKS_FILE;
}

/** 派生同目录数据文件路径（保留 ':memory:' 哨兵字符串语义；每次调用动态解析，不缓存冻结路径） */
export function siblingDataPath(envKey: string, name: string): string {
  const explicit = process.env[envKey]?.trim();
  if (explicit) return explicit;
  const tf = currentTasksFile();
  if (tf === ':memory:') return ':memory:';
  return join(dirname(tf), name);
}

/** 启动一次性迁移清单：涵盖任务、审计、记忆、设置、规矩、专员、放权、自动化与编程状态 */
const MIGRATE_FILES = [
  'tasks.jsonl',
  'audit.jsonl',
  'memory.json',
  'settings.json',
  'rules.json',
  'bots.json',
  'bot-overrides.json',
  'automations.json',
  'webhooks.json',
  'trust-policy.json',
  'coder-keys.json',
  'router-config.json',
  'remote-access.json',
  'collab.json',
  'task-meta.json',
  'mock-tasks.json',
  'coding-runs.json',
  'coding-sessions.json',
  'checkpoints.json',
  'model-circuit.json',
  'web-source-stats.json',
  'feedback-ledger.jsonl',
  'steer-queue.json',
  'skill-store.json',
];

export interface MigrationResult {
  targetDir: string;
  copied: string[];
  legacyDirs: string[];
}

export function migrateLegacyDataDir(): MigrationResult {
  const targetDir = TASKS_FILE === ':memory:' ? ':memory:' : dirname(TASKS_FILE);
  const copied: string[] = [];
  const legacyDirs: string[] = [];
  // 显式指定了任务文件或数据目录（含测试临时目录）时，绝不擅自搬运其他目录的数据
  if (
    targetDir === ':memory:' ||
    process.env.SUPERDESK_TASKS?.trim() ||
    process.env.SUPERDESK_DATA_DIR?.trim()
  ) {
    return { targetDir, copied, legacyDirs };
  }

  const here = dirname(fileURLToPath(import.meta.url));
  // 源码运行（src/）或编译运行（dist/）时，仓库根目录都是上一级
  const repoRoot = dirname(here);
  const candidates = [...new Set([join(process.cwd(), '.superdesk'), join(repoRoot, '.superdesk')])];

  for (const dir of candidates) {
    if (!existsSync(dir) || dir === targetDir) continue;
    legacyDirs.push(dir);
    mkdirSync(targetDir, { recursive: true });
    for (const name of MIGRATE_FILES) {
      const from = join(dir, name);
      const to = join(targetDir, name);
      if (!existsSync(from) || existsSync(to)) continue;
      try {
        copyFileSync(from, to);
        copied.push(name);
      } catch (e) {
        console.warn(`[superbot] 迁移数据文件 ${name} 失败（保留原文件，下次启动再试）：`, e instanceof Error ? e.message : e);
      }
    }
  }
  return { targetDir, copied, legacyDirs };
}
