/**
 * 代码任务确定性硬路由（code hard routing）。
 *
 * 背景缺口：
 * - 以前 codeOpts 只是 prompt 里的一句软提示（「若本任务调用 code_agent 请严格使用……纯文本任务忽略」），
 *   模型可以把明确指定了编程参数的派活当成「纯文本任务」直接文字作答、不调 code_agent；
 * - botId='coder'（点名小码）只靠文字契约要求调 code_agent，且 code_agent schema 里 cwd 必填，
 *   模型容易猜错目录（比如填错同名目录或家目录）。
 *
 * 本模块提供两层确定性保障（不改 agentia 内核）：
 * 1. submitTask 时：确定性解析并锁定 engine / mode（以及能确定的 cwd），写进 blackboard.codeOpts
 *    —— CodingTools.code_agent 工具层会从 RunContext 读取并强制覆盖模型传入的参数；
 * 2. 交付验收时：把 code_agent 放进 requireTools，若 trace 里根本没调用过 code_agent，
 *    验收确定性判 issues_found（绝不判 passed，也绝不自动改写正文掩盖）。
 */
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { CoderEngine } from './coders.js';

export interface HardCodeOpts {
  engine?: CoderEngine;
  mode?: 'edit' | 'plan';
  cwd?: string;
}

export type CwdSource = 'explicit' | 'task_path' | 'project_name' | 'default' | 'single_project' | 'unset';

export interface HardCodeRouteResult {
  hard: boolean;
  reason: 'explicit_code_opts' | 'bot_id_coder' | 'none';
  cwdSource: CwdSource;
  /** 放进 blackboard.codeOpts 的锁定参数（cwd 未确定时不带 cwd 键，避免用错目录覆盖模型判断） */
  codeOpts?: HardCodeOpts;
  lockCwd: boolean;
}

export interface HardCodeRouteInput {
  task: string;
  botId?: string;
  codeOpts?: HardCodeOpts;
  codeDefaults?: { engine?: CoderEngine; mode?: 'edit' | 'plan'; cwd?: string };
  projects?: Array<{ name: string; path: string; mtime?: number }>;
  cwdExists?: (p: string) => boolean;
}

function defaultCwdExists(p: string): boolean {
  try {
    return isAbsolute(p) && existsSync(p) && statSync(p).isDirectory() && p !== '/' && p !== homedir();
  } catch {
    return false;
  }
}

/** 从任务文本里提取存在的绝对路径目录（支持 ~ 开头） */
export function extractExistingDirFromText(task: string, cwdExists: (p: string) => boolean): string | undefined {
  const re = /(?:~\/|\/)[\w\u4e00-\u9fa5.-]+(?:\/[\w\u4e00-\u9fa5.-]+)+/g;
  const matches = task.match(re) ?? [];
  for (const raw of matches) {
    const expanded = raw.startsWith('~/') ? `${homedir()}${raw.slice(1)}` : raw;
    const cleaned = expanded.replace(/[，。；、）)\]】]+$/g, '');
    const dir = resolve(cleaned);
    if (cwdExists(dir)) return dir;
  }
  return undefined;
}

export function resolveHardCodeRoute(input: HardCodeRouteInput): HardCodeRouteResult {
  const hasExplicitOpts = Boolean(input.codeOpts && Object.keys(input.codeOpts).length > 0);
  const hard = input.botId === 'coder' || hasExplicitOpts;
  if (!hard) return { hard: false, reason: 'none', cwdSource: 'unset', lockCwd: false };

  const reason = hasExplicitOpts ? 'explicit_code_opts' : 'bot_id_coder';
  const cwdExists = input.cwdExists ?? defaultCwdExists;
  const engine: CoderEngine = input.codeOpts?.engine ?? input.codeDefaults?.engine ?? 'auto';
  const mode: 'edit' | 'plan' = input.codeOpts?.mode ?? input.codeDefaults?.mode ?? 'edit';

  let cwd: string | undefined;
  let cwdSource: CwdSource = 'unset';
  if (input.codeOpts?.cwd) {
    cwd = input.codeOpts.cwd;
    cwdSource = 'explicit';
  } else {
    const fromText = extractExistingDirFromText(input.task, cwdExists);
    if (fromText) {
      cwd = fromText;
      cwdSource = 'task_path';
    } else {
      const taskLower = input.task.toLowerCase();
      const matched = (input.projects ?? [])
        .filter((p) => p.name && p.name.length >= 3 && taskLower.includes(p.name.toLowerCase()) && cwdExists(p.path))
        .sort((a, b) => b.name.length - a.name.length || (b.mtime ?? 0) - (a.mtime ?? 0));
      if (matched.length > 0) {
        cwd = matched[0]!.path;
        cwdSource = 'project_name';
      } else if (input.codeDefaults?.cwd && cwdExists(input.codeDefaults.cwd)) {
        cwd = input.codeDefaults.cwd;
        cwdSource = 'default';
      } else if ((input.projects ?? []).length === 1 && cwdExists(input.projects![0]!.path)) {
        cwd = input.projects![0]!.path;
        cwdSource = 'single_project';
      }
    }
  }

  const codeOpts: HardCodeOpts = {
    engine,
    mode,
    ...(cwd ? { cwd } : {}),
  };
  return { hard: true, reason, cwdSource, codeOpts, lockCwd: Boolean(cwd) };
}

/** 硬路由的提示词契约（配合 blackboard.codeOpts 工具层强制覆盖 + 验收 requireTools 双保险） */
export function buildHardCodeBlock(route: HardCodeRouteResult): string {
  if (!route.hard) return '';
  const locked = route.codeOpts
    ? `编程参数已由系统锁定：engine=${route.codeOpts.engine ?? 'auto'}、mode=${route.codeOpts.mode ?? 'edit'}${
        route.lockCwd && route.codeOpts.cwd ? `、cwd=${route.codeOpts.cwd}` : ''
      }（工具执行层会强制使用这些锁定值，code_agent 入参里填别的 engine/mode${route.lockCwd ? '/cwd' : ''}也不会生效）。`
    : '';
  const cwdGuide =
    route.lockCwd || route.codeOpts?.cwd
      ? ''
      : 'cwd 尚未锁定到具体项目：请从下方「可编码的项目」列表中挑选与任务最匹配的项目绝对路径填入 code_agent.cwd，严禁瞎填 / 或家目录。';
  return `\n\n【编程硬路由（强制编程执行契约）】用户已明确指定走编程通道（${route.reason === 'bot_id_coder' ? '点名小码 / coder' : '显式传入编程参数'}）。${locked}${cwdGuide}\n本轮必须实际调用 code_agent 工具完成编程目标：不得只给文字建议或示例代码冒充完成，不得改派 writer / researcher / translator 代替编程，也不要为了「先看看」去点屏幕工具。若 code_agent 所在引擎未就绪、执行报错或审批被拒绝，如实说明原因与下一步建议后结束，绝不偷换路径伪装已交付。`;
}
