/**
 * 跨模块共享的路径归一与项目目录校验工具。
 * 统一放在 lib/，避免 workers / coding / runtime / trust-policy 互相跨层 import 或各自重复实现。
 */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/** 归一化目录用于比较/加锁：展开 ~/ 后 resolve（不拒绝根目录，供资源锁 key 与续接比对使用） */
export function normalizeCwd(cwd: string): string {
  const home = process.env.HOME ?? '';
  const expanded = cwd.trim().startsWith('~/') && home ? `${home}/${cwd.trim().slice(2)}` : cwd.trim();
  return resolve(expanded || '/');
}

/** 校验用户/模型传入的项目工作目录：必须存在、是绝对路径的具体目录（拒绝 / 与家目录），返回规范化绝对路径 */
export function assertProjectCwd(raw: string): string {
  const input = raw.trim();
  if (!input) throw new Error('cwd 不能为空：要指定一个项目目录的绝对路径');
  const expanded = input.startsWith('~') ? join(homedir(), input.slice(1)) : input;
  if (!isAbsolute(expanded)) throw new Error(`cwd 必须是绝对路径，收到「${input}」`);
  const dir = resolve(expanded);
  if (dir === '/' || dir === homedir() || dir === resolve(homedir(), '..')) {
    throw new Error(`cwd 不能是整个根目录/家目录（${dir}），请指定具体项目目录`);
  }
  return dir;
}
