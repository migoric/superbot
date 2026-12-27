/**
 * 前端状态层统一门面（兼容入口）。
 *
 * 原 2500+ 行上帝文件已按领域拆分为同级独立模块，新代码建议直接从对应领域模块 import；
 * 本文件只做 re-export，保证既有调用与测试无需改动。
 *
 * 领域模块地图：
 * - board-store.ts      看板数据、详情缓存、轮询刷新、筛选与计数
 * - navigation-store.ts 视图导航、详情开合与命令面板开合
 * - dispatch-store.ts   草稿、路由预判、圆桌、快捷派活与引用追问
 * - task-actions.ts     审批、取消、归档撤销、重命名、重派与续派
 * - bots-store.ts       专员名单、蜂巢、表单与助手市场
 * - automations-store.ts 定时自动化与结构化排期编辑
 * - settings-store.ts   设置弹窗、编程默认参数、通知偏好与提醒
 * - governance-store.ts 治理策略信号、记忆与信任开关
 */
export * from "../core/protocol/task-model";
export * from "./settings/coder-keys";
export * from "./settings/router-config";
export * from "./collab";
export * from "./board/board-store";
export * from "./navigation-store";
export * from "./board/dispatch-store";
export * from "./board/task-actions";
export * from "./bots-store";
export * from "./automations-store";
export * from "./settings/settings-store";
export * from "./governance/governance-store";
