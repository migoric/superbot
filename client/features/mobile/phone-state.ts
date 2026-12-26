import { signal } from "nsh";

/** 手机端底部四个一级页签（工作台 / 专员 / 自动化 / 管理） */
export type PhoneSection = "tasks" | "bots" | "automations" | "manage";

export const phoneSection = signal<PhoneSection>("tasks");

/** 从任意位置跳转「管理 → 连接」二级页时置为 true，进入后消费掉 */
export const phoneConnectionRequested = signal(false);

/** 管理页二级下钻路由（null = 分组一级页） */
export type PhoneManageSubpage = "bots" | "auto" | "gov" | "conn" | "help" | "space" | "memory" | "rsi";
export const phoneManageSubpage = signal<PhoneManageSubpage | null>(null);

/** 专员一级页下钻：档案页专员 id（null = 网格列表；表单与市场复用 store 的 botFormOpen / marketOpen） */
export const phoneBotProfileId = signal<string | null>(null);

/** 自动化一级页分段：定时任务 / 外部 Webhook */
export const phoneAutoTab = signal<"schedule" | "webhook">("schedule");

/** 手机详情顶部分段：详情 / 代码改动 / 会话（代码改动仅在有 diff 快照文件时出现） */
export const phoneDetailTab = signal<"doc" | "changes" | "session">("doc");

/** 中央「+」扇形与底部唯一 Input 条的展开开关（false = 仅单条玻璃 Dock，圆 + 闭合） */
export const phoneDockOpen = signal(false);

/** 扇形两主钮选中的模式：fan = 打字 + 免打字速派胶囊；team = 玩偶点将组队 */
export const phoneDockMode = signal<"fan" | "team">("fan");

/** 底部唯一 Input 是否持有焦点（驱动上方槽位从点将卡切换为队员胶囊） */
export const phoneInputFocused = signal(false);

/** 工作台内联搜索展开与关键词 */
export const phoneSearchOpen = signal(false);
export const phoneSearchQuery = signal("");
export const phoneTodayOnly = signal(false);

/** 工作台折叠审批卡的当前展开 id（首张默认展开，其余点按展开） */
export const phoneExpandedApprovalId = signal<string | null>(null);

/** 手机工作台本地胶囊筛选（不驱动服务端 /board 筛选，保证分组稳定） */
export const phoneFilter = signal<"all" | "approval" | "running" | "done">("all");

export function openPhoneDispatch(mode: "fan" | "team" = "fan"): void {
  if (phoneSection() !== "tasks") phoneSection.set("tasks");
  phoneDockMode.set(mode);
  phoneDockOpen.set(true);
}

export function closePhoneDispatch(): void {
  phoneDockOpen.set(false);
  phoneDockMode.set("fan");
  phoneInputFocused.set(false);
}

export function openPhoneManageSubpage(sub: PhoneManageSubpage): void {
  phoneManageSubpage.set(sub);
  phoneSection.set("manage");
}
