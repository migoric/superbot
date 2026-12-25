/**
 * 自动化零模型预检（precheck）：
 * - 到点后先跑确定性预检，不调用任何模型；条件不满足时直接记一条 skipped 运行历史并推进排期，0 模型 token 消耗。
 * - 支持两种预检：
 *   1) command：在内核只读 bash 沙箱里执行（禁写盘/禁联网/禁读密钥 .env），退出码 0 才放行派活；
 *   2) url_change：SSRF 安全抓取网页正文并计算 SHA-256，与上次预检哈希比对，无变化则跳过（首次检查建立基线并运行一次）。
 * - 手动「立即跑一次」属于用户显式指令，绕过预检；预检跳过不计入连续失败，不触发「连续 3 败自动暂停」。
 */
import { existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { runBashSafeDetailed } from '../workers/shell-runner.js';
import { fetchWebpageSafe } from '../workers/research-tools.js';
import type { AutomationPrecheck, PrecheckState } from './automations.js';

export interface PrecheckDecision {
  pass: boolean;
  reason: string;
  state: PrecheckState;
}

function bad400(msg: string): never {
  throw Object.assign(new Error(msg), { statusCode: 400, status: 400 });
}

export function normalizePrecheck(raw: unknown): AutomationPrecheck | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') bad400('precheck 必须是对象或 null');
  const o = raw as Record<string, unknown>;
  if (o.type === 'command') {
    const command = typeof o.command === 'string' ? o.command.trim() : '';
    if (command.length < 1 || command.length > 2000) bad400('预检命令长度需在 1–2000 字符之间');
    let cwd: string | undefined;
    if (typeof o.cwd === 'string' && o.cwd.trim()) {
      const expanded = o.cwd.trim().startsWith('~') ? `${homedir()}${o.cwd.trim().slice(1)}` : o.cwd.trim();
      if (!isAbsolute(expanded)) bad400('预检命令的 cwd 必须是绝对路径');
      const dir = resolve(expanded);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) bad400(`预检工作目录不存在：${dir}`);
      cwd = dir;
    }
    return { type: 'command', command, ...(cwd ? { cwd } : {}) };
  }
  if (o.type === 'url_change') {
    const url = typeof o.url === 'string' ? o.url.trim() : '';
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      bad400('预检网页 URL 格式不正确');
    }
    if (parsed!.protocol !== 'http:' && parsed!.protocol !== 'https:') bad400('预检网页 URL 只支持 http/https');
    return { type: 'url_change', url: url.slice(0, 2000) };
  }
  return bad400('不支持的预检类型（可选 command 或 url_change）');
}

export function describePrecheck(p: AutomationPrecheck | undefined): string {
  if (!p) return '';
  if (p.type === 'command') return `只读命令退出码 0 才跑：${p.command.slice(0, 80)}`;
  return `网页内容变化才跑：${p.url}`;
}

/** 纯计算判定（网络与 shell 通过参数注入便于离线测试；默认用生产实现） */
export async function runAutomationPrecheck(
  precheck: AutomationPrecheck,
  prevState: PrecheckState | undefined,
  now = Date.now(),
  deps?: {
    runCommand?: (command: string, cwd?: string) => Promise<{ code: number | null; timedOut: boolean; blockedReason?: string; text: string }>;
    fetchText?: (url: string) => Promise<string>;
  },
): Promise<PrecheckDecision> {
  const checkAt = now;
  if (precheck.type === 'command') {
    try {
      const run = deps?.runCommand
        ? await deps.runCommand(precheck.command, precheck.cwd)
        : await (async () => {
            const r = await runBashSafeDetailed(
              { command: precheck.command, ...(precheck.cwd ? { cwd: precheck.cwd } : {}), timeout_seconds: 15 },
              { readOnly: true },
            );
            return { code: r.code, timedOut: r.timedOut, ...(r.blockedReason ? { blockedReason: r.blockedReason } : {}), text: r.text };
          })();
      if (run.blockedReason) {
        return {
          pass: false,
          reason: `预检命令被只读护栏拦截（${run.blockedReason.slice(0, 80)}），已跳过模型派活`,
          state: { ...prevState, lastCheckAt: checkAt, lastResult: 'blocked' },
        };
      }
      const ok = !run.timedOut && run.code === 0;
      return {
        pass: ok,
        reason: ok
          ? '只读命令预检通过（退出码 0）'
          : run.timedOut
            ? '预检命令超时未返回，已跳过本次模型派活'
            : `预检条件未满足（退出码 ${run.code ?? 'null'}），已跳过模型派活`,
        state: { ...prevState, lastCheckAt: checkAt, lastResult: ok ? 'pass' : `exit_${run.code ?? 'null'}` },
      };
    } catch (e) {
      return {
        pass: false,
        reason: `预检命令执行异常（${e instanceof Error ? e.message.slice(0, 100) : String(e)}），已跳过模型派活`,
        state: { ...prevState, lastCheckAt: checkAt, lastResult: 'error' },
      };
    }
  }

  // url_change：网络错误也 fail-closed 跳过，避免网络抖动白跑一次模型
  try {
    const text = deps?.fetchText ? await deps.fetchText(precheck.url) : await fetchWebpageSafe(precheck.url);
    const hash = createHash('sha256').update(text.trim()).digest('hex');
    const prevHash = prevState?.lastHash;
    const nextState: PrecheckState = { ...prevState, lastHash: hash, lastCheckAt: checkAt, lastResult: 'checked' };
    if (!prevHash) {
      return { pass: true, reason: '首次预检已建立网页基线，执行本轮任务', state: nextState };
    }
    if (prevHash === hash) {
      return {
        pass: false,
        reason: '网页内容自上次预检以来无变化，已省一次模型调用',
        state: { ...nextState, lastResult: 'unchanged' },
      };
    }
    return { pass: true, reason: '检测到网页内容有变化，开始执行模型任务', state: { ...nextState, lastResult: 'changed' } };
  } catch (e) {
    return {
      pass: false,
      reason: `网页预检抓取失败（${e instanceof Error ? e.message.slice(0, 80) : String(e)}），本次不花模型 token`,
      state: { ...prevState, lastCheckAt: checkAt, lastResult: 'fetch_error' },
    };
  }
}
