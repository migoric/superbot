# SuperBot 界面与交互迭代历史归档（2026-12-20 ～ 2026-12-23）

> 本文件是从原 `README.md` 原样迁出的历史版本记录（v16–v35 及后续修复），仅作追溯参考，文件名与路径以当前仓库结构为准。

**用 NSH（Native Shell）做的多 bot 派活台**：一个入口派活，superdesk 在背后分派给一群 bot；需要你拍板的地方停下来等你批准。桌面与手机是同一份 TSX、同一个 store，数据全部来自真实的 superdesk 服务。v16 起它有了「蜂巢（Hive）」——把一次派活里的全部专员摊成一张会呼吸的蜂窝，再用 `⇧⌘Space` 的快捷派活让「说一句话就派活」在任何地方都只是一步；**v17 深度参考 Mira 的 bot 功能**：长期规矩（「以后……」）、定时自动化（「每天早上 9 点……」）、助手市场（助手团 / 单个助手）、可事后修改的助手设置、文本 `@名字` 点名、开工查重；界面版式也对照 Mira 官方界面图对齐了一遍（市场分段 + 搜索 + 双列卡、新建助手分区卡、自动化建前预览）；**v18 把整套视觉重做成 macOS 原生感**——通透浅灰侧栏 + 近白内容面 + 系统蓝单一强调色，标题改系统无衬线半粗（去衬线、去装饰大字距），规格带收成一张卡片，同一份 TSX 双端不变。

真正用 `nsh init --template ts` 创建的 NSH 项目——不是 React、不是 Electron、不是 Web 面板。`nsh run . --target macos` 出原生 macOS 窗口，`nsh run . --target ios` 在 iPhone 模拟器上跑同一个 App。

## 跑起来

先起后端（superdesk，默认 `127.0.0.1:8788`）：

```bash
cd ../superdesk
AGENTIA_MOCK=1 npm run dev        # 不花 token 的 mock 模型；填真 key 去掉它即可
```

再起 BotFloor：

```bash
cd ../botfloor
nsh check .                       # 类型检查
nsh test .                        # 74 个测试（网络全部由 nsh/test 的 network 桩接管）
nsh run . --target macos          # 原生 macOS 窗口
nsh run . --target ios            # iPhone 模拟器（同一份代码切到手机版式）
```

手机端截图（模拟器 + `nsh test --attach` 驱动）：

```bash
xcrun simctl io booted screenshot phone-list-light.png
printf '%s\n' 'await app.press("id:phone-task-task_…"); await app.waitFor("id:phone-back"); await app.screenshot("/tmp/detail.png")' | nsh test --attach
```

## 圆桌探讨（多 Bot 交锋）

派活输入框右侧新增「圆桌」开关（快捷派活 `⇧⌘Space` 里也有一个），或直接说「圆桌探讨一下……」「头脑风暴一下……」自动触发：

- 输入时 `/route`（带 `deliberate: true`）预判上桌席位，显示「圆桌 · 小研 小墨 小翻 · 交锋后小助定稿」，发送按钮变为「开圆桌」；派完自动复位开关，不影响下一次普通派活；
- 「选席位」多选面板：在开圆桌前自己勾选 2–5 位纯文本专员上桌（含自建文本专员），低于 2 位或超过 5 位给出即时提示；小操、小码因需审批闸不上纯文本圆桌。`/route` 预览与 `/dispatch` 都带同一组 `botIds`，自选席位会话内保持，可一键「默认三席」复位；
- 详情「文档」页把整场交锋摊成分轮发言流（`features/deliberation.tsx`）：独立提案（头像呼吸/思考动效 + 骨架占位实时推进）→ 交叉质询（互相点名反驳、修正立场）→ 小助定稿卡（拆出共识 / 分歧与取舍 / 建议行动，一键复制定稿）；发言卡用 `springRise` 轻轻落位，运行中轮询不闪动；
- 「会话」页保持原有会话流，自动把每位专员每次上台拆成独立的 delegate 会话卡；
- 切换 `detailMode` / 选中任务沿用既有隔离逻辑，圆桌字段只在后端返回 `deliberation` 时出现，普通任务界面零变化。

## 接的是真实服务

`features/api.ts` 只做三件事，和 superdesk 的 HTTP 契约一一对应：

| 动作 | 请求 | 用途 |
| --- | --- | --- |
| 看板 | `GET /board` | 全部任务 + 待审批；App 每 1.5 秒拉一次 |
| bot 名单 | `GET /bots` | 内置 research / writer / ops / coder / translator + 用户新建的专员；和 `/board` 一起轮询 |
| 蜂巢投影 | `GET /hive` | 蜂巢要的一切：小助 + 专员名单（skills / tools / trust / 此刻在忙什么 / stats）+ summary；拿不到时 store 用 bots + tasks 现拼同形兜底 |
| 派活预判 | `POST /route` `{ task, botId? }` | 不调模型的分工预判（intent / steps / approvals / summary）；v17 还会认 `intent:"rule"`（带 `rule`）、`intent:"automate"`（带 `automation`）、文本里的 `@名字`，以及和正在跑的任务很像时给 `duplicateOf`；派活卡与快捷派活输入时防抖实时调用 |
| 起手式 | `GET /suggestions` | 快捷派活的 8 条起手式模板（v17 加「记一条规矩」「定时自动化」）+ 最近派过的活（来自真实任务） |
| 编程引擎状态 | `GET /coders` | 四个引擎（Claude Code / Codex CLI 与内置 Kimi / DeepSeek API Agent）的 `kind` / `model` / `ready` / `note`；失败只当空，不把连接判成 offline |
| 新建 bot | `POST /bots` `{ name, role, brief, hue, skills?, agent?, effort?, quota?, workspace? }` | superdesk 写 `.superdesk/bots.json` 并重建 Router 的 system 名单；v17 起带智能体 / 推理强度 / 额度来源 / 工作区 |
| 改助手设置 | `PATCH /bots/:id` 同上字段（缺省保持原样） | 自建专员可随时改；内置专员 400（写死在代码里）；改完重建 Router |
| 长期规矩 | `POST /bots/:id/rules` `{ text }` · `DELETE /bots/:id/rules/:ruleId` | 某位专员的长期规矩（`GET /bots` 每位带 `rules`）；规矩也能在派活里说「以后……」直接记 |
| 助手市场 | `GET /market` · `POST /market/install` `{ kind:"team"\|"single", id }` | 助手团（组长 + 成员，组长 `canCall` 指向成员）或单个助手；安装后逐个 `POST /bots` 式长进蜂巢，同名跳过 |
| 自动化 | `GET /automations` · `POST /automations` `{ text, botId? }` · `POST /automations/:id/run\|toggle` · `DELETE /automations/:id` | 一句话建定时任务（听不出时间 400 带说明）；到点由 superdesk 自己派活；可立即跑一次 / 暂停 / 删除 |
| 派活 / 再派一次 | `POST /dispatch` `{ task, source, botId? }` | 统一入口，Router 决定派给谁；「以后……」→ 记规矩并返回 `rule`，「每天……点……」→ 建自动化并返回 `automation`，`@名字` 等同点名；失败任务的「再派一次」把原标题重新派成新任务；快捷派活带 `source:"botfloor-quick"`，点名时带 `botId` |
| 批准 / 拒绝 | `POST /tasks/:id/approve` `{ decisions: { <tool_use_id>: true/false }, decidedBy }` | 桌面 `decidedBy:"mac"`，手机 `"phone"` |

## 新建 bot

侧栏「助手」分区头右侧的加号（或蜂巢里的「新建专员」格）打开对话框（`features/bot-form.tsx`，用 `nsh/base` 的 `Dialog` 原生层，Esc / 点背景都能关，`w-[560px]`）。版式对照 Mira 的「新建助手」官方界面图：

- **身份卡**：大头像 + 名字（`bot-name`）/ 角色标签（`bot-role`，都是无边框输入）+ 身份色（5 色，和侧栏头像同一套）；同一张卡下半是「它帮你做什么」（`bot-brief`）。
- **两列设置卡**：左边三行胶囊单选——智能体（`bot-agent-*`）/ 推理强度（`bot-effort-*`）/ 额度来源（`bot-quota-*`：自动 / 空间额度）；右边工作区输入（`bot-workspace`，留空 = 跟随任务）。
- 下面「会的本事」（`bot-skills`，可选，逗号分隔最多 6 个）；底部左边「去助手市场挑现成的」（`bot-open-market`）与纯文本说明，右边 取消 / 创建。

提交打 `POST /bots`（带 `skills` / `agent` / `effort` / `quota` / `workspace`，建好直接长在蜂巢里）；从蜂巢档案「编辑设置」进来是同一张表单（标题「编辑专员」、按钮「保存」），改走 `PATCH /bots/:id`。

- superdesk 侧（`src/bots.ts`）：内置五条写死在 `SEED`（research / writer / ops / coder / translator），新建的存 `.superdesk/bots.json`（重启不丢，代码升级不冲）；`POST /bots` 校验名字唯一、brief 非空，`skills` 去重、最多 6 个、每个最多 8 字。**自建 bot 只能是纯文本专员**：`kind:"ops"` / `kind:"code"` 会被 400 拒绝——会碰本机、要审批闸的能力不能自建（agentia 不会把 `@SubAgent` 内部的挂起冒泡到 run 层）。
- 路由靠数据：新建后 superdesk 立刻重建 Router（`createApp` 的菜单是装配期固定的），新的 system 名单把「名字（角色）botId=…：职责」列在「用户新建的助手」里；Router 用通用的 `delegate({ botId, task })` 派给它们，`delegate` 的子 agent system 在调用时按 `botId` 从 `BotDef` 现拼——所以加一个 bot 不需要新装饰器、不改代码。
- botfloor 侧：名单每轮从 `GET /bots` 来，不再本地写死（本地只剩「小助」= Router 自己答时的归属）；任务归属遇到 `tool.input.tool === "delegate"` 就取 `input.botId`，步骤名显示「交给小译」。

`features/store.ts` 把 superdesk 的 `TaskRecord` 翻译成界面要的 `Task`：

- **状态**：`queued / running / suspended / succeeded / failed|cancelled` → 排队中 / 进行中 / 待批准 / 已完成 / 失败。
- **谁在干（v15 改）**：见过哪些 worker 收进一个 set——trace 里 span 的 `attributes.subagent` 是 `researcher` → 小研、`writer` → 小墨；`tool.input` 是 `delegate` 且带 `botId` → 那个自定义 bot（没带就记 assistant）；有 `screen_*` 工具调用 → 小操（本机操作，需批准）；有 `claude_code` 工具调用 → 小码（写代码，调本机 Claude Code，需批准）；都没有 → 小助（统一入口自己答）。**只有一个 worker → 归那个 bot；多个（或一个都没有）→ 归小助**。所以「小研调研 + 小墨成稿」在列表里归小助，详情会话卡里各归各的专员。名单来自 `GET /bots`，没有编的。
- **步骤时间线**：扫所有 span 的 `events`（`tool.input` / `approval.requested` / `approval.decided` / `tool.output`），按 `time` 排序；挂起的工具调用标成"等你批准"。每步记下第一次出现的 `time`（epoch 毫秒 → `HH:mm` 显示）和一行等宽小注（`claude_code` 的模式 + 项目目录）。
- **任务短号**：`taskCode(id)` 取 `task_` 之后前 4 个字母数字，大写拼成 `BF-1CC4` —— 列表行尾和详情文档条用它。
- **待批准内容**：`pendingApprovals` 只有 tool_use_id；挂起记录的 trace 里**没有**那条 `tool.input`（批准后才执行），动作和 `why`（或 `claude_code` 的 task / cwd / mode）要从 `spec.messages` 里的 `tool_use` 块翻出来；归属也同时看 `spec.messages`（否则挂起的 coding 任务会被算成小助）。
- **token / 成本 / 用时**：`usageTotal`（输入+输出+缓存，`costEstimate`）；用时是 `finishedAt ?? now − (startedAt ?? createdAt)`。
- **结果 / 失败**：`result.finalText`；`error.message`。
- **连不上就如实说**：`connection = connecting | online | offline`——桌面上侧栏底部常驻连接点 + 一句话，断了在主区顶部压一条离线横幅带上地址和「重试」，首次连接时列表给三行骨架；手机头部显示"未连接 superdesk（…）"。不拿假数据凑画面。

`nsh.json` 加了 `capabilities`：`network.hosts: ["127.0.0.1", "localhost"]`、`windows: true`、`application: true`、`clipboard: true`（复制结果用系统剪贴板；声明 capabilities 后不列出来的都不给，连 `<Window>` 和菜单都要）。

## Coding：小码 = 四引擎编程台（Claude Code / Codex / Kimi / DeepSeek）

superdesk 内置第四个 bot「小码 写代码」（`kind:"code"`，身份色 chart-4）。编程任务统一走 `code_agent` 工具（`engine` 参数可选 `auto` / `claude` / `codex` / `kimi` / `deepseek`）：Claude Code 与 Codex 调用户本机 CLI（用他自己的登录态/订阅），Kimi 与 DeepSeek 由 superdesk 内置模型编程 Agent 直接跑（只需 API Key，无需装 CLI）。

- **派活与预判**：`pickBot` 在「小操」之后、「小墨」之前加一类关键词（代码 / coding / bug / 报错 / 重构 / 函数 / 脚本 / 接口 / 组件 / 编译 / 测试 / 仓库 / 实现 / 修复 / 项目…）→ 预判「大概交给 小码 · 需批准」。
- **步骤与审批卡**：`code_agent` 步骤名按引擎如实显示「用 Kimi Code 改 botfloor」/「用 Claude Code 改 botfloor」（`mode:"plan"` 为只读分析文案，`engine:"auto"` 显示「让编程 Agent 改… · 自动选引擎」），小注写明 `引擎：…` 与绝对路径。CLI 引擎显示真实命令预览（`claude -p …` 或 `codex exec --sandbox workspace-write --full-auto …`）；Kimi / DeepSeek 等 API 引擎不伪造 `$` 终端命令，改显真实执行方式说明。旧历史 trace 里的 `claude_code` 原样兼容显示。
- **不可用提示**：每轮顺带拉 `GET /coders`，只要任一引擎 `ready` 就安静显示角色「写代码」；全部未就绪时显示「未配置可用的编程引擎（可配 Kimi/DeepSeek Key）」，点名 Claude / Codex 但 CLI 未登录时点名提示「Claude Code 未登录 / Codex 未登录」。`/coders` 失败不影响看板在线判定。
- **批准之后**：superdesk 才按所选引擎执行（CLI spawn 或内置 Agent 工具循环）；结果首句标明真实引擎与模型，写进 `finalText` 在详情页「结果」展示，报错也如实带回。

## 蜂巢与快捷派活（v16：从「任务列表」到「一群专员」）

v16 把产品从「一个看板」重构成「一座蜂巢」：用户只说一句话，不用懂 bot、不用挑人；系统用 `GET /hive`、`POST /route`、`GET /suggestions` 三个投影把「谁在忙、谁会什么、这句话会怎么拆」实时摆出来。

### 蜂巢（`features/hive.tsx`）

- **入口**：侧栏顶部一枚「蜂巢」入口（六边形图标 + 此刻在飞 / 待批摘要 / 待批数字徽章），点开切到蜂巢视图；侧栏任务四视图的白色选中签同时淡出，再点任意任务视图 / 助手回到任务工作区。`view: "tasks" | "hive"`。
- **蜂窝**：六边形不是 CSS clip-path（NSH 只支持 `inset()`），而是**上下两个三角（border 技巧）+ 中间矩形**拼的：外 164×190（47 + 96 + 47），内层缩进 2px（160×186：46 + 94 + 46），露出的 2px 就是状态描边；内层先铺不透明底（普通格 `bg-card` / 小助实心 `bg-primary`）再叠一层身份色淡光，避免半透明直接叠在描边上变深。
- **谁在蜂巢里**：`combRows` 按咬合行排——行 1 小研 / 小墨，行 2 小操 / **小助（正中，实心系统蓝 + 白字，待命 · 等你派活）** / 小码，行 3 小翻 / 新建专员，自建专员每 3 个追加一行；每行按格数做半格 / 一格偏移，行间 `marginTop: -48` 咬合。
- **每格**：头像（随状态呼吸）、半粗名字、角色、状态点 + 文字（在忙 / 等你批准 / 空闲，小助是 正在调度 / 待命）、在忙时的当前任务标题、`N 次 · tokens tok`；描边颜色 = 选中（身份色）> 等批准（琥珀）> 在忙（身份色）> 小助（主色蓝）> 空闲（border）；选中时内层不变、描边整圈换成身份色。
- **点一格**：右侧 292pt 面板从「LIVE · 此刻的蜂巢」换成**专员档案**（`hive-detail`）：大头像 + 半粗名字 + 状态、brief、「会的本事」skills 胶囊、「带的工具」等宽胶囊（researcher / writer / translator / delegate / screen_* / claude_code）、trust 提示条（approval 动手前要你批准 / router 只调度不亲自动手 / auto 独立上下文直接产出成品）、三格统计（经手任务 / 完成 / tokens）、主色「派活给 X」按钮（小助是「快捷派活，让小助分」）和最近经手。
- **不点**：右侧是此刻的蜂巢——活跃任务（待批准排前，点了 `openTaskFromHive` 回任务工作区并打开详情）、空时「蜂巢很安静」卡 + 快捷派活按钮、蜂窝名册（点了看档案）、最近完成 3 条。
- **顶部**：`HIVE · 蜂巢调度台` eyebrow + 24pt 半粗「蜂巢」+ 一句说明 + 快捷派活按钮；下面汇总行：`N 在飞 · N 待你拍板 · N 位专员在忙 · N 位空闲 · 累计 tokens · $`；蜂窝区铺一层很淡的主色径向光晕。

### 快捷派活（`features/quick.tsx`）

- **唤起**：`⇧⌘Space`（桌面全局快捷键 `GlobalShortcut.register("shift+mod+space")`；同时写进 keymap 与「任务」菜单）、蜂巢顶部 / 空态按钮、托盘菜单「快捷派活…」、命令面板；手机头部右侧「⚡ 快捷派活」。
- **浮层**（`Dialog` + 模糊遮罩，`w-[92%] max-w-[640px]`）：顶部 2px 主色条 + zap 图标 + 标题 + 说明 + `⇧⌘Space` 键帽 + 关闭；大输入框（16.5pt，多行高度）+ 主色「派活」；`指定交给 X ×` 点名胶囊；**实时分工**（`/route` 防抖 160ms：小研 调研分析 › 小墨 写稿整理 · 需 0 次批准 / 需 N 次批准，遇 `intent:"swarm"` 并行也列出）；空草稿时显示**起手式**（6 个模板：调研对比 / 调研成稿 / 并行调研 / 翻译润色 / 修个 bug / 本机操作）和**最近派过**（最近 4 条真实任务，点了填回输入框「再派一次」）。
- **提交**：`⏎` / 派活 → `POST /dispatch { task, source:"botfloor-quick", botId? }`；成功关窗、切回任务工作区、清筛选、选中新任务并刷新；失败在浮层里红字说明并置 offline。打开时已开着再按快捷键只聚焦、不重置草稿。
- **点名**：命令面板「派活给小助（自动分工）…」/「点名派活给 X…」、菜单栏「蜂巢 → 派活给 X…」、专员档案的「派活给 X」都会带着 `targetBotId` 打开（快捷派活或派活卡）。

### 派活卡的升级（`features/composer.tsx`）

- 草稿 / 点名变化时防抖 180ms 调 `/route`；一步的计划仍显示原来的「大概交给 X · 需批准 · 角色」（与本地预判一致不重复），**两步以上**滑出「预计分工」：色点 + 专员名（各带身份色）+ `›` 连接 + `顺次 / 并行` + `需 N 次批准 / 无需批准`。
- 行尾「点名」展开专员名单胶囊（含「让小助自己分」），选中后出现「点名交给 X ×」chip、预判改成「按点名的来：X」并带着 `botId` 派活；再点「换人」可重选。
- `focusComposer` / `focusSearch` 若当前在蜂巢会先切回任务工作区，等蒙版挂上再聚焦。

### 桌面壳体（`App.tsx`）

- `Application.setQuitMode("explicit")`：关窗不退出，应用藏在菜单栏；`Tray.set({ icon: hexagon, tooltip, title })`——托盘标题直接写「待批 N / 在飞 N」，菜单有 快捷派活… / 打开 BotFloor / 新建专员… / 退出 BotFloor；左键点托盘图标唤回主窗口。
- 手机端：头部右侧「⚡ 快捷派活」按钮，`QuickPanel` 两端共用；手机底部派活栏也接 `/route`，多步时显示「预计分工 小研 → 小墨 · 顺次 / 并行 · 需 N 次批准」。

## v17：深度参考 Mira 的 bot 功能

对照 Mira（mira.pro）的 bot 文档与产品把「一个 bot」该有的东西补齐：**它记住什么（长期规矩）、它什么时候自己开工（自动化）、它从哪来（助手市场）、它怎么被调整（助手设置）、怎么直接找它（@ 点名）、开工前别重复（查重）**。服务端在 superdesk（`src/rules.ts` / `src/automations.ts` / `src/market.ts` + `bots.ts` / `routing.ts` / `main.ts`），前端只在同一份 store 上多三块界面。

### 长期规矩（`rules`）

- **说一句就记住**：在派活卡或快捷派活里说「以后翻译都保留术语，不要意译」「@小墨 以后汇总先给结论」——superdesk 的 `/dispatch` 先判规矩（`extractRule` 认 `以后 / 今后 / 从今往后 / 往后 / 记住 / 请记住 / 记一下` 开头），记到点名（`@名字` / `botId`）> 关键词预判出的那位专员名下（泛泛的「记住……」算小助自己的），返回 `rule:{botId,name,text}`，并回一句「记下了：… 以后每次开工都会带上这条规矩。」。存 `.superdesk/rules.json`（`SUPERDESK_RULES` 可覆盖），同文本去重、每位最多 12 条。
- **每次开工都带上**：Router 的 system 与 `delegate` 的子 agent system 都会拼上「长期规矩（用户明确要求以后都照做，必须遵守）」，真实模型开工时会遵守。
- **界面**：派活卡 / 快捷派活实时预判到规矩时把预判行收成一行（`composer-special` / `quick-plan-rule`：六边形图标 +「长期规矩」+「记成 小翻 的规矩」+「以后每次开工都带上 · …」），发送键变成「记下」；手机底部同样显示 `phone-special`。专员档案（蜂巢右侧）新增「长期规矩 N 条」块：每条一张小纸卡，× 删（`DELETE /bots/:id/rules/:ruleId`）；空态说明怎么记一条。

### 定时自动化（`automations`）

- **一句话建**：说「每天早上 9 点，把昨天的工作区改动汇总成几句话发给我」「每周一 10:30 …」——`parseAutomation` 认 `每天 / 每日 / 天天 / 每个?工作日 / 每周X / 星期X / 礼拜X` + 时间（`N点` / `N:MM`，支持 半 / 分 / 凌晨 / 早上 / 上午 / 中午 / 下午 / 晚上），拆出标题；存 `.superdesk/automations.json`（`SUPERDESK_AUTOMATIONS`）。听不出时间会 400 并把说明原样给前端。
- **到点自己开工**：superdesk 每 30 秒扫一次 `dueAutomations`，到点就用 `submitTask(title, { source:"automation", botId })` 走和 `/dispatch` 同一条派活链路，结果照常落进任务列表；推进 `nextRunAt`、记 `lastRunAt / lastTaskId`。
- **自动化视图**（`features/automations.tsx`，侧栏「自动化」入口 `nav-automations`，带条数 /「N 条定时 · 到点自己开工」）：顶部一句话输入（`automation-input` + 「建自动化」，`automation-error` 红字显示服务端说明）；输入时 `previewAutomationSoon`（200ms 防抖调 `/route`）把听出来的「做什么 / 运行时间 / 交给谁」填进 `automation-preview`，核对后再建，建好清空；空态 `automation-empty`；每条一张 `AutoCard`（`automation-${id}`）：时钟图标、标题、`每天 09:00 · 小助自动分工（或 点名交给 X）· 下次 MM-DD HH:mm / 已暂停`、上次跑过；按钮「立即跑一次」（`automation-run-${id}`，跳回任务工作区并选中新任务）/「暂停 · 启用」/「删除」。
- **入口**：快捷派活 / 派活卡说「每天早上 9 点……」→ `quick-plan-automate`（「定时自动化 · 每天 09:00 自动开工 · 标题」），按钮变「建自动化」；命令面板「自动化」、菜单「蜂巢 → 打开自动化」；手机底部 `phone-special`。

### 界面版式（对照 Mira 官方界面图，v17 追加）

功能之外，v17 的界面又按 Mira 的五张官方界面图（工作台 / 新建助手 / 助手市场 / Mira Bot 私信 / 自动化）校了一遍版式——当时保留 botfloor 自己的米纸 + 墨侧栏 + 松绿体系，只对齐信息布局与控件（v18 起色面与字体已整体换成原生感，版式不变）：

- **助手市场**：顶部「助手团 N / 单个助手 N」分段标签（`market-tab-team` / `market-tab-single`）+ 搜索框（`market-search`，搜名字 / 一句话职责 / 成员）；下面双列卡片（`w-[760px]` 弹层；v18 起每张 `w-[344px]`，见坑 44）；右下角「没找到想要的？自己建一个」（`market-create-own`）关市场开新建表单；新建表单里的「去助手市场挑现成的」反过来。
- **新建 / 编辑专员**：见上面「新建 bot」一节（身份卡 + 两列设置卡 + 底部市场入口）。
- **自动化**：输入框下面加建前预览（`automation-preview`）——「做什么 / 运行时间 / 交给谁」由 `/route` 听出来自动填好，核对后再点「建自动化」。
- **蜂巢档案**：「助手设置」块补了「职责」一行（一句话 brief），其余与 Mira 的助手设置同版式。

### 助手市场（`features/market.tsx`）

- **数据**：`src/market.ts` 三个助手团——内容团（小选组长 `canCall` 小核 / 小润、小核事实核查、小润文字润色）、产品团（小需组长 `canCall` 小测、小测验收测试）、本地化团（小审组长 `canCall` 小术、小术术语管理）——和单个助手（会议纪要 / 邮件助理 / 提纲助手 / 清单助手）；`GET /market` 每位带 `installed`。
- **浮层**（`MarketPanel`，`Dialog` `w-[760px] max-w-[94%]`，`Scroll max-h-[430px]`）：`MARKET · 助手市场` + 半粗「助手市场」+ 说明；分段标签「助手团 / 单个助手」+ 搜索框；助手团双列卡（`market-team-${id}`：衬线名字 +「N 个助手」胶囊、tagline、成员逐行——头像 + 名字 +「组长」标 + 一句话职责、底部「小助带队分活」+ 已在蜂巢 /「添加」`market-install-${id}`）；单个助手双列卡（`market-single-${id}`：头像 + 名字 + 角色 + tagline + 「添加」）。搜不到给一句空态；`POST /market/install` 后刷新蜂巢与市场（`market-error` 显示服务端错误如「已经在蜂巢里了」）。
- **入口**：侧栏「助手」分区头的 store 图标（`market-open`）、蜂巢顶部「助手市场」（`hive-market`）、命令面板「助手市场…」（`palette-market`）、菜单「蜂巢 → 助手市场…」。
- 装好的就是普通专员：蜂巢里多一格六边形，档案里能改设置、记规矩、点名派活；组长的档案「可以调用」胶囊（`can-call-${id}`）点一下跳到成员档案。

### 助手设置（新建 / 编辑共用一套表单）

- **字段**（对照 Mira 的「模型、推理强度、额度来源、工作区、可以调用」）：`agent: agentia | claude-code | local | default`、`effort: low | medium | high | xhigh`、`quota: auto | space`、`workspace`（留空 = 跟随任务）、`canCall`（专员 id 列表）。内置五位各有默认（小研 agentia/high、小墨 agentia/medium、小操 local/medium、小码 claude-code/high、小翻 agentia/medium）。
- **新建**（`bot-new`）在「会的本事」下面加一行两列胶囊单选（智能体 `bot-agent-*`、推理强度 `bot-effort-*`）+ 工作区输入（`bot-workspace`）；`POST /bots` 带上它们。**编辑**：蜂巢档案里自建专员（非内置、非小助）多一个「编辑设置」（`bot-edit`）→ 同一张表单（标题「编辑专员」、按钮「保存」、草稿从该专员填充）→ `PATCH /bots/:id`；内置专员不显示，直接打接口会 400「内置专员的设置写死在代码里；新建的专员可以随时改」。
- **档案展示**：专员档案新增「助手设置」块——`职责`（一句话 brief）、`智能体 · 推理强度`（如 `Agentia · 推理中` / `Claude Code · 推理高`）、`额度`（自动 / 空间额度）、`工作区`（等宽路径或「跟随任务」）、`可以调用`（小助显示所有专员，组长显示成员）。

### 点名与查重

- **文本 `@名字`**：`/dispatch` 与 `/route` 都认 `@名字` / `@id`（`resolveMention` / `stripMention`，和 `botId` 等同）；派活卡 / 快捷派活的本地预判 `pickBot` 同样先认 `@`。派活时原句照发，由 superdesk 识别。
- **开工查重**：`/route` 会带当前活跃任务（queued / running / suspended）去算相似度（normalize + 字符二元组 Dice ≥ 0.62，或包含且较短 ≥ 6 字），命中返回 `duplicateOf:{taskId,title,status}`；派活卡（`composer-dup`）与快捷派活（`quick-dup`）在预判行下方给一条琥珀提示「和正在跑的「X」很像 · 可能重复开工」——只提示，不拦。

## 会话模式（v15：一次派活 = 多段 agent 会话）

详情栏右上角「文档 / 会话」开关（`features/session.tsx` 的 `ModeSwitch`，`detailMode` signal），手机详情顶部同一个开关。只是同一份记录的第二种读法，不另拉接口；文档模式（时间线 + 规格带 + 结果卡）原样保留。

- **参与者行**：「会话 · 2 位专员 · 2 段专员会话」+ 小助（统一入口）→ 各专员 chip（头像 + 名字 + 角色；同一专员多次会话只占一个位置），右侧 `StatusBadge`。
- **你派的话**：`bg-secondary` 气泡「你 · 23:24 派活」+ 原标题。
- **每段 agent 会话一张卡**（`SessionCard`：左侧 3px 身份色条 + 白卡，按索引 40ms 错峰 `riseIn`）：
  - **专员**（`researcher` / `writer` / `delegate`）：`独立会话` 标签——`交给它的活`（`question` / `brief` / `task`）+ `回报`（`tool_result` 或 `tool.output`；还没完就写"还在独立上下文里干…"）。一段 `@SubAgent` 就是一次独立 run：trace 里有它自己的 `attributes.subagent` 能力 span 和子 `llm.turn`，中间往返不出它的上下文，只有报告回到主会话。
  - **小码**（`claude_code`）：`终端会话` 标签——`交给 Claude Code 的活` + 等宽终端块 `$ claude -p "…"` + `cwd`（plan 模式 `--permission-mode plan`）+ 输出。一次任务的多次 `claude_code` 调用合并进同一段。
  - **小操**（`screen_*`）：`本机操作` 标签——一步一行（状态点 + 标签 + `HH:mm` + 状态 + `why` 小注），有输出就摊一块等宽文本；挂起的那一步是琥珀光环节点，卡内直接给 `需要你批准` 框 + 拒绝 / 批准（手机把按钮放大到 `md`），批完就地变 `已批准 · Mac · 等了 19s`（`decidedBy` + `waitedMs`）。
  - 其余工具调用合成一段 `tool` 会话（小助自己干）。
- **小助回复卡**：`ReplyCard`——小助头像 + `复制`（`copyPop`）+ 正文 14.5 / 1.8（`result.finalText`）+ 落款 `由 小助 汇总 · N tokens` + 成本。
- **还在路上 / 兜底**：没有会话、没有结果也没失败时显示「排队中，小助马上接手…」/「小助正在看这个活…」+ 三点脉动；只有 `pendingApprovals` 而会话还没落盘时给 `PendingBlock` 照样就地批准；失败走共用的 `FailureBlock`（原因 + `/login` 指引 + 再派一次）。底部一行小字：「会话只列已落盘的记录 · 专员的中间往返不出它的独立上下文」。
- **数据从哪来**（`store.ts` 的 `buildSessions`）：把 `spec.messages` 的 `tool_use` / `tool_result` 块和 trace 事件（`tool.input` / `approval.requested` / `approval.decided` / `tool.output`）按 `tool_use_id` 合成一条 `RawCall`（保留首次出现顺序；挂起时 trace 没有 `tool.input`，从 `tool_use` 补工具名和入参），再分组：`screen_*` → 一段小操，`claude_code` → 一段小码，`researcher` / `writer` / `delegate` → 每调用一段专员会话，其余 → 一段小助工具。审批状态：`pendingApprovals` 含它 → 等批准；有 `approval.decided` → 已批准 / 已拒绝（带 `decidedBy`、`waitedMs`）；否则看 `rec.approvals`。非专员段的状态取条目优先级 blocked > running > failed > done。`Task.sessions` 是派生字段，`Task` 其余字段（steps / result / usage）照旧。

## 手机端

`features/phone.tsx`，`platform.os` 是 `ios` / `android` 时启用；同一套 store、同一个轮询。

- 顶部：`BrandMark tone="adaptive" + BotFloor`（方印随主题翻转），右侧连接点 +「2 个待批准」/「未连接」。
- 四个文字标签（下划线选中，带计数）：全部 / 待批准 / 进行中 / 已结束。
- 列表排序按"此刻最需要人"：待批准 → 进行中 → 已结束，组内新的在上。
- 待批准的卡片把动作、原因和 **批准 / 拒绝** 两个大按钮直接放在卡片里，不用点进去找。
- 点卡片进整页详情（chevron 图标 +「返回」+ 右上「文档 / 会话」开关 + 状态、bot、半粗大标题、用时·tokens·成本、2px 进度线、步骤或会话流、批准区、结果/失败原因），底部派活栏只在列表页；会话模式在手机上同样显示参与者、派活气泡、专员会话卡（小研 / 小墨 / 小码 / 小操）和小助汇总回复，卡内批准按钮用 `md` 尺寸。
- 安全区：根视图 `pt-[env(safe-area-inset-top)]`，底部 padding 用 `safeArea().bottom + keyboardFrame().height`（两个 env 不能在一个 `calc()` 里相加）。
- 桌面专属的 `TitleBar` / 原生菜单栏 / 托盘 / 全局快捷键只在桌面装；手机上不挂 `installCommands`。
- 头部右侧「⚡ 快捷派活」（`phone-quick`）打开和桌面同一块 `QuickPanel`（宽度自适应 `92% / max 640`），底部派活栏同样会调 `/route` 显示多步 / 并行分工。

## v18：原生感视觉重做

v14–v17 那套「墨侧栏 × 米纸 × 松绿 × 宋体」是纸面隐喻；v18 把它整体换成 macOS 原生应用的那套语言——**层级靠亮度与细描边，不靠纹理；强调色只有一个系统蓝；标题是系统无衬线半粗，不是衬线**。仍然只有一份 TSX 双端、同一个 store、同一组 testID、同一套 48 个测试；store / 轮询 / 交互一行没动，改的全在视觉层（`theme.json` + `ui/*` + `features/*` 的 class）。

- **色板**（`theme.json`，界面零裸 hex）：

| 用途 | 浅色 | 深色 | 说明 |
| --- | --- | --- | --- |
| 内容面 `background` / `card` | `#ffffff` | `#1c1c1e` / `#2c2c2e` | 近白面；深色用系统 grouped 底 + 抬起卡 |
| 正文 `foreground` | `#1d1d1f` | `#f5f5f7` | 不用纯黑 |
| 主色 `primary` / `ring` | `#0071e3` | `#0a84ff` | 唯一行动色：主按钮、进度线、sparkles、焦点、选中行底 `primary/10` |
| 次级面 `secondary` / `muted` | `#f2f2f4` / `#f5f5f7` | `#2c2c2e` | 分段控件、搜索框、气泡 |
| 弱文字 `muted-foreground` / `faint` | `#6e6e73` / `#8e8e93` | `#a1a1a6` / `#6e6e73` | 说明 / 分区小标题 |
| 描边 `border` | `#e3e3e8` | `#38383a` | 卡片与分隔一律细描边 |
| 侧栏 `sidebar` | `#efeff2` | `#262628` | 通透浅灰侧栏（不再是墨色） |
| 侧栏选中 `sidebar-active` | `#ffffff` | `#3a3a3c` | 侧栏里选中的是一张白色圆角签（`shadow-sm`） |
| 侧栏文字 `sidebar-foreground` / `sidebar-muted-foreground` / `sidebar-border` | `#1d1d1f` / `#727277` / `#d9d9de` | `#f5f5f7` / `#98989d` / `#3a3a3c` | |
| 状态 `running` / `approval` / `done` / `failed` | `#0071e3` / `#b25000` / `#248a3d` / `#d70015` | `#64a8ff` / `#ffb340` / `#30d158` / `#ff453a` | 蓝 = 进行中，琥珀 = 待批准，绿 = 完成，红 = 失败 |
| 侧栏状态 `sidebar-warn` / `sidebar-danger` / `sidebar-running` | `#b25000` / `#d70015` / `#0071e3` | `#ff9f0a` / `#ff453a` / `#64a8ff` | 浅灰 / 深灰侧栏上都直接可读 |
| 身份色 `chart-1…5` | `#e8654f` / `#4f8df5` / `#35a86e` / `#e6a12a` / `#a273e0` | `#ff7a66` / `#6aa2ff` / `#4cc38a` / `#ffc14d` / `#bf94f2` | 头像、蜂巢描边、专员色点 |

- **字体**：`ui/type.ts` 删掉 `SERIF`，只剩 `MONO`（机器文字：短号、时间、终端、地址）与 `EYEBROW`。所有原衬线标题改系统无衬线 `font-semibold tracking-[-0.02em]`（详情标题 24、列表 / 蜂巢 / 自动化标题 20–24、专员名字 20、市场卡 18、表单 19、手机 22）；全局去掉装饰性 `tracking-[0.0Xem]`，分区小标题统一 `text-[11px] font-semibold`（侧栏里 `text-sidebar-muted-foreground`，内容里 `text-muted-foreground`，eyebrow 仍 `text-faint`）。
- **侧栏**（`features/sidebar.tsx` 整文件重写）：浅灰底 + 顶部一层 `sidebarSheen()`（浅色是磨砂顶光、深色是冷光，不再有右缘高光线）；蜂巢 / 自动化入口选中是一张 `bg-sidebar-active shadow-sm` 白卡、图标底 `bg-primary/10` + `tint-primary`，未选中 `bg-sidebar-active/60`；任务四视图选中是白签（`h-8 rounded-[7px]`，`0 1px 2px` + `0.5px` 描影）；搜索入口 `bg-sidebar-active/60`；分区线 `bg-sidebar-border`；小码「Claude Code 未登录」`text-sidebar-warn`；待批徽章 `bg-sidebar-warn/15 text-sidebar-warn`。
- **内容面**：`ui/atmosphere.ts` 的 `paperAtmosphere` 换成 `surfaceAtmosphere()`——只剩两团很淡的环境光（左上白光 + 右下淡主色），去掉了全部纸纤维；`App.tsx` / `phone.tsx` 改调它。
- **控件**：主按钮 `bg-primary` + `shadow-sm`，圆角收一档（`6 / 7 / 8px`）；分段控件（文档 / 会话、市场分段、手机标签）改 `rounded-[8–9px] bg-secondary p-0.5` + 选中 `bg-card shadow-sm`，不再是描边胶囊；搜索框 `bg-secondary` 无边框、`focus-within` 转白卡 + `shadow-sm`；键帽 `rounded-[5px]`，侧栏上的 `tone="ink"` 改成 `bg-sidebar-active` 白键。
- **规格带**：详情标题下不再是「上下 hairline 的裸条」，收成一张卡片（`rounded-[10px] border border-border bg-card`，四格 `用时 / 进度 / Tokens / 费用`，底部贴 `ProgressLine`）。
- **任务行**：选中行改成 `border-primary/20 bg-primary/10` 的浅蓝底（不再是抬起白卡）；`done` 状态点保持 `tint-faint`；步骤 `done` 点 `bg-done`、文字 `text-muted-foreground`。
- **审批卡**：保留琥珀描边卡片（浅色底上 `approval` 改 `#b25000` 保证对比度），「批准」用系统蓝主按钮，终端预览 / `cwd` 仍是等宽。
- **品牌与头像**：`ui/brand.tsx` 从象牙方印改成**蓝色渐变圆角方印**（`22px / rounded-[6px]`，`#5aa9ff → #0a7aff → #0062d6`，白色粗体 B + 顶光落影）；`ui/avatar.tsx` 的 `surface="ink"`（侧栏名册用）改成整块身份色圆脸 + **白五官** + 顶光；蜂巢小助格保持实心 `bg-primary` + 白字。
- **助手市场 / 快捷派活**：市场卡宽 `w-[344px]`（760 弹层里 2×344 + 间距 + 内边距才不折列）；快捷派活空草稿时的分工条 `quick-plan` 只剩一行说明文字（不套边框，免得看起来像第二个输入框），有预判 / 点名 / 规则 / 自动化时才变回卡片。
- **验证**：`nsh check .` 0 错；`nsh test .` **48/48**；浅色逐屏截图（任务工作区 / 蜂巢 / 自动化 / 市场 / 新建专员 / 派活卡预判 / 命令面板 / 快捷派活 / 会话）与深色两张（`nsh.json` 临时 `"appearance": "dark"`，验完已还原）见下方 `screenshot-v18-*.png`。

## v19：墨与信号（去掉「AI 模板感」）

v18 换成了 macOS 原生语言，但「浅灰侧栏 + 白卡片 + 系统蓝主按钮」恰恰是 AI 生成界面的默认长相。v19 把主色从系统蓝换成**墨**（`#17171a`，深色下翻成骨白 `#f3f1ec`），全局只留一个高饱和强调色——**信号橙** `#ff5a1f`（进度、选中条、活跃点、刻度、焦点）；画布改成暖骨白并压一层 88pt 工程坐标格，按钮 / 选中项 / 标题都收紧一档。store / 轮询 / 交互 / testID / 48 个测试一行未动，改的仍是视觉层与动效。

- **色板**（`theme.json`，界面零裸 hex；旧 primary 的蓝彻底退场）：

| 用途 | 浅色 | 深色 | 说明 |
| --- | --- | --- | --- |
| 画布 `background` | `#f2f0eb` | `#0e0e10` | 暖骨白 / 近黑，不是纯白灰 |
| 正文 `foreground` | `#131316` | `#f3f1ec` | |
| 卡片 `card` / `popover` / `raised` | `#ffffff` / `#ffffff` / `#ffffff` | `#17171a` / `#1b1b1f` / `#2f2f35` | `raised` 新令牌：滑块、浮起的面 |
| 主色 `primary` / `primary-foreground` | `#17171a` / `#fbfaf6` | `#f3f1ec` / `#141416` | **墨**：主按钮、激活的图标块、墨药丸；深色下自动翻成骨白，所以任何地方都必须「`bg-primary` 配 `text-primary-foreground`」成对用 |
| 强调 `signal` / `signal-foreground` | `#ff5a1f` / `#ffffff` | `#ff7a45` / `#ffffff` | 新令牌：唯一高饱和色，只给「此刻在动 / 被选中 / 提示符」 |
| 焦点 `ring` | `#ff5a1f` | `#ff7a45` | 输入聚焦描边改走信号橙 |
| 次级面 `secondary` / `muted` / `accent` / `selected` | `#e8e5de` / `#ebe9e3` / `#e9e7e0` / `#e3e0d8` | `#222226` / `#1f1f23` / `#25252a` / `#2a2a30` | 分段控件底、搜索框、hover、按下 |
| 弱文字 `muted-foreground` / `faint` | `#6c6961` / `#98948a` | `#a39f96` / `#706c64` | 暖灰，不是冷灰 |
| 描边 `border` / `input` | `#e3e0d8` / `#c8c4b9` | `#29292e` / `#3b3b42` | |
| 侧栏 `sidebar` / `sidebar-border` | `#e8e6df` / `#d9d6cd` | `#121214` / `#242428` | 比画布略深的暖灰 |
| 侧栏选中 `sidebar-active` / `sidebar-active-foreground` | `#17171a` / `#fbfaf6` | `#f3f1ec` / `#141416` | **墨药丸**（深色下是骨白药丸），侧栏里选中的是一块实心墨 |
| 侧栏弱文字 `sidebar-muted-foreground` | `#77736a` | `#8b877f` | |
| 状态 `running` / `approval` / `done` / `failed` / `idle` | `#ff5a1f` / `#a8650a` / `#1e8a5a` / `#d92d20` / `#98948a` | `#ff7a45` / `#f0a83a` / `#3dcf8e` / `#ff5c54` / `#706c64` | 进行中 = 信号橙，审批 = 暖琥珀，完成 = 墨绿，失败 = 砖红 |
| 侧栏状态 `sidebar-warn` / `sidebar-danger` / `sidebar-running` | `#c2410c` / `#d92d20` / `#e8501c` | `#ff8a4c` / `#ff5c54` / `#ff7a45` | |
| 身份色 `chart-1…5` | `#ff5a1f` / `#2e63e6` / `#169c73` / `#e0a020` / `#d24a76` | `#ff7a4d` / `#5b86ff` / `#35c491` / `#f2b545` / `#ef6a94` | 头像、未选中蜂窝的身份色淡光 |

- **画布**（`ui/atmosphere.ts`）：`SURFACE_LIGHT` = 左上暖光 `radial-gradient` + 88pt 工程坐标格（`repeating-linear-gradient(90deg, rgba(22,22,24,0.03) 0 1px, transparent 1px 88px)` 再叠一层 0deg 横线）+ 右下极淡暖影；`SURFACE_DARK` = 左上一点信号橙余温 + 2.4% / 1.6% 白网格。新增 `SNAP = [0.16, 1, 0.3, 1]`（比 `SETTLE` 更「快落定」的弹层缓动）与 `SHADOW_RAISED` / `SHADOW_FLOAT` 常量。
- **排版**：`EYEBROW` 收到 `text-[10.5px] font-semibold text-faint`；列表 / 蜂巢 / 自动化大标题 `22–26pt`、`tracking-[-0.03em]`，详情标题 `26pt`、市场卡标题 `18pt`、表单 `21pt`；所有分区标签前加一枚 **5px 信号方块刻度**（`bg-signal` 或 `bg-foreground/25` 圆角 1px 方块 + 粗体小字 + 细线），替代原来的纯文字小标题；规格值 / 计数 / 时间一律 `tabular-nums`，自动化时间用 `MONO`。
- **侧栏**（`features/sidebar.tsx`）：选中的视图 / 蜂巢 / 自动化是实心墨药丸（`bg-sidebar-active` + `INK_PILL_SHADOW` 三层落影：`0 2px 5px rgba(14,14,16,.24), 0 1px 1px rgba(14,14,16,.16), inset 0 1px 0 rgba(255,255,255,.10)`），选中图标 `tint-signal`；未选中行 `hover:bg-card/70 hover:shadow-sm`；搜索入口 `rounded-[8px] border bg-card/60 hover:bg-card hover:shadow-sm`；待批徽章未选中 `bg-signal text-signal-foreground`、选中反成 `bg-sidebar-active-foreground/15`；分区标签前加方块刻度。滑动的墨药丸不再 `timing`，改 `tagY.spring(idx * 34, { stiffness: 380, damping: 30, mass: 0.9 })`（有回弹的跟手滑动），`tagOpacity` 180 / 140ms。
- **按钮与键帽**（`ui/button.tsx` / `ui/kbd.tsx`）：primary = 墨底骨白字 + `shadow-sm`，`hover:-translate-y-px hover:shadow-md active:translate-y-0 active:scale-[0.97]`；secondary 同样上浮；圆角收成 `6 / 7 / 8 / 9px`，全系 `tracking-[-0.01em]`。`Kbd` 新增 `tone="solid"`（`border-primary-foreground/25 bg-primary-foreground/10 text-primary-foreground`，无底沿阴影），给墨色按钮里的 `⇧⌘Space` 用；`tone="ink"` 改成 `border-sidebar-border bg-card/75`。
- **信号橙只用在「活的东西」上**：进度线填充（`ui/progress.tsx` 的 `ProgressLine` 改 `bg-signal`）；列表选中行左侧 2.5px 信号条（`scale-y-0 → 100`，300ms `SETTLE`）；进行中状态点是新组件 `Spinner`（`createMotion` 无限 `rotate [0,360]` 900ms linear，`border-foreground/15 border-t-signal` 1.5px 圆环）——把原来所有 `animate-pulse` 的假「在动」换成真的转圈；刷新按钮按下转一圈（`keyframes: { rotate: [0, 360] }` 480ms `SETTLE`）；蜂巢选中格描边 `PAINT.signal`、未选中等待仍是琥珀；小助（router）恒为墨 / 骨白实心格 + 信号橙状态点与文字；命令面板 / 快捷派活 / 自动化预览条顶部一条 2px `bg-signal`；派活卡 / 自动化输入的提示符 `›` 用 `MONO` 信号橙代替 `sparkles`。
- **视图与弹层**：`App.tsx` 新增 `ViewStage`——切视图时内容 `opacity 0→1 + translateY 12→0 + scale .994→1`（首次挂载 240ms 直接落定，之后 360ms `SETTLE`）；弹层（命令面板 / 快捷派活 / 表单 / 审批卡 / 结果卡）统一 `SNAP` 340ms：命令面板 `translateY -12, scale .965 → 1`，快捷派活 `-12, .955`，表格类 `+12, .955`；命令面板与表单 `rounded-[16px]`，表单内联大落影 `0 2px 4px rgba(16,16,18,.06), 0 28px 60px -24px rgba(16,16,18,.4)`；审批卡加 `bell.play("wiggle", { duration: 520 })`（`alert` 图标摇一下）+ 暖落影 `0 14px 30px -18px rgba(168,101,10,.45)`。
- **文档 / 会话滑块**（`features/session.tsx` 的 `ModeSwitch`）：从两枚静态按钮改成 `bg-secondary` 槽 + 绝对定位 `bg-raised` 滑块（`createAnimatedValue` + `.spring(stiffness: 420, damping: 32, mass: 0.8)` 在 50pt 两格间弹到位），选中文字加粗，按下 `scale-[0.96]`。
- **列表 / 卡片 / 蜂窝**：任务行 `relative overflow-hidden rounded-[10px]`，选中 `border-foreground/10 bg-card shadow-md` + 信号条，未选 `hover:bg-card hover:shadow-sm`；分组头方块刻度（待批准组用 `bg-signal`）；空态 / 新建专员 / 自动化空态改**墨块图标**（`size-11/12 rounded-[12px–14px] bg-primary` + `tint-signal` 图标 + 落影）。市场卡与自动化卡 `hover:-translate-y-px hover:border-foreground/15 hover:shadow-md`，市场卡按索引 36ms 错峰 `riseIn`。蜂巢 `HexFrame` 入场改 `createMotion({ enter: { delay: waveDelay(index, 42), duration: 420, keyframes: [{ opacity: 0, scale: 0.86, translateY: 10 }, { opacity: 1, scale: 1, translateY: 0 }] } })`（从中心「长出来」），格子按钮 `hover:scale-[1.03] active:scale-[0.97]`，蜂窝底光晕换成 `rgba(255,90,31,0.10)`。表单单选芯片选中 = `border-primary bg-primary text-primary-foreground shadow-sm`。
- **品牌与头像**：`ui/brand.tsx` 改**墨色渐变方印**（`linear-gradient(180deg, #2c2c31, #121214)`，骨白 B，右上角一枚 4px `bg-signal` 圆点；`tone="adaptive"` 仍是 `bg-foreground text-background` 给手机顶栏）；`ui/avatar.tsx` 的 `surface="ink"` 五官改恒白内联色（不再用会被主题翻转的 `primary-foreground`）。
- **手机**：标签下划线 `bg-signal`；`phone-quick` 按钮改墨色 `bg-primary` + `tint-signal` 闪电 + `text-primary-foreground`；详情标题 `23pt tracking-[-0.03em]`；特殊行 `text-signal`。
- **旧 `text-primary` / `bg-primary/10` / `tint-primary` 全部清掉**：墨色主题下 `primary` 在深色会翻白（`bg-primary/10 text-primary` 不再是「浅蓝底蓝字」）。语义强调一律改 `bg-signal/10` 或 `bg-signal/15` + `text-foreground`，图标 `tint-signal`（点名胶囊、组长徽章、可以调用、信任行、规矩图标、去市场挑现成的、市场 hover 描边等），白字只出现在 `bg-primary` 的按钮 / 墨药丸里。
- **验证**：`nsh check .` 0 错；`nsh test .` **48/48**（1m 8s）；浅色逐屏 + 深色 3 张共 12 张 `screenshot-v19-*.png`（`nsh.json` 临时 `"appearance": "dark"` 验完已还原，`git diff nsh.json` 为空）。

## v20：可读性收口（按评审把分数拉回 4.5+）

v19 的风格方向保留，这一轮只修评审里扣分的三件事：**弱文字对比度、色彩语义过载、尺度太散**。界面结构、交互、testID、48 个测试一行未动。

- **对比度**：从最终 `theme.json` 直接读值复算 WCAG，浅 / 深两套里下面每一组都 ≥ 4.5:1（小字标准）：

| 组合 | 浅色 | 深色 | 说明 |
| --- | --- | --- | --- |
| `foreground` / `background` | 16.28:1 | 17.08:1 | 正文 |
| `muted-foreground` / `background` | 6.52:1 | 10.31:1 | 次要文字（原浅 4.81 → 6.52，深 7.31 → 10.31） |
| `faint` / `background` | 5.54:1 | 6.57:1 | eyebrow / 计数 / 时间（原浅 2.66 → 5.54，深 3.69 → 6.57） |
| `faint` / `selected` | 4.78:1 | 4.86:1 | 最苛刻的弱文字场景也达标 |
| `faint` / `raised` | 6.31:1 | 4.53:1 | 深色选中行（v20 改 `bg-raised`）上的小字 |
| `sidebar-muted-foreground` / `sidebar` | 5.10:1 | 5.23:1 | 侧栏分组标签 / 键帽（原浅 3.78） |
| `signal-foreground` / `signal` | 5.74:1 | 7.12:1 | 橙色徽章上的字由白改墨（原 3.12 / 2.59） |
| `signal-ink` / `background` | 4.94:1 | 8.26:1 | 新令牌：浅色 `#b93d0a`、深色 `#ff8a4c`，给 `text-signal` / `tint-signal` 的小字与浅底图标 |
| `done` / `card` | 5.34:1 | 8.96:1 | 完成状态（原浅 4.34） |

- **尺度收敛**：字号从 11 档压到 6 档——`10.5 / 12 / 14 / 18 / 22 / 26px`（原 9–26px 散布；标题 26、次标题 22、正文 14、meta 12、刻度 10.5）；圆角从 8 档压到 4 档——`6 / 8 / 12 / 16px`（另有 1 / 1.5px 的刻度方块；`theme.theme.radius` 也从 10px 改为 8px）。层级没塌，但 class 分布可数：`text-[12px] 198`、`text-[10.5px] 89`、`text-[14px] 21`、`text-[18px] 11`、`text-[22px] 4`、`text-[26px] 3`。
- **信号橙收敛**：亮橙只留在「选中 / 在动 / 焦点 / 墨底图标」——进度线、选中条、Spinner、刷新旋转、侧栏待批徽章、蜂巢选中描边、墨块里的图标、手机页签下划线。浅色面上的文字与图标改 `signal-ink`，静态刻度（自动化 / 蜂巢 eyebrow）改 `bg-foreground/25`，命令面板 / 快捷派活顶部的装饰条改 `h-px bg-foreground/10`。
- **动效收敛**：审批卡的 `wiggle` 只在审批对象（任务 id）变化时播一次，同任务轮询不再重播；去掉审批条 `animate-pulse` 的装饰性循环；深色选中行由 `bg-card` 改 `bg-raised`，抬高一级但仍保持「骨白 / 墨」的体系。
- **验证**：`nsh check .` 0 错 0 warn；`nsh test .` **48/48**（1m 7s）；9 张 `screenshot-v20-*.png`（浅色 7 + 深色 2，`nsh.json` 临时 `"appearance": "dark"` 验完已还原，`git diff nsh.json` 为空）。

## v21：治理面板 —— 六图策略层可视化

v19/v20 把视觉做成了「墨与信号」；这一轮把 superdesk 新落地的**六图策略层**（常驻型个人 Agent）在 nsh 前端暴露出来。同一份 TSX 双端不变，沿用 v20 的全部视觉令牌（字号 6 档、圆角 4 档、signal-ink 语义），只加一个视图。

- **侧栏新增「治理」入口**（`nav-governance`）：图标 `activity`，选中同样是墨药丸 + 信号橙图标；副标题「工具分级 · 记忆 · 行为记录」。
- **治理面板**（`features/governance.tsx`）：三张卡——
  - **工具网关**：L0–L3 分级（8 个工具按等级着色，`L0` 墨绿 / `L1` 琥珀 / `L2` 信号橙 / `L3` 砖红）+ 四级说明；
  - **记忆系统**：分层（工作/情景/语义/画像）、来源、origin，`以后……` 规矩写成 profile 层记忆；
  - **行为记录**：append-only 审计倒序展示，每条带序号、决策、trace_id、原因。
- **数据链路**：`features/api.ts` 加 `fetchGatewayPolicy / fetchMemory / fetchAudit` 与 DTO；`store.ts` 加 `gatewayPolicy / memoryData / auditData` 三个旁路信号，跟 `/hive` 一样在 `refresh()` 里 `.catch(() => null)` 拉取——老服务没有这些端点时显示空态，不把整条连接判成 offline。
- **视图装配**：`ViewId` 加 `"governance"`，`openGovernance()`；`App.tsx` 的 `ViewStage` 加一个 `GovernancePanel` 分支，复用 v19 的 360ms `SETTLE` 入场。
- **验证**：`nsh check` 0 错；`nsh test` **48/48**（零回归）；治理面板逐屏截图见 `screenshot-v21-governance.png`（真实数据：2 条规矩 → 2 条 profile 记忆 + 2 条审计）。

## v22：骨架重构 —— 从「上色 Web 后台」到克制桌面工具

v19/v20/v21 三轮都在配色和微动效上打补丁，骨架没动：满屏描边卡片 + 彩色圆脸头像 + 三栏各自填满 + 10.5px 碎字，越看越像 Web 后台。这一轮动结构——**双栏主舞台 + 大留白 + 拉开字阶 + 去卡片描边改细分隔线 + 单色线性字标**，功能与路由零改动。

- **色板去米黄**：`theme.json` 换冷中性灰白——浅色 `background #f7f7f8` / `card #ffffff` / `foreground #18181b` / `faint #696972`；深色 `background #0c0c0e` / `card #161619`。状态色全部过 4.5:1（审批 `#a34a08`、完成 `#146c43`、信号墨 `#b93d0a`）。橙色从「徽章/进度/标签/头像到处都有」收敛成只剩审批、待批、进度、焦点四类语义。
- **头像去低幼感**：`ui/avatar.tsx` 的彩色圆脸 + 五官改成单色线性字标方块（首字缩写）+ 一枚极小身份色点；`BotAvatar` 新增 `name` 参数，sidebar / inspector / session / phone / hive / market / bot-form 全部调用点传入。
- **侧栏去墨药丸**：删掉滑动墨签（`tagY` / `tagOpacity` 弹簧）、`INK_PILL_SHADOW`、墨块图标底；选中改为细线 + 浅底 + 墨字，图标单色。分区标题 10.5→11px、入口主标题 12→13px、副标题 10.5→11px。
- **主舞台去卡片堆叠**：任务行从「悬浮白卡 + 选中橙竖条」改为透明行 + 细线分组；详情面板规格卡 / 审批卡 / 结果卡全部去 `shadow`，圆角 12→8px，内容区 padding 加大（px-7→px-9）；标题 26→30px、正文 12→13px、分组标题 10.5→11.5px。
- **全局去阴影**：按钮去 hover 上浮与底影、键帽去底影、品牌章去渐变改极简墨方块、派活卡 / 搜索框 / 自动化 / 蜂巢 / 市场 / 会话卡的 `shadow-sm` 与 `-translate-y-px` 全部清掉；只保留浮层（命令面板 / popover）的 `shadow-lg` 和输入框聚焦的 `border-ring` 反馈。
- **动效收敛**：`ui/atmosphere.ts` 去掉 88pt 坐标格与暖光，改极简中性留白底；`ROW` 过渡从 `transform,box-shadow` 收窄为 `background-color,border-color,color` 150ms。
- **验证**：`nsh check .` 0 错；`nsh test .` **48/48**（1m 7s，零回归）；6 张 `screenshot-v22-*.png`（浅色主界面 / 治理 / 蜂巢 / 会话 + 深色主界面 / 治理，`nsh.json` 临时 `"appearance": "dark"` 验完已还原，`git diff nsh.json` 为空）。

## v23：产品形态重构 —— 从「任务后台」到「此刻的工作台」

v19–v22 一直在同一个骨架里打转：配色、字阶、卡片、阴影。v23 承认真正的问题不是视觉而是**产品定义**——常驻型个人 Agent 的客户端不该长得像任务管理后台。这一轮改的是信息架构与动效语法，功能与端点零改动。

- **产品核心换中心**：从「以任务为中心」改成「以协作为中心」。同一份数据，三个转变——任务列表是主角 → 此刻的团队是主角；派活藏在卡片里 → 一句话常驻输入；审批是红色警报 → 需要你时才从流程里内联浮现。
- **新视图「此刻」**（`features/now.tsx`，侧栏第一个入口 `nav-now`）：
  - 四条心脏：活跃任务（待批 > 在跑 > 排队）排成时间线，每条带状态点、专员、摘要、进度与用时；`needs_approval` 的审批卡从那一步里 **materialize 浮现**（琥珀卡 + 拒绝/批准，就地决定，不弹窗）；
  - 没有活跃任务时诚实显示「此刻没有在跑的活」，不拿历史任务凑数；
  - 已完成的收进底部「刚刚完成」窄条（最多 3 条），不抢主舞台；
  - 底部常驻输入（玻璃浮层）：说一句话就派活，`⇧⌘Space` 在任意处唤起；输入用 `now-dispatch`（不与任务流的 `dispatch` 撞 testID）。
- **Apple 原生材质落地**：NSH 0.10.1 支持 `glassEffect: "regular interactive"` / `backdropFilter` / 窗口 `backdrop`。macOS 27.2 实测：侧栏、此刻顶栏、常驻输入用 `glass backdrop-blur-xl` 真 Liquid Glass（毛玻璃层次 + 按下发光），内容层保持安静不透明——符合 HIG「玻璃只在导航层、不叠玻璃」。
- **动效是语法不是装饰**：Apple 的 materialize（缩放 + 上浮 + 淡入，模拟光线弯折渐强）代替纯淡入；Linear 的可中断弹簧（`stiffness 480 / damping 32`，审批卡 380/30）代替固定贝塞尔——中途切换保留动量接着走；Raycast 的高频零动画——轮询刷新、选行、命令面板高亮都不做动画；Vercel 的空间一致——审批从时间线那一步就地展开。`prefers-reduced-motion` 由 NSH motion 自动落终点。
- **兼容旧视图**：任务列表 + 详情三栏、蜂巢、自动化、治理、手机端全部保留，测试契约零改动——`view` 默认仍是 `tasks`，「此刻」是新增的平级首入口，不替换任何既有能力。
- **验证**：`nsh check` 0 错；`nsh test` **48/48**（1m 7s，零回归）；4 张 `screenshot-v23-*.png`（此刻空态 / 此刻活跃含内联审批 / 任务工作区 / 深色此刻；`nsh.json` 临时 dark 验完已还原，`git diff nsh.json` 为空）。实机派活验证：POST `/dispatch` 后活跃任务即时出现、审批卡浮现、侧栏计数同步。

## v24「token 约束层」——把 SwiftUI 验证出的设计纪律回灌 NSH（分支 `experiment/token-discipline`）

从 SwiftUI 验证分支学到的核心：**病根是设计纪律，不是框架**。SwiftUI 免费给了字阶/圆角/材质/语义色的框架默认值，所以天然不犯 v23 那些错。v24 在 NSH 里补上这层约束，不重写、不丢跨平台、48 测试不动。

- **字阶 17 → 6 档**：在 `nsh.json` 的 `tailwind.fontSize` 定义 `caption 11 / small 12 / body 13 / subhead 15 / title 22 / hero 26`（带行高），全仓 375 处 `text-[Npx]` 原子类替换为语义类。token 值贴原高频值（12px 有 186 处），视觉变化最小。
- **圆角 9 → 3 档**：`tailwind.radius` 定义 `sm 6 / md 8 / lg 12`，109 处替换；1/1.5px 刻度方块保留（语义是"几乎方角"，不是圆角档位）。
- **材质归位**：侧栏去掉叠在玻璃上的 `sidebarSheen()` 渐变；此刻顶栏与常驻输入去掉叠在玻璃上的 `bg-card/55` / `bg-card/70` 半透明底色。玻璃独立生效，不再"脏"。`atmosphere.ts` 的 `surfaceAtmosphere()` 内容底光保留（非玻璃，符合 HIG）。
- **零硬编码色**：0 个 `#RRGGBB` 写死在 TSX 里，全走 theme token；`signal` / `ring` 统一橙，`accent` 是背景灰，语义不混。
- **验证**：`nsh check` 0 错 0 unknown class；`nsh test` **48/48**（1m 8s，零回归）；`screenshot-v24-tasks.png` / `screenshot-v24-now.png` / `screenshot-v24-dark-now.png`（`nsh.json` 临时 dark 验完已还原）。
- **苹果 UI 专家复评**：**7.5/10**（v23 是 6，+1.5）——三大硬伤基本解决，字阶层级清晰、材质归位、圆角统一；剩余为细节精致度（详情标题偏大、浅色输入栏像 Web 表单、侧栏底部直显 host 地址），再打磨 1–2 轮可上 8+。

## v25「细节精修」——专家点名的四项收尾（分支 `experiment/token-discipline`）

v24 拿到 7.5 后，苹果 UI 专家点名四个细节。v25 逐项修掉，目标冲 8 分。

- **详情标题**：`inspector.tsx` 从 `text-hero`(26px) 降到 `text-title`(22px)，行高 1.24→1.32、tracking -0.035→-0.02。消除 12px bot 名直跳 26px 的「网页 H1」断层。
- **输入栏**：`now.tsx` 去掉 sparkles 图标（AI 玩具味）、高度 60→40px、去掉多余边框让玻璃自带边界、圆角 12→8px。从 Web 聊天框收回原生输入控件。保留 `↵` 键帽 + 派活按钮的原生语义。
- **侧栏底部**：`127.0.0.1:8788` + 等宽字体 → 「本机服务 · 直连」语义标签，去掉开发者工具感。清理随之无用的 `MONO` / `API_BASE` import。测试断言只覆盖 `App.tsx` 错误态地址，此处无断言。
- **头像**：`ui/avatar.tsx` 从 6px 圆角方块字标 → `rounded-full` 圆形 monogram，对齐 macOS Contacts / Mail 原生头像；`BotAvatar` 12 处调用点零改动（形状在组件内收敛）。保留右下 3px 身份色点。
- **验证**：`nsh check` 0 错 0 unknown class；`nsh test` **48/48**（1m 7s，零回归）；3 张 `screenshot-v25-*.png`（任务工作区 / 此刻 / 深色此刻；`nsh.json` 临时 dark 验完已还原，`git diff nsh.json` 为空）。
- **苹果 UI 专家复评**：**8/10**（v24 是 7.5）——四项全部确认为真实改善、非参数 self-report。剩余短板：深色模式缺 window/sidebar 分层灰阶（扁平）、审批卡橙边在黑底上有霓虹感、详情标题 22px 仍略大。专家判断边际收益递减，建议收尾；若要冲 8.5 需引入深色灰阶 + 柔化橙卡边框 + 标题降到 18–20px。

## v26+v27「Liquid Glass 复刻」——玻璃组件库 + 可折射氛围底（分支 `experiment/liquid-glass`）

看了 `bilalgursen/liquid-glass`（7602★，React 19 + WebGL2，21 个玻璃组件）后想复刻到 botfloor。关键判断：NSH 没有 shader，但 `glassEffect` 直接调 macOS 26 的 `NSGlassEffectView`，**比 Web 上用 shader 模拟的更真**——所以复刻的是「动词语义 + spring 交互」，不是 shader。

- **v26（全量玻璃化）**：新建 `ui/glass/` 组件库（`GlassButton` press / `GlassActionButton` merge / `GlassTabs` travel / `GlassCard` hold / `GlassSwitch` flip），`ui/button.tsx` 改门面委托 GlassButton（16+2 处调用点零改动），StatusBadge 加玻璃胶囊，侧栏 6 处选中态改玻璃 + spring，审批卡加玻璃底。**但专家复评只有 7.5 分（比 v25 的 8 分还低）**：玻璃在纯灰背景上没有色相可折射，肉眼几乎无差别，内容层玻璃化反而违反 HIG。
- **v27（可折射氛围底）**：针对该批评，在内容区最底层加极淡冷暖光晕（`ui/atmosphere.ts` 新增 `glassAtmosphere()`）：左上冷蓝 `rgba(120,142,255,.09)` + 右下暖橙 `rgba(232,120,80,.07)`（呼应 signal）+ 中上青 `rgba(72,196,190,.05)`，底下压中性顶光；深色 alpha 提到 .13/.10/.07。纯装饰 `pointerEvents:none`。
  - **坑**：NSH 的 `backgroundImage` 不支持 `radial-gradient(ellipse 72% 62% at …)` 带尺寸椭圆写法（报 `invalid value for style`，背景直接不渲染），必须用 `radial-gradient(circle at 14% 6%, …)` + 百分比 stop。
- **验证**：`nsh check` 0 错 0 unknown class；`nsh test` **48/48**（零回归）；无 `invalid value for style` warning；6 张截图（`screenshot-v26-*` 纯色底 / `screenshot-v27-*` 氛围底，浅任务+此刻、深此刻；`nsh.json` 临时 dark 验完已还原，`git diff nsh.json` 为空）。
- **苹果 UI 专家复评**：**8.5/10**——加了氛围底后玻璃「透光可见」（对比 v26 纯色底有真实材质层次），深色氛围底解决了 v25/v26「近纯黑显扁平」的短板；上轮「零视觉收益」结论撤回。氛围底克制、浅色达可感知上限不宜再加浓、深色收益最大。建议**保留全量提交不回退**（氛围底已提供材质语境，局部回退反造成割裂），后续仅两项微调：浅色 alpha .09→.06、玻璃面板补极轻内高光。

## v28「去选中轨」——移除「AI 工具味」的 2px 竖线（分支 `experiment/liquid-glass`）

用户反馈「选中的左侧竖线是不是太 AI 了」。判断：2px 选中轨是 Linear / Cursor / Vercel 那套 AI 工具侧栏的符号，macOS 原生侧栏（Finder / Mail / Settings）从不用；且 v24 加了玻璃底后，竖线成了第二重强调、用力过猛。

- **移除**：侧栏 6 处 `SELECT_RAIL`（`absolute start-0 w-[2px] bg-foreground`）+ 任务列表 1 处同类 `scale-y` 竖线。选中态改由玻璃底 / 淡灰底 + 边框 + 加粗字重表达——macOS 原生语义。
- **保留**：inspector 审批卡橙线（`bg-approval`）、session 失败红线（`bg-destructive`）——这两处是语义色竖线（标记「等你批准」/「失败」），不是选中轨。
- **验证**：`nsh check` 0 错；`nsh test` **48/48**；`screenshot-v28-tasks.png`。

## v36「产品闭环与去 AI 味收尾」—— 评审问题逐项落地

把产品评审里指出的「诚实性、闭环、定时与手机、观感术语、性能与切换残留」逐项做成真闭环，而不是画假 UI。原 51 条测试断言一行未改，新增 12 条覆盖新闭环，**`nsh check .` 0 错、`nsh test .` 63/63 通过**；并在连真模型（`kimi-k2.5` 网关）的桌面实机上验收。

- **诚实性**：
  - 准则页文案人话化（工具权限分级 / 长期规矩与记忆 / 执行记录），分级直接读后端真实 `LEVEL_WHY` 与 `TOOL_RULES`。
  - 记忆条目带「撤销」按钮（`POST /memory/revoke`），规矩记忆同步删 `rules.json` 真值并刷新专员档案与审计；`MemorySystem` 落盘 `.superdesk/memory.json`。
  - 派活 4xx（如定时没听出几点）把服务端原因红字显示在派活框上方（`dispatch-error`），不再把连接状态误标成「未连接 superdesk」。快捷派活 `quickError`、审批 `decide` 同样区分 4xx 与断连。
  - 专员档案 `canCall` 改叫「协作搭档」并注明「日常任务由小助统一调度分派」（它是优先协作名单而非组长私有调用权限，不假装硬隔离）；卡片统计改「完成 done/total」；「长进蜂巢」等文案收敛为「加入团队 / 专员名册」，侧栏/命令面板统一「专员」。
  - 未接入主链路的检查点回放、渠道门控等能力不再当卖点展示。
- **任务与圆桌闭环**：
  - 详情页新增「接着交代」输入条（`followup-input` / `followup-send`），走 `continueTask` 带 `contextId` 续派；后端把同链前序结果真拼进 prompt。实测：T1 交代暗号「青竹4821」→ 详情追问「我给你的暗号是什么」→ T2 真模型回答 `青竹4821`。
  - 圆桌定稿卡新增「按建议行动派活」（取「建议行动」段内容续派）与「再辩一轮」（沿原上桌席位 `deliberate:true` 再开一轮，背景带上一轮定稿 `contextText`）。
  - 审批卡支持「附修改意见退回」：`POST /approve` 带 `reason`，后端拼成「审批被拒绝：原因」回传给模型重新规划。**没做「改后批准直接改工具参数」**——agentia 的 `ApprovalDecisions` 只有 `{ approved, reason }`，不支持改写工具入参，不造假输入框；隐式放权当时没做，随后在 v37 以「按工具逐项显式放权」补上（只允许你亲手勾选确认的工具类型免审批）。
  - 开着「圆桌」开关输入「以后……」「每天……」时，预览与派发都让位给规矩 / 定时（按钮变「记下 / 建自动化」），快捷派活浮层 `sendLabel` 顺序同步修正。
  - 「此刻」底部删掉自制简化输入条，直接复用统一 `<Composer />`（带圆桌开关与 RouteBar）。
- **定时闭环**：「周一至周五 8 点半」「每个工作日」正确解析为 `days` 区间排期（不再被当成每天）；没听出时间直接 400 提示补时间；每条自动化卡片「上次结果」显示真实 `lastStatus`（已完成 / 失败原因 / 等你批准 / 正在跑），点击清掉残留筛选直达原任务详情；任务列表给 `source === "automation"` 的任务加「定时」小胶囊。
- **手机闭环**：底部新增「任务 / 管理」双 Tab（详情打开或键盘弹出时自动隐藏）。管理页三段可管：专员（点名派活、展开/删除规矩）、定时（启停 Switch、跑一次、删除、上次状态）、权限与最近 10 条审计。手机圆桌详情改渲染完整 `<RoundtablePanel>`（不再裸显 `##` Markdown），底部常驻「接着交代」输入条，派活栏加「圆桌」开关（`phone-deliberate`）与 `dispatch-error` 红字。
- **观感与头像**：非内置专员不再按名字关键字硬套造型（避免「小选 / 小核 / 小润」串脸），改按 `botId` 哈希分配玩偶造型 + 专属 6 色半透明圆盘色环（画在 `<Image>` 底层，不影响 APNG 动画播放）。审批卡头像补传 `botId`。
- **性能与切换残留**：
  - `/board` 列表剥掉大 `result.trace`，选中任务按需 `fetchTask` 拉完整详情合并进 `selectedTask()`（列表最新状态优先）；治理三件套仅在准则页拉，自动化仅定时页/手机管理页拉，蜂巢仅专员页拉，`coders`/`suggestions` 30s 节流，切进对应视图立即补拉。
  - 轮询从固定 1.5s 改为自调度：有在跑任务或圆桌交锋时 1.5s，空闲 5s；超过 30 条任务列表底部出「加载更早的任务」按 `offset` 拉下一页去重合并（`hasMoreOlder` 按 `已加载去重数 < summary.total` 判定，不被后续刷新覆盖）。
  - 详情切任务时不再把整个内容容器重置成 `opacity: 0` 重播 gentle 弹簧 + 行级延迟入场（这正是「切换时元素停留」的来源），改为入场落位一次、切任务立即换内容并回滚顶部；切主视图立即卸载旧分支。实机快速连点侧栏验证旧视图元素 `STALE_*` 全部为 `false`。
  - 派活预览 `SpecialLine` 改上下两行排版，修掉窄栏里副标题被挤成 1 像素宽残片的视觉毛刺。

## v37「按工具逐项免审批放权（信任梯度）」—— 只把你亲手勾选的工具交出去自动跑

呼应 v36 留白的「信任梯度」：不做含糊的整体信任分，而是**按工具类型逐项显式放权**——默认全部工具仍需逐次人工批准，只有你亲手拨动开关并在内联确认卡里点「确认放权」的工具类型，后端才会替你自动批准。`nsh check .` 0 错、`nsh test .` **67/67 通过**（原 63 条一字未改，新增 3 条桌面 + 1 条手机用例）。

- **后端放权真闭环（superdesk `src/runtime/trust-policy.ts` + `POST /gateway/trust`）**：
  - 默认空集；可放权白名单只含代码里真正声明了 `approval: 'required'` 的三个 L2 工具：`screen_click`、`screen_set_text`、`claude_code`。未知 / L3 / 拼错的工具名一律 400 拒写，不会因为配了个名字就改掉网关风险等级。
  - 放权配置落盘 `trust-policy.json`（原子 rename 写盘），重启服务后仍有效；收回放权立即生效、无确认摩擦。
  - `TrustAutoApprover` 每 1.2s 扫描挂起任务，`/tasks/:id`、`/gateway/policy` 读取时轻推触发即时检查，开启放权瞬间也立刻扫一轮——**当前正挂在审批界面的同类任务马上接着跑，不用再手动点批准**。
  - 走 agentia 原生 `AsyncRunner.approve` 部分批准语义：同一回合混有已放权与未放权工具时，只自动批已放权的 `tool_use_id`，未放权的继续留在待审批里等人；找不到 `tool_use` 名的陌生 id 一律不碰。
  - 每次放权 / 收回与每次自动批准（**确认 approve 成功后才写**，与人工抢批失败不记假账）都进 append-only 审计，自动批准的 `decidedBy` 固定为 `trust-policy`。
- **桌面准则页（`features/governance.tsx`）**：「工具权限分级」下新增「按工具免审批放权」区块：
  - 每个工具一张卡片：中文名 + 等宽技术名 + 一句人话说明，右侧原生 `Switch`（样式与定时页开关一致），已放权项高亮浅青边框并标「免审批中」，顶部显示「当前全部需要人工批准 / 已放权 N 项」。
  - 拨开关开启时**不直接发请求**，原地展开二次确认卡（写明该工具的具体风险，如 `claude_code` edit 模式会直接改文件跑 shell 命令，以及当前挂起项也会立即放行），只有点「确认放权」才 `POST /gateway/trust`；「再想想」直接关掉、零请求。
  - 拨回已开启的开关直接收回、立即恢复人工批准；接口 400 等错误红字显示在放权区块内（`trust-error`），不假装已开启。
- **批准人身份不冒充**：`session.tsx` `byLabel` 增加 `trust-policy → 放权自动批准`。真模型实测：开启 `screen_click` 放权后派发调用 `screen_click` 的任务，挂起约 0.7s 被自动批准并续跑，详情会话里显示「已批准 · 放权自动批准 · 等了 734ms」，审计同步落「按放权自动批准：点击屏幕元素」。验收后已收回测试放权，默认保持全人工。
- **手机同步（`features/phone.tsx`）**：手机「管理 → 权限记录」下同样加入「免审批放权」卡，支持同样的原生 Switch + 内联二次确认，数据与桌面共用 `gatewayPolicy` 与 `store` 的放权函数。
- **测试**：`App.test.tsx` `fakeSuperdesk` 桩补齐 `trust` 字段与有状态的 `POST /gateway/trust`（写内存集合并 `pushAudit`），新增 4 条用例覆盖桌面二次确认/取消不发请求/收回立即生效、400 红字报错不假装开启、`trust-policy` 标签展示，以及手机端二次确认开启。

## v38「Claude Code 按项目目录精确放权 + 更名 SuperBot」

在 v37 信任梯度之上收紧最高风险的 `claude_code` 放权粒度，并把应用显示名统一改为 **SuperBot**。`nsh check .` 0 错、`nsh test .` **69/69 通过**（v37 的 67 条基础上新增 2 条：桌面按目录二次确认全流程、手机顶栏 SuperBot 品牌）。

- **`claude_code` 只能按项目目录放权，没有一刀切总开关**：
  - 后端（superdesk `trust-policy.ts`）新增 `claudeCodeCwds` 白名单并落盘 `trust-policy.json`；`claude_code` 调 `setAutoApprove` 时不带绝对路径 `cwd` 直接抛错（HTTP 400），不支持全局裸开。放行判定要求 `input.cwd` 为绝对路径且 `resolve(cwd)` **精确命中**白名单：子目录不连带、`..` 拼路径越界不命中、尾斜杠归一；加载旧配置里的裸 `claude_code` 也不迁移成全目录放行。
  - 桌面准则页（`features/governance.tsx` 的 `ClaudeDirTrustCard`）与手机管理页（`features/phone.tsx`）去掉 `claude_code` 总 Switch，改为「项目目录（N）」按钮展开目录列表（默认折叠，保持准则页清爽）。目录来自后端 `trust.projects`（`listProjects()` 真实本机项目）合并已放权目录。
  - 勾选某个目录开启时原地弹该目录专属确认卡（`trust-cwd-card-*`），写明只对精确目录生效、子目录与其他目录仍需批准，点「确认放权」才发 `POST /gateway/trust { tool: "claude_code", enabled: true, cwd }`；收回直接生效。同一条工具的确认态用 `trustSaving = "claude_code:<cwd>"` 区分，互不串卡。
  - 审计 reason 与动作带具体目录（`命中你的免审批放权：claude_code（限定目录 <path>）`），放权 / 收回审计 detail 同样记录 `cwd`。
- **应用更名 SuperBot**：`nsh.json` `name` 与 `window.title` 改为 `SuperBot`，实测 macOS 菜单栏应用名、窗口标题均为 `SuperBot`；托盘 tooltip / 菜单项（`打开 SuperBot` / `退出 SuperBot`）与手机顶栏品牌文字同步更名。`id`（`com.example.botfloor`）与后端 `source: "botfloor"` 刻意保持不变，避免应用身份与 TCC 权限变动。
- **魔法学徒 Logo 与全平台应用图标**：主 Logo 为「魔法学徒小精灵」（延续青碧毛绒小幽灵 IP，配深靛丝绒巫师帽、香槟金星形挂坠与金色星尘轨道环），母版保留在 `assets/brand/logo-familiar.png`（未采用的备选原图与历史验证截图已清理，后续验证截图不入库）。`nsh.json` `icon` 按平台配置：`macos` 指向按官方规范制作的 824/1024 内缩圆角透明底 `assets/icons/app-icon-macos.png`（`nsh run` Dock 与打包 `AppIcon.icns` 通用），`ios` / `android` / `windows` / `linux` / `web` 指向满幅无透明通道的 `assets/icons/app-icon.png`（兼容 iOS `actool` 无 alpha 要求）。
- **正式包 `SuperBot.app` 落地**：`nsh package --target macos --sign -` 产出 `.nsh/out/SuperBot.app`（`CFBundleName` / `CFBundleDisplayName` 均为 `SuperBot`，主可执行文件 `Contents/MacOS/SuperBot`，内嵌 1.89 MB `AppIcon.icns`，ad hoc 签名 `codesign --verify --deep --strict` 通过）。已用 `ditto` 安装到 `/Applications/SuperBot.app` 并实机启动验证：Dock 名称与菜单栏应用名为 `SuperBot`，无需 dev-server 即可直连 `127.0.0.1:8788` 加载真实任务数据。应用内 Rail / 手机顶栏 `BrandMark` 保留可动的毛绒 APNG 吉祥物不变。

## v39「多引擎编程：Claude Code / Codex / Kimi / DeepSeek」

之前编程工具写死 `claude_code` 只调本机 `claude` CLI，没装 Claude 就整个编程功能瘫痪。现在前后端一起升级为**真四引擎**（不是只加个下拉框）：`nsh check .` 0 错、`nsh test .` **72/72 通过**（v38 的 69 条基础上新增 3 条多引擎用例）。

- **统一工具 `code_agent` 与引擎标签（`features/store.ts`）**：
  - 新增导出 `isCodingTool(tool)`（同时认 `code_agent` 和历史 `claude_code`）与 `codingEngineName(tool, input)`（`Claude Code` / `Codex` / `Kimi Code` / `DeepSeek` / 默认 `编程 Agent`），任务归属识别、会话步骤、审批卡、手机端、治理页统一走这两个函数；历史 `claude_code` trace 的展示标签保持不变。
  - `code_agent` 步骤与审批文案按 `input.engine` 如实标注：`engine:"auto"` 显示「让编程 Agent 改/只读分析 <项目>」并标 `自动选引擎`；点名引擎显示如「用 Kimi Code 在 botfloor 改代码跑命令」，detail 带 `引擎：Kimi Code`。
- **不伪造 `$` 命令预览**：`codingCommand(tool, input)` 只对 Claude CLI 和 Codex CLI 拼真实命令（Claude `claude -p "<task>" --output-format json …`，Codex `codex exec --cd <cwd> --skip-git-repo-check --color never --sandbox workspace-write --full-auto "<task>"` 或 plan `--sandbox read-only`）；Kimi / DeepSeek / auto 返回 `null`，审批卡与详情自动改显真实执行方式说明（内置编程 Agent + 模型，或自动选引擎）。
- **多引擎 `coderHint()` 状态提示**：拉 `GET /coders`（`CoderDto` 新增 `kind?: "cli"|"api"`、`model?: string`）——任一引擎 `ready` 即返回 `null`（侧栏不再误报 Claude 缺失）；全部未就绪时，若 Claude 已装未登录提示 `Claude Code 未登录`、Codex 已装未登录提示 `Codex 未登录`，否则提示 `未配置可用的编程引擎（可配 Kimi/DeepSeek Key）`；`engine` 点名 Codex 且未就绪时明确提示 Codex 原因。
- **目录放权同步升级**：放权对象改为 `code_agent`（文案「编程 Agent 改代码跑命令」，明确说明对 Claude Code / Codex / Kimi / DeepSeek 生效），组件改名 `CodeDirTrustCard`、放权函数改名 `requestCodeCwdToggle` / `confirmCodeCwdEnable`，testID 改为 `trust-code-expand` / `trust-code-dirs` / `trust-toggle-code_agent`；接口同时兼容读 `codeCwds`（前端读取 `trust.codeCwds`）。老配置由后端从 `claudeCodeCwds` 无损迁移。
- **真机与线上 E2E 验收**：后端重启加载多引擎后，`GET /coders` 返回 4 引擎（本机未装 claude/codex，Kimi 凭现有 `KIMI_API_KEY` 就绪，DeepSeek 提示缺 `DEEPSEEK_API_KEY`）。在临时目录 `superbot-e2e-tmp` 开启 `code_agent` 目录放权并派「用 Kimi 新建 hello-superbot.txt 并 cat 验证」：Router 调 `code_agent`（`engine:"kimi"`），`trust-policy` 自动批准（审计 `decidedBy:"trust-policy"`），17s 完成且磁盘文件内容精确一致（结果如实写明 `引擎：Kimi（kimi-k2.5 内置编程 Agent）`）。验收后已收回放权（线上 `autoApprove: []`、`codeCwds: []`）、删除临时目录，并重新打包安装 `/Applications/SuperBot.app`。

## v40「原生 Markdown 正文渲染 + 编程引擎密钥界面配置」

之前结果区、会话回报和圆桌发言都用纯 `<Text>` 直出模型原文，导致 `**加粗**`、`` `代码` ``、```` ``` ```` 代码围栏原样裸显。同时把 DeepSeek / Kimi 的密钥配置做进了界面，不用再改环境变量重启后端。`nsh check .` 0 错、`nsh test .` **74/74 通过**（v39 的 72 条基础上新增 2 条）。

- **统一原生 Markdown 组件 `ui/markdown.tsx`（`MarkdownBody`）**：
  - 直接委托 `nsh/base` 的原生 `TextView`（官方即为 AI 回复设计）：标题、列表、加粗、行内代码、代码块（语法着色 + 右上角一键复制 `codeBlockActions={[{ id: "copy" }]}`）、引用、GFM 表格、链接全部原生排版，并跟随主题 token 着色；开启 `selectable` 支持长按/拖选复制。
  - 参数 `options={{ preserveLineBreaks: true, html: false }}`：保留模型回复的单换行不被并成一段；关闭 HTML 解析，避免代码或路径里的 `<div>` / `<path>` 被当标签吞掉；按部件 `classes` 微调行高与字号。
  - 替换位置：详情「文档」结果卡（`inspector.tsx`）、会话结果卡与 delegate 回报（`session.tsx`）、圆桌每位专员发言正文与小助定稿各节正文（`deliberation.tsx`，「共识 / 分歧与取舍 / 建议行动」节标题仍单独保留为标题控件）、手机端结果卡（`phone.tsx`）。**工具 stdout、审批参数与命令预览、错误栈仍走等宽纯 `<Text>`**，避免日志、diff 里的 `*` / `#` 被 Markdown 误解析。
- **DeepSeek / Kimi 密钥界面配置（后端 `src/coder-credentials.ts` + 前端准则页「编程引擎」卡）**：
  - 后端新增 `POST /coders/credentials` 与 `DELETE /coders/credentials/:engine`，并在 `GET /coders` 返回 `credentials` 脱敏状态：密钥落盘 `coder-keys.json`（0600 权限、tmp+rename 原子写），HTTP 响应与审计**只回 `••••尾4位`** 绝不回明文；保存即写 `process.env` 并 `resetCoderCache()` 立即生效无需重启；清除时只删本机保存项并精确恢复进程原环境变量（不覆盖用户 shell 环境变量提供的 Key，清除界面保存的 Kimi Key 后自动回退环境变量 Kimi）。
  - 前端 `features/governance.tsx` 顶部新增「编程引擎」卡（打开准则页调 `refreshCodersNow()` 即时拉最新状态，不受 30s 慢轮询节流影响）：四行分别显示状态点、`本机 CLI / 内置 Agent` 标签、模型、就绪状态与密钥来源（`本机已存密钥 ••••xxxx` / `环境变量密钥`）。API 引擎右侧有「配置密钥 / 更换密钥」按钮，`source === "saved"` 时显示「清除」。
  - 原生 `Dialog` + `Input masked` 密码遮罩弹窗（`CoderKeyDialog`）：密钥框**永不预填脱敏预览**，支持选填模型与 Base URL；已存密钥时密钥框留空可只改模型/地址。保存成功后直接用接口返回的最新 `coders` 和 `credentials` 更新界面；空 Key 本地校验不发请求，400 原因红字显示在弹窗内。
  - 测试：`App.test.tsx` 桩补齐有状态的密钥保存/清除路由，新增 2 条用例验证 Markdown 渲染后不残留 `**` / 反引号而正文与代码块文字仍在，以及 DeepSeek 密钥空值拦截→保存脱敏回显且不泄露明文→清除恢复全流程。后端 `npm run verify` **85/85**（含 5 条密钥接口闭环）。

## v35「苹果原生效果全面落地」—— Liquid Glass、AppKit 材质、系统菜单、Haptics、原生弹簧与 GPU Shader

对照 NSH 官网文档（`styling` / `animation` / `nsh-mobile` / `nsh-desktop` / `elements/shader` / `sandbox-and-capabilities`）逐项接入系统原生效果，桌面（macOS 27.2）与手机（iOS 27.2 模拟器）双端实机验收，`nsh check` 0 错、`nsh test` **48/48** 通过。

- **Liquid Glass 液态玻璃**（`ui/native.ts` 的 `glassStyle()` 统一封装，始终带 `backdropFilter` 模糊与不透明回退色）：
  - 顶栏「快捷派活」主按钮：青碧 `glassTintColor` + `"regular interactive"`，macOS 27+ 按压时玻璃膨胀、高光跟随指针（指针离开自然回弹）。
  - 左侧 Rail 底部的快捷派活与命令面板按钮：`"regular interactive"`（浅青染色）与 `"clear interactive"`，替换原来的实心色块。
  - `QuickPanel` 浮层改由真玻璃承载（去掉不透明 `bg-popover`，半透明底 + `blur(32px)`），手机深色下呈液态玻璃折射边光；详情「文档 / 会话」`ModeSwitch` 滑块、自动化 `GlassSwitch` 旋钮、`GlassTabs` 选中片同步升级为真玻璃。
- **AppKit `NSVisualEffectView` 与 iOS `UIBlurEffect` 原生材质**：
  - Rail：`macos.backdrop` 用 `sidebar` 材质、`headerView` 用在顶栏 `TitleBar`，均配 `state: "followsWindowActiveState"`（窗口失焦自动变暗），侧栏背景透明让材质透出。
  - 任务列表顶部挂 `ProgressiveBlur`（`ui/blur.tsx`，官网 5 层半径倍增 `backdropFilter` + `maskImage` 配方），列表滑入顶栏下时由清晰渐晕开，无生硬分界线；任务右键浮层加 `popupMacos` 的 `menu` 材质与半透明底。
  - 手机顶栏标签组和底部派活栏用 `ios.backdropMaterial`（`regular` / `thin`）+ `backdropFilter`，并叠 `colorScheme()` 自适应半透明底色修复深色下浅灰模糊条把标签字衬糊的问题。
- **系统菜单、SF Symbol 与上下文预览**：
  - 应用菜单栏 `Menu.setApplicationMenu` 与 `Tray` 菜单加 `symbol`（`sparkles`、`command`、`magnifyingglass`、`checkmark.circle`、`hexagon`、`bag` 等 SF Symbols）。
  - 任务详情头部与手机详情头部新增 `MenuButton`（`task-more` / `phone-task-more`），macOS 弹原生 `NSMenu`（`Menu.popup`），iOS 弹原生 `UIMenu`（iOS 27 液态玻璃胶囊菜单，菜单项带 `checkmark.circle` / `xmark.circle` / `arrow.clockwise` SF Symbol）。
  - 任务行 `ContextMenu` 同时传 `items`（iOS 原生 `UIContextMenuInteraction`：长按把任务卡抬起到模糊屏幕上方、带系统触感与 SF Symbol 菜单）与桌面 `MenuItem` 图标子项（右键测试契约 `role:menuitem[批准]` 不变）；手机任务卡同样接入长按系统菜单。新增自绘图标 `breeze-more.svg`。
- **Haptics 触感**（`Haptics` 在 iOS 走 `UIFeedbackGenerator`、macOS 走触控板 `NSHapticFeedbackManager`，无触感硬件环境静默）：
  - 分段筛选、Rail 导航、任务选中、开关、文档/会话切换触发 `Haptics.selection()`；普通与主按钮按压触发 `Haptics.impact("light" | "medium")`；`store.ts` 的审批通过 / 拒绝在请求成功后触发 `Haptics.notification("success" | "warning")`、失败触发 `"error"`，保证键盘、菜单栏、右键、手机按钮所有入口一致。
- **原生弹簧、布局动画、轮廓投影与循环动效**：
  - ~~`animateLayoutNext()`（`LayoutAnimation.configureNext`）~~ 后续已在 v35.1 移除：实测其 `delete` 淡出会让被筛掉的任务行在屏上停留渐隐，筛选列表改为即时替换。
  - 玩偶头像外层加 `filter: "drop-shadow(...)"`，沿透明绒毛轮廓投柔和阴影；实屏连拍验证加投影后 APNG 仍逐帧播放（BrandMark 0.35s 窗最大变化 411 像素、列表头像 217 像素）。
  - `BrandMark` 叠加原生 UI 线程 MotionPreset `"float"` 慢浮动（3.2s 周期，`reduceMotion` 时静止、卸载 `stop()`）；手机标签下划线改 `spring(420, 30)`。
- **Dock 角标、提醒弹跳与全局唤起**：
  - `nsh.json` 增加 `"notifications": true` 能力；`Root` 里 `Notifications.setBadge(counts().approval)`（拒绝时 `.catch` 静默，不主动弹系统授权框），清掉待批即归零；窗口在后台且有新审批到达时 `Window.get("main").requestAttention()` 让 Dock 图标轻弹跳一次。已有全局热键 `shift+mod+space` 唤起快捷派活保留并实测通过。
- **克制的 GPU Shader（Metal / wgpu 原生）**：
  - ~~视图切换 `<ShaderTransition>` 交叉溶解~~ 后续已在 v35.1 撤回：`sample_from` 是旧页面整张快照，布局差异大的两页交叉溶解会把旧卡片/旧文字半透明叠印在新页面上，看起来像元素没走；现改为 `StagePane` 只对新视图做一次原生弹簧淡入上浮（`SPRING.snappy`、位移 6px），旧分支立即卸载。GPU Shader 保留在静态纸面颗粒 `<Shader>` 场景。
  - 新增 `ui/paper-grain.tsx`（`<Shader>` + `shadersAvailable()` 判断）：静态细颗粒纸面 + 同色系淡薄荷晨光，`paused` 不读 `nsh.time`（只在尺寸/主题变化时画一次，零常驻 GPU 开销），用在任务详情空态背景。刻意不做彩色极光/霓虹光晕，避免「AI 味」。
  - `nativeComponent` 原生视图桥未接：官方要求应用自带 Rust crate 注册宿主视图，而本仓是纯 TSX 宿主，为嵌 Lottie 引入自定义 Rust 宿主成本与风险不成比例，留作后续真要交互式 Live2D/Rive 玩偶时再上。

- **验收截图**：`screenshot-v35-tasks.png`（桌面浅色工作台与玻璃侧栏）、`screenshot-v35-hive.png`（专员名册）、`screenshot-v35-automations.png`（玻璃开关）、`screenshot-v35-quick.png`（Liquid Glass 快捷派活）、`screenshot-v35-context-menu.png`（带图标与 menu 材质的右键菜单）、`screenshot-v35-empty-shader.png`（纸面颗粒 Shader 空态）、`screenshot-v35-mobile-dark.png`（手机深色列表）、`screenshot-v35-mobile-quick.png`（手机液态玻璃浮层）、`screenshot-v35-mobile-uimenu.png`（iOS 原生 UIMenu + SF Symbol）。

## v34「Bloub 毛绒角色与移动端精修」—— 参考 MeowSora 官方头像引擎重做角色动画

本机未找到 MeowSora 安装包，改用其 GitHub 官方开源库 **Bloub**（`meowsora/bloub`，MIT，`@meowsora/bloub@next` 3.0.0-rc.2）——MeowSora 自己的头像正是由它的 `PlushBot` 引擎驱动。v34 直接用官方 `PlushBot` 组件与绒毛贴图在无头 Chrome 中按 `frozenAt` 精确逐帧采样，从 640×640 RGBA 高清原帧紧凑裁切、缩放成单帧 192×192 的全彩横向精灵雪碧图（28 张共约 4.05 MB，比 GIF 更小且保留平滑绒毛渐变）。

**最终定稿（纯原生 `<Image>` 播放 APNG）**：查阅 NSH 官网文档（`https://nsh.dev/docs/images-and-assets#animated-images` 与 `/elements/image`）确认：官方 `<Image>` 本身就支持 **Animated GIF、WebP、APNG 自动原生播放**（iOS 走原生关键帧动画最多 600 帧、macOS 遵循文件 `loop=0` 循环次数，苹果 ImageIO / CoreAnimation 解码播放）。早先 GIF 不动的真正原因是多传了未声明的 `key` prop（日志 `warn unsupported prop key`，干扰了原生 Image 视图更新），而非 NSH 不支持动图。最终素材从 640×640 RGBA 原帧直接导出 **192×192 全彩无损 APNG**（`.png` 扩展名，无 GIF 256 色色带，毫秒级帧间隔，7 角色 × 4 状态共 28 张约 7.1 MB），`BotAvatar` 只做 `<Image src={...} style={{ width, height }} />`——不传 `key`、不传 `tintColor`（iOS 着色会令动图退化为首帧），零 JS 定时器、零雪碧图偏移计算，已在 macOS 实屏逐帧采样验证 7 角色不串图且持续播放，`nsh check` 0 错、`nsh test` 48/48 通过。

- **7 个专属毛绒角色**：小助 → 青碧小幽灵（`ghost`）、小研 → 蓝云朵（`cloud`）、小墨 → 珊瑚章鱼（`octopus`）、小操 → 琥珀鹅卵石（`pebble`）、小码 → 靛蓝水滴（`droplet`）、小翻 → 粉胶囊（`capsule`）、兜底 → 紫水母（`jellyfish`）；`BrandMark` 同步由青碧小幽灵出任门面。
- **4 种原生情绪动画**：`idle` 缓慢呼吸 + 眨眼（2.4s）、`working` 对应 Bloub `thinking`（目光上扬、头顶浮起角色同色的三颗思考点，去掉了旧版重复的工作角标）、`waiting` 对应 `wide`（睁大圆眼等你拍板，右下角一枚琥珀小点）、`failed` 收紧的眼睛 + 红色小点。
- **移动端同步精修**（iOS 模拟器浅 / 深色实机验收）：删掉手机端残留的 `surfaceAtmosphere()` 青蓝背景光晕；顶栏 BrandMark 缩至 30px、快捷派活去掉 `zap` 闪电图标并统一圆角；失败原因改用 `cleanErrorText` 提取真实错误信息，不再甩原始 JSON；快捷派活浮层在手机端隐藏 `Shift ⌘ Space` 与 `⏎ / esc` 键盘提示。
- 素材与引擎遵循 Bloub 的 MIT License；截图验收 `nsh check` 0 错、`nsh test` 48/48 通过。
- 截图：`screenshot-v34-tasks.png`（桌面浅色任务详情）、`screenshot-v34-hive.png`（桌面浅色专员名册）、`screenshot-v34-dark-hive.png`（桌面深色名册）、`screenshot-v34-mobile-light.png`（手机浅色列表）、`screenshot-v34-mobile-dark.png`（手机深色详情）。

## v33「手作玩偶感与去模板化」—— Q 版软陶玩偶角色原生微动画与暖纸排版收敛

v32 骨架和动线顺了，但背景径向光晕、英文营销眉标、KPI 胶囊灰盒、彩色胶囊/图标方砖泛滥，一眼看仍有「AI 模板味」。v33 不改测试契约与功能动线，专门做**去模板化**与**有手作温度的角色系统**：

- **去 AI 味视觉收敛**（`theme.json`、`ui/atmosphere.ts`、`ui/badge.tsx`、`App.tsx`、`features/*.tsx`）：撤掉全局面层 radial 青蓝光晕、英文眉标装饰（保留测试要求的 `HIVE · 蜂巢调度台` 并降为弱字）、4 枚 KPI 胶囊盒（改上下发丝线夹住的横排指标带）、彩色胶囊状态徽章（改纯色小圆点 + 状态文字）与成片的图标灰方砖。浅色改暖白纸面（`background #f4f4f1` / `card #ffffff` / `sidebar #ecece7`），青碧 `#0b7f6b` 只留作主按钮、滑块选中与极少数点睛；文字对比度全部 ≥ 4.5:1。详情结果区改发丝线分隔的白纸面文档排版；失败原因去粉底盒改白卡 + 红圆点（`FailureBlock`）；列表失败摘要不再整行飘红。
- **7 只软陶玩偶角色 + 原生 GIF 微动画**（`ui/avatar.tsx`、`ui/brand.tsx`、`assets/avatars/<role>-<mood>.gif` 共 28 枚）：小助软陶小狗（绿头巾与嫩芽）、小研玳瑁眼镜猫（黄铜放大镜）、小墨贝雷帽猫（羽毛笔）、小操围裙小狗（赤陶指示棒）、小码雾蓝卫衣猫（小笔电）、小翻耳机垂耳兔、以及瓷白小机器人兜底。以同一张风格参考图 AI 生成 1024 软陶材质原图，统一清洗 alpha 连通域与边缘杂点、缩至 160×160 透明画布，按状态输出循环 GIF：`idle` 缓慢呼吸（2.56s）、`working` 轻快小跳（1s）、`waiting` 轻轻歪头等你拍板（2.56s）、`failed` 摇头 0.48s 后安静停住。直接站在纸面上，不套彩色方块底；`botMood` 只反映当前在忙/待批/空闲，不再因为历史失败让整列头像常亮红点摇头。
- **NSH 原生 `<Image>` 缓存踩坑记录**：原生层 `<Image>` 在热重载后忽略 `src` 更新，且挂 `motion.style` 或仅靠外层 `<Each>` 重建时，多个同尺寸 Image 会复用同一份离屏位图（整屏头像全变成小狗）。有效解法是**给 `<Image>` 透传 `key` 属性**（`<Image {...({ key: assetKey() } as Record<string, string>)} ... />`，值随 `${role}-${mood}-${size}` 变化），同时**不在 Image 或其容器上挂无限 `motion.style`**，交给 GIF 原生逐帧循环。
- **浮层与字形细节**：macOS `Dialog` 在独立原生窗口层渲染，`backdrop-blur` 会把桌面壁纸糊成青绿色斑——快捷派活、命令面板、助手市场、新建专员浮层统一改哑光遮罩 `bg-black/30`（去掉 blur）。字体不含 `⇧` 字形导致显示成怪符号，界面快捷键提示统一改 `Shift ⌘ Space` / `Shift ⌘ K`。深色主题主色调深为 `#38b39a` 去荧光感，深松墨底色 `#121615` 下玩偶透明边缘干净无白边。
- **验证**：`nsh check` 0 错；`nsh test` **48/48**（未改动任何测试断言）；浅 / 深色冷启动实机截图验收（1280×840）：`screenshot-v33-tasks.png`、`screenshot-v33-flow.png`、`screenshot-v33-hive.png`、`screenshot-v33-now.png`、`screenshot-v33-quick.png`、`screenshot-v33-dark-tasks.png`、`screenshot-v33-dark-hive.png`。

## v32「清风工作台 · Breeze」—— 重排产品动线与空气感弹簧动效

v31 的浓墨暖纸、硬网格与纯字符符号太「重」也太像账簿，缺少清新感与呼吸感。v32 不在 v31 上修边，而是把**产品动线、交互 UI、材质色彩、动效体系**四位一体重做：

- **色彩与材质令牌**（`theme.json`、`ui/atmosphere.ts`）：薄雾青白底 `#eef4f2` + 极淡晨雾青/天青 radial 环境光晕（只铺在最底层背景，不进卡片），浮起白瓷卡 `#ffffff` 圆角 20–22px + 多层柔青调弥散阴影；主色青碧 Celadon `signal #0b7f6b`（深色 `#35c9ac`），文字/背景对比度全部 ≥ 4.5:1。深色是深松绿 `#0e1615` / `#15211e`，不是纯黑反转。
- **左侧磨砂 Rail + 轻上下文栏**（新增 `features/rail.tsx` 取代 `masthead.tsx`）：84px 半透磨砂 Rail（`bg-sidebar/60` + backdrop blur），顶部 52px 留给红黄绿灯且可拖窗；中间 5 个视图（任务 / 此刻 / 专员 / 定时 / 准则）用原生 `Tabs` + `Tab` 的 `spring_move` 弹簧白瓷指示器滑动；底部青碧快捷派活圆钮 + 命令面板入口 + 连接呼吸点。右侧顶部用原生 `TitleBar`（自动避开窗口灯、支持拖窗与双击放大）放当前分区标题与胶囊动作（助手市场 / 新专员 / 快捷派活）。
- **定制图标与莫兰迪角色徽标**（`assets/icons/breeze-*.svg`、`role-*.svg`、`ui/icon.tsx`、`ui/avatar.tsx`）：自绘 26 枚 24 网格、1.8 圆头描边几何图标（星芒、轨道、纸飞机、手提袋、盾牌等）与 7 枚角色职责图标（四芒星、放大镜、羽毛笔、鼠标指针、代码括号、对话气泡等），取代通用 Lucide 和 `›`/`×` 字符；头像改为 6 组低饱和莫兰迪柔色圆角块（青/蓝/杏/粉/紫/鼠尾草，深浅双色板）+ 按职责映射的定制角色图标（显式 hex `tintColor` 保证发色准确）。
- **任务工作台动线重排**（`App.tsx`、`composer.tsx`、`toolbar.tsx`、`task-list.tsx`、`inspector.tsx`、`session.tsx`）：左侧 352px 白瓷浮板装「派活柔雾输入槽 + 弹簧分段筛选 + 圆角搜索 + 角色图标软任务流 + 底部专员筛选胶囊」，右侧白瓷详情画布。详情动线改为「归属与标题 → 4 枚软色指标胶囊 + 6px 青碧流光进度条 → **审批前置卡**（奶油杏柔底，最先看见）→ 圆润节点步骤时间线 → 浅青结果卡」。派活分工预览（RouteBar）用原生 `Collapsible reveal` 弹簧高度展开，分工步骤是白瓷小胶囊流，筛选分段是原生 `Tabs` 弹簧滑块。
- **专员画廊与其余页面、浮层**：蜂巢名册表格改为莫兰迪角色卡画廊（`BotCard`，选中淡青描边与柔光），右侧档案 `slideIn` 弹簧滑入（软色本事胶囊、设置软卡、规矩行 Icon 删除）；「此刻」改白瓷推进卡 + 就地审批 + 三张自适应起手式卡；「定时」改时间徽章白瓷卡 + 原生弹簧 `Switch`（`checked:` 轨道/拇指过渡）；「准则」改 3 张圆角策略卡。快捷派活、命令面板、助手市场、新建/编辑专员统一改 `rounded-[26px]` 白瓷浮层 + 柔雾模糊遮罩 + 圆角胶囊 chips 与图标。
- **弹簧物理而非统一 easing**（`ui/motion.ts`）：`SPRING.gentle / snappy / breeze` 三组阻尼比近临界的可中断弹簧参数，原生 `Tabs` `spring_move`、`Collapsible reveal`、`Switch` 拇指过渡、`createMotion` `spring` keyframes、CSS `spring(380, 26)` 按压曲线并用。**容器级入场去掉 scale 缩放、只留 opacity + translate**，避免 NSH 文字层在缩放动画后位图重采样发虚，保证字体始终原生锐度。
- **验证**：`nsh check` 0 错；`nsh test` **48/48**（含手机端 8 项，未改动任何测试断言）；浅 / 深色实机逐屏截图验收：`screenshot-v32-tasks.png`、`screenshot-v32-flow.png`、`screenshot-v32-hive.png`、`screenshot-v32-now.png`、`screenshot-v32-quick.png`、`screenshot-v32-dark-tasks.png`、`screenshot-v32-dark-hive.png`。

## v31「指挥台 · Dispatch Desk」—— 跳出三栏后台形态：暖纸、墨色与朱印

v30 把玻璃和紫底撤干净了，但骨架仍是「左侧大树状导航栏 + 圆角白卡 + 蓝紫强调 + 彩虹圆头像 + Lucide 图标」，依旧像通用 SaaS 后台模板。v31 不再修补侧栏，直接换一套产品形态与视觉语言（取代 v30 的冷蓝方向）。

- **色彩与材质令牌**（`theme.json`、`nsh.json`）：暖纸底 `#f4f2ed`、纸面 `#faf9f6`、墨色文字 `#1d1c19`、唯一信号朱橙 `signal #bc3d1b`（深色 `#ec7350`），彻底退出蓝紫；选中态用暖石色 `selected #e7e3d9` + 墨色短缘线，主按钮扁平墨底无投影、次按钮细线透明/纸面。深色为墨纸 `#171614` / `#201f1c` / `#f0ede6`。全部文字对比度 ≥ 4.5:1；圆角收敛到 4/6/10px，字号阶梯改为 11/12/13/15/22/30。
- **骨架重构**：删除左侧大树状侧栏（`features/sidebar.tsx` 移除），改为 54px 顶部报头 `features/masthead.tsx`（避开红黄绿窗口灯，纯文字标签主导航：任务 / 此刻 / 名册 / 定时 / 准则，选中为底部 2px 墨线，右侧连接方点 + 命令 + 助手市场 + 墨底「+ 新建」）。任务工作区改为「400px 派活与索引列 + 弹性纸面文档」。
- **图标与头像去 AI 味**：彩虹圆头像改为统一纸底细边**方章字标**（名字末字）；状态胶囊改为 5–6px 小方色点 + 文字；主界面、快捷派活、命令面板、市场浮层基本停用 Lucide 图标，改用 `›`、`×`、`→`、`↻` 与几何小方点；进度条压成 2px 方头线；开关改为方角工业拨块。
- **详情像一份简报**（`features/inspector.tsx`）：27px 标题 + 上下发丝线夹住的四列指标带（用时 / 进度 / Tokens / 费用）+ 2px 朱线；步骤改为 `01 / 02` 编号行；审批与失败改为左边线方角块（去抖动与圆角粉盒），命令预览为墨色终端块；结果去卡片盒直接排版；失败摘要用 `cleanErrorText` 提取接口 message，不再把原始 JSON 甩进列表。
- **名册取代蜂窝**（`features/hive.tsx`）：删掉六边形几何，改瑞士网格名册（编号 / 方章与名字角色 / 职责 / 状态 / 经手数），右侧固定 336px 专员档案或实时动态；长期规矩按编号排布，灰底圆角设置盒改为发丝线分节。定时任务改为「时刻表」（左列等宽时间 + 方形拨块开关），准则页改 01/02/03 编号文档节，「此刻」改编辑版面编号起手式 + 最近结果索引。
- **验证**：`nsh check` 0 错；`nsh test` **48/48**；浅 / 深色实机截图验收：`screenshot-v31-tasks.png`、`screenshot-v31-roster.png`、`screenshot-v31-now.png`、`screenshot-v31-dark-tasks.png`、`screenshot-v31-dark-roster.png`。

## v30「干净原生感」—— 撤掉玻璃叠玻璃与装饰噪点，修齐蜂窝几何

实机逐屏截图复盘 v26–v28 后的一次视觉收敛：玻璃叠玻璃发灰、紫橙氛围底像壁纸、头像掉到第二行、每行 5px 方块刻度与 `BF-xxxx` 短号噪音太多、蜂窝斜边错位互压、按压膨胀像果冻。

- **令牌与材质**（`theme.json`、`ui/atmosphere.ts`、`ui/glass/tokens.ts`）：浅 `#ffffff` 内容 / `#f3f4f6` 侧栏 / `#f6f7f9` 规格带，深 `#141417` / `#1a1a1e` / `#1d1d21` 实色分层；单一蓝色强调 `signal`（浅 `#0071e3` / 深 `#3395ff`），墨底主按钮 `primary`（深色自动反转白底墨字）；去掉紫橙光晕与内容卡玻璃，状态语义收敛为蓝=进行中、琥珀=审批、绿=完成、红=失败。
- **基础组件**：`BotAvatar` 显式宽高修复换行错位（柔和身份色淡底 + 首字，去掉右下角小点与 `ring-1`）；`GlassButton` 改实色 + `active:scale-[0.97]`，禁用态改 `bg-secondary text-muted-foreground`（不再深灰底白字）；`StatusBadge` 改淡色胶囊 + 同色点 + 显式文字色；`Kbd`、`ProgressLine`（3px 蓝填充）同步精简。
- **各视图**：侧栏单行导航 + 淡蓝选中（`bg-selected` + 蓝图标），去掉 `BaseButton` 的 `selected` 属性消除高亮残留；任务列表状态图标固定 18px 槽对齐、行尾只留用时；详情规格带收进圆角浅灰块，审批卡改琥珀淡底 + 右对齐「拒绝 / 批准」；「此刻」活跃区只放 `needs_approval / running / queued`（失败任务不再混进「在推进」，改入下方「最近结果」）；蜂巢、自动化、治理、快捷派活、命令面板、新建表单、助手市场统一实色卡片与蓝强调。
- **蜂巢几何修复**（`features/hive.tsx`）：原先固定宽 `TOTAL_W` 的行容器在 `items-center` 父级里再加 `marginLeft`，margin 被计入居中导致实际水平偏移折半（41pt 而非 82pt），相邻六边形内部互叠 41pt、后画的格子盖住小助蓝框；改为「固定宽外层 + 内层 marginLeft」后行心严格落在上一行缝隙中点，六边形只共享边不再重叠。
- **验证**：`nsh check` 0 错；`nsh test` **48/48**；浅 / 深色实机逐屏截图验收：`screenshot-v30-tasks.png`、`screenshot-v30-hive.png`、`screenshot-v30-now.png`、`screenshot-v30-dark-tasks.png`、`screenshot-v30-dark-hive.png`。

## 设计档案（v14–v17：墨 × 米纸 × 松绿 × 衬线，已被 v18 取代）

> 下面三小节是 v14–v17 的历史设计记录，**当前界面按 v23（此刻工作台：协作时间线 + Liquid Glass 导航层 + 可中断弹簧）**；交互表与动效清单仍在用，v18 节保留为上一版记录。

**v12 定了两块色面（墨色侧栏 + 米纸工作区）和「界面无衬线、文档用衬线」；v13 对标 Linear / Things 3 / Raycast / Claude Code 的成熟桌面产品，把骨架补成真正有结构的工具（短号、规格带、活动时间线、命令预览、结果纸卡、失败重试、命令面板）；v14 不加控件，把已有的面做成有材质、有光、有手感的界面——纸有窗光和纤维，墨侧栏有漆面高光，选中的是一枚会滑动的象牙签，出现 / 切换 / 按下都有方向、有重量、不弹跳。**

- **两块色面**（v12 定，v14 加材质）：侧栏恒为墨色（`bg-sidebar` 浅 `#191714` / 深 `#080706`），选中的视图 / 助手是一张**象牙签**（`bg-sidebar-active`，v14 起是在导航间滑动的一枚标签，见「材质层」）；右侧列表列（388pt）与详情栏共享米纸（浅 `#f3eee3` / 深 `#100e0c`），只隔一条 `border-s`。纸面上抬起的白纸：**派活卡、选中任务行、审批卡、结果卡**（`border + bg-card + shadow-sm`）。
- **材质层**（v14，`ui/atmosphere.ts` + `ui/progress.tsx`）：
  - **纸面**：工作区根与手机根各压一层 `pointerEvents: "none"` 的绝对定位纸面——左上窗光 `radial-gradient(circle at 6% 0%, …)` + 右下暖影 `radial-gradient(circle at 100% 110%, …)` + 两道垂直的 `repeating-linear-gradient` 1px 纤维（浅色 0.014 / 0.009，深色压到 0.008 / 0.005，只留暖光与右下松绿反光）。内容都在 `relative` 正常流里，纸面不挡点击。
  - **墨侧栏**：`SIDEBAR_SHEEN`（左上暖光 + 纵向渐暗）+ 右缘 1px `SIDEBAR_EDGE` 高光线；导航 / 助手 / 页脚之间是从亮到灭的细线。
  - **象牙签**：绝对定位在导航列表下的一枚 `bg-sidebar-active` 圆角条（顶高光 + 投影），`NAV_PITCH = 34`，`navIndex()` 随选中视图变化，`createAnimatedValue` 用 `SETTLE` 贝塞尔 320ms 滑到新位置；只看某个 bot 时导航没有选中项，标签淡出（`tagOpacity → 0`）。
  - **方印与头像**：方印是象牙漆面 `linear-gradient(154deg, #fdf9ef 0%, #f1e9d7 52%, #e0d2b6 100%)` + 顶内高光 + 底内暗边 + 双外阴影（`tone="adaptive"` 时改 `bg-foreground`）；头像叠一层 154° 釉面高光 + `inset 0 1px 0` 顶光。
  - **进度线**（`ProgressLine`）：2pt 轨道 + `scale` 填充，填充顶部 30% 白高光；`live`（进行中 / 排队）时一条 80pt 斜向柔光在轨道里循环扫过（1900ms，`translateX -90 → 430`）。
  - **墨上色**：侧栏恒深，不能复用会随主题翻深色的 `approval / failed / running`；`theme.json` 另开 `sidebar-warn #e3a948` / `sidebar-danger #ef8a80` / `sidebar-running #86aee0`（两套主题同值）——「待批准」计数与导航图标、小码「Claude Code 未登录」、等待 / 执行 / 离线状态点（外圈 15% 光晕 + 内点）在墨上直接可读。
- **配色**（沿用 v12）：松绿 `#1f5b47` / `#63b28f` 是唯一行动色（主按钮、进度线、sparkles、焦点）；琥珀只给审批，红只给失败 / 拒绝 / 离线；`running` 靛蓝；5 个身份色陶土 / 石青 / 苔绿 / 赭石 / 紫檀。**等宽**（`ui/type.ts` 的 `MONO`）只给机器的东西：任务短号、步骤时间与小注、终端命令、服务地址。
- **文档条**（新增，`features/inspector.tsx`）：详情顶部 60pt 与列表列头等高——左侧等宽 `BF-B92F` · `07:22 创建`，下面是正文；列表列头（衬线标题 + 计数 + 搜索 + 刷新）和详情文档条在同一水平线上，两栏像一份文件的对开页。
- **规格带**（新增）：衬线标题下面是一条上 hairline + 四格 `用时 / 进度 / TOKENS / 费用`（10.5 标签 + 14 等宽数字），底边直接就是 2px 进度线（完成 = 整条松绿，进行中 = 左半）。取代 v11 的统计卡和 v12 的散装一行 meta。
- **活动时间线**（v13 升级，v14 加点与入场）：每步右边是等宽 `HH:mm` + 状态（完成 / 执行中 / 等你批准 / 失败…）；`claude_code` 步下有一行等宽小注 `可改文件、跑命令 · /绝对路径`；等你批准的是琥珀光环 + 实点，执行中的点带 `animate-ping` 光晕；每步按索引错峰（28ms / 步，最多 8 步）自下 5pt 淡入。
- **审批卡**（升级）：左侧 3px 琥珀条的白纸卡；动作标题 +（若会跑本机命令）一块等宽的终端预览 `$ claude -p "…" --output-format json --dangerously-skip-permissions` + `cwd /路径`，像 Claude Code / Cursor 的权限提示一样把要执行的东西摊开；分隔线之下是提示 + 右对齐「拒绝」ghost / 松绿「批准」/ `⌘⏎`。
- **结果卡**（升级）：白纸卡——头部「结果」+「复制」（`Clipboard.writeText`，按钮短暂变「已复制」）→ 衬线 15 / 1.9 正文 → 底部落款「由 小码 生成 · 19:28」+ tokens。
- **失败区**（升级）：2px 红竖线 + 原因；错误里提到登录时补一条 `terminal` 图标的提示「在终端运行 claude 并 /login 后，再派一次这个任务」；下面是「再派一次」（真实 `POST /dispatch` 把原标题重新交给 Router）+ 说明。
- **列表行**（细化）：右侧两行——用时 + 等宽短号 `BF-1CC4`；标题不再对已完成任务发灰（只有摘要弱化）；失败摘要用红；右键菜单给失败任务加「再派一次」。分组头仍是「小标签 + 细线 + 计数」（待批准组琥珀）。
- **侧栏**（v13 补全，v14 加材质）：品牌条下常驻一行「搜索任务 ⌘F」（点了聚焦列头搜索框，Linear 侧栏的 Search 位）；底部两行连接页脚——状态点（外圈 14pt 同色光晕）+「已连接 superdesk」/ `127.0.0.1:8788`（等宽），右端一枚 `⌘K` 键帽也是命令面板入口，按下缩到 0.94。
- **命令面板**（新增，`features/palette.tsx`）：`⌘K` 打开，Dialog 浮在顶部（`mx-auto mt-[92px] w-[520px]`），输入框 + 三组命令——**动作**（派活… ⇧⌘K / 搜索任务… ⌘F / 新建 bot… / 对已结束任务「再派一次…」）、**视图**（全部 / 待批准 / 进行中 / 已结束 + 计数 + ⌘1–4）、**助手**（只看某位 bot + 他手上的任务数，色点代替图标）。输入即过滤，⏎ 执行第一项，Esc / 点背景关闭；所有命令调用 store 里同一套函数。
- **衬线只给文档**：`SERIF`（New York + Songti SC / STSong）。列表列标题 22、详情标题 26 / 1.32 / 最多 3 行（`numberOfLines: 3`）、结果正文 15 / 1.9、空态与新建 bot 标题 18–19；其余全系统无衬线。
- **动效**（v14，`ui/motion.ts`）：一套 `SETTLE = [0.22, 1, 0.36, 1]`（快起、长收、不过冲，`Easing.bezier(0.22, 1, 0.36, 1)` 同值）；`enterSpec(delay, distance, duration)` 生成「8–12pt 位移 + 0→1 不透明度」的入场，`riseIn()` / `dropIn()` / `detailSpec()` / `waveDelay(index, step, max)` 是它的预设。原则：**入场有方向（内容向上、浮层向下）、切换有因果（换任务才重播，首次挂载不播）、按压缩放 0.94–0.98 不位移、循环动效只给「此刻真的在动」的东西**（进行中光晕、进度线柔光、忙的头像）。逐项清单见下表。

## 交互

命令只定义一次（`features/commands.ts` 与 store 的动作），菜单栏、快捷键、右键菜单调用同一个函数：

| 入口 | 行为 |
| --- | --- |
| 菜单栏「任务」 | 快捷派活… ⇧⌘Space ・ 命令面板… ⌘K ・ 派活… ⇧⌘K ・ 搜索任务… ⌘F ・ 批准当前任务 ⌘⏎ ・ 拒绝当前任务 ⌘⌫（按当前任务状态自动置灰） |
| 菜单栏「蜂巢」 | 打开蜂巢 ・ 打开自动化 ・ 回到任务工作区 ・ 助手市场… ・ 派活给小助（自动分工）… ・ 派活给某位专员…（带点名聚焦派活卡） |
| 菜单栏「视图」 | 全部/待批准/进行中/已结束 ⌘1–4（带勾选）・ 只看 Bot 子菜单（自动回到任务工作区） |
| 快捷键 | 同上，`keymap.bind`（⇧⌘Space 快捷派活，⌘K 开关命令面板，⇧⌘K 聚焦派活，⌘F 聚焦搜索，⌘1–4 切视图，⌘⏎ / ⌘⌫ 批准 / 拒绝当前） |
| 全局快捷键 / 托盘 | `⇧⌘Space` 在任何 App 里唤起快捷派活（先唤回主窗口）；菜单栏托盘图标显示待批 / 在飞数量，菜单含快捷派活 / 打开主窗口 / 新建专员 / 退出；关窗不退出（`quitMode: explicit`） |
| 命令面板 ⌘K | 浮层 + 搜索输入；三组命令实时过滤（动作：快捷派活… / 派活… / 搜索任务… / 新建 bot… / 助手市场…；视图：全部 / 待批准 / 进行中 / 已结束 + 蜂巢 + 自动化 + 计数；助手：只看 X + 点名派活给 X…）；⏎ 执行第一项；Esc / 点背景关闭；入口还有侧栏页脚和空态键帽 |
| 侧栏「蜂巢」 | 切到蜂巢视图（专员蜂窝）；显示在飞 / 待批摘要与待批数字徽章；点任务视图或助手行回到任务工作区 |
| 侧栏「自动化」 | 切到自动化视图（`nav-automations`）：一句话建定时任务、立即跑一次 / 暂停 / 删除；有定时时显示条数 |
| 助手市场（侧栏 store 图标 / 蜂巢顶部 / 命令面板） | 打开 `MarketPanel`：助手团 / 单个助手一键添加进蜂巢；装好标「已在蜂巢」 |
| 蜂巢档案「编辑设置」 | 自建专员才显示：打开同一张表单（预填），保存走 `PATCH /bots/:id`；「长期规矩」每条可 × 删 |
| 派活卡「预计分工 / 点名 / 特殊行」 | 多步 / 并行任务滑出 `/route` 分工条；「点名」展开专员胶囊，选中生成「点名交给 X ×」，派活带 `botId`；「以后……」/「每天早上 9 点……」收成一行（规矩 / 定时自动化），按钮变「记下」/「建自动化」；和正在跑的任务很像时给查重提示 |
| 快捷派活（手机头部 ⚡） | 同一块 QuickPanel：大输入 + 实时分工 + 起手式 + 最近派过；⏎ 派活带 `source:"botfloor-quick"` |
| 列头搜索 | 按标题 / 结果 / 失败原因 / 步骤 / 助手名 / 待批准动作实时过滤；有查询时标题旁显示「N 个结果」，× 清空；搜不到给空状态 |
| 列头刷新 | 立刻重新拉一次 /board、/bots、/coders |
| 结果卡「复制」 | `Clipboard.writeText(finalText)`，成功后按钮短暂变「已复制」；需要 `capabilities.clipboard` |
| 失败任务「再派一次」 | 把原任务标题重新 `POST /dispatch`，新任务选中；旧失败记录留在列表 |
| 右键任务行 | 原生上下文菜单：批准 / 拒绝（待批准）・ 再派一次（失败）・ 查看详情 |
| 侧栏底部 | 两行连接页脚：状态点 + 「已连接 / 正在连接… / 未连接 superdesk」+ `127.0.0.1:8788`；右端 ⌘K 键帽开命令面板 |
| 离线横幅 | 主区顶部一条：wifi-off 图标 +「未连接 superdesk（地址）」+ 重试 |

动效清单（v14 建立，v19 / v20 增补见上文；「减动效」列：`createMotion` / `createAnimatedValue` 自动遵守系统「减弱动态效果」，CSS 过渡另用 `motion-reduce:` 关掉缩放）：

| 变化 | 手段 | 减动效 |
| --- | --- | --- |
| 任务行进场 / 筛选重排 | `TaskRow`：`createMotion({ enter: enterSpec(waveDelay(index, 34), 6, 380) })`，整行 `translateY 6→0` + fade | 自动 |
| 时间线步骤 / 手机卡片 | 同上，步距 28ms / 30ms，位移 5pt / 6pt | 自动 |
| 详情切任务 | 正文容器 `detailSpec()`（12pt 上升 + fade，420ms）+ `scrollTo({ y: 0 })`，按 `task().id` 触发 | 自动 |
| 审批卡 / 结果卡 / 失败区 / 空态 / 离线横幅 | `riseIn({ distance: 10, duration: 360–400 })`；横幅 `dropIn({ distance: 10, duration: 320 })` | 自动 |
| 复制成功 | `copyPop`：`scale [1, 1.07, 1]`，280ms | 自动 |
| 进度线推进 | `scale-x` + `transition-transform duration-500` + `cubic-bezier(SETTLE)` | 仅属性过渡 |
| 进度线「在干活」 | `Sheen`：80pt 斜向白条 1900ms 无限循环（`live` 时挂载） | 自动 |
| 侧栏选中药丸 | v19 起 `tagY.spring(idx × 34, { stiffness: 380, damping: 30, mass: 0.9 })`；`tagOpacity` 180 / 140ms | 自动 |
| 侧栏导航 / ⌘K / 清除筛选 chip | `active:scale-[0.98]` / `[0.94]` / `[0.96]`，`transition-[background-color,transform] 150ms` | `motion-reduce:active:scale-100` |
| 按钮 / 图标按钮 | `active:scale-[0.97]` / `[0.94]`，`transition-[transform,background-color,border-color,color,box-shadow] 150ms`，`ease-out` 再叠内联 `cubic-bezier(0.22,1,0.36,1)`；主按钮 `hover:shadow-md`，次按钮 hover 换 `bg-accent` | 同上 |
| 搜索框 / 派活卡聚焦 | v19 起聚焦描边由 `Input` 自己画（`ring` = 信号橙），外层卡片只保留 `shadow-sm / shadow-md` + `duration-200`，避免双层橙框 | 纯颜色，保留 |
| 派活发送键与预判行 | 草稿空→非空时 `SendButton` 弹入（`scale .92→1`、2pt、220ms）；`RouteHint` 预判 bot 变了时 `swap`（3pt + fade，240ms） | 自动 |
| 列表标题 | `titleM` 在标题真的变了时重播（5pt 下落 + fade，280ms），首次挂载不播 | 自动 |
| 右键菜单 | `popupStartingClass="opacity-0 -translate-y-1 scale-[0.97]"` + `origin-top-left`，`duration-150` 展开；关闭 `opacity-0 scale-[0.97]` | 无（系统菜单） |
| 命令面板 / 新建 bot | `Dialog animation="fade"` + 模糊遮罩；v19 起内容用 `SNAP` 340ms（面板 -12pt / 0.965，表单 +12pt / 0.955 → 1） | 自动 |
| 手机标签下划线 | `origin-left` + `scale-x-0/100`，`transition-transform 200ms` + SETTLE | 仅属性过渡 |
| bot 头像 | 忙 `breathe`（循环）/ 失败 `headShake`（一次） | 自动 |
| 状态点 | 进行中 `animate-ping` 光晕 + 实点；等待审批的节点琥珀光环 + 实点 | 颜色保留 |

## 设计系统

`theme.json` 两套值（v20 墨与信号 · 可读性收口），界面没有裸 hex：浅色 `background #f2f0eb`、`foreground #131316`、`muted-foreground #58554f`、`faint #655f57`、墨主色 `primary #17171a`、信号橙 `signal #ff5a1f` + 浅底小字 `signal-ink #b93d0a`、`signal-foreground #17171a`、`ring #ff5a1f`、侧栏 `sidebar #e8e6df` + 墨药丸 `sidebar-active #17171a`；深色 `background #0e0e10`、`muted-foreground #c2bdb4`、`faint #9c968c`、`primary #f3f1ec`、`signal #ff7a45` + `signal-ink #ff8a4c`、`signal-foreground #141416`、`raised #2f2f35`。状态 `running #ff5a1f / approval #a8650a / done #187a4f / failed #d92d20 / idle #655f57`（深色各自提亮）。所有关键文字 / 背景组合都 ≥ 4.5:1，完整对照表见上面「v20：可读性收口」。令牌：`background / foreground / card / popover / primary / primary-foreground / secondary / muted / muted-foreground / faint / border / input / ring / accent / selected / destructive / raised / signal / signal-foreground / signal-ink / sidebar / sidebar-foreground / sidebar-border / sidebar-muted-foreground / sidebar-active / sidebar-active-foreground / sidebar-warn / sidebar-danger / sidebar-running / running / approval / failed / done / idle / chart-1…5`。

- `ui/type.ts` — `MONO` 字族与 `EYEBROW` 小标题类（v19 收到 `text-[10.5px] font-semibold text-faint`；标题一律系统无衬线半粗 + 负字距）。
- `ui/icon.tsx` — 24 个单色 SVG（v16 新增 `hexagon` / `zap`，v17 新增 `store`），`tint-*` 从主题取色（侧栏里用 `tint-sidebar-muted-foreground` / `tint-sidebar-active-foreground`）。
- `ui/kbd.tsx` — `Kbd` 键帽（19pt 高，`rounded-[5px]`，`border-border bg-card` + `0 1px 0` 底沿；`tone="ink"` 给浅灰侧栏上的 `⌘F` / `⌘K`（`border-sidebar-border bg-card/75`），`tone="solid"` 给墨色按钮里的快捷键（v19））。
- `ui/button.tsx` — `Button` 4 语义 × 4 尺寸（`xs 24 / sm 28 / md 32 / lg 36`，圆角 `6/7/8/9px`；primary = 墨底 `bg-primary text-primary-foreground` + `shadow-sm`，hover 上浮 1px 抬影、按下落回缩 0.97；带 `testID`）；`IconButton` 24 / 28，必带 `accessibilityLabel`，图标 `group-hover:scale-110`。
- `ui/badge.tsx` — `StatusBadge` = 6px 色点 + 11.5 文字。
- `ui/avatar.tsx` — 平涂圆脸（24 / 28 / 36），`surface="paper" | "ink"`（ink = 整块身份色 + 恒白内联五官 + 顶光，给侧栏名册）；`ui/brand.tsx` — 墨色渐变方印 `B` + 右上 4px 信号橙点（`tone="adaptive"` 时改 `bg-foreground text-background` 给手机顶栏随主题翻转）。
- `ui/atmosphere.ts` — 内容面 `SURFACE_LIGHT / SURFACE_DARK`（暖骨白 + 88pt 坐标格 / 近黑 + 白网格，`surfaceAtmosphere()` 按 `colorScheme()` 取）、侧栏顶光 `sidebarSheen()`、统一缓动 `SETTLE` 与更利落的弹层缓动 `SNAP`、`SHADOW_RAISED` / `SHADOW_FLOAT`。
- `ui/motion.ts` — `enterSpec / riseIn / dropIn / detailSpec / waveDelay`（入场 motion 与错峰 token）。
- `ui/progress.tsx` — `ProgressLine`（2pt 轨道 + `scale` 填充 `bg-signal` + `live` 时循环柔光）+ `Spinner`（信号橙弧线的 900ms 无限转圈，进行中状态用）。
- `features/toolbar.tsx` — 列表列头（22pt 半粗 `tracking-[-0.03em]` 标题 + 等宽计数 + 圆角搜索框 + 按下会转一圈的刷新按钮），标题换任务时重播。
- `features/palette.tsx` — ⌘K 命令面板（动作 / 视图 / 助手三组，输入过滤，⏎ 第一项；新增快捷派活、蜂巢视图、点名派活；模糊遮罩 + 内容 280ms 弹入）。
- `features/composer.tsx` — 派活卡（聚焦主色描边 + 轻投影，预判行嵌在卡内；多步 / 并行时滑出「预计分工」；行尾「点名」展开专员名单，选中生成点名胶囊；发送键弹入、预判行随 bot 切换重播）。
- `features/hive.tsx` — 蜂巢视图：三角 + 矩形拼的六边形蜂窝（`HexOuter` / `HexInner` / `HexFrame`，描边状态色 + 身份色淡光）、`combRows` 咬合排布、`HiveHeader` 汇总（含「助手市场」）、`HiveAside`「此刻的蜂巢」/ 专员档案（skills / tools / trust / 助手设置 / 长期规矩 / stats / 派活 / 编辑设置）。
- `features/quick.tsx` — 快捷派活浮层：大输入、点名胶囊、`PlanLine` 实时分工（v17：规矩 / 定时自动化特殊行 + 查重提示）、`TemplateChips` 起手式、`RecentRow` 最近派过；`openQuick` / `submitQuick` 在 store。
- `features/automations.tsx` — 自动化视图：一句话建自动化输入 + 建前预览（`automation-preview`）+ 列表卡片（`AutoCard`：排期 / 交给谁 / 下次 / 上次、立即跑一次 / 暂停启用 / 删除）+ 空态。
- `features/market.tsx` — 助手市场浮层（`MarketPanel`）：分段标签（助手团 / 单个助手）+ 搜索 + 双列卡片（助手团成员逐行、单个助手）+ 自己建一个入口。
- `features/store.ts` — 翻译（含步骤时间/小注、审批命令、`buildSessions` 多段会话派生、`translator` 归属）+ signals（`query` / `paletteOpen` / `detailMode` / `view: tasks | hive | automations` / `hiveData` / `hiveFocus` / `routePlan` / `targetBotId` / `quick*` / `templates` / `recentAsks` / `botEditingId` / `botDraftAgent·Effort·Workspace` / `market*` / `automation*` 等）+ 轮询（并行拉 board/bots/coders/hive/suggestions/automations）+ `hiveBotList` / `hiveSummary` 本地兜底 + `previewRouteSoon` / `previewQuickSoon` / `submitQuick` / `openHive` / `openTaskFromHive` / `openBotForm` / `submitBot`（新建或 PATCH）/ `openMarket` / `installMarketItem` / `removeBotRule` / `createAutomation` / `runAutomationNow` / `toggleAutomation` / `removeAutomation` / `summaryOf` / `taskCode` / `formatClock` / `redispatch` + 真实动作。
- `features/session.tsx` — 会话模式（`ModeSwitch` 弹簧滑块、「文档 / 会话」切换；参与者行、派活气泡、专员 / 小码 / 小操会话卡、`ApprovalInline` 就地审批、小助 `ReplyCard`、`PendingBlock`、`FailureBlock`、`copied` / `copyText`）。
- `features/phone.tsx` — 手机端版式（列表 / 详情 / 底部派活栏；22pt 半粗详情标题、内容面环境光、`ProgressLine`、弹入标签下划线；详情里的「文档 / 会话」切换）。

## 目录

```
App.tsx            壳层：Root（轮询 + 平台切换）/ DesktopApp（坐标格画布 + 浅灰侧栏 232 + 视图切换 ViewStage 入场：任务（列表列 388｜详情）或蜂巢或自动化；托盘 + 全局快捷键 ⇧⌘Space + quitMode explicit）；挂 QuickPanel / BotForm / Palette / MarketPanel
App.test.tsx       48 个测试（桌面 41 + 手机 7，全部走 network 桩；v16 加：蜂巢入口/专员档案/档案点名派活、⇧⌘Space 快捷派活 + 起手式 + /route 分工 + ⏎ 派活、派活卡多步分工 + 点名 + botId、新建专员 skills + 蜂巢档案、蜂巢点任务回任务工作区、手机快捷派活；v17 加：档案助手设置 + 长期规矩删改 + PATCH 编辑、助手市场装内容团 + 组长可以调用、市场分段/搜索/自己建一个、自动化建前预览 + 建/暂停/立即跑/删 + 听不出时间报错、快捷派活规矩/自动化提示与派活、派活卡特殊行 + 查重、新建专员 agent/effort/quota/workspace、@小翻 点名、命令面板自动化/助手市场、手机特殊提示）
theme.json         设计令牌（v20 墨与信号 · 可读性收口：骨白 + 墨 primary + 信号橙 signal + 墨药丸侧栏，浅 / 深；含 raised / signal / signal-foreground / signal-ink / sidebar-warn / danger / running）
nsh.json           应用元数据、首窗口（titleBar hidden 52）、capabilities（network / windows / application / clipboard）
ui/                type / icon / kbd / button / badge / avatar / brand / atmosphere（88pt 坐标格画布、侧栏顶光、SETTLE/SNAP）/ motion（入场 token）/ progress（进度线 + 柔光 + Spinner）
features/          api / store / toolbar / composer / sidebar / task-list / inspector / palette / commands / session / phone / bot-form / hive（v16 蜂巢）/ quick（v16 快捷派活）/ automations（v17 定时任务）/ market（v17 助手市场）
screenshot-v14-light.png         桌面浅色整窗（窗光纸纹 + 象牙签 + 待批准琥珀色 + 审批卡）
screenshot-v14-dark.png          桌面深色整窗
screenshot-v14-palette.png       ⌘K 命令面板（浅色，模糊遮罩 + 弹入）
screenshot-v14-palette-dark.png  命令面板（深色）
screenshot-v14-result.png        结果纸卡（衬线正文 + 复制 + 落款）
screenshot-v15-session.png       会话模式（多专员任务：小助 → 小研 / 小墨，参与者行 + 派活气泡 + 小研独立会话卡）
screenshot-v15-session-reply.png 会话模式下半（小墨成稿卡 + 小助汇总回复卡 + 底部说明）
screenshot-v15-approval.png      会话模式里小操挂起的一步：本机操作时间线 + 卡内「需要你批准」拒绝/批准
screenshot-v15-approved.png      就地批准之后：已批准 · Mac · 等了 19s + 小助回复「已在 Mac 上完成操作。」
phone-list-light.png  phone-list-dark.png                手机列表
phone-detail-light.png  phone-detail-dark.png            手机详情
phone-session.png                                        手机会话模式（深色：参与者换行 + 派活气泡 + 小研/小墨独立会话卡）
screenshot-v16-hive.png           蜂巢（浅色）：小研/小墨/小操/小助/小码/小翻/小译/新建专员蜂窝 + 此刻的蜂巢
screenshot-v16-detail.png         蜂巢选中「小翻」：身份色描边 + 专员档案（本事 / 工具 / trust / 统计 / 派活给 小翻）
screenshot-v16-quick.png          ⇧⌘Space 快捷派活：一句话 + 实时分工（小研 › 小墨 · 无需批准）
screenshot-v16-composer.png       派活卡点名小翻：点名胶囊 + 按点名的来 + 换人
screenshot-v17-hive-profile.png   蜂巢档案（小翻）：助手设置（职责 / 智能体 · 推理 / 额度 / 工作区）+ 长期规矩 1 条
screenshot-v17-hive-newbot.png    蜂巢装了内容团 + 新建的「小测」：档案显示 Claude Code · 推理高 + 工作区路径
screenshot-v17-market.png         助手市场（助手团分段）：分段标签 + 搜索 + 双列助手团卡（成员逐行带职责，底部小助带队分活 / 已在蜂巢 / 添加）
screenshot-v17-market-single.png  助手市场（单个助手分段）：双列单卡（头像 + 名字 + 角色 + tagline + 添加）
screenshot-v17-automations.png    自动化视图：一句话建前预览（做什么 / 运行时间 / 交给谁）+ 定时任务卡片（每天 09:00 · 小助自动分工 · 下次 · 立即跑一次/暂停/删除）
screenshot-v17-automation-run.png 立即跑一次之后：跳回任务工作区并选中新任务（小墨产出）
screenshot-v17-quick-rule.png     快捷派活说「以后……」：长期规矩提示 + 按钮变「记下」
screenshot-v17-quick-automate.png 快捷派活说「每天早上 9 点……」：定时自动化提示 + 按钮变「建自动化」
screenshot-v17-quick-dup.png      快捷派活查重：和正在跑的「…」很像 · 可能重复开工
screenshot-v17-composer-dup.png   派活卡查重提示（单行预判 + 琥珀提示）
screenshot-v17-bot-new.png        新建 bot 表单（Mira 版式）：身份卡 + 它帮你做什么 + 两列设置卡（智能体 / 推理强度 / 额度来源｜工作区）+ 底部去助手市场挑现成的
screenshot-v18-light.png          桌面浅色（v18 原生感）：浅灰侧栏 + 白签 + 近白工作区 + 规格卡 + 蓝色主按钮
screenshot-v18-dark.png           桌面深色（v18）：#1c1c1e 底 + #2c2c2e 卡 + 系统蓝 + 琥珀审批卡
screenshot-v18-hive.png           蜂巢（v18）：选中格实心蓝、待批琥珀描边、右侧 LIVE 列表
screenshot-v18-dark-hive.png      蜂巢（深色，v18）
screenshot-v18-automations.png    自动化视图（v18）
screenshot-v18-market.png         助手市场（v18）：分段 + 搜索 + 双列 344 宽助手团卡
screenshot-v18-bot-new.png        新建 bot 表单（v18）：身份卡 + 两列设置卡 + 蓝色「创建」
screenshot-v18-composer.png       派活卡预判状态（v18）：主色描边 + 蓝色「派活」+ 大概交给 小墨
screenshot-v18-palette.png        命令面板（v18）
screenshot-v18-quick.png          快捷派活（v18）：空草稿分工条改为纯说明文字
screenshot-v18-session.png        会话模式（v18）：灰气泡 + 白卡 + 卡内琥珀审批框
screenshot-v19-light.png          桌面浅色（v19 墨与信号）：骨白坐标格 + 墨药丸侧栏 + 墨按钮 + 信号橙选中条 / 进度线
screenshot-v19-dark.png           桌面深色（v19）：#0e0e10 底 + 墨色翻成骨白（白药丸 / 白按钮）+ 信号橙进度
screenshot-v19-hive.png           蜂巢（v19）：小助墨色实心格、选中格信号橙描边、墨块「新建专员」
screenshot-v19-dark-hive.png      蜂巢（深色，v19）：小助翻成骨白实心格 + 信号橙状态
screenshot-v19-automations.png    自动化视图（v19）：信号橙刻度 eyebrow + 墨块图标 + 墨按钮「立即跑一次」
screenshot-v19-market.png         助手市场（v19）：墨色分段选中 + 白卡 + 信号橙「组长」徽章
screenshot-v19-bot-new.png        新建 bot 表单（v19）：墨色单选芯片 + 大圆角弹层
screenshot-v19-composer.png       派活卡预判（v19）：墨「建自动化」+ 信号橙时钟图标 + 点名胶囊
screenshot-v19-palette.png        命令面板（v19）：顶部 2px 信号橙条 + 方块刻度分组头
screenshot-v19-quick.png          快捷派活（v19）：信号橙顶条 + 墨色「记下」+ 单层聚焦描边
screenshot-v19-dark-quick.png     快捷派活（深色，v19）
screenshot-v19-session.png        会话模式（v19）：文档 / 会话弹簧滑块 + 会话卡
screenshot-v20-light.png          桌面浅色（v20）：对比度收口后的任务工作区（弱文字 / 徽章 / 状态色全部达标）
screenshot-v20-dark.png           桌面深色（v20）：#0e0e10 底 + 骨白药丸 + 墨字橙徽章 + 抬高一级的选中行
screenshot-v20-hive.png           蜂巢（v20）：静态刻度退墨、信号橙只留选中与在动
screenshot-v20-dark-hive.png      蜂巢（深色，v20）
screenshot-v20-quick.png          快捷派活（v20）：去掉装饰橙条、浅底图标改深橙
screenshot-v20-automations.png    自动化（v20）
screenshot-v20-palette.png        命令面板（v20）：顶部改细发丝线 + 墨色刻度
screenshot-v20-bot-new.png        新建 bot 表单（v20）
screenshot-v20-session.png        会话模式（v20）
screenshot-v21-governance.png    治理面板（v21）：工具网关 L0-L3 + 记忆分层 + append-only 行为记录（真实数据）
screenshot-v21-main.png           桌面浅色（v21）：侧栏新增「治理」入口
screenshot-v22-main.png           桌面浅色（v22）：冷灰白纸面 + 单色字标头像 + 无阴影细线 + 拉开字阶
screenshot-v22-governance.png     治理面板（v22）：去卡片堆叠、细线分区
screenshot-v22-hive.png           蜂巢（v22）：字标头像取代圆脸，六边形去阴影
screenshot-v22-session.png        会话模式（v22）：时间线去卡片、正文放大
screenshot-v22-dark-main.png      桌面深色（v22）：#0c0c0e 底 + #161619 卡 + 细线
screenshot-v22-dark-governance.png 治理面板（深色，v22）
screenshot-v23-now-empty.png     此刻（v23）：无活跃任务时的诚实空态 + 刚刚完成窄条 + 常驻输入
screenshot-v23-now-live.png      此刻（v23）：活跃任务时间线 + 审批卡内联浮现 + 侧栏计数同步
screenshot-v23-tasks.png         任务工作区（v23）：侧栏 Liquid Glass + 此刻入口排第一
screenshot-v23-dark-now.png      此刻（深色，v23）：玻璃侧栏透出桌面
screenshot-v24-tasks.png         任务工作区（v24）：token 化字阶/圆角 + 侧栏去渐变
screenshot-v24-now.png           此刻（v24）：玻璃顶栏与输入去叠底，材质干净
screenshot-v24-dark-now.png      此刻（深色，v24）：语义色 + 统一字阶
screenshot-v25-tasks.png         任务工作区（v25）：详情标题降档 + 圆形头像 + 侧栏去 IP
screenshot-v25-now.png           此刻（v25）：输入栏去图标/降高度/收圆角
screenshot-v25-dark-now.png      此刻（深色，v25）：圆形头像 + 干净玻璃输入栏
screenshot-v26-tasks.png         任务工作区（v26）：全量玻璃化，纯色底（对比基线）
screenshot-v26-now.png           此刻（v26）：玻璃组件库，纯色底几乎看不出折射
screenshot-v26-dark-now.png      此刻（深色，v26）：纯色底玻璃
screenshot-v27-tasks.png         任务工作区（v27）：可折射氛围底 + 玻璃，材质层次可辨
screenshot-v27-now.png           此刻（v27）：冷暖光晕让玻璃透光可见
screenshot-v27-dark-now.png      此刻（深色，v27）：深色氛围底解决扁平感
screenshot-v28-tasks.png         任务工作区（v28）：去选中轨，玻璃底+字重表达选中
```

截图方式：桌面窗口用 Swift CoreGraphics 取窗口 ID 再 `screencapture -x -l <id>`（带窗框/圆角/阴影；直接 `screencapture` 在这台 Mac Mini 上是全黑）；无窗框的界面状态用 `printf '…app.screenshot("/tmp/x.png")…' | nsh test --attach`；手机用 `xcrun simctl io booted screenshot`。切外观：`nsh.json` 顶层 `"appearance": "light" | "dark" | "system"`（`nsh run` 启动时读取；临时改成 `dark`、重启宿主、截完图还原，别提交）；模拟器 `xcrun simctl ui booted appearance dark|light`。

## 踩过的坑

1. **props 不能拆开读**：`function X({ bot })` 只读一次、不跟随变化；用 `props.bot` 在用到的地方读。
2. **动画是命令式副作用**：`motion.play()` 要放 `effect(() => …)` 里才会跟随状态。
3. **`classList` 的值要布尔**；动态 class 用模板字符串即可。
4. **`Input`、`TitleBar` 从 `nsh/base` 导入**；`numberOfLines` 是 style 键。
5. **滚动用 `<Scroll>`**；Tailwind 的 `overflow-auto` 在 NSH 里未知。
6. **测试 `toContain` 是精确匹配**；`press` 选择器必须只命中一个：按钮 `role:button[名字]`、菜单项 `role:menuitem[名字]`、行用 `testID`。
7. **`nsh run` 改了代码不会立刻换界面**：开发宿主只提示 "Update ready"，要重启进程才是新构建。
8. **`ContextMenu` 在 headless 测试里**用 `app.press("role:menuitem[批准]")` 点，别用 `chooseMenuItem`。
9. **`capabilities` 一旦声明就是白名单**：网络主机、`windows: true`（`<Window>`）、`application: true`（主窗口/菜单）都要列；漏了 `windows` 会直接抛 "windows of the app's own are not granted"。
10. **`nsh/test` 的 `open(..., { network })` 是测真实 HTTP 契约的正路**：按 `"METHOD URL"` 配路由（`*` 通配路径段），函数路由拿得到 `request.body`，`app.requests()` 可断言真的打了哪些端点、带了什么 body；没配的请求一律失败，测试不会偷偷连网。`toContain('"tu_click":true')` 断言 JSON 字段不用自己 parse。
11. **挂起记录里没有 `tool.input`**：superdesk/agentia 的 `suspended` 记录只有 `approval.requested`，等批准的那个工具调用要从 `spec.messages` 的 `tool_use` 块取 `name` 和 `input`（`{ id, why }`）。
12. **两个 `env()` 不能在一个任意值 `calc()` 里相加**：`pb-[calc(env(safe-area-inset-bottom)+env(keyboard-inset-height))]` 解析不了；根视图用内联 `style={{ paddingBottom: safeArea().bottom + keyboardFrame().height }}`。
13. **iOS 运行时不在本机**：`nsh component add ios` 要从 GitHub 下（这台机器直连 GitHub 超时）；用 `ghproxy.net` 镜像下 `nsh-ios-macos-arm64.tar.gz` + 同名 `.sha256` 校验后 `tar -xzf -C ~/.nsh` 即可，`nsh component list` 显示 installed。
14. **SVG 图标**：`import x from "./x.svg"` 给的是 `ImageAsset`；用 `<Image src={x} class="size-4 tint-muted-foreground" />`，`tint-*` 会把单色像素重染成主题色（需要 `class` 给尺寸，不给默认按 intrinsic 24pt）。
15. **`Dialog` 在 TSX 里**：`open` 控制显隐，`onOpenChange({ open })` 同步状态，桌面端内容用 `class="m-auto w-[400px] …"` 居中，遮罩走 `backdropClass="bg-black/30"`；按 Esc 会走原生关闭并回调 `onOpenChange(false)`。
16. **`--target ios` 的输出在模拟器里**：`xcrun simctl io booted screenshot` 截真屏；要交互 / 看详情，用 `nsh test --attach` 从标准输入喂 `app.press(...)` / `app.screenshot(...)`，不用手点。
17. **窗口材质（v11 试过，v12 改成不透明墨色侧栏）**：`nsh.json` 的 `window.backdrop` 取 `"none" | "window" | "sidebar" | "popover" | "hud"`（macOS 落到 `NSVisualEffectView`）；配 `backdrop: "sidebar"` 后根视图别再铺 `bg-*`，否则材质被盖住。同一时间 8790 端口只能挂一个开发会话——`nsh run --target ios` 会把正在跑的 macOS 宿主顶掉（反之亦然），切换后要重启另一端。
18. **抬起的卡片不用 ring**：NSH 的 Tailwind 里没有 `ring-1`；层级用 `border border-border bg-card shadow-sm`。颜色透明度可用（`bg-approval/10`、`border-approval/40`、`bg-card/90`、`bg-card/80`），但 `shadow-*` 只留给真正浮起的面（模态、菜单、选中卡、输入卡），不要每张卡都加。
19. **attach 截图 vs 窗口截图**：`app.screenshot(path)` 只出应用内容区（无窗框、无材质背景实时透桌面）；要看整窗圆角/交通灯/材质，用 `screencapture -x -l <windowID>`。切 macOS 深色用 osascript 改 `appearance preferences`，切 iOS 模拟器用 `xcrun simctl ui booted appearance dark|light`。
20. **CJK 小标题字距别太宽**：`tracking-[0.12em]` 用在两个汉字上会散成「执 行 步 骤」，0.08em 刚好；拉丁小标签（`DESK`）才用更宽的字距。v18 起装饰性 `tracking-[0.0Xem]` 已全部去掉，中文标题只留 `tracking-[-0.02em]` 收字距。
21. **衬线字体（v18 已删）**：`SERIF` 不再存在，标题一律系统无衬线 `font-semibold tracking-[-0.02em]`。以后若要中文衬线：Tailwind 的 `font-serif` 只管西文，栈里得显式放 `'Songti SC'`、`'STSong'`、`'Noto Serif CJK SC'`，前面放 `ui-serif` / `New York`。
22. **侧栏令牌**：`sidebar-muted-foreground`、`sidebar-active`、`sidebar-active-foreground` 以及 `tint-sidebar-*` 都由 `theme.json` 的键直接生成；v18 侧栏随主题翻（浅灰 `#efeff2` / 深灰 `#262628`），文字仍固定用 `bg-sidebar-*` / `text-sidebar-*` / `tint-sidebar-*`，不要拿 `foreground` 顶。手机那种随主题翻转的表面，用 `bg-foreground text-background` 的 `tone="adaptive"` 方印。
23. **头像底色别用半透明叠**：`chart-N/25` 这类叠法浅底发灰、深底成泥色；`BotAvatar surface="ink"` 用整块 `bg-chart-N` 脸 + 白五官 + 顶光。`bg-foreground/25`、`bg-approval/20` 这类 alpha 类在 NSH 都可用。
24. **列头不要套 `TitleBar`**：隐藏系统标题栏后，窗口拖拽由侧栏顶部的 `TitleBar` 负责；内容区列头是普通 `View`，再套 `TitleBar` 会被当成窗口条处理。
25. **剪贴板要声明能力**：`Clipboard.writeText(text)` 在 `nsh.json` `capabilities` 里要有 `"clipboard": true`，否则拒绝（`ERR_ACCESS_DENIED`）；返回值 `ClipboardWrite`（`written | failed | requested`），按钮反馈只在非 `failed` 时给。
26. **命令面板这种「顶部浮层」**：还是 `nsh/base` 的 `Dialog`，内容类给 `mx-auto mt-[92px] w-[520px]`（不要 `m-auto` 居中）；打开后等一帧再 `ref()?.focus()`，抓 Esc 用 `onOpenChange(false)`，别自己绑键盘。
27. **trace 事件的 `time` 是 epoch 毫秒**，真实记录同一毫秒内一批事件（mock 测试里是 1、2、3 的小数字）；格式化 `HH:mm` 前按 `typeof ev.time === "number"` 存下即可，不为 0/小值特判。`waitFor("text:…")` 是整串精确匹配——带落款/时间的组合句（如「由 小操 生成 · 08:00」）要么用 `app.texts().some(t => t.startsWith(...))` 断言，要么拆成独立 `<Text>`。
28. **`backgroundImage` 只认两种渐变写法**：`radial-gradient(circle at X% Y%, 颜色 p%, …)` 和普通 `linear-gradient(…deg, …)` / `repeating-linear-gradient(…)`；带尺寸或椭圆参数的 `radial-gradient(120% 85% at 6% -12%, …)`、`ellipse …`、负位置一律 `warn invalid value for style backgroundImage` 并被静默丢掉。多层渐变用逗号拼在同一字符串里没问题；改完看 `nsh check .` 或跑测试，有 warn 就说明写坏了。要「窗光」就老老实实写 `radial-gradient(circle at 6% 0%, rgba(…) 0%, rgba(…, 0) 60%)`。
29. **`motion.style` 会盖掉组件自己的 class 样式**：`createMotion({ enter }).style` 是整套内联 `{ opacity, transform }`，展开到 `Button` / `BaseButton` 的 `style` 上会连带把它的 `transition` / 按下缩放一起顶没。给按钮加入场时在外面包一层 `<View style={m.style}>`，按钮保持自己的 class。
30. **`createAnimatedValue(...).timing(...)` 的 `easing` 要的是 `Easing` 值**（`Easing.bezier(x1, y1, x2, y2)` 或 `Easing.cubicOut` 这类枚举），不能传 `cubic-bezier(…)` 字符串；字符串只给 `createMotion` 的 `easing` 和 CSS `transitionTimingFunction`。另外 `createMotion` / `createAnimatedValue` 自己遵守系统「减弱动态效果」，但 CSS 的 `active:scale-*` 不会——按下缩放要手动配 `motion-reduce:active:scale-100`。
31. **动态入场的 motion 要建在组件函数体里一次**：`riseIn()` / `enterSpec()` 生成的 `motion.style` 一直用在同一个 `<View>` 上；重播用同一实例的 `m.play(spec)`（`detailSpec()` 这类纯数据可以每次新建）。「首次挂载不重播、值真变了才播」要靠闭包里的 `lastId` / `lastTitle` 守卫，否则每次响应式更新都会重演一遍入场。
33. **`clipPath` 在 NSH 里只认 `inset()`**：`polygon(...)` 会 `warn invalid value for style clipPath` 并被静默丢掉（六边形会被画成矩形）。六边形用**上下两个 0×0 三角（`border-l-[82px] border-r-[82px] border-b-[47px] border-*-transparent` + 一边实色）+ 中间矩形**拼；颜色类的 `border-b-card` / `border-t-chart-1/10` 都能用且跟着主题走。半透明的内层一定要先铺一张不透明的底（`bg-card` / `bg-primary`），否则 `bg-approval/10` 直接叠在描边上会透出描边色、整格发黑。
34. **`BaseButton` 的 `class` 不带布局就会竖排**：`<BaseButton>` 默认不继承 `flex-row items-center`；自定义胶囊 / 图标行一定要自己写 `flex-row items-center gap-*`，否则图标、文字会上下叠出胶囊外（同时别在带 `bg-*` 的自定义选中行上再传 `selected={true}`，那会套一层原生选中底色；选中态用 class 自己画，参考 `HiveEntry` / `BotRow`）。
35. **`<If when={x !== null}>` 的 children 会在 false 时也先求值一次**：里面不能写 `x()!.foo` / `x()!.map(...)`，会用空值取属性直接崩（`quick.tsx` 的 `PlanLine` / `hive.tsx` 的 `focusBot` 都改成 `x()?.foo ?? []` / 常量兜底）。同理，条件层的 `HexInner` 不要用 `<If>` 包，直接用透明 paint 常驻渲染，避免被 eager 挂载盖住图层。
36. **同一时间只有热更新会话时，`nsh test --attach` 是驱动界面的捷径**：`printf '%s\n' 'await app.press("id:…"); await new Promise(r => setTimeout(r, 700))' | nsh test --attach` 可对正在跑的桌面或手机宿主点按钮 / 截图；`app.press` 只命中可点控件（`Input` 之类点不了，列表行用 `testID`），窗口级截图仍用 `screencapture -x -l <id>`。`app.wheel` 只在 headless 测试里支持，`--attach` 下会报 `ERR_NSH_TEST_UNSUPPORTED`；要给运行中的宿主滚屏，用 Swift `CGEvent(scrollWheelEvent2Source:)` 往详情区投滚轮事件（会话模式长列表的下半就是这样截的），长滚动面留个 `testID` 方便以后 headless 验证。
37. **`<Each>` 的 `key` 回调参数是 signal getter**：写 `key={(s) => s.botId}` 拿到的是函数不是字符串；要 `key={(s) => s().botId}`（`of` 的元素回调同样：`step()` / `team()` 调用才取值）。
38. **`max-h-[58vh]` 这类任意值不认 `vh`**：NSH 的 Tailwind 任意值里 `max-h-[58vh]` 是未知类被静默丢掉，滚动面直接不限高；写死像素（`max-h-[460px]`），透明度也只用 `/5` `/10` `/15`（`bg-primary/12` 不认）。
39. **测试里 `app.type(selector, text)` 是追加不是替换**：同一个输入框第二次 `type` 会接在旧文本后面；要换一句得先 `mod+a` + `backspace`（headless 里同样有效）。另外桌面 `POST /dispatch` 的 body 恒带 `source:"botfloor"`，断言整串 body 时别漏。
40. **`waitFor("text:…")` 只匹配整串 Text 节点**：同一 `<Text>` 里拼了两段话（如「标题 · 到点自己开工」「标题 · 下次 12-22 09:00」）要断言拼好的整串；`toContain` 对数组是精确相等，不是子串。
41. **`Input` 在 `nsh/base` 不在 `nsh`**：从 `nsh` 导入 `Input` 会报 `has no exported member 'Input'`，连带 `onChange={({ value }) => …}` 的 `value` 变成隐式 any；`Input` 一律 `import { Input } from "nsh/base"`。
42. **热更新偶尔漏掉一批改动**：同一轮快速改写多个文件后，`nsh run` 后台输出可能只出现一次 `Rebuilt App.tsx`，宿主界面仍是旧版（截图/测试都会看到旧布局）。先看后台任务输出里有没有新的 rebuild；没有就 `lsof -ti :8790 | xargs kill` 重启宿主再验证（窗口 ID 会变，重新 `swift /tmp/getwindows.swift` 取）。
43. **想让宿主切深色**：`nsh.json` 顶层 `"appearance": "light" | "dark" | "system"` 是唯一靠谱的路（`nsh run` 启动时读，改了要重启宿主）。受限环境里 `osascript … appearance preferences` 会 -10004 权限违例；`defaults write -g AppleInterfaceStyle Dark` 对已经起来的宿主不生效。临时改了 `nsh.json` 截完图要还原（`git diff` 不该带它）。
44. **弹层里的固定宽卡片要算总宽**：助手市场弹层 `w-[760px]`，内边距 20×2 + 双列 gap 12，v17 的卡片 `w-[354px]` 总宽超了，`flex-wrap` 会静默把第二列折到下一行变成单列；v18 收到 `w-[344px]`（2×344+12+40=740）。改列宽 / gap / padding 时把三样加起来对一遍。
45. **墨色主色在深色会翻白**：v19 起 `primary` 浅 `#17171a` / 深 `#f3f1ec`，所以 `bg-primary/10 text-primary` 这种「浅底深字」写法在深色下会变成「半透明白底白字」或反相；强调色一律用 `signal` / `tint-signal`（或 `bg-signal/10` + `text-foreground`），白字只跟 `bg-primary` 成对出现（`text-primary-foreground`）。头像 `surface="ink"` 的白五官用内联 `#ffffff`，别用会翻的 `bg-primary-foreground`。
46. **深色下「恒白」不等于「恒深」**：小助蜂窝用 `bg-primary` + `text-primary-foreground`，浅色是墨底骨白字、深色是骨白底墨字，两边都可读——这是刻意设计，不要当 bug 改回写死颜色。
47. **聚焦描边只留一层**：`Input` 自带聚焦描边（`ring` = 信号橙），外层卡片再写 `focus-within:border-ring/60` 会变成双层橙框；外层只留 `focus-within:shadow-md`（或什么都不留）。
48. **`border-*-foreground/…` 与 `Kbd` 的反白键帽**：在墨色按钮里放键帽不要靠透传 `class`（内层文字色写死在 `tone` 上），用 `tone="solid"`；`focus-within:` 改 `shadow-*` 前记得 NSH 不认 `ring-1`。
49. **`createAnimatedValue` 的弹簧**：`.spring(to, { stiffness, damping, mass })` 有回弹，给「跟手滑动」的指示器（侧栏墨药丸、文档 / 会话滑块）；`motion.play("wiggle", …)` 这类内置 motions 要放在 `effect` 里播，并且只播一次（别放进每次渲染都重跑的分支）。
50. **对比度要用最终主题值复算，不要凭「看起来还行」**：从 `theme.json` 读 token 按 WCAG 公式算，尤其 `faint` 落在 `secondary / selected / raised` 上会比落在画布上低 0.5–1.5；浅色 `faint` 取 `#655f57` 才能在全部浅面 ≥ 4.5:1。
51. **橙底上的字不能是白的**：`#ff5a1f` 上白字只有 3.12:1（深色橙 2.59:1），改成墨字是 5.74 / 7.12:1；浅色面上需要橙字时用 `signal-ink #b93d0a`，亮橙只给墨底图标 / 进度 / 选中。
52. **批量替换 class 时别把 `px` 吃掉**：`re.sub(r'text-\[([0-9.]+)px\]', …)` 的 group 是数字，拼接时必须把 `px` 写回去；替换完用 `nsh check .` 看有没有 `unknown class text-[11]` 这类 warn（类型检查本身不会报）。


53. **`glassEffect` / `glassTintColor` 细节**：`glassTintColor` 的 TS 类型只收 `string | undefined`（传 `null` 报 TS2322，恢复默认直接不传该键）；带 `glassEffect` 的 View 不能写不透明 `bg-card` / `bg-popover` 类（内联 `backgroundColor` 会画在玻璃**上面**把它盖住），玻璃面板必须配 `backdropFilter` 与低 alpha 半透明底色。
54. **`ios.backdropMaterial` 深色兜底**：`backdropMaterial: "regular" | "thin"` 叠 `backdropFilter` 在 iOS 27 深色模式下实测渲染偏浅灰，深底浅字会糊成一团；解法是在该 View 上再叠 `colorScheme()` 自适应的半透明背景色（深 `rgba(20,24,22,0.76)` / 浅 `rgba(250,251,250,0.72)`），既保住原生材质 API 又保证对比度。
55. **原生菜单与 `simctl` 截图验收**：`MenuButton` 在桌面弹的是系统 `Menu.popup`（在指针处弹，菜单浮窗常超出主窗口右边缘但仍在屏幕内），只截窗口矩形会误以为菜单被截断，要看全屏；`MenuButton` 弹菜单后第一次自绘鼠标点击可能被窗口重新激活吞掉，驱动验收优先用 `nsh test --attach` 的 `app.press("id:…")`。`xcrun simctl io booted screenshot` 直接覆写工作区已有 PNG 可能报 `NSCocoaErrorDomain 513`，先写 `/tmp` 再 `cp` 覆盖即可。
56. **切页/筛选「旧元素停留」的两个隐形来源**：① `<ShaderTransition>` 的 `sample_from(uv)` 是**切换前画面的整张 GPU 快照**，并非共享元素过渡——当新旧两页布局差异大（如双板工作台 ↔ 专员画廊），交叉溶解期间旧卡片、旧文字会半透明叠印在新页上，组件树早已卸载但视觉上像残留；主页面切换应改为旧分支立即卸载 + 新分支单容器弹簧淡入。② 对筛选列表调 `LayoutAnimation.configureNext` 时，`delete: { property: "opacity" }` 会让被筛掉的行在原地停留 160–320ms 渐隐，新行同时浮入造成「切筛选有旧行停留」；筛选结果替换应即时更新，把动效留给分段控件自身的选中胶囊滑动。
