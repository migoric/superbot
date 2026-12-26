/** 手机端跨页签导航共享信号（避免壳层与管理页循环引用） */

import { tasks } from "../state/store";
import { signal } from "nsh";

export const phoneConnectionRequested = signal(false);

export const phoneSection = signal<"tasks" | "manage">("tasks");
