# SuperBot

**一个入口派活、多 Bot 协作探讨、关键操作由人拍板的原生桌面与手机工作台。**

技术栈为 [NSH（Native Shell）](https://nsh.dev) + TypeScript/TSX + Signals，桌面（macOS）与移动端（iOS）共用同一份视图与状态层，渲染平台原生控件。所有任务数据来自本地常驻后端（默认 `http://127.0.0.1:8788`，服务端代码在本 monorepo 的 `server/` 目录）。

---

## 1. 快速开始

```bash
# 1) 开发联调先启动本地后端（在 monorepo 根目录执行 npm run install:local；nsh run/test 开发包不会自动装后端）
#    后端运行独立副本 ~/.superdesk/runtime/dist/main.js，数据在 ~/.superdesk/data
#    开发模式：cd ../server && AGENTIA_MOCK=1 npm run dev（mock 模型不花 token）
#    正式打包分发的 .app 已内嵌后端：首启自动离线安装/热更新到 ~/.superdesk/runtime，无需用户单独安装

# 2) 前端检查与运行（在 client/ 目录）
nsh check .                        # TypeScript 类型检查
nsh run . --target macos           # macOS 桌面开发运行
nsh test .                         # 全量无头 UI 测试
nsh test tests/settings-governance.test.tsx --filter 主模型   # 指定文件并按名称过滤

# 3) 打包（在 monorepo 根目录执行更方便）
#    macOS 单包内嵌后端（ad hoc 自分发）：npm run package:macos:integrated（dist-release/macos/ 下单包 DMG + 更新清单）
#    macOS 本机 ad hoc 纯前端：npm run package:macos（产物 client/.nsh/out/SuperBot.app，不含后端）
#    macOS 正式签名公证单包 DMG + 更新清单：npm run release:macos（需 Developer ID 与公证凭据，同样内嵌后端）
#    iOS 模拟器：npm run package:ios-simulator（加 -- --run 直接装进已启动模拟器）
#    iOS 真机 IPA：npm run package:ios:release（需 IOS_SIGNING_IDENTITY 与描述文件）
```

---

## 2. 架构分层与数据流

单向依赖：**`App.tsx` → 领域视图（`features/<domain>`）→ 状态层（`features/state`）→ 通信与纯模型（`features/core`）**；`ui/` 是被所有层复用的纯设计系统，不反向引用 `features`。

```
            ┌─────────────────────────────────────────────┐
            │ App.tsx（根入口：壳布局、导航、全局快捷键、托盘/菜单挂载） │
            └───────────────────────┬─────────────────────┘
                                    │ 挂载
     ┌──────────┬──────────┬────────┴─────┬────────────┬──────────────┐
     ▼          ▼          ▼              ▼            ▼              ▼
  board     dispatch     bots      governance    automations      settings   (+ mobile/phone.tsx)
     └──────────┴──────────┴────────┬─────┴────────────┴──────────────┘
                                    │ 读写信号 / 调用 actions
                      ┌─────────────▼──────────────┐
                      │ features/state（全局状态）  │
                      │  store.ts · coder-keys.ts   │
                      │  remote-push.ts            │
                      └─────────────┬──────────────┘
                                    │ 仅依赖纯函数模型与 API 客户端
                      ┌─────────────▼──────────────┐
                      │ features/core（数据与模型） │
                      │  api.ts · task-model.ts     │
                      │  attachments.ts            │
                      └─────────────┬──────────────┘
                                    │ HTTP (127.0.0.1:8788)
                      ┌─────────────▼──────────────┐
                      │ superdesk 本地后端服务      │
                      └────────────────────────────┘

  ui/  纯展示设计系统（根目录 *.tsx 通用组件 + glass/ 玻璃材质族 + foundation/ 纯 .ts 令牌与工具），不 import 任何 features 模块。
```

### 关键设计约束

1. **纯模型零副作用**：`features/core/task-model.ts` 只做 `TaskRecord → Task` 投影、会话分组与错误文案翻译，不 import `store`、不持有 signal；需要专员名单时通过参数 `botList` 注入，因此可在毫秒级纯函数测试里直接断言。
2. **不伪造界面状态**：编程命令预览只对真实 CLI（Claude / Codex）拼装，Kimi / DeepSeek / auto 返回 `null` 并展示模式与目录；`liveSteps` 仅在 trace 步骤尚未落盘时兜底展示；拒绝审批（`skipped`）与执行失败（`failed`）严格分开。
3. **接口地址与密钥闭环**：服务地址与访问密钥先探测/验证通过后才落盘持久化，网络规则在 `nsh.json` 的 `capabilities.network.http` 放行（`hosts` 不支持通配符）。桌面「通用」页和手机「管理 → 连接」都支持真实探测后保存与局域网一键配对。
4. **主模型与首次启动**：App 在线但未配置主模型时顶部显示配置引导（`router-setup-banner`）；「代码/模型」页顶部主模型卡先真实测试再保存，密钥只回显尾号。状态切片在 `features/state/router-config.ts`。
5. **更新检查**：`nsh.json` 配置了 `updater.github = migoric/superbot`，「通用 → 应用更新」通过 `nsh/updater` 的 `promptForUpdate` 弹出原生更新向导；开发运行模式下不弹窗并给出文字反馈。
6. **素材路径约定**：`ui/` 内的相对导入写 `../assets/...`；`features/` 内不直接 import 图片，统一走 `ui/icon.tsx` 或 `ui/avatar.tsx`。
7. **协作权限、多空间与凭据失效**：所有审批入口统一走 `canApproveTask(task)`（叠加按当前空间 `activeSpacePolicy()` 判定的 `canApproveCollab` 与发起人回避），只读隐藏/禁用写操作与续派框用 `isViewer()` / `approvalBlockReason`；后端返回 401/403 时只置 `authError` 而不把 `connection` 置为 offline，桌面横幅与手机「管理 → 连接」提示重新填写令牌。非 owner 默认打开「协作空间」设置页并隐藏编程引擎、局域网配对及准则页管理卡。多空间切换统一走 `switchCollabSpaceAction`：先 `setActiveSpaceId`（写入 `api.ts` 的 `ACTIVE_SPACE_ID` 并在所有 `apiFetch` 自动注入 `x-space-id` 头，成员令牌后端强制忽略该头）并持久化，再 `resetSpaceViewCaches()` 清空看板/详情/归档/分页缓存后重拉。跨客户端实时同步由 `startCollabEventLoop()` 长轮询 `/collab/events` 驱动（App 启动挂载、卸载 `cleanup` 停止），与自适应轮询并存。

---

## 3. 目录导览

```
.
├── App.tsx                         # 应用装配入口（NSH 约定保留在仓库根目录）
├── nsh.json                        # NSH 配置：应用名 SuperBot、bundle id、图标、窗口、网络/通知等能力声明
├── theme.json                      # 主题令牌（颜色、字阶、圆角）
├── tsconfig.json                   # 继承 .nsh/tsconfig.json
│
├── features/                       # 业务域（按域分包，根下不放散文件）
│   ├── core/                       # 跨域纯逻辑与后端通信
│   │   ├── api.ts                  #   DTO 类型与 HTTP 客户端、端点封装、密钥请求头
│   │   ├── task-model.ts           #   纯函数领域模型：TaskRecord→Task、derive、buildSessions、cleanErrorText
│   │   └── attachments.ts          #   派活附件选择、读取与编码
│   ├── state/                      # 全局响应式状态与 actions（按领域内聚的独立模块 + store.ts 兼容门面）
│   │   ├── store.ts                #   仅 re-export 的薄门面（< 60 行，不定义 signal；新代码建议直接 import 领域模块）
│   │   ├── board-store.ts          #   看板数据、详情缓存、轮询刷新、筛选与计数、搜索同步
│   │   ├── navigation-store.ts     #   视图导航、详情开合与命令面板开合
│   │   ├── dispatch-store.ts       #   草稿、结构化 @ 点名 botIds、路由预判、圆桌、快捷派活与引用追问
│   │   ├── task-actions.ts         #   审批、取消、归档与撤销、重命名、重派与续派
│   │   ├── bots-store.ts           #   专员名单、蜂巢、专员表单与助手市场
│   │   ├── automations-store.ts    #   自动化定时任务与结构化排期编辑
│   │   ├── settings-store.ts       #   设置弹窗、编程默认参数、通知偏好与系统/Toast 提醒
│   │   ├── governance-store.ts     #   治理策略信号、记忆增删与工具/目录信任开关
│   │   ├── coder-keys.ts           #   四引擎密钥配置切片
│   │   ├── router-config.ts        #   主 Router 模型配置与测试保存切片
│   │   ├── collab.ts               #   多人协作空间状态（身份/角色守卫、空间 CRUD、成员/额度、我的推送、事件长轮询）
│   │   ├── rsi.ts                  #   RSI / 手艺库状态切片
│   │   └── remote-push.ts          #   远程推送设置切片
│   ├── board/                      # 任务看板与详情
│   │   ├── now.tsx                 #   「此刻」工作台视图
│   │   ├── task-list.tsx           #   任务列表（筛选、搜索、批量归档、置顶）
│   │   ├── inspector.tsx           #   右侧详情面板装配壳（TaskDetail / Inspector，编排下方各子卡片）
│   │   ├── inspector-approval.tsx  #   审批拍板卡（命令/参数原文、外部网页风险、退回意见）
│   │   ├── inspector-result.tsx    #   结果区（导出/分享/赞踩反馈、按此计划执行、交付验收）
│   │   ├── inspector-followup.tsx  #   「接着交代」（引用回填、排队续派、立即插话）
│   │   ├── inspector-changes.tsx   #   工作区改动卡（git 实测文件与原生 DiffView）
│   │   ├── inspector-collab.tsx    #   协作卡（负责人认领/指派、实名备注）
│   │   ├── inspector-context-budget.tsx # 上下文预算卡（占用估算与压缩备忘）
│   │   ├── inspector-timeline.tsx  #   执行轨迹时间线行
│   │   ├── markdown-body.tsx       #   业务 Markdown 正文（链接/选区引用/searchMatches/代码块动作/清单勾选/自定义胶囊）
│   │   ├── task-checks.ts          #   任务清单勾选回写与 Storage 持久化（纯逻辑 + signal 缓存）
│   │   ├── topology-model.ts      #   委派拓扑纯函数布局模型（节点坐标、贝塞尔端点，纯 TSX 不引 Rust 图引擎）
│   │   ├── delegation-topology.tsx#   委派拓扑视图（原生 Canvas 连线 + 节点卡）
│   │   ├── agent-card-model.ts     #   受控生成式卡片白名单协议与校验（仅 decision 拍板卡）
│   │   ├── agent-action-cards.tsx  #   方案拍板卡组件（动作只走 continueTask 后端续派回路）
│   │   ├── session.tsx             #   会话模式视图（多 Agent 对话流）
│   │   ├── deliberation.tsx        #   圆桌交锋视图与定稿卡
│   │   ├── live-stream.tsx         #   实时流式思考/正文面板
│   │   ├── quick-trust.tsx         #   审批卡「顺手放权」二次确认
│   │   ├── toolbar.tsx             #   顶部工具栏
│   │   └── rail.tsx                #   左侧导航栏与底部入口
│   ├── dispatch/                   # 派活入口
│   │   ├── composer.tsx            #   主输入框（原生 Input + @ 候选弹窗，回车发送；记录结构化 botIds）
│   │   ├── mention-model.ts        #   @ 提及纯模型（doc JSON 提取/裁剪、光标 @ 范围与候选过滤；派活框/富文本/右缘共用）
│   │   ├── mention-editor.tsx      #   RichEditor 真 botId 原子提及编辑器（胶囊节点、suggestion 联想；用于多行备注）
│   │   ├── composer-extras.tsx     #   输入框辅助组件
│   │   ├── quick.tsx               #   ⇧⌘Space 快捷派活弹窗
│   │   ├── palette.tsx             #   ⌘K 命令面板（原生 Command）
│   │   └── commands.ts             #   全局快捷键（keymap.bind）与原生菜单定义
│   ├── bots/                       # 专员与组织
│   │   ├── hive.tsx                #   蜂巢视图（专员状态总览）
│   │   ├── bot-form.tsx            #   新建 / 编辑专员表单
│   │   └── market.tsx              #   助手市场（助手团 / 单个助手安装）
│   ├── governance/
│   │   └── index.tsx               # 准则页：长期规矩、审批放权、记忆与审计记录
│   ├── automations/
│   │   ├── index.tsx               # 自动化视图：自然语言/排期创建、编辑、运行记录
│   │   └── webhooks.tsx            # 外部 Webhook 创建、一次性 token 展示、启停与轮换
│   ├── settings/                   # 系统设置弹窗（macOS 双栏形态）
│   │   ├── index.tsx               #   弹窗外壳与左侧分页栏
│   │   ├── code-tab.tsx            #   编程引擎页（主模型配置、默认参数、四引擎状态、密钥下钻）
│   │   ├── general-tab.tsx         #   通用页（服务连接、局域网配对、应用更新、访问密钥、通知、快捷键）
│   │   ├── collab-tab.tsx          #   协作空间页（身份/空间/本月用量卡、多空间切换与 CRUD、局域网共享、默认空间设置、成员空间归属与月度额度、邀请令牌与改名/轮换/启停、所有角色可用的我的远程推送卡）
│   │   └── shared.tsx              #   设置页共享样式与小组件
│   ├── edge/                       # 桌面右缘常驻助手（胶囊 + 吸附工作台）
│   │   ├── edge-companion.tsx      #   原生置顶无边框窗口宿主与几何/hover 生命周期（壳）
│   │   ├── capsule-view.tsx        #   窄胶囊纯视图（在跑/待批读数、悬停微浮与水滴入口）
│   │   ├── workbench-panel.tsx     #   工作台纯视图（卡内拍板、派活、插话、追问与拍一拍彩蛋）
│   │   ├── edge-visuals.tsx        #   共用视觉小组件（三态门面头像、进度环、轻提示工具）
│   │   └── edge-state.ts           #   右缘几何纯函数、偏好持久化与临时 UI 信号
│   ├── update/                     # 应用远程更新（控制器、纯模型与中文更新弹窗）
│   └── mobile/                     # 移动端（iOS / Android）「白瓷清风 + 非模态扇形派活」版本，适配 iPhone Duo
│       ├── phone.tsx               #   壳：PhoneApp（常驻 Master/Detail/Dock 单骨架：外屏单栏、内屏双栏、半折左右/上下贴折缝重排）
│       ├── duo-model.ts            #   Duo 纯布局模型（horizontalSizeClass + safeArea + reservedRegions division 算安全区几何）
│       ├── phone-state.ts          #   跨页签与派活 Dock 信号（phoneSection / phoneDockOpen / phoneDockMode 等）
│       ├── phone-dock.tsx          #   单条液态玻璃 Dock（中央 + 旋转变 ×）+ 扇形两钮（打字/点将）+ 免打字速派 + 玩偶点将卡
│       ├── phone-composer.tsx      #   底部唯一派活 Input 实例 PhoneDispatchInputBar（点将/速派/打字不卸载）
│       ├── phone-list.tsx          #   融合③工作台：今日概览、首卡展开审批 Hero 卡、其余无侧边色条折叠卡、在跑实时卡
│       ├── phone-detail.tsx        #   拍板优先详情骨架（命令原文/风险/退回意见、紧凑步骤、折叠思考与悬浮追问）
│       ├── phone-sections.tsx      #   专员玩偶网格一级页、自动化卡片一级页
│       └── phone-manage.tsx        #   B 式 inset 分组管理一级页 + 二级下钻页（连接页说明书默认折叠）
│
├── ui/                             # 纯展示设计系统（根目录只放 .tsx 组件；只引用基础常量 core/task-model，零状态层/业务视图依赖）
│   ├── foundation/                 #   纯 .ts 基础层（禁 import .tsx 组件）：atmosphere 表面光晕 / motion 弹簧令牌 / type 字体字阶 / native 触感与玻璃样式
│   ├── glass/                      #   Liquid Glass 底层材质族（被 button.tsx 委托；业务普通按钮不直接引这里）
│   ├── button.tsx                  #   业务公共按钮门面 Button / IconButton（内部委托 glass/）
│   ├── avatar.tsx                  #   角色帧动画头像
│   ├── icon.tsx                    #   图标注册表（唯一引用 assets/icons 的地方）
│   ├── image-viewer.tsx            #   支持缩放/平移的图片预览弹窗
│   ├── toast.tsx                   #   统一 ToastManager + ToastStack 通知（支持主/次动作按钮与 updateToast）
│   └── …                           #   badge / blur / brand / kbd / paper-grain / progress / tooltip 等 .tsx 组件
│
├── assets/
│   ├── avatars/                    # 7 组角色 × 4 状态的原生动画帧图（PNG）
│   ├── brand/                      # 品牌 Logo 母版与各平台 App 图标
│   └── icons/                      # 图标 SVG（基础线性图标 + breeze-* + role-*）
│
├── tests/                          # 全部测试集中在此（根目录不放测试文件）
│   ├── harness.ts                  #   共享网络桩 fakeSuperdesk、fixtures、desktop()/phone() 打开器（open("../App.tsx")）
│   ├── board-tasks.test.tsx        #   看板、审批、取消、搜索、批量归档（26 例）
│   ├── automation-deliberation.test.tsx # 自动化、快捷派活、圆桌探讨（16 例）
│   ├── settings-governance.test.tsx#   设置、密钥、接口探测、放权与准则（20 例）
│   ├── bots-market.test.tsx        #   蜂巢、新建/编辑专员、助手市场（13 例）
│   ├── coding-engines.test.tsx     #   多引擎与编程参数（12 例）
│   ├── mobile.test.tsx             #   移动端全流程
│   ├── webhooks.test.tsx           #   外部 Webhook 管理界面
│   ├── collab.test.tsx             #   多人协作（10 例）：邀请与角色/LAN 警告、只读拦截与可评论、认领两段确认/「我负责」筛选、发起人回避、401 凭据横幅、改名查重与动态解析、手机协作卡
│   ├── collab-architecture.test.tsx #   协作架构升级（6 例）：多空间创建/切换看板隔离与 x-space-id 头、成员空间分配与额度保存清空、额度 0 派活 429 文案、只读成员本人推送保存/脱敏/测试成功与失败、长轮询事件自动上板、个人归档不写全局记录
│   └── task-model.test.ts          #   task-model 纯函数同步单测（毫秒级完成）
│
└── docs/
    └── development-log.md          # 历史界面迭代记录归档（原 README 的 v16–v35 版本日志）
```

---

## 4. 架构分层与维护约定（新代码放哪里）

### 依赖方向铁律（有自动化测试守护）

```
App.tsx（装配壳：窗口/主题/全局快捷键/路由舞台）
   ↓
features/<domain>/*.tsx（业务视图与领域交互）
   ↓
features/state/<domain>-store.ts（按领域拆分的响应式状态与 actions）
   ↓
features/core/（api.ts HTTP 客户端、protocol-types.ts 协议 DTO、task-model.ts 纯模型）
```

- **`ui/` 是纯展示层，内部分三层**（组件数量不多，刻意不为 button/icon 再建 `primitives/` 深目录）：
  - 根目录 `*.tsx`：业务直接 import 的通用组件（按钮、图标、头像、徽章、Toast 等），保持平铺、好找；
  - `ui/foundation/`：纯 `.ts` 设计令牌、弹簧参数、表面光晕与触感/原生样式工具，**禁止 import 任何 `.tsx` 组件**（单向被组件引用）；
  - `ui/glass/`：Liquid Glass 底层材质族；业务按钮统一走 `ui/button.tsx` 门面，只有特殊材质形态才直接用 `ui/glass`。
  所有 `ui/` 文件不得 import `features/state` 或任何业务视图目录（最多引用 `core/task-model` 的纯类型/常量如 `STATE_META`）。业务正文渲染器 `MarkdownBody` 因绑定了追问引用、代码交给鲁班等业务回调，归属 `features/board/markdown-body.tsx`，不放 `ui/`。
- **状态层按领域 import**：原 2500+ 行 `store.ts` 已拆成上表 8 个领域模块；`store.ts` 保留为只做 `export *` 的兼容门面。**新代码建议直接 import 对应领域模块**（如 `from "../state/dispatch-store"`），让模块边界在编辑器里一目了然。跨模块引用在函数体内使用，避免顶层立即求值形成循环依赖 TDZ。
- **视图大文件按内聚子模块拆、壳层只做组合**：移动端（`mobile/`）、桌面详情（`board/inspector-*.tsx`）、右缘助手（`edge/`）都已拆成「薄壳 + 职责子模块」。子卡片自管自己的局部 signal，跨页签导航信号放 `phone-state.ts`，纯函数模型放 `*-model.ts`（`@` 提及的光标范围与候选过滤统一在 `dispatch/mention-model.ts`，不在 `edge/` 里反向共享）。
- **自动化门禁**：`server/test/client-architecture.ts`（随 `npm run test:server` 自动运行）断言：`ui/` 无状态层依赖且 `ui/foundation/` 不 import `.tsx` 组件、`store.ts` 保持薄门面、8 个领域模块单文件 < 900 行、三个拆完的壳文件（`phone.tsx`、`inspector.tsx`、`edge-companion.tsx`）保持 < 450 行不回弹、`dispatch/` 不反向依赖 `edge/`、`MarkdownBody` 路径唯一、服务端 `typescript` 锁定 7.1 系列且 `tsconfig.json` 声明 `types: ["node"]`。

### 日常约定

- **新增一个业务页面/面板**：放进对应 `features/<domain>/` 目录，文件用短横线小写命名（如 `board/diff-viewer.tsx`）；该域只此一个主文件时用 `index.tsx`（参考 `automations/`）。
- **跨域共享的纯函数/类型**：放 `features/core/`；需要读写全局 signal 的逻辑按上面 8 个领域放进对应的 `features/state/<domain>-*.ts`，纯计算函数尽量单独放 `*-model.ts`（不挂组件即可毫秒级单测）。
- **测试**：所有 `*.test.ts(x)` 放 `tests/` 并按领域命名；涉及界面的复用 `tests/harness.ts` 的 `fakeSuperdesk()` + `desktop()` / `phone()`（入口已写为 `../App.tsx`）；纯逻辑直接同步 `test(...)`，不要为纯函数开 App 引擎。
- **大文件控制**：单文件接近 800 行时优先按职责拆分子组件或纯函数。

### 三个 P2 架构决策记录（2026-12-26）

1. **`@` 真 botId 提及与聊天输入框分工**：`RichEditor` 的原子 mention 节点（存真实 `id`/`label`，Backspace 整块删）+ `suggestion` 内核插件联想已落地为 `dispatch/mention-editor.tsx`，用在 **Enter 天然换行的协作备注** 多行场景。实测 NSH 0.11 桌面原生输入框保留普通 Enter 用于分段，`RichEditorPlugin.captureKeys` 的 JS 回调在桌面 Enter 上不触发，外层 `captureKeys` 也抢不过原生输入——因此聊天主派活框继续用回车语义成熟的 `<Input>`（同样支持 `@` 候选弹窗），并把弹窗点选的**真实 `botIds`** 结构化传给 `/route` 与 `/dispatch`（后端校验后做目标兜底并向 Router 注入可信的协同点名上下文），兼顾零改名/重名歧义与原生中文输入体验。
2. **委派拓扑用纯 TSX `Canvas` 而非 Rust `nsh-graph`/`nsh-flow`**：拓扑只是确定性分层布局 + 贝塞尔连线，纯函数布局模型（`topology-model.ts`）配原生 `<Canvas>` 即可高质量完成，避免引入 Rust nshm 破坏纯 TSX OTA 热更链路。仅在存在委派会话或多于一个会话时显示，避免普通单工具任务信息过载。
3. **生成式 UI 走自有白名单协议而非直接放行第三方 A2UI 全量能力**：`agent-card-model.ts` 只接受 ```agent-card 围栏内的 `type: "decision"` 拍板卡（2–4 个选项、严格长度与字符白名单），唯一动作是调用既有 `continueTask` 走后端权限与任务续派校验，绝不执行模型声明的任意 URL/命令。

更完整的踩坑与版本演进细节见 [`docs/development-log.md`](docs/development-log.md)，后端架构见 [`../server/README.md`](../server/README.md)，全局总览见 [`../README.md`](../README.md)。
