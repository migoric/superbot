# AGENTS.md — SuperBot 代码规范与架构约束

> 本文件适用于所有在本仓库工作的开发者与 AI Agent（Codex、Claude Code、Kimi、Cursor 等）。
> 目标：**结构清晰、边界干净、单文件可读完、行为可测试**。规则必须有自动化门禁兜底，不靠口头自觉。

---

## 1. 项目速查与常用命令

SuperBot 是一个跨 macOS / iOS 的个人 Agent 工作台：前端基于 **NSH**（`nsh`，版本锁定见 CI `v0.11.0`），后端是独立 Node.js + TypeScript 运行时（TS `^7.1.2`），核心 Agent 引擎来自 **npm 包 `@migor/agentia`**（默认使用 npm 包版本，不要改成 `file:` 本地链接，除非用户临时要求联调验证）。

| 场景 | 命令（仓库根目录执行，PATH 含 `~/.local/bin`） |
| --- | --- |
| 后端类型检查 | `npm --prefix server run typecheck` |
| **架构与文件行数门禁** | `npm run check:arch`（或 `node scripts/check-architecture.mjs`） |
| 前端类型检查 | `(cd client && nsh check .)`（**禁止用 `npx nsh`**） |
| 前端指定测试 | `(cd client && nsh test tests/xxx.test.tsx)` |
| 后端全量离线回归（自动跑 `tsc` 构建 + 架构门禁） | `CI=1 npm run test:server` |
| 前端全量测试 | `npm run test:client` |
| 一键全量验证（协议同步 + 版本同步 + 架构门禁 + 类型 + 双端测试） | `npm run verify` |
| 后端改动部署到本机独立运行时并重启 | `export npm_config_registry=https://registry.npmjs.org && npm run install:local` |

补充约定：
- 本机后端由 launchd 服务 `com.superbot.superdesk` 托管，监听 `127.0.0.1:8788`，运行时位于 `~/.superdesk/runtime`（独立于仓库源码，改后端代码后必须跑 `install:local` 才会生效）。
- 修改协议 DTO：唯一事实源是 `server/src/protocol/dto.ts`，改完运行 `node scripts/sync-protocol.mjs` 生成 `client/features/core/protocol/protocol-types.ts`。**严禁手改生成文件**（文件头有 `AUTO-GENERATED` 标记，行数门禁自动豁免生成文件）。
- 本机运行 GUI 点击测试 `bridge-mac.ts` 会抢占鼠标操作计算器，本机交互使用时跑 `CI=1 npm run test:server` 跳过 GUI 点击（CI 环境自动跳过）。

---

## 2. 架构地图与依赖方向

### 2.1 后端 `server/src/`

| 目录 | 职责 | 边界约束 |
| --- | --- | --- |
| `main.ts` | **组合根**：创建服务、接线依赖、启动后台任务 | 只写接线，不写业务逻辑、大段格式化或正则转换；终态管线在 `runtime/task-finished.ts`、后台任务表在 `runtime/background-jobs.ts`、三通道桥接在 `channels/wiring.ts` |
| `http/` | 路由（`routes/`）、请求鉴权、参数校验、HTTP 服务 | 路由层只做参数校验 + 调用领域方法 + 序列化 JSON；不写复杂业务状态机 |
| `channels/` | **所有对外双向消息通道**（飞书、Telegram，及未来新平台） | 见 §2.2 通道分层规范 |
| `tasks/` | 任务派发（`DispatchService` 唯一提交口）、live 流快照、任务元数据、`task-view.ts`（agentia `TaskRecord` 的唯一类型适配层） | 所有外部来源派活统一走 `submitTask`，禁止旁路直接 new runner；视图/终态读取记录统一用 `taskViewOf` / `taskViewsOf` / `taskOutcomeOf`，禁止散落 `as unknown as Record<string, unknown>` |
| `runtime/` | 后台任务调度 `BackgroundJobs`、生命周期、安全 JSON 持久化、记忆、验收、任务终态管线 `task-finished.ts`、降级登记 `degrade.ts` | 定时器必须支持 `stop()` 清理且防重入；可恢复失败一律 `noteDegraded(area, err)` 登记并在 `/healthz.degraded` 可见，不写空 catch |
| `protocol/` | DTO 单一事实源、协议契约 | 类型改动同步走 `sync-protocol.mjs` |
| `collab/`、`bots/`、`automations/`、`coding/`、`tools/`、`mcp/`、`router/`、`settings/` | 各自领域逻辑 | 跨领域复用抽到公共模块，不互相深挖私有内部字段 |

**铁律**：
- 依赖方向单向：传输层 → 业务层 → 公共基础层，**严禁下层反向 import 上层**（例如 `transport` 运行时 import `channel` 会形成循环依赖）。
- 跨模块共享状态用**显式依赖注入**（构造函数传 `deps` 或上下文接口），不要随手新增全局可变单例。确需单例时必须提供 `resetXxxForTest()` 并在测试间清理。
- 子进程/网络句柄/定时器：谁创建谁清理；`stop()` 必须立即中止在飞长轮询（`AbortController`）。

### 2.2 对外消息通道 `server/src/channels/` 标准结构

每个外部消息平台（IM）都是同一种架构角色，目录按**平台子域 + 公共共享层**组织：

```
channels/
├── shared/                  # 平台无关层：严禁 import feishu/ 或 telegram/（门禁强制）
│   ├── types.ts             # ChannelBridgeDeps（派活/查列表/poll/审批/取消统一契约）、ChannelConnState
│   ├── bind-code.ts         # 绑定口令生成
│   ├── dedupe.ts            # BoundedIdSet 有界事件去重
│   ├── markdown.ts          # 中文加粗规范化、围栏感知分条
│   ├── qr-matrix.ts         # 二维码矩阵
│   ├── approval-token.ts    # 审批按钮短期 token 存储
│   └── task-commands.ts     # 任务号前缀解析、统一 approveTaskByRef、/status 看板摘要
├── <platform>/              # 例：feishu/、telegram/
│   ├── channel.ts           # 业务编排：白名单、指令、调用 ChannelBridgeDeps、触发推送
│   ├── transport.ts         # 协议连接与收发（飞书 WSS / Telegram MTProto / Bot HTTP）
│   ├── config.ts            # 配置类型、默认值、0600 持久化、view DTO 组装
│   ├── ...                  # 按职责拆出的子模块（cards / stream / notify / qr 等）
│   └── index.ts             # 对外唯一桶文件（外部只从 channels/<platform>/index.js import）
```

- `Telegram` 内部有 `bot`（Bot Token 模式）与 `account`（个人账号 MTProto 模式）两种模式，通过 `mode.ts` 互斥持久化，共用 `proxy.ts` 与 `format.ts`。
- **新增第 3 个平台（如钉钉 / Slack）的步骤**：
  1. 新建 `channels/<name>/`，实现 `<name>-transport.ts`（协议收发，不感知业务）与 `<name>-channel.ts`（实现绑定口令、`ChannelBridgeDeps` 桥接、推送）。
  2. 口令、去重、Markdown 规范化、审批状态机、`/status` 文本直接复用 `channels/shared/`，**禁止从 feishu 或 telegram 目录跨平台 import 实现细节**（门禁会拦截）。
  3. 在 `http/routes/` 加薄路由并在 `create-http-server.ts` 注册；owner 权限与 member 隔离需在测试中验证。
  4. 前端在 `client/features/settings/channels/` 加卡片组件、`client/features/state/` 加对应 `signal` store，并在 `client/tests/harness.ts` 补 fake 路由。

---

## 3. 单文件规模硬约束：最多 500 行（强制执行）

### 3.1 规则

- **任何源码与测试 `.ts` / `.tsx` 文件不得超过 500 行**（目标 200–400 行，读起来一屏到底、不用来回滚）。仅文件头带 `AUTO-GENERATED` 的生成文件豁免。
- 建议单个函数不超过 ~80 行；一个类只承担一个变化原因（连接生命周期、消息指令、推送通知、配置持久化是四种不同职责，应分文件）。
- **自动门禁**：`npm run check:arch` 已接入 `npm run verify`、`server/test/architecture.ts`（因此 `verify:all` 也会跑）和 `.github/workflows/verify.yml`。除行数外还强制：**值级循环依赖为零**（`server/src` 与 `client/features|ui`，忽略纯 `type` 导入与 `typeof import()` 类型查询）与**复杂度棘轮**（见 §3.4）。

### 3.2 历史大文件棘轮（Ratchet）机制

仓库历史遗留了一批 >500 行的文件（如 `client/features/core/api/client.ts` 1883 行、`research-tools.ts` 1118 行等），全部登记在 `scripts/architecture-baseline.json`：

1. **未在基线里的文件（所有新文件，以及已拆到 ≤500 的文件）**：超过 500 行立即报错，门禁退出码为 1。
2. **已在基线里的历史文件**：行数只允许 **≤ 基线记录值**（只能变小，绝不能继续往里塞代码让它膨胀）。
3. 当你把某个历史文件拆小或拆到 ≤500 行后，运行：
   ```bash
   node scripts/check-architecture.mjs --update-baseline
   ```
   该命令**只会收紧基线**（移除已达标的项、下调已变小的上限），永远不会帮你放宽行数。基线值不许手工改大。
4. 你修改了某个历史大文件的相关区域时，优先顺手把那一块职责抽成独立子模块，让基线逐步缩小到 0。

### 3.3 正确的拆分方法（重要）

**禁止按行号机械截断，也禁止为了凑行数把清晰逻辑拆成晦涩回调**。按职责边界拆：

| 拆出去的职责 | 推荐命名与做法 | 项目内参考样板 |
| --- | --- | --- |
| 纯格式化 / 卡片 / HTML / Markdown / 分条 / 文案 | `format.ts`、`cards.ts` —— 纯函数，零网络/单例副作用 | `telegram/format.ts`、`feishu/cards.ts` |
| 类型契约、配置默认值与持久化、`view()` 组装 | `config.ts` / `types.ts` —— 写入统一走 `writeJsonAtomic`（0600） | `telegram/account-config.ts`、`bot-config.ts`、`feishu/config.ts` |
| 网络隧道 / 代理握手 / HTTP 字节流解析 | `bot-tunnel.ts` / `transport.ts` —— 不 import 业务类，只接收参数与回调 | `telegram/bot-tunnel.ts` |
| 独立的流式预览 / 草稿状态机 | 独立类持有自己的 Map/Timer 状态，构造函数注入 `getTransport` / `sendMarkdown` 等回调 | `telegram/bot-stream.ts`（`BotStreamTracker`） |
| 消息指令解析 + 审批快速回复 + 周期推送 | 内聚类持有关联状态（任务表、审批指纹、消息 id 映射），通过小接口读取连接状态 | `telegram/account-messaging.ts`（`AccountMessaging`） |
| 原文件（Facade） | 保留原公开类名与公开方法签名，方法体薄委托到子模块；类型用 `export type { ... } from` 保持兼容 | `account-channel.ts` 中的 `flushBotStreams()`、`tick()` 委托 |

**拆分节奏**：一次只拆一个模块 → 立刻跑 `npm --prefix server run typecheck`（或 `nsh check .`）和该模块的专项测试 → 绿了再拆下一个。不要攒一堆未编译通过的半成品再一起改。

### 3.4 复杂度棘轮（只降不升）

`architecture-baseline.json` 的 `ratchets` 记录两项跨模块复杂度指标，门禁每次统计真实代码（剥离注释）：

| 键 | 统计口径 | 约束 |
| --- | --- | --- |
| `runtimeCalls` | `server/src` 中 `runtime()` 全局访问器调用点总数 | 新增模块不得再调 `runtime()`；需要审计/记忆/放权时从构造参数注入（参考 `runtime/task-finished.ts`、`runtime/background-jobs.ts` 接收 `rt`） |
| `typeEscapes` | `server/src` + `client/features` + `client/ui` 中 `as unknown as` 出现次数 | 动态字段访问走类型化适配层（如 `tasks/task-view.ts` 的 `taskViewOf` / `taskOutcomeOf`，客户端 `store-bus.ts` 惰性端口），不新增裸强转 |

跑 `node scripts/check-architecture.mjs --update-baseline` 会把这两个上限收紧到当前值（只降不升），绝不帮你放宽。

---

## 4. TypeScript 与代码风格规范

1. **import 全部置顶且连续**：所有 `import` 语句集中在文件顶部，`export { ... } from` 重导出放在 import 块之后。**严禁在文件中部插入 `import` 语句**（机械脚本改文件后必须检查这一点）。
2. **桶文件（`index.ts`）显式导出**：当一个桶导出多个子模块且类型/常量名可能重名时，用显式 `export { Foo } from './a.js'` 而非多个 `export *`——TypeScript 对 `export *` 的同名冲突会**静默丢弃导出**而不报错。
3. **类型注解清晰**：公开方法与跨模块边界不写隐式 `any`；收窄联合类型用判别字段（如 `resolved.kind === 'resolved'`）或显式三目，不硬猜属性存在。需要动态字段视图时走 `server/src/tasks/task-view.ts`（服务端）或 `client/features/state/store-bus.ts` 的惰性端口（客户端），不新增 `as unknown as`。
3b. **前端同步与 API 分层**：服务端同步循环（看板自适应轮询 + 协作事件长轮询）统一放 `client/features/state/sync-loop.ts`，代次（epoch）与在途互斥状态机在零依赖的 `sync-core.ts`；不要在其他组件里自建轮询定时器。HTTP API 按领域拆在 `client/features/core/api/<domain>-api.ts`，`client.ts` 只是逐名显式重导出的兼容门面，新 API 直接加到对应领域模块并同步登记到门面。
4. **文案与转义安全**：
   - 拼进 HTML 的外部/LLM 文本必须走 `escHtml`（转义 `& < >`），Telegram HTML 解析失败由传输层降级纯文本重发。
   - Markdown 分条必须保证 ``` 代码围栏闭合并在下一段重开（用 `shared/markdown.ts` 的 `chunkMarkdownLines`）。
5. **错误处理**：不要空 `catch` 吞掉关键失败导致任务静默卡死；可重试的投递失败要保留未通知状态让下轮重试，并在用户可见处给出终态反馈。
6. **安全与隐私底线**：
   - Token、Session String、App Secret、2FA 密码只存本地 `0600` 文件（用 `writeJsonAtomic`），绝不回传到 `view()` / 前端（只回掩码如 `••••尾号4位`），绝不写进日志或提交到 git。
   - 外部入站消息必须过白名单/绑定口令；Telegram Bot 群聊默认忽略、飞书群聊必须 @ 机器人、个人账号模式只响应收藏夹。审批按钮回调必须校验点击者身份并防止二次点击/过期重放。
   - 网络代理走 `telegram/proxy.ts` 系统检测或用户显式 `proxyUrl`（支持 `off` 强制直连）；隧道内发 HTTPS 直接用已握手的 socket 写 HTTP 报文（见 `bot-tunnel.ts`），**禁止再套 `https.request` 造成双重 TLS**。

---

## 5. 测试规范（包含必须牢记的坑）

1. **测试脚本里严禁写 `process.exit(0)`（尤其在 `finally` 中）**：
   - 在 `finally` 里调 `process.exit(0)` 会把前面抛出的断言失败一并吞掉，返回退出码 0，造成**测试假绿**！
   - 正确做法：断言失败让异常自然抛出（Node 非 0 退出）；测试正常结束时只需在 `finally` 关闭假 HTTP server、销毁代理 socket、清定时器、`rmSync` 临时目录，进程会自然以 0 退出。
2. **环境隔离**：测试开头用 `mkdtempSync(join(tmpdir(), ...))` 建临时目录，并设置所有相关 `process.env.SUPERDESK_*` 路径环境变量（任务、配置、mode、数据目录），防止污染本机真实配置；`finally` 里 `rmSync` 清理。
3. **优先真实协议验证**：后端通道测试优先起一个真实 `http.createServer` 假扮外部 API（参考 `server/test/telegram-bot-channel.ts` 起真 HTTP + SOCKS5 隧道验证字节流），比纯 mock 函数更能抓到解析、超时、编码问题。
4. **自动发现**：后端 `server/test/*.ts` 会被 `server/scripts/run-tests.mjs` 自动发现并作为独立子进程运行，新增测试文件不用改 `package.json`。
5. **前端测试 harness（`client/tests/harness.ts`）约定**：
   - fake 路由 handler 收到的 `req.body` 是 **JSON 字符串**，需用 `parseBodyObj` 或 `JSON.parse`；新增配置布尔字段记得在 fake 的 `PATCH` handler 里同步合并。
   - `app.waitUntil(fn)` 超时**不会抛错而是返回 false**——关键断言要用 `expect(...)` 或检查 `waitUntil` 返回值。
   - `app.texts()` **不包含** `Input` 的 `placeholder`；`Each` / `If` 是全局 JSX 组件，不要从 `"nsh"` import。

---

## 6. Git、提交与发布纪律

- **不上传本地资料**：`docs/`、`mockups/` 已在 `.gitignore`（以及本机 `.git/info/exclude`）中忽略，**绝不提交或强制推送**。
- **精确暂存**：`git add <具体文件路径>`，**禁止 `git add -A` 或 `git add .`**——仓库工作区常有本地打包目录、临时脚本或未跟踪配置，容易误提交。
- **提交授权**：`git commit`、`git push`、打 tag、发版**只在用户明确要求时执行**，不要顺手提交或推送。
- **版本号同步**：发版改 `client/nsh.json` 的 `version` / `build` 后运行 `node scripts/sync-version.mjs` 同步后端与构建配置（`npm run verify:version` 会检查一致性，版本号必须严格对齐）。推送 `v*` tag 触发 `.github/workflows/release.yml` 打包发布。

---

## 7. 交付前 Definition of Done 清单

每次完成代码改动并准备汇报前，按顺序确认：

- [ ] `npm run check:arch` 通过（新/改文件 ≤500 行，无跨层/跨平台违规 import）。
- [ ] `npm --prefix server run typecheck` 与 `(cd client && nsh check .)` 通过。
- [ ] 相关专项测试通过；涉及公共层/通道/协议时跑全量 `CI=1 npm run test:server` 和 `npm run test:client`。
- [ ] 改了后端行为：已执行 `npm run install:local` 部署到本机运行时并通过健康检查（必要时确认飞书/Telegram 状态恢复 `connected`）。
- [ ] 只改了前端桌面 UI 且需用户立即看到：重新 `nsh package --target macos --sign - --arch arm64` 替换 `/Applications/SuperBot.app` 并重启 App。
- [ ] 未把明文密钥写进代码/回复；未 `git add -A`；未在用户未要求时 commit / push。
