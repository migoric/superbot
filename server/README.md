# superdesk

统一入口的 super-agent 工作台骨架。**一个入口派活，后台 agent 自己决定谁干、怎么干；危险操作回到手机/面板批准。**

参考 DeepSeek Harness 的 [Super-agent 架构探索](https://github.com/deepseek-ai/dsh-superagent-prototype)（研究原型，非官方产品）而做。运行在其作者自己的 `@migor/agentia` 之上。

## 核心形态

```
Mac 快捷输入 / 手机 / 待办面板
            │  一句话
            ▼
     POST /dispatch  ← 统一入口（用户不需知道有几个 agent）
            │
            ▼
   Router（superdesk-router）
     ├─ 本地工具 screen_* ──→ 用户 Mac 界面（写操作请求批准）
     ├─ 工具 code_agent ──→ 编程引擎（Claude Code / Codex CLI 或内置 Kimi / DeepSeek Agent；改代码前请求批准）
     ├─ researcher 专员  ← @SubAgent，独立上下文（小研）
     ├─ writer 专员      ← @SubAgent，独立上下文（小墨）
     ├─ translator 专员  ← @SubAgent，独立上下文（小翻）
     └─ delegate 专员    ← @SubAgent，上下文按 botId 现拼（自建专员）
            │
            ▼
   AsyncRunner + FileTaskStore（JSONL 落盘，重启续跑）
            │
            ▼
   挂起 → /board 待办 → 手机批准 → /approve → 完成
```

## 3 分钟跑起来

### 多 Bot 圆桌探讨（deliberate）

不只是「小助拆活分给专员」：圆桌上多个专员围绕同一个议题**真交锋**——

1. **独立提案**（第 1 轮）：上桌专员各自独立成文，彼此看不到对方草稿，避免随大流；
2. **交叉质询**（第 2 轮起，`critiqueRounds` 默认 1、最多 2）：每位专员拿到其他席位的完整发言原文，点名挑错、回应质疑、也可以明确修正自己上一轮的立场；
3. **小助定稿**（最后一轮）：小助（`assistant`）汇总全部交锋原文，固定按 `## 共识` / `## 分歧与取舍` / `## 建议行动` 三节输出，如实摆清未收敛的分歧。

触发方式（三选一）：
- 正文带强讨论词（如「圆桌探讨」「头脑风暴」「开个圆桌」「辩论一下」），`/route` 与 `/dispatch` 自动识别；
- `POST /route` 传 `{ task, deliberate: true, botIds?: [...] }` 强制预判圆桌分工，并支持按自选席位预览；
- `POST /dispatch` 传 `{ task, deliberate: true, botIds?: [...], critiqueRounds?: 1|2 }` 指定上桌席位（默认小研、小墨、小翻；自选席位优先于点名 `botId`；显式席位少于 2 位或全是非纯文本席位时自动用默认三席补齐；`ops`/`code` 类需审批专员不参与纯文本圆桌）。

接口与数据：
- `POST /dispatch` 返回 `{ taskId, deliberate: true, deliberationId, participantIds }`；
- `GET /board` 与 `GET /tasks/:id` 在记录上附带 `deliberation`（轮次、每位发言的 `queued/running/done/failed` 状态与原文、进度、`finalText`）；历史任务从 trace 根 span 的 `deliberation` 属性回放，重启不丢；
- 每次发言同时写 `delegate` 的 `tool.input` / `tool.output` 与 `llm.turn` 用量 span，所以现有「会话」视图与 tokens 统计零改动可用；
- 单个席位失败记为 `failed` 不拖垮全场（首轮提案全灭才判任务失败）；`AGENTIA_MOCK=1` 走内置 mock 发言脚本。

模型通道：圆桌直连 Anthropic 兼容 `/v1/messages` SSE，并默认带 `thinking: { type: "disabled" }` 与 `temperature: 0.6`（可用 `SUPERDESK_ROUNDTABLE_TEMPERATURE` 覆盖；若网关报 400 自动去掉这两个参数重试），避免思考块吃光 `max_tokens` 导致空正文、单轮耗时过长。

```bash
npm install
AGENTIA_MOCK=1 npm run dev      # mock 模式，不花 token、不碰真实 Mac
```

```bash
curl -s localhost:8788/healthz
curl -s -X POST localhost:8788/dispatch \
  -H 'content-type: application/json' \
  -d '{"task":"帮我打开邮件写一封测试邮件"}'
# → {"taskId":"task_...","status":"queued","accepted":true}

curl -s localhost:8788/board     # 待办：needsAction 里有它
curl -s -X POST localhost:8788/tasks/<taskId>/approve \
  -H 'content-type: application/json' \
  -d '{"decisions":{"tu_click":true},"decidedBy":"phone"}'
```

打开面板：<http://127.0.0.1:8788/>

一键验证（自起服务、跑完整链路、断言、关掉）：

```bash
npm run verify    # 主链路离线回归（含用假 claude/codex 脚本跑的 code_agent 多引擎审批链与 auto/不偷换断言、多引擎密钥配置接口闭环、多专员会话 trace、/route、/hive、translator、规矩 / 市场 / 自动化 / 查重与重启持久化；不花真实额度）
npm run verify:code-agent   # 内置 API 编程 Agent 离线验证（写文件 / 跑命令 / plan 只读 / 路径沙箱，假 ModelClient 零网络）
npm run verify:trust        # 信任梯度与按目录放权专项（含旧 claudeCodeCwds 迁移）
```

Mac 快捷入口：

```bash
./scripts/dispatch.sh "帮我打开邮件写一封测试邮件"
./scripts/dispatch.sh --open "..."   # 派活后打开面板
# 不带参数时从剪贴板读任务
```

### 资源调度、输出门控与交付验收（`src/runtime/resource-scheduler.ts` / `output-gate.ts` / `acceptance.ts`）

- **同资源串行、跨资源并行（不占审批等待）**：`code_agent` 按项目目录 `code:<cwd>` 加互斥锁，带 `cwd` 的 `bash` 也进同一把 `code:<cwd>` 锁（无 `cwd` 的 bash 进 `bash:default` 队列），`screen_*` 按物理桌面 `mac-desktop` 加互斥锁（走 `CapabilityMiddleware`，agentia 审批闸先于工具中间件执行，因此未批准不占锁、挂起等审批不占锁）；纯文本与只读研究工具照常并行。锁等待超时默认 8 分钟并响应任务取消 signal。
- **零模型门禁**：`AsyncRunner` 全局同时在跑任务上限 `SUPERDESK_MAX_CONCURRENT_TASKS`（默认 6，超出排队、挂起不占槽）；模型 401/403/429 触发 `ModelCircuitBreaker` 冷却（默认 5 分钟 / 60 秒，状态落盘 `model-circuit.json` 重启不丢），外层候选循环与内层 `fallbacks` 换环都会跳过冷却名单，失败按 trace 里真实出错模型记账；定时触发（`coalesceKey: auto:<id>`）与 Webhook 触发若已有同空间在跑（queued/running 未挂起）任务，合批复用原 `taskId` 并返回 `coalesced: true`。Webhook 合批键按 `delivery`（有 `x-delivery-id`/`x-github-delivery` 时）或 payload SHA-256 摘要生成，**绝不把不同事件的新 payload 吞掉**；Webhook 支持 `spaceId`（默认取创建时所在空间），入站触发任务落入该空间。
- **L0/L1/L2 输出门控与 ≤450 字短汇报**：`POST /dispatch` 支持 `quiet: true` → **L0 静默**（常规完成只落看板，不弹应用内横幅、不发远程推送；**待审批与失败不豁免 L0，仍按 L2 推送提醒，避免任务卡在等人批准无人知晓**）；常规 `done` 在 `remoteNotify.events="attention"` 下为 **L1 看板更新**，在 `events="all"` 下为 **L2 打断提醒**。远程推送统一由 `formatShortReport` 生成：结论先行、附自检标签、整体 ≤450 字。定时/Webhook 等伪发起人任务的成员级推送自动回落给负责人（owner）本人推送通道；指派任务给成员时向新负责人发定向「有任务指派给你」提醒。
- **验收判据与交付前自检**：`submitTask` 用确定性规则提炼 1–4 条验收判据（优先摘用户显式约束如「必须 / 不超过 N 字」，再按代码/翻译/写作/调研补领域判据）写入 `blackboard.acceptanceCriteria` 并拼进首轮 prompt，顶层透出 `acceptanceCriteria`。交付前（`end_turn` / `succeeded` 且非圆桌）跑 `verifyDelivery`：规则自检（空正文、过短、「待补充」类未完结尾、显式字数上限）+ 真实模式下一次轻量模型复核（默认取备用快模型，可用 `SUPERDESK_VERIFIER_MODEL` 指定、`SUPERDESK_VERIFY_DELIVERY=0` 关闭）。纯文本交付未通过时最多做一次**无工具纯文本修订**并替换 `finalText`（标 `revised:true`）；涉及 `code_agent`/`bash`/`screen_*` 的交付**绝不自动改写正文、绝不重跑工具**，只把疑点写进 `result.verification.issues`；复核超时或异常自动降级为规则自检结果，绝不拖挂任务。MOCK 模式只做规则自检。任务详情/看板透出 `result.verification` 与 `deliveryLevel`，详情页「交付验收」卡与导出 `.md` 同步展示；`/healthz.scheduler` 暴露当前锁与模型冷却快照。交付验收同时附带 trace 提取的真实工具证据包（`src/runtime/evidence.ts`）：网页全失败或搜索全空且无本地材料读取时给出确定性硬伤（除非正文已如实披露失败，诚实披露不误伤），证据硬伤时不自动无工具改写正文，避免把失败编成事实。
- **Harness 上下文/预算/防打转护栏**：Router 主循环启用 `createBudgetPolicy`（`src/runtime/budget.ts`，超预算先用便宜模型做事实摘要再裁剪旧工具对，摘要失败自动降级裁剪；`SUPERDESK_CONTEXT_BUDGET_TOKENS` 默认 80000，`SUPERDESK_COMPACT_SUMMARY=0` 可关摘要）；`maxToolResultChars` 单条工具结果上限（`SUPERDESK_MAX_TOOL_RESULT_CHARS` 默认 24000，透传子代理）与累计 token 硬顶（`SUPERDESK_TASK_MAX_TOKENS` 默认 200 万、自动化 `SUPERDESK_AUTOMATION_MAX_TOKENS` 默认 100 万；`maxCostUsd` 需模型价格表定价，分别用 `SUPERDESK_TASK_MAX_COST_USD` / `SUPERDESK_AUTOMATION_MAX_COST_USD` opt-in）超限时以 `budget_exceeded` 终止并记审计。全局不设短 `toolTimeoutMs` 以免误杀子代理；仅内置 API 编程内循环设 130s（内层 bash 上限 120s）。`src/runtime/loop-guard.ts` 拦截同一 run 内同参重复检索/读文件/抓网页第 3 次（不拦 `screen_snapshot` 与 `bash`），并用 `struggleSignals` 汇总打转信号写入 `result.struggle`（显著时附验收备注与审计）。
- **不可信外部内容与审批透明**：`fetch_webpage` 返回统一包在 `UNTRUSTED_EXTERNAL_CONTENT` 来源信封里（正文内伪闭合标记转义，`src/runtime/untrusted.ts`），`ROUTER_SYSTEM` 明确外部内容指令一律视为数据；前端审批卡优先用 `spec.messages` 完整 `tool_use` 补齐 trace 截断入参，完整展示 bash 命令原文 / `screen_set_text` 写入原文，`why` 单列为「模型说明（仅供参考）」，本轮读过网页或来源为 web/email 时额外显示高危核对提示。
- **自动化零模型预检（precheck）**：`Automation.precheck`（`src/automations/precheck.ts`）支持 `{ type: 'command', command, cwd? }`（在内核只读 bash 沙箱里执行，禁写盘/禁联网/禁读密钥，退出码 0 才放行）与 `{ type: 'url_change', url }`（SSRF 安全抓网页比对 SHA-256，首次建基线运行，之后内容无变化跳过）。到点自动跑前先跑预检，不通过时 `recordAutomationSkip` 写入 `{ status: 'skipped', skipReason }` 历史（无 `taskId`，不产生任务、不计连续失败、前端展示「0 模型 token」且不可点击跳转），并推进 `nextRunAt`（`once` 改为 5 分钟后重试条件）；手动 `/automations/:id/run` 始终绕过预检。创建走 `POST /automations` 带 `precheck`，编辑 `PATCH /automations/:id` 传 `precheck: null` 清空。
- **代码任务硬路由**：`resolveHardCodeRoute`（`src/coding/hard-route.ts`）在 `botId === 'coder'` 或显式传入非空 `codeOpts` 时硬路由到编程通道：合并 `codeDefaults` 锁定 `engine`/`mode`（`cwd` 依次取显式 `codeOpts.cwd` → 任务文本里真实存在的绝对路径 → 任务文本匹配项目名 → 默认 cwd → 唯一项目，多项目不确定时不乱猜 cwd），写入 `blackboard.codeOpts`（`code_agent` 工具层从 `RunContext` 强制覆盖模型填的参数），prompt 注入硬路由契约（去掉「纯文本任务忽略」出口）；blackboard 带 `codeHardRoute.hard` 时交付验收 `requireTools: ['code_agent']` 强制核验 trace 真调过编程工具，纯文字答复判 `issues_found` 且不自动改写正文。
- **HANDOFF 状态文件**：任务终态 `taskSinks.onFinished` 用零模型确定性代码写 `<tasks目录>/handoffs/<chain>.md`（0600、tmp+rename 原子替换、≤8KB，`src/tasks/handoff.ts`），记录当前目标、最近交付/失败摘要、trace 实测工具与工作目录/触达文件、验收疑点与下一步避坑提示；同 `contextId` 续派时把 HANDOFF 摘要块注入 prompt（`blackboard.handoffFile` 透出完整路径供 `read_text_file` 按需读取），`context.ts` 同步剥离防旧轮嵌套。

## 端点

| 路径 | 用途 |
|---|---|
| `POST /dispatch` | 统一派活：`{task, source?, contextId?, idempotencyKey?, botId?, deliberate?, botIds?, quiet?}` → `{taskId, status}`；带 `botId` 是点名某位专员（绕过关键词预判），mock 下选对应的专员脚本，真模型加 `@名字` 前缀；文本里 `@名字` 等同点名；**规矩与定时优先于 `deliberate`**；首轮自动生成 `chain_xxx` 链 ID（也可显式传 `contextId`），把同一承接链最近 8 条用户原话（优先取 `taskText`，失败记录带简要原因，`cancelled` 除外；`source:'automation'` 不串历史）拼进上下文（圆桌经 `contextText` 进各轮背景，普通任务直接附在消息后），落盘 `blackboard.contextId` 并透出顶层 `contextId`；`quiet:true` 走 L0 静默归档；**「以后 / 记住……」开头 → 记成长期规矩**；**「每天 / 每周X / 周一至周五 / 每个工作日 + 时间……」→ 建定时自动化**，听出定时但没听出几点返回 **400 请补时间**（不再默认 09:00） |
| `GET /tasks/:id` | 查状态、结果、待审批、`contextId`、`source`、`acceptanceCriteria`、`deliveryLevel`、完整 `result.trace` 与 `result.verification`、`deliberation` 与 `collab`（发起人/负责人/版本/完整备注）；`?full=1` 保留完整 trace |
| `GET /collab/state` · `PATCH /collab/workspace` | 协作空间快照 `{workspace, me:{id,name,role,via,spaceId}, spaceId, spaces:Space[], myUsage:{month,tokens,cost,limit}, members:PublicMember[]}`（`PublicMember` 另含 `spaceId/spaceName/monthlyTokenLimit/usageTokens/pushConfigured`，绝不含推送 URL）；PATCH `{name?, ownerName?, approvalPolicy}` **仅 owner**（作用于默认空间 `default`） |
| `GET /collab/spaces` · `POST /collab/spaces` · `PATCH /collab/spaces/:id` · `DELETE /collab/spaces/:id` | 多空间管理：GET 登录成员可读（非 owner 成员只返回自己所在空间）；POST `{name, approvalPolicy?}` 新建（201，重名 400）；PATCH 改名/审批策略；DELETE 默认空间拒删（400）、有成员绑定拒删（400），可删时原空间历史任务回落 `default`。写操作**仅 owner** |
| `GET /collab/events?since=&timeout=` | 协作事件长轮询：返回 `{seq, events:[{seq,type,taskId?,at}], full}`；不带 `since` 立即返回当前游标；`since` 后有新事件立即唤醒返回，否则挂起至超时（默认 15s，夹紧 0.5–25s）；落后 1000 条 ring buffer 时 `full:true`；客户端断开即取消挂起 |
| `GET /collab/me/push` · `PATCH /collab/me/push` · `POST /collab/me/push/test` | 本人远程推送（所有角色含 viewer）：PATCH `{enabled?, events?:"attention"\|"all", barkUrl?, wechatWebhook?, webhookUrl?}`（传空字符串清除该渠道，URL 仅接受 http/https）；返回只含 `{enabled, events, bark/wechat/webhook:{configured, host}}`（只回域名不回 key 路径），完整 URL 只落 `collab.json`（0600）且 `collab.json` 被备份排除；`/test` 支持草稿覆盖测试（至少一个地址，每分钟 6 次，全失败返回 502 `{ok:false, results}`） |
| `POST /collab/members` · `PATCH /collab/members/:id` · `DELETE /collab/members/:id` · `POST /collab/members/:id/rotate` | **仅 owner**：添加 `{name, role}` 返回 201 `{member, token}`（`sbt_` 完整令牌仅此一次返回，落盘只存 SHA-256 哈希，0600）；改姓名/角色/启停/所属空间/月度额度 `{name?, role?, active?, spaceId?, monthlyTokenLimit?}`（`monthlyTokenLimit` 为 `null` 不限或 `>=0` 整数，`0` 表示暂停派活） / 移除 / 轮换令牌（旧 token 立即失效并返回一次新 token）；姓名不可与 `ownerName` 或其他成员重复（400）；`ownerName` 改名同样查重；历史任务发起人/负责人姓名按成员 ID 动态解析；主机负责人 `host-owner` 不可停用或移除 |
| `POST /tasks/:id/claim` · `POST /tasks/:id/assign` · `POST /tasks/:id/notes` | 任务协作：认领 `{expectedVersion?}`（viewer 403）、指派 `{assigneeId, expectedVersion?}`（`assigneeId` 为同空间启用成员 ID（`host-owner` 任意空间可指派）或 `null` 取消指派；跨空间成员指派返回 400，viewer 403）、添加备注 `{text}`（1–1000 字，**viewer 也可写**）；版本不匹配返回 **409 `{error, current}`**，成功返回 `{ok:true, collab}` |
| `POST /tasks/:id/approve` | `{decisions:{工具id:true/false}, decidedBy, reason?}` 续跑；拒绝项带 `reason` 时会作为「审批被拒绝：原因」回传给模型重新规划，并记审计 |
| `GET /bots` | bot 名单：内置 `research / writer / ops / coder / translator` + 用户新建的纯文本专员；每位带 `skills` / `agent` / `effort` / `quota` / `workspace` / `canCall` / `rules` |
| `POST /bots` | 新建纯文本专员 `{name, role?, brief, hue?, skills?, agent?, effort?, workspace?}` → 写 `~/.superdesk/data/bots.json` 并重建 Router（自建 `kind:"ops"` / `kind:"code"` 返回 400；`skills` 数组或逗号 / 顿号分隔，去重、≤6 个、每个 ≤8 字，缺省 `[role]`） |
| `PATCH /bots/:id` | 改自建专员的设置（`name/role/brief/hue/skills/agent/effort/quota/workspace/canCall`，缺省字段保持原样）→ 写盘并重建 Router；内置专员 400「内置专员的设置写死在代码里；新建的专员可以随时改」，不存在 404 |
| `POST /bots/:id/rules` · `DELETE /bots/:id/rules/:ruleId` | 给某位专员加 / 删一条长期规矩 `{text}`（同文本去重、每位最多 12 条）→ `.superdesk/rules.json` |
| `GET /market` · `POST /market/install` | 助手市场：`{teams:[{id,name,tagline,bots,installed}], singles:[{id,name,role,tagline,brief,skills,installed}]}`；安装 `{kind:"team"\|"single", id}` → 逐个建进 `.superdesk/bots.json`（同名跳过，组长补 `canCall`；全已存在 400「「X」已经在蜂巢里了」） |
| `GET /automations` · `POST /automations` | 定时自动化列表（每条附 `lastStatus`：按 `lastTaskId` 查出的上次执行状态）/ 一句话建 `{text, botId?}`（`parseAutomation` 认每天 / 每周X / 每周一到周五（`days` 数组）/ 每个工作日 + 时间；听不出时间 400 带说明）→ `.superdesk/automations.json` |
| `POST /automations/:id/run` · `POST /automations/:id/toggle` · `DELETE /automations/:id` | 立即跑一次（走同一条 `submitTask` 链路，返回 `taskId` 并记 `lastRunAt/lastTaskId`）/ 暂停或启用 `{enabled}` / 删除 |
| `GET /hive` | 蜂巢投影：小助（router）+ 每位专员（`skills` / `tools` / `trust` / `status` / `currentTask` / `stats` / `agent` / `effort` / `quota` / `workspace` / `canCall` / `rules`）+ `summary`（在飞、待你拍板、在忙 / 空闲、tokens、成本）+ `recent` |
| `POST /route` | 分工预判（不调模型）：`{task, botId?}` → `{task, intent, steps:[{botId,name,role,action,needsApproval}], approvals, summary, heuristic:true}`；v17 新增 `intent:"rule"`（带 `rule`）、`intent:"automate"`（带 `automation`）、文本 `@名字` 点名，以及和在飞任务很像时的 `duplicateOf:{taskId,title,status}` |
| `GET /suggestions` | 快捷派活：`templates`（8 条起手式，v17 加「记一条规矩」「定时自动化」）+ `recent`（最近 4 条真实任务，按 createdAt 倒序） |
| `GET /coders` | 四个编程引擎就绪状态（10 秒缓存）：`claude`（CLI）、`codex`（CLI）、`kimi`（内置 API Agent，默认模型 `kimi-k2.5`）、`deepseek`（内置 API Agent，默认模型 `deepseek-chat`）；每项带 `id / label / kind("cli"\|"api") / model? / available / version / ready / note`，未就绪的 `note` 写明具体原因；同时返回 `credentials`（`deepseek` / `kimi` 各自的 `{ configured, source: "saved"\|"env"\|null, preview: "••••尾4位"\|null, baseUrl, model }`，**永不回传完整明文**） |
| `POST /coders/credentials` · `DELETE /coders/credentials/:engine` | 保存 / 清除界面配置的 API 编程引擎密钥（body `{ engine: "deepseek"\|"kimi", apiKey?, baseUrl?, model? }`；`apiKey` 留空表示只改模型或接口地址、沿用已存密钥）：落盘 `coder-keys.json`（0600、tmp+rename 原子写），立即写入 `process.env` 并 `resetCoderCache()` 无需重启即生效；非法 `engine`、非 http(s) `baseUrl`、缺 Key 一律 400；操作落审计且只记脱敏尾号，响应与审计均不含完整明文 |
| `GET /board` | 待办视图：`summary` + `needsAction` + `recent`（`?limit=` 默认 30 上限 100、`?offset=`，`recent` 按 `createdAt` **从新到旧**切页并附 `hasMore`；列表项剥离 `result.trace` 减负，另附 `contextId` 与 `source`；`deliberation` 保留） |
| `GET /gateway/policy` | 六图策略层：`levels` 直接取真实 `LEVEL_WHY`，`tools` 由真实 `TOOL_RULES` 动态生成（带 `level` 与 `why`），`trust` 返回按工具放权清单（`autoApprove` + `codeCwds`（兼容别名 `claudeCodeCwds`）+ `projects` + `candidates`，其中 `code_agent` 候选带 `cwds`） |
| `POST /gateway/trust` | 按工具逐项显式放权 / 收回：`{ tool, enabled, cwd? }` → 只允许三类真实 `approval: 'required'` 的 L2 工具（`screen_click` / `screen_set_text` / `code_agent`），其余工具与非法 `enabled` 一律 400；`code_agent` 必须带绝对路径 `cwd`（精确目录放权，不带 `cwd` 一律 400，且对该目录下所有编程引擎一视同仁），其他工具不带 `cwd`；开启与收回都落审计（带 `cwd`），开启后立即扫一轮当前挂起任务 |
| `GET /memory` · `POST /memory/recall` · `POST /memory/revoke` | 记忆系统：条目（tier/origin/source）/ 按 `{query}` 召回 / `{key}` 撤销一条记忆（若是 `rule:{botId}:{ruleId}` 规矩记忆，同步删除 `rules.json` 真值并记审计） |
| `GET /audit` | append-only 行为记录：`events` + 落盘条数 + 人可读 `record` |
| `POST /proactive/channel` | 打扰决策 `{importance, urgency, quietHours}` → `{channel, score, why}` |
| `GET /healthz` | 活着 + `mock` 标记 + 在飞/挂起读数 + `bots` 数（免鉴权） |
| `GET /` | 待办面板 HTML |
| `GET /settings/router` · `PATCH /settings/router` · `DELETE /settings/router` | 主 Router 模型配置：GET 返回 `configured / source / model / baseUrl / preview（尾4位）/ fallbackModels`；PATCH `{apiKey?, baseUrl?, model?, fallbackModels?, test?}` 保存（`test` 不为 false 时先真实 POST `${baseUrl}/v1/messages` 验证连通，失败返回 400 且不覆盖旧配置），落盘 `router-config.json`（0600）并立即重建 Router、热更新 `process.env`；DELETE 清除界面配置并精确恢复进程原环境变量 |
| `POST /settings/router/test` | 只测试不保存：`{apiKey?, baseUrl?, model?}`（密钥留空沿用已存配置）→ 真实请求 Anthropic 兼容 `/v1/messages` 返回 `{ok, latencyMs, model}` 或 400 |
| `GET /settings/remote-access` · `POST /settings/remote-access` | 手机局域网配对：GET 返回 `{enabled, listeningHost, port, preview, urls, bonjourUrl}`（不返回完整密钥）；POST `{enabled, rotateKey?}` **仅限回环来源调用**（非回环即使带有效 API_KEY 也 403），开启时生成/复用 `sbp_` 密钥（0600 写入 `remote-access.json`）、响应一次性返回 `apiKey` 并在 200ms 后动态把监听切到 `0.0.0.0`，关闭时恢复原回环地址和初始环境 `API_KEY` |
| `POST /tasks/:id/export` · `GET /tasks/:id/export` | 导出任务完整 Markdown（原始需求 + 完整结果/圆桌定稿，0600）：POST 写入 `${SUPERDESK_EXPORT_DIR:-~/Downloads/SuperBot}/exports` 返回 `{path, filename, markdown}`；GET 直接返回 `text/markdown` 附件 |
| `POST /backup` · `GET /backup` | 不含密钥的数据备份（标准 gzip tar，0600，白名单数据 + `backup-manifest.json`）：POST 写文件到 `~/Downloads/SuperBot/backups` 并记审计，GET 下载附件；明确排除 `router-config.json`、`coder-keys.json`、`remote-access.json`、`webhooks.json`、`collab.json`、`.env`、`env.sh` |
| `GET /webhooks` · `POST /webhooks` | Webhook 管理（需全局管理鉴权）：GET 列表只含哈希尾号 preview；POST `{name, task, botId?}` 创建并一次性返回完整 `token`（`whk_...`）与 `path`（`/hooks/wh_...`），持久化只存 SHA-256 哈希（0600） |
| `PATCH /webhooks/:id` · `DELETE /webhooks/:id` · `POST /webhooks/:id/rotate` | 修改名称/预设指令/启停 `{enabled}` / 删除 / 轮换 token（旧 token 立即失效，返回一次新 token） |
| `POST /hooks/:id` | **外部事件入站（免管理面 API_KEY，但必须过独立 webhook token）**：头 `x-webhook-token` 或 `Authorization: Bearer`；每 hook 每分钟限 20 次（验证失败/暂停不计额度），请求体上限 256KB、payload 截断 20000 字符；外部内容经防注入剥离并以 `<data origin="web" source="http-webhook">` 标签拼在预设指令后；支持 `x-delivery-id` / `x-github-delivery` 幂等返回同一 `taskId`（202） |

**鉴权规则（`src/collab/collab-store.ts` 统一鉴权 + `src/auth.ts` 放权闸门）**：
- `/healthz` 与外部入站 `/hooks/:id` 不走全局鉴权（后者独立校验 webhook token）。
- 其余端点支持三类凭据：主 `API_KEY`（或局域网配对密钥，身份为 `owner`、`via:"master"`）、有效成员令牌 `sbt_...`（身份与角色取成员表）、未设 `API_KEY` 时的本机回环（`owner`、`via:"loopback"`）。
- **非空错凭据一律 401**：只要带了非空 `x-api-key`，不匹配主 `API_KEY` 也不是有效成员令牌就返回 401（本机回环同样如此，绝不静默升级为 owner）；已停用成员令牌返回 403；未设 `API_KEY` 时非回环且无凭据仍 403。
- **角色路由矩阵（RBAC）**：`owner` 全通；`member` 不能访问 `/settings*`（含局域网配对开关）、`/collab/workspace` 写、`/collab/members*` 写、`/coders/credentials*`、`/webhooks*` 管理、`/backup`、`/gateway/trust`、`/context/file`、`/audit`、`/memory` 与 `/memory/*`；`GET /collab/spaces` 对登录成员放行；`/collab/me/push*` 对任何角色放行（含 viewer，限本人配置）；`viewer` 其余仅允许 `GET/HEAD`（同样排除 owner-only 项）和 `POST /tasks/:id/notes`，其余写操作一律 403。审批另过 `canApproveByPolicy(identity, taskId)`（按任务所在空间的策略判定）：viewer 恒拒；默认 `owner_only`（旧数据缺省也归一为 `owner_only`）仅 owner；即使空间切到 `members`，`role === "member"` 且本人是任务发起人时仍 403（发起人回避，owner 不受此限）。

**空间隔离、个人视图、额度与成员推送规则**：
- 成员令牌强制绑定 `member.spaceId`（忽略 `x-space-id` 头）；owner（主密钥/回环/owner 角色）可用 `x-space-id` 头或 `?spaceId=` 切换（空间不存在 400）。任务空间取协作索引 `entry.spaceId` → `blackboard.spaceId` → 空间仍存在则沿用，否则回落 `default`（空间删除后的历史任务自然归入默认空间）。跨空间的 `/board`、`/suggestions`、`/tasks/:id`（详情/审批/取消/meta/认领/指派/备注/changes/diff）与 `/automations` 均过滤或 404；`/dispatch` 的 `contextId` 上下文拼接先按空间过滤记录，跨空间 `contextId` 不带入他空间内容。非 `host-owner` 的 `POST /tasks/:id/meta` 将 `pinned/archived` 写入 `memberViews[memberId]` 个人视图，`title` 仍共享。
- 月度用量按任务 `usageTotal` 相对已计量的正差值累计（内存幂等游标，重复同步不重复计数），成员派活 `/dispatch` 与手动 `POST /automations/:id/run` 前执行 `checkMemberQuota`（超额 429）；成员自有推送在挂起/完成/失败时按任务发起人/负责人路由、按 `memberId` 独立去重（`pushedMemberKeys`），与全局 `remoteNotify.enabled` 解耦。
- **服务端路径读文件与发起人归属**：`POST /context/file` 仅 owner 可调用且写审计（记文件名与路径），`research-tools.ts` 的敏感名/目录段黑名单（含 `router-config.json`、`remote-access.json`、`collab.json`、`webhooks.json`、`settings.json`、`env.sh` 与 `.ssh`/`.aws`/`.gnupg`/`.kube`/`.docker` 任意路径段、kubeconfig）对 owner 同样生效返回 400。任务发起人归属：`POST /dispatch` 记调用成员；手动 `POST /automations/:id/run` 记调用成员（写审计 `by`）；定时触发记 `${createdByName}（定时）`；Webhook `/hooks/:id` 记 `Webhook · <名称前20字>`。局域网配对候选 URL 过滤 `utun`/`awdl`/`llw`/`bridge`/`docker`/`vmnet` 等虚拟网卡，私网 IPv4 优先，`bonjourUrl` 单独保留。
- 额外闸门：`POST /settings/remote-access` 即使鉴权通过也必须来自回环 socket；放权写操作（`/gateway/trust`）配了 `API_KEY` 必须过 `API_KEY`、没配必须来自回环。`auth.ts` 的单主密钥 `authorizeRequest` 仍保留供纯函数测试使用。

## 关键架构决定（都是踩过的坑）

### 1. 带审批的工具不能放在 `@SubAgent` 里

实测：`agentia` 的 `subagent.js:132-139` 会把子 agent 的 `suspended` 转成 `is_error` 的 tool_result 回主 agent，不向上传播。结果是顶层 run 直接走到 `end_turn`，手机永远收不到审批请求。

所以：
- **纯文本 Worker**（researcher / writer）用 `@SubAgent` —— 隔离、无副作用、无挂起，符合 super-agent 的 Worker 隔离。
- **本地操作工具**（带 `approval: 'required'`）挂在 Router 顶层 —— 挂起能正确传播到 `AsyncRunner` 的 `suspended` 状态。

这是 agentia 约束下的正确落点。真要完全复刻 DeepSeek 的"Worker 是独立实体"，应把每个 Worker 做成独立 app、Router 通过 A2A 派发——那样挂起留在 Worker 自己的 run 里。骨架阶段不做。

### 2. mock 模式用全局单一 client

Router 派活、Worker 内部工具调用是同一次 run 里的多次模型调用，脚本计数器必须串起来。早期在每个注入点 `new` 一个 mock client，各自从第 0 步开始，链路直接错乱（`capability local_operator status=error`）。现在统一用 `mockClient` 单例 + `resetMockScript()` 归零。

### 3. 持久化用 FileTaskStore

JSONL 追加写，重启 `resumePending()` 续跑未完成任务。这是相对上一版 `duo-agent`（内存 Map，重启丢）的实质改进。生产换 PostgreSQL 只需替换 store。

### 4. 新建 bot 是数据，不是代码

`src/bots/bots.ts`：内置五条（research / writer / ops / coder / translator）写死在 `SEED`，每位带 `skills`（小研 检索 / 对比 / 分析 / 多步推理，小墨 起草 / 润色 / 摘要 / 邮件，小操 读界面 / 点击 / 填表 / 发消息，小码 改代码 / 修 bug / 重构 / 跑测试，小翻 中英互译 / 保留术语 / 地道表达），用户新建的存 `.superdesk/bots.json`（`SUPERDESK_BOTS` 可改路径），重启不丢。`toolsOf(bot)` 按 kind / id 推导工具列表（ops→screen_*，code→code_agent，research→researcher，writer→writer，translator→translator，其他→delegate），`/hive` 和 `/route` 共用。

- 路由器名单是**装配期**从 `listBots()` 现拼进 Router system 的（`app.ts` 的 `ROUTER_SYSTEM()`），所以 `POST /bots` 写盘后要 `createApp` 重建一次 Router。
- 自建专员统一走 `Workers.delegate({ botId, task })`：一个 `@SubAgent`，它的 `system` 是函数形态，调用时按 `task.botId` 从 `BotDef` 现拼角色与职责。加一个 bot 不用加装饰器。
- 自建只允许 `kind:"text"`：`ops` 类要带 `approval:'required'` 的工具，而上一条约束决定了它不能跑在 `@SubAgent` 里。

### 5. Coding 任务：四引擎编程层（Claude Code / Codex / Kimi / DeepSeek，统一走 `code_agent`）

编程任务统一由 Router 顶层工具 **`code_agent`**（`src/workers/coding.ts`，`approval:'required'`，`strict:true`；和 `screen_*` 一样不能放进 `@SubAgent`）承接，不再绑死某一个 CLI。适配层在 `src/coding/coders.ts`（CLI 适配）+ `src/coding/code-agent.ts`（内置 API 编程 Agent）。

入参：`{ cwd, task, mode: "edit"|"plan", engine: "auto"|"claude"|"codex"|"kimi"|"deepseek" }`（四个都 required；Router system 要求**只有用户点名引擎时才填具体值，否则一律 `auto`**）。

| 引擎 | `kind` | 实际执行方式 | 就绪条件（`ready`） |
|---|---|---|---|
| `claude`（Claude Code） | `cli` | 本机 `claude` CLI：edit 用 `-p <prompt> --output-format json --dangerously-skip-permissions`，plan 用 `--permission-mode plan`，解析 JSON `result / is_error / num_turns / total_cost_usd` | `claude` 在 PATH（或 `SUPERDESK_CLAUDE_BIN`）里且 `probe` 已登录 |
| `codex`（Codex） | `cli` | 本机 `codex` CLI：`codex exec --cd <cwd> --skip-git-repo-check --color never -o <临时结果文件>`，plan 加 `--sandbox read-only`，edit 加 `--sandbox workspace-write --full-auto`，读 `-o` 文件里的最终回复 | `codex` 在 PATH（或 `SUPERDESK_CODEX_BIN`）里且 `login status` 已登录 |
| `kimi`（Kimi Code） | `api` | **内置 API 编程 Agent**（`runApiCodingAgent`，基于 agentia `runAgent`，Anthropic 协议，无需装任何 CLI） | 有 Key：`SUPERDESK_KIMI_API_KEY` → `KIMI_API_KEY` → `MOONSHOT_API_KEY`；baseURL 取 `KIMI_CODE_BASE_URL` / `KIMI_BASE_URL` / 默认 `https://api.moonshot.cn/anthropic`；模型 `KIMI_CODE_MODEL`（默认 `kimi-k2.5`） |
| `deepseek`（DeepSeek） | `api` | **内置 API 编程 Agent**（OpenAI 兼容协议，默认非流式，`DEEPSEEK_STREAM=1` 可开流式，无需装 CLI） | 有 `DEEPSEEK_API_KEY`；baseURL 取 `DEEPSEEK_BASE_URL`（默认 `https://api.deepseek.com`）；模型 `DEEPSEEK_MODEL`（默认 `deepseek-chat`） |

- **选引擎规则（绝不偷换）**：`engine: "auto"` 按 `claude → codex → kimi → deepseek` 顺序挑第一个 `ready` 的（本机订阅优先，API 兜底）；显式指定未就绪引擎直接报错并返回该引擎未就绪的具体原因（例如缺 `DEEPSEEK_API_KEY` 或未登录），**绝不悄悄换成别的引擎跑**。全部未就绪时报错里列出四个引擎各自的原因。`SUPERDESK_CODE_ENGINES`（逗号分隔，如 `kimi,deepseek`）可限定只启用哪几个引擎。
- **内置 API 编程 Agent（`src/coding/code-agent.ts`）**：
  - 工具集：`list_files`、`read_file`、`search_text`（支持 `ignore_case` / `regex` / `include` / `exclude` 过滤，底层优先 rg / git grep / 系统 grep，结果截断显式提示未列全）与 `bash`（plan 与 edit 都有）；`write_file`、`edit_file`、`run_command` **只在 `mode: "edit"` 提供**。
  - 路径沙箱：`resolveInsideCwd` 用 `realpathSync` 与最近存在祖先目录做真实路径校验，拒绝 `..` 越界、符号链接逃逸与 `.git` 写入；plan 模式的 `bash` 走 macOS `sandbox-exec` 内核只读沙箱（禁止写文件、禁止联网、禁止读取 `.env`/密钥），edit 模式的 `bash` / `run_command` 在 cwd 下执行（超时 1–120s，输出首尾保留截断）。
- **审批与诚实标注**：`code_agent({ cwd, task, mode, engine })` 先挂起，前端审批卡如实标出目标引擎（auto 显示「自动选引擎」，具体引擎显示对应名字）；CLI 引擎给真实命令预览，API 引擎不伪造 `$` 命令。执行结果首句自带真实引擎与模型（如 `Kimi Code（kimi-k2.5 · 内置编程 Agent）完成了…`）。
- **cwd 从哪来**：`listProjects()` 扫 `SUPERDESK_PROJECT_ROOTS`（默认 `~/Documents/development:~/WorkBuddy`）下带 `.git / package.json / nsh.json / Cargo.toml / pyproject.toml / go.mod` 的目录（两层）作为候选，收到 `~` 会展开，拒绝 `/`、家目录、不存在的路径；同时 `code-agent.ts` 内部再做一次 cwd 真实目录校验。
- **不花额度也测得到**：`SUPERDESK_CLAUDE_BIN` / `SUPERDESK_CODEX_BIN` 可指向假脚本；`test/verify.ts` 用假 CLI 断言 argv、cwd、审批挂起与结果回传，并在离线子进程清空所有 API Key 验证 auto 顺序与显式未就绪不偷换。`npm run verify:code-agent`（`test/code-agent.ts`）注入假 `ModelClient` 离线覆盖内置 Agent 的写文件、跑命令、plan 只读、路径越界与符号链接拒绝。
- **超时与 mock**：单次执行 `SUPERDESK_CODING_TIMEOUT_MS`（默认 600s，`AbortController` + CLI SIGTERM 后 3s SIGKILL）；整条 run `RUN_TIMEOUT_MS` 默认 900s。mock 模式 coding 走 `code_agent`（input 带 `engine: "auto"`）挂起 → `mockContinue()` 批准后续跑，`SUPERDESK_MOCK_CWD` 指定 mock 的 cwd。

### 6. mock 脚本按任务内容选链路（ops / coding / research / writer / multi）

`src/mock.ts` 的 `pickFlow(task)`（v16 起 `resetMockScript` 还接受 `force` 与 `botId`，点名时走 `flowForBot`）：

| flow | 命中 | 脚本 |
|---|---|---|
| `ops` | `打开 / 点击 / 点开 / 填写 / 发送 / 邮件 / 窗口 / 截图` | `screen_*` 三步 + 点击挂起等批准 |
| `coding` | 代码 / bug / 测试 / 接口 / 项目 … | `code_agent`（挂起，`engine: "auto"`）+ 终局回复 |
| `research` | `查 / 调研 / 分析 / 对比 / 研究 / 了解 / 搜` | `researcher({question})`（`tu_research`）→ 独立上下文跑一轮 → 报告回流 → 终局回复 |
| `writer` | `写 / 整理 / 润色 / 起草 / 周报 / 摘要 / 稿 / 文案 / 总结` | `writer({brief})`（`tu_writer`）→ 草稿回流 → 终局回复 |
| `multi` | 同时命中 research 与 writer（如「帮我调研 NSH 的动效写法，再整理成一份周报」） | `tu_research` 先跑 → `tu_writer` 带着调研报告当 brief 再跑 → 小助汇总成稿 |
| `translate` | `翻译 / 译文 / 译成 / 译为 / 英译中 / 中译英 / translate` | `translator({text, target?})`（`tu_translate`）→ 小翻独立上下文给译文 → 终局回复 |
| `delegate` | 点名了自建专员（`botId` 不在内置名单） | `delegate({botId, task})`（`tu_delegate`）→ 该专员的子上下文 → 终局回复 |
| `swarm` | research 且带 `并行 / 同时 / 分别 / 两路 / 双线 / 一起` | 同一个 turn 发两条 `researcher` tool_use（`tu_hive_a` / `tu_hive_b`）并行 → 两段报告回报 → 小助汇总 |

- 优先级：ops > coding > translate > 自建专员/点名 > swarm（research + 并行）> multi（research + writer）> research > writer > 兜底 research。
- `flowForBot(botId)`：点名某位专员时选对应脚本（research / writer / translator / ops / coder，其他非 assistant 走 delegate）；`POST /route` 的 `planForBot` 对 `assistant` 视为不点名。
- 专员脚本让 trace 里真的出现 `attributes.subagent: "researcher" / "writer"` 的能力 span 和各自独立的 `llm.turn` 子 span（不是 Router 假装），botfloor 的会话模式就是靠这份 trace 展开成多段会话的。
- `test/verify.ts` 5.8 节派「帮我调研 NSH 的动效写法，再整理成一份周报」，断言能力 span 同时含 `researcher` 与 `writer`、trace / `finalText` 里出现 `tu_research`、`tu_writer`、`小墨`。
- 真模型下不走这套脚本：Router 自己决定调 `researcher` 还是 `writer` 还是 `delegate`，trace 形状相同。
- **多引擎扩展**：`CODER_IDS` 表驱动 `claude / codex / kimi / deepseek` 四个引擎的检测与执行；要继续接其它 CLI，只需在 `src/coding/coders.ts` 注册对应的探测与 argv 构造函数。
- **`.env.example` 新增**：`SUPERDESK_CLAUDE_BIN`、`SUPERDESK_CODING_TIMEOUT_MS`、`SUPERDESK_PROJECT_ROOTS`。

### 7. 蜂巢投影 + 分工预判（v16）

v16 给工作台补了「用户先说一句话，系统先把分工摊开」的三块只读能力，全部**不调模型**：

- **`src/router/routing.ts` · `planRoute(task, bots, targetBotId?)`**：和 `pickFlow` 同序的分工预判，产出 `RoutePlan`（`intent: ops | coding | research | writer | translate | multi | swarm | custom | direct`、`steps`、`approvals`、`summary`）。规则顺序：ops 关键词 → coding 关键词 → 自建专员被点名（名字 / 独有 role，且 role 不与五个内置角色重名）→ translate → 自建专员（brief 分词命中，且不是 research/write）→ swarm → multi → research → writer → custom → research；`botId` 给了就走 `planForBot` 单人计划（`intent:"direct"`）。`stepOf(bot, action?, needsApproval?)` 写清这一步做什么、要不要批准；`TEMPLATES` 是 6 条起手式（调研对比 / 调研成稿 / 并行调研 / 翻译润色 / 修个 bug / 本机操作）。
- **`src/bots/hive.ts` · `buildHive(records, bots, inFlight)`**：从任务记录反推每位专员此刻的状态再汇总给 UI：
  - `workersOf(rec)`：`spec.messages` 的 tool_use 名 + trace 的 `attributes.subagent` + `tool.input` + `approval.requested` + `tool.output` 里的工具名 → worker 集合（`screen_*`→ops、`code_agent`（兼容旧 `claude_code`）→coder、`researcher`→research、`writer`→writer、`translator`→translator、`delegate` 取 `input.botId`→自建）；`executorOf(rec)`：单 worker → 那位专员，多 / 无 → `assistant`。
  - 每位：`skills`（从 `BotDef`）、`tools`（`toolsOf`）、`trust`（ops/code=approval，router=router，其他=auto）、`status`（有 `needs_approval`→waiting，有 `running/queued`→working，否则 idle）、`currentTaskId/currentTitle`、`activeCount`、`stats{total,done,failed,tokens,cost}`（按 `executor` 归属）；小助的 stats 只算 `executor === assistant` 的任务，status / currentTask 看所有在飞任务。
  - `summary`：`total / inFlight / needsAction / tokensTotal / costTotal / working / waiting / idle`（working/waiting/idle 不计小助）。
- **`GET /suggestions`**：`TEMPLATES` + 最近 4 条记录（`{taskId, title, status}`，title 取 `spec.messages[0]` 用户原文）。
- **verify**：5.9 节直接调 `planRoute` 断言 multi / ops+approvals / translate / swarm / direct 与 `/suggestions`；5.10 节走真实 `/dispatch`：翻译任务 trace 里有 `attributes.subagent:"translator"` + `tu_translate`、点名 translator 绕过关键词（「把这句话换个说法：今天心情很好」）、点名自建专员出 `tu_delegate`、并行调研出现两段 `researcher` 能力 span；5.11 节断言 `/hive` 首位是小助（router）、共 7 位（小助 + 5 位内置 + 1 位自建）、skills/tools/trust 与 stats（research ≥2、translator done ≥2、router total ≥1、summary tokens > 0）。

### 8. 深度参考 Mira 的 bot 能力（v17：规矩 / 自动化 / 助手市场 / 助手设置 / 点名 / 查重）

v17 把 Mira bot 文档里的几块能力做进 superdesk，全部是**数据 + 不调模型**的确定性逻辑，界面只负责把它们摆出来：

- **长期规矩 `src/bots/rules.ts`**：`.superdesk/rules.json`（`SUPERDESK_RULES` 可覆盖），按 `botId` 分组。`extractRule(text)` 认「以后 / 今后 / 从今往后 / 往后 / 记住 / 请记住 / 记一下」开头并剥出正文；`resolveMention` / `stripMention` 认文本里的 `@名字` / `@id`；`addRule`（同文本去重、每位最多 12 条）、`removeRule`、`rulesOf`、`allRules`。`/dispatch` 先判规矩：归属 = 点名（`@` / `botId`）> 关键词预判出的唯一专员（兜底小研的泛泛「记住……」算小助自己的）；记完照常落一条 succeeded 记录回「记下了：… 以后每次开工都会带上这条规矩。」（mock 的 `pickFlow` 也先认规矩，所以带不带 `botId` 都能回对脚本）。`delegateSystem` 与 `ROUTER_SYSTEM` 都拼上「长期规矩（用户明确要求以后都照做，必须遵守）」，真模型开工时会遵守。
- **定时自动化 `src/automations/automations.ts`**：`.superdesk/automations.json`（`SUPERDESK_AUTOMATIONS` 可覆盖）。`parseAutomation(text)` 认 `每天 / 每日 / 天天 / 每个?工作日 / 每周X / 星期X / 礼拜X` + 时间（`N点` / `N:MM`，支持 半 / 分 / 凌晨 / 早上 / 上午 / 中午 / 下午 / 晚上），拆出 `title` 与 `schedule{freq,hour,minute}`；`nextOccurrence`、`addAutomation`、`removeAutomation`、`setAutomationEnabled`、`recordAutomationRun`、`dueAutomations`。`main.ts` 里 `setInterval` 每 30 秒（`unref`）把到点的用 `submitTask(title, { source:"automation", botId })` 派活并推进排期——和 `/dispatch` 同一条链路，结果照常落进 `/board`。`/dispatch` 说「每天早上 9 点……」也会直接建一条并返回 `automation`。
- **助手市场 `src/bots/market.ts`**：`TEAMS` 三个助手团——内容团（小选组长 `canCall` 小核 / 小润、小核事实核查、小润文字润色）、产品团（小需组长 `canCall` 小测、小测验收测试）、本地化团（小审组长 `canCall` 小术、小术术语管理）——和 `SINGLES`（会议纪要 / 邮件助理 / 提纲助手 / 清单助手）；`listMarket()` 带 `installed`；`installMarket(kind, id)` 逐个 `createBot`、同名跳过、全已存在 400「「X」已经在蜂巢里了」、组长装完把 `canCall` 的名字映射成 id。
- **助手设置 `src/bots/bots.ts`**：`BotDef` 加 `agent: "agentia" | "claude-code" | "local" | "default"`、`effort: "low" | "medium" | "high" | "xhigh"`、`quota: "auto" | "space"`、`workspace: string`、`canCall: string[]`；内置五位各有默认（小研 agentia/high、小墨 agentia/medium、小操 local/medium、小码 claude-code/high、小翻 agentia/medium），旧 `bots.json` 读进来按默认补齐。`updateBot(id, input)` 逐字段合并（改名查重、brief 非空、hue 1–5、skills 解析、新字段校验），内置 400、不存在 404；`PATCH /bots/:id` 成功后重建 Router。
- **@ 点名**：`/dispatch` 与 `/route` 都先 `resolveMention(task, bots)`（文本里的 `@名字` / `@id`，等同 `botId`；`stripMention` 留给正文）。`/route` 还会带当前活跃任务（queued / running / suspended）算查重：`similarity`（normalize + 字符二元组 Dice ≥ 0.62，或包含且较短 ≥ 6 字）→ `findDuplicate` → `RoutePlan.duplicateOf:{taskId,title,status}`（`rule` / `automate` 不做查重）。
- **`RoutePlan` 扩展**：`intent` 加 `"rule" | "automate"`，带 `rule?:{botId,name,text}`、`automation?:{human,task,schedule}`、`duplicateOf?`；`TEMPLATES` 加「记一条规矩」「定时自动化」共 8 条；`isWrite` 补 日报 / 汇总；`buildHive(records, bots, inFlight, rules)` 给每位带上设置与 `rules`，小助的 `canCall` 是所有专员 id。
- **verify**：5.12 规矩（「以后……」→ 小翻、`@小墨` + 以后 → 小墨、泛泛的「记住拿不准的先问我」→ 小助、`POST/DELETE /bots/:id/rules`）；5.13 助手市场（初始未装 → 添加内容团 3 位 + 组长 `canCall` → 重复拒绝 → 单个会议纪要 → `PATCH` 设置 → `PATCH` 内置 400 → `installed`）；5.14 自动化（`POST /automations` 听出每天 09:00、听不出 400、`/dispatch` 每周一 10:30、列表、立即跑一次 → 小墨汇总 + `lastTaskId`、暂停、删除）；5.15 `/route` 认 rule / automate / `@点名`、`@小翻` 派活走 `tu_translate`、开工查重 `duplicateOf`、`/hive` 带规矩与设置；重启持久化加市场专员 / 规矩 / 自动化。

## 常驻型个人 Agent：六图策略层（已落地）

对照用户给的 6 张「常驻型个人 Agent 架构图」，superdesk 不只是编排骨架——框架原语（`AsyncRunner`/`resumePending`/`approval:'required'`/`MemoryStore`/`middleware`）之上，把图里那套**产品策略**做成了 `src/runtime/` 六个可断言模块。

| 图 | 模块 | 落地方式（不改引擎、不动门禁） |
|---|---|---|
| 2/6 四层架构 | `index.ts` | `SuperdeskRuntime` 装配四层；审计落盘 `.superdesk/audit.jsonl`（跟随 tasks 目录），进程级单例 |
| 3/6 记忆系统 | `memory.ts` | 写入（提炼→敏感过滤→旧值撤销）/ 召回（改写→时效衰减→预算裁剪）/ 分层晋升 working→episodic→semantic→profile；「以后……」规矩走 `writeFact` 直接写 profile 层（规矩是已提炼好的事实），与 `rules.json` 双写不改其契约 |
| 4/6 工具网关 | `gateway.ts` | L0 只读放行 / L1 可撤销 / L2 一次性令牌+24h 超时 / L3 拒绝；幂等键；挂 `createApp({ middleware })` 缝——L3 真拒绝，L0-L2 审计+幂等，**挂起仍走框架 `approval:'required'`**，不重复实现状态机 |
| 5/6 主动调度 | `proactive.ts` / `output-gate.ts` | 打扰决策 重要性×紧急度×免打扰 → push/wechat/email-digest/silent（`/proactive/channel` 可查询）；定时自动化实际去重靠 `submitTask` 的 `coalesceKey` 合批门禁、连续失败自动暂停与 `output-gate` 三级投递门控 |
| 6/6 安全+恢复 | `trust.ts` / `checkpoint.ts` | 外部内容（邮件/web/转发）注入指令剥离 + 标 `origin=web`，**来源比自称可信**（传 `origin=user` 也不能冒充）；`CheckpointLog` 提供步骤固化/回放工具方法（类级单测覆盖），Agent 任务崩溃恢复实际走 `resumePending()` + FileTaskStore 整轮续跑（非步骤级快照回放） |
| 横切 | `audit.ts` | append-only 行为记录（trace_id / token / 成本 / 风险等级），用户可见「Agent 做过什么、为什么」 |

**新增只读端点**（现有端点契约一行未动）：

| 端点 | 返回 |
|---|---|
| `GET /gateway/policy` | L0–L3 说明 + 各工具分级 |
| `GET /memory` | 记忆条目（tier / origin / source / 可撤销） |
| `POST /memory/recall` `{ query }` | 召回注入 + 来源标注 + 查询改写 |
| `GET /audit` | 行为记录 + 落盘条数 + 人可读 record |
| `POST /proactive/channel` `{ importance, urgency, quietHours }` | 打扰决策（channel / score / why） |

**接入点**（叠加，不替换）：`/dispatch` 入口挂信任边界（仅外部 source 生效，用户直接派活原样）；「以后……」分支写 profile 记忆 + 审计；`buildRouter` 挂 gateway middleware（L3 直接抛错拒绝；L0-L2 只记风险分级审计，真实挂起/批准/放权由框架 `approval:'required'` 与 `AsyncRunner.approve` 承接，`ToolGateway.decide/approve` 的一次性令牌与 `idempotent` 为独立策略原语，不重复拦截宿主任务流）；打扰分级经 `/proactive/channel` 与 `output-gate` 落地。

### 路由硬约束与上下文成本控制（v40）

- **显式点名不漂移**：用户带 `botId` 点名专员时，首条消息除保留 `@专员名` 前缀外，追加【指定专员执行】块，明确该专员对应的交付工具（writer→writer、research→researcher、translator→translator、ops→screen_*、code→code_agent、自建文本助手→delegate(botId)），要求工具/引擎未就绪或审批被拒时如实报错，不得擅自改派其它专员。
- **大附件落盘瘦身**：附件合计 ≤8,000 字保持全文内联；>8,000 字时全文以 `0o600` 权限落盘到 tasks 同目录 `attachments/`（7 天自动清理），Router 上下文只带落盘绝对路径 + 前 1,200 字预览，专员用 `read_text_file` 按需读取全文。
- **简单交付自适应复核**：无本机/代码副作用工具的短回答（≤120 字、判据 ≤2 条且规则自检零问题）或规矩确认只跑确定性规则自检，省去一次模型复核往返（`verification.mode === 'rules'`）；设 `SUPERDESK_VERIFY_MODEL=0` 可全局关闭模型复核。复杂交付仍走模型复核与一次纯文本修订。
- **记忆直达执行专员**：researcher / writer / translator / delegate 的 `system(task)` 按各自入参召回非 `rule:` 长期偏好，避免 Router 转述丢失细节。

**验证**：`npm run verify` **74/74**（原门禁零回归）、`npm run verify:runtime` **37/37**（逐图断言）、`typecheck` 0 错、`build` ✓。两个真实适配缺口在移植时修掉：规矩文本不该再过领域提炼器（加 `writeFact`）；信任边界的「不可冒充」按 source 判定而非调用方自称。

### 评审修复：审计回放与真实入账、记忆持久化、上下文续接（v36）

- **审计回放与 seq 归一化**：`PersistentAuditLog` 启动回放 `audit.jsonl` 时只恢复原始 `at` 等字段，`seq` 按文件顺序由超类重新编为 `1..N` 并原子重写一次磁盘文件（历史上多次进程各从 `seq=1` 写出的重复序号不再混进内存，前端按 `seq` 作列表 key 不会撞车）。`POST /dispatch`（普通派活 / 建规矩 / 建定时 / 开圆桌）、`POST /tasks/:id/approve`（批准 / 拒绝附 `reason`）、新建 / 删除规矩、撤销记忆都会写审计。`TaskInputError` 与带 `status` 的业务错误按对应 4xx 返回（如 400），其余 500。
- **记忆持久化与规矩真值联动**：`MemorySystem` 支持文件持久化（默认跟随 `tasks.jsonl` 目录下的 `memory.json`，tmp 写后 rename 原子替换，构造时回放，`:memory:` 不落盘）。每条规矩的记忆 key 为独立的 `rule:${botId}:${ruleId}`（同一位专员多条规矩不再共用 key 互相覆盖），启动时 `rules.json` 幂等同步进记忆；撤销记忆、增删规矩双向同步。
- **上下文续接不用假 sessionId**：agentia 在未配 `sessionStore` 时传 `options.sessionId` 会当场抛 `TaskInputError`。`src/tasks/context.ts` 改为按 `blackboard.contextId` 从 `FileTaskStore` 找同一链最近 8 条非 `cancelled` 记录（用户原话优先取 `blackboard.taskText` 并兜底剥离注入块；失败记录写入简要错误摘要），按预算截断拼成【承接上下文】块；普通任务附在用户消息后，圆桌作为 `contextText` 传给 `runRoundtable` 进各轮 prompt 背景而不污染议题标题。定稿后 `submitTask` 结果落盘，重启后仍能承接。
- **测试**：`npx tsx test/review-fixes.ts` 覆盖上下文纯函数、定时区间 / 工作日 / 无时间标记、审计落账与重启回放（含 seq 连续唯一与后续入账不撞号）、记忆持久化与撤销联动、无时间 400 拦截、`/board` 剥 `result.trace` 与按最新优先分页（第一页第一条即最新任务、两页不重叠）。

### 按工具逐项显式放权：信任梯度（v37）

不做「开启越多就整体放开」的黑盒信任分，而是**按工具类型逐项显式放权**——只有你亲手开启并确认过的工具，才允许免审批自动批准；未开启的工具一律照常挂起等你批。

- **默认空集与可放权白名单**：`TrustPolicyStore`（`src/runtime/trust-policy.ts`）默认 `autoApprove = []`。只有三类在代码里声明了 `approval: 'required'` 的 L2 工具在可放权目录里：`screen_click`、`screen_set_text`、`code_agent`。未知工具名、L3 禁止工具或拼错的工具名一律 400 拒写，绝不会因为配置一个名字就改变它的网关风险等级。
- **落盘持久化与收回无摩擦**：放权清单保存在 `trust-policy.json`（默认与 `tasks.jsonl` 同目录，可用 `SUPERDESK_TRUST` 覆盖；`TASKS_FILE === ':memory:'` 或测试 `auditFile: ':memory:'` 时自动走内存不落盘）。写盘采用 tmp + rename 原子替换。开启需要前端二次确认；收回立即生效。
- **原生 approve 通道自动放行，身份可区分**：`TrustAutoApprover` 每 1.2s 扫一次 `store.list()` 中 `suspended` 且 `suspendedReason === 'approval'` 的任务，`/tasks/:id` 与 `/gateway/policy` 读取时也会轻推（500ms 节流）触发即时扫描，开启放权后立刻扫一轮。单任务在飞锁防并发重复批准。
  - **只批已放权的子集**：同一回合混有已放权与未放权工具时（agentia 审批是回合级全有或全无），利用 `AsyncRunner.approve` 支持部分决定的特性，只把已放权的 `tool_use_id` 以 `{ approved: true, reason: "命中你的免审批放权：<tool>" }` 传入，`decidedBy` 固定为 `'trust-policy'`；未放权项继续留在 `pendingApprovals` 里等人工。
  - **绝不代批陌生项**：找不到对应 `tool_use` 名称的 id 一律不碰。
- **审计诚实可追溯**：放权开启、收回、以及每一次自动批准（**仅在 `runner.approve` 成功返回后**，与人工并发批准冲突时不记假账）都会写入 append-only 审计。任务详情 trace 的 `approval.decided` 事件携带 `decidedBy: "trust-policy"` 与原因，前端会话步骤显示「已批准 · 放权自动批准」，而不是冒充「你」。
- **验证**：`npm run verify:trust`（`test/trust-policy.ts`）覆盖纯函数白名单校验与混合挂起只批放权子集、默认未放权挂起不偷跑、挂起中开启立即放行并落 `trust-policy`、审计记录、重启后放权持久化、收回后恢复人工与旧字段迁移；`npm run verify` **80/80**、`npm run verify:runtime` **37/37** 全过。
- **按项目目录精确放权（原 v38 `claude_code` → 现 v39 `code_agent`）**：
  - `TrustPolicyStore` 除 `autoApprove`（`screen_click` / `screen_set_text`）外单独维护目录集合，落盘字段为 `codeCwds`（接口同时返回兼容别名 `claudeCodeCwds`，加载时优先读 `codeCwds` 回退读 `claudeCodeCwds`，老用户的目录放权无损迁移；旧文件里的裸 `claude_code` 布尔放权不迁移成全目录放行）。`setAutoApprove('code_agent', true, cwd)` 缺 `cwd` 或非绝对路径直接抛错（接口 400）。
  - `isAutoApproved('code_agent', input)` 仅当 `input.cwd` 为绝对路径且 `resolve(cwd)` 精确命中白名单才放行：子目录不连带、`..` 越界不命中、尾斜杠归一。**目录放权对 `code_agent` 下所有编程引擎生效**（Claude Code / Codex / Kimi / DeepSeek 同权，工具入参里显式点名的引擎也不会绕过目录校验）。
  - `policyPayload({ projects })` 返回 `codeCwds` 与 `projects`（`listProjects()` 真实本机项目），`candidates` 中 `code_agent` 带 `cwds` 数组；审计 detail 记录 `cwd`。
- **v39 多引擎实测与离线验证**：`npm run typecheck` 0 错、`npm run verify` **80/80**（原 74 + 新增 6 条多引擎用例：假 Codex argv/plan 沙箱参数、auto 优先 Claude 回退 Codex、显式未就绪 DeepSeek/Codex 报错不偷换、全未就绪列出全部原因）、`npm run verify:runtime` **37/37**、`npm run verify:trust` 与 `npm run verify:code-agent`（5 组内置 Agent 沙箱/只读用例）全过。真机 E2E 实测：临时项目目录开启 `code_agent` 放权后派「用 Kimi 新建 hello-superbot.txt 并 cat 验证」，Router 调 `code_agent`（`engine:"kimi"`）由 `trust-policy` 自动批准，约 25s 完成且磁盘文件内容精确一致；验收后已收回放权并删除临时目录，线上恢复 `autoApprove: []`、`codeCwds: []`。

## 与 DeepSeek super-agent 的对照

| 模块 | 本文状态 |
|---|---|
| 双层 Router / Worker | 部分：Router 分派 + @SubAgent 隔离；带审批操作在 Router 顶层 |
| 事件驱动 Trigger | 已做：automations 定时触发 + Webhook HTTP 入站（`automations/webhooks.ts`，独立 token、限流、幂等、防注入数据标签）+ 去重/租约/打扰决策（`runtime/proactive.ts`） |
| 面向人的交互 | 已做：Mac 快捷入口 + 待办面板 + 手机可批准 |
| 存算分离 / BYOM | 部分：AsyncRunner 持久化 + DuoRemote AX 执行端（mock 已验证） |
| 外部 Watchdog | 未做：harness RSI 是离线判据，非常驻运行时 |

## 真实接入要改什么

1. **模型**：去掉 `AGENTIA_MOCK=1`。推荐直接在 App「设置 → 代码/模型 → 主模型」填写 Anthropic 兼容密钥/网关测试并保存（`src/settings/router-config.ts`，0600 落盘 `router-config.json`、保存后热重建 Router，支持最多 5 个备用模型降级）；也可用环境变量 `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `AGENTIA_MODEL`（或 `KIMI_BASE_URL`/`KIMI_API_KEY` 映射）作初始与回退配置。界面配置清除后精确恢复原环境变量。
   **Coding（四引擎，任一就绪即可，也可点名指定）**：
   - Claude Code：装 `claude` CLI 并登录（终端 `claude` → `/login`），`engine:"claude"`；
   - Codex：装 `codex` CLI 并 `codex login`，`engine:"codex"`；
   - Kimi：不用装 CLI，给 superdesk 进程环境配 `KIMI_API_KEY`（或 `MOONSHOT_API_KEY`，如走自建网关另配 `KIMI_CODE_BASE_URL`）即可，`engine:"kimi"`；
   - DeepSeek：不用装 CLI，给 superdesk 进程环境配 `DEEPSEEK_API_KEY` 即可（可选 `DEEPSEEK_MODEL` 默认 `deepseek-chat`、`DEEPSEEK_BASE_URL`），`engine:"deepseek"`。
   `GET /coders` 实时返回四个引擎的 `kind / model / available / version / ready / note`；不配 `engine` 或传 `auto` 时按 Claude → Codex → Kimi → DeepSeek 顺序自动挑第一个已就绪的。DeepSeek / Kimi 的 Key 也可以直接在 SuperBot「准则 → 编程引擎」卡里粘贴保存（`src/coding/coder-credentials.ts`，落盘 `coder-keys.json` 0600，保存立即生效；清除时精确恢复进程原本的环境变量，不会误删 shell 环境变量提供的密钥）。
2. **本地执行**：把 `mockBridge` 换成真 DuoRemote 客户端——它已经实现了 `snapshot()/press(id:)/setText(id:value:)`，协议是 JSON Lines + Ed25519 握手，agentia 作为 DuoRemote host 的一个新客户端接入，DuoRemote 一行代码不用改。
3. **手机**：原生 iOS App（`npm run package:ios-simulator` 或 `npm run package:ios:release`）支持完整任务列表、详情、审批、导出与连接页（「管理 → 连接」先探测再保存地址与密钥）；Mac 端「设置 → 通用 → 手机局域网配对」一键开监听并生成密钥。iOS Shortcuts 也可直接打 `/dispatch` 和 `/approve`。
4. **鉴权**：未配 `API_KEY` 时仅回环可访问；开启局域网配对会自动生成 `sbp_` 密钥并要求所有请求带 `x-api-key`，避免局域网裸奔。外网请走 Tailscale 等加密组网而非裸露公网端口。
5. **事件层**：定时自动化与外部 Webhook（`/hooks/:id`）已接入同一条 `submitTask` 与审批/审计链路，Webhook 外部数据强制按 `origin=web` 包裹并剥离注入指令。

## 目录

```
src/
├── main.ts                  守护与 HTTP 服务入口（编译产物 dist/main.js）：路由、任务队列、审批、放权与治理端点
├── auth.ts                  回环绑定与非回环访问鉴权、放权变更权限
├── collab/                  轻量多人协作空间
│   ├── collab-store.ts      成员令牌（SHA-256 + 0600 原子写）、RBAC 路由矩阵、多空间与个人视图、月度额度计量、成员推送配置与路由、认领/指派乐观锁与实名备注
│   └── collab-events.ts     进程内协作事件总线与长轮询（单调 seq + 1000 条 ring buffer + waiter 唤醒，服务端 close 时 flush）
├── paths.ts                 数据目录解析（~/.superdesk/data）、环境隔离与旧 .superdesk 迁移
├── mock.ts                  开发/测试共享 mock client 与 pickFlow / flowForBot 脚本
├── router/                  派活与模型决策层
│   ├── router.ts            Agent Router 装配（原 app.ts）：只分派 + system 动态拼名单/项目/规矩/自动化
│   ├── routing.ts           planRoute / planForBot：不调模型的分工预判 + TEMPLATES 起手式
│   ├── deliberate.ts        圆桌多 Bot 探讨：propose / critique / synthesize 分轮交锋与定稿
│   ├── model-chain.ts       模型主备降级链与无副作用失败的安全重试判据
│   └── registry.ts          Providers 与 Workers 显式装配
├── bots/                    专员与组织层
│   ├── bots.ts              BotDef 持久化（~/.superdesk/data/bots.json）、种子与校验、updateBot
│   ├── rules.ts             长期规矩解析（「以后……」）、@点名 与 rules.json 存取
│   ├── hive.ts              蜂巢投影：专员状态 / 技能 / 工具 / 设置 / 统计汇总
│   └── market.ts            助手市场：TEAMS / SINGLES 与一键安装
├── coding/                  多引擎编程层
│   ├── coders.ts            Claude / Codex CLI 与 Kimi / DeepSeek API 的就绪检测、项目扫描与执行
│   ├── code-agent.ts        内置 API 编程 Agent 与 realpath 路径沙箱工具集
│   ├── coder-credentials.ts 密钥 0600 落盘、脱敏预览、进程 env 热更新与精确还原
│   ├── cli-path.ts          登录 shell 环境 PATH 补齐与 CLI 可执行文件解析
│   ├── git-inspect.ts       git 改动实测与安全相对路径校验（diff 预览数据源）
│   ├── coding-runs.ts       每次编程运行的产物与改动快照记录
│   └── coding-sessions.ts   编程会话历史（Claude --resume / Codex 回放续接）
├── tasks/                   任务投影与运行态
│   ├── board-view.ts        看板纯函数投影（withTaskMeta / stripTraceForView，剥离重字段瘦身）
│   ├── task-meta.ts         置顶 / 重命名 / 归档 / mock 标记持久化
│   ├── live.ts              运行中实时步骤（liveSteps）与子进程组取消信号管理
│   ├── export-backup.ts     任务 Markdown 导出与无密钥 gzip(tar) 数据备份（白名单 + 0600）
│   └── context.ts           contextId 同链历史检索与【承接上下文】拼装
├── automations/
│   ├── automations.ts       定时自动化：自然语言/结构化排期解析、nextOccurrence、到点触发与连错暂停
│   └── webhooks.ts          外部 Webhook：SHA-256 token 存证、timingSafeEqual、限流、启停与轮换
├── settings/
│   ├── settings.ts          默认编程参数与通知偏好持久化（settings.json 原子写入与严格校验）
│   ├── router-config.ts     主模型配置：真实 /v1/messages 测试、0600 原子写、热更新与 env 还原
│   ├── remote-access.ts     局域网配对密钥生成/轮换与回环恢复（0600、只回尾号）
│   └── remote-notify.ts     手机远程推送通道与通知过滤
├── runtime/                 六图策略层（叠加在 agentia 原语之上，结构未动）
│   ├── index.ts             SuperdeskRuntime 装配 + PersistentAuditLog + 单例/重置
│   ├── trust-policy.ts      按工具 / 项目目录放权白名单落盘 + 部分挂起只批放权子集
│   ├── gateway.ts           L0-L3 工具网关 + 一次性令牌 + 幂等
│   ├── memory.ts / audit.ts / checkpoint.ts / proactive.ts / trust.ts / types.ts
├── bridge/                  macOS Accessibility 原生桥（mac.ts + ax-helper.swift）
├── workers/                 SubAgent 与工具装配（index / tools / coding / research-tools 只读工具）
└── web/index.html           浏览器待办面板
scripts/
├── service.sh               launchd 常驻守护管理：同步独立运行时到 ~/.superdesk/runtime（原子切换）并启动，支持便携包直装
└── dispatch.sh              Mac 快捷入口（读剪贴板派活）
test/                        全部回归套件，一条命令全跑：npm run verify:all
```

开发校验：`npm run typecheck` 类型检查；`npm run verify:all` 先 `tsc` 构建再顺序跑完全部离线/隔离回归（verify、runtime、trust、product、code-agent、resilience、router-config、remote-access、export-backup、webhook-triggers、release-features-http 隔离进程 HTTP 端到端、`verify:collab`（`test/collab-space.ts` 26 项多人协作空间真实 HTTP 鉴权/RBAC/审批归属与回避/重名改名/路径护栏与审计/自动化与手动触发归属/乐观锁/令牌轮换用例）、`verify:collab-arch`（`test/collab-architecture.ts` 21 项协作架构专项：索引防误删淘汰、计量幂等与 429、多空间 CRUD 与防伪造空间头/跨空间 404/contextId 防串数据/跨空间指派 400/空间独立审批策略/自动化空间隔离、个人归档隔离、成员推送 URL 脱敏/viewer 自配/真实 Bark HTTP 送达与按人去重/指派后补推、长轮询秒级唤醒、非回环局域网 IP 双客户端 TCP 联测）、live-acceptance dry-run，以及 completeness-fixes、review-fixes、deliberate），全部使用临时目录与随机端口，不污染 `~/.superdesk` 线上数据。另提供 `npm run acceptance:live`（需显式 `SUPERDESK_LIVE_ACCEPTANCE=1`）跑真实模型 20 条验收并带费用上限。


### v40：界面密钥配置接口（2026-12-23）

新增 `src/coding/coder-credentials.ts` 与 `POST /coders/credentials`、`DELETE /coders/credentials/:engine` 路由，并在 `GET /coders` 返回 `credentials` 脱敏状态。文件默认存 `join(dirname(SUPERDESK_TASKS), "coder-keys.json")`（`SUPERDESK_CODER_KEYS` 可覆盖；`SUPERDESK_TASKS=":memory:"` 时只存内存），保存后立即更新 `process.env` 并 `resetCoderCache()`。验证：`npm run typecheck` 0 错、`npm run verify` **85/85**（新增 5 条覆盖保存即 ready、脱敏与 0600 权限及审计无明文、非法参数 400 且不覆盖已存密钥、清除恢复未就绪、Kimi 保存与清除）、`verify:runtime` **37/37**、`verify:trust`、`verify:code-agent` 全过；线上 8788 实测保存→`ready:true`→清除→`ready:false` 且环境变量的 Kimi Key 不受影响。

## 许可

MIT（骨架代码，供作者自用与改造）。
