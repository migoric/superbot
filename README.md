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
     ├─ researcher 专员  ← @SubAgent，独立上下文
     └─ writer 专员      ← @SubAgent，独立上下文
            │
            ▼
   AsyncRunner + FileTaskStore（JSONL 落盘，重启续跑）
            │
            ▼
   挂起 → /board 待办 → 手机批准 → /approve → 完成
```

## 3 分钟跑起来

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
npm run verify    # 8/8
```

Mac 快捷入口：

```bash
./scripts/dispatch.sh "帮我打开邮件写一封测试邮件"
./scripts/dispatch.sh --open "..."   # 派活后打开面板
# 不带参数时从剪贴板读任务
```

## 端点

| 路径 | 用途 |
|---|---|
| `POST /dispatch` | 统一派活：`{task, source?, contextId?, idempotencyKey?}` → `{taskId, status}` |
| `GET /tasks/:id` | 查状态、结果、待审批、trace；`?full=1` 保留完整 trace |
| `POST /tasks/:id/approve` | `{decisions:{工具id:true/false}, decidedBy}` 续跑 |
| `GET /bots` | bot 名单：内置 `research / writer / ops` + 用户新建的纯文本专员 |
| `POST /bots` | 新建纯文本专员 `{name, role?, brief, hue?}` → 写 `.superdesk/bots.json` 并重建 Router（自建 `kind:"ops"` 返回 400） |
| `GET /board` | 待办视图：`summary` + `needsAction` + `recent` |
| `GET /healthz` | 活着 + 在飞/挂起读数 + `bots` 数（免鉴权） |
| `GET /` | 待办面板 HTML |

所有非 `/healthz` 端点：设了 `API_KEY` 时要带 `x-api-key`。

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

`src/bots.ts`：内置三条（research / writer / ops）写死在 `SEED`，用户新建的存 `.superdesk/bots.json`（`SUPERDESK_BOTS` 可改路径），重启不丢。

- 路由器名单是**装配期**从 `listBots()` 现拼进 Router system 的（`app.ts` 的 `ROUTER_SYSTEM()`），所以 `POST /bots` 写盘后要 `createApp` 重建一次 Router。
- 自建专员统一走 `Workers.delegate({ botId, task })`：一个 `@SubAgent`，它的 `system` 是函数形态，调用时按 `task.botId` 从 `BotDef` 现拼角色与职责。加一个 bot 不用加装饰器。
- 自建只允许 `kind:"text"`：`ops` 类要带 `approval:'required'` 的工具，而上一条约束决定了它不能跑在 `@SubAgent` 里。

## 与 DeepSeek super-agent 的对照

| 模块 | 本文状态 |
|---|---|
| 双层 Router / Worker | 部分：Router 分派 + @SubAgent 隔离；带审批操作在 Router 顶层 |
| 事件驱动 Trigger | 未做：目前只有被动 HTTP 入站；下一步接 GitHub review / CI 结果 |
| 面向人的交互 | 已做：Mac 快捷入口 + 待办面板 + 手机可批准 |
| 存算分离 / BYOM | 部分：AsyncRunner 持久化 + DuoRemote AX 执行端（mock 已验证） |
| 外部 Watchdog | 未做：harness RSI 是离线判据，非常驻运行时 |

## 真实接入要改什么

1. **模型**：去掉 `AGENTIA_MOCK=1`，设 `ANTHROPIC_API_KEY`（或 `OPENAI_BASE_URL` + `OPENAI_API_KEY` + `AGENTIA_MODEL` 指向 DeepSeek 等）。
2. **本地执行**：把 `mockBridge` 换成真 DuoRemote 客户端——它已经实现了 `snapshot()/press(id:)/setText(id:value:)`，协议是 JSON Lines + Ed25519 握手，agentia 作为 DuoRemote host 的一个新客户端接入，DuoRemote 一行代码不用改。
3. **手机**：用 iOS Shortcuts 打 `/dispatch` 和 `/approve`，或做进 DuoRemote / AgentBox 的对话 tab。
4. **鉴权**：设 `API_KEY`，手机和面板都带 `x-api-key`。
5. **事件层**：接一个 Trigger 源，跑通"白名单过滤 → 语义判断 → 建 Ticket → Worker → 回原对话"。

## 目录

```
src/
├── app.ts              Router：只分派 + system（含动态拼的自定义助手名单）
├── bots.ts             BotDef + .superdesk/bots.json + 种子/校验
├── registry.ts         显式装配
├── main.ts             HTTP 服务 + AsyncRunner 持久化 + /bots + 重建 Router
├── mock.ts             共享 mock client + 假 bridge
├── workers/
│   ├── index.ts        纯文本 @SubAgent（researcher / writer / delegate）
│   └── tools.ts        本地操作 @Tool（带审批闸）
└── web/index.html      待办面板
scripts/dispatch.sh     Mac 快捷入口
test/verify.ts          一键端到端验证
```

## 许可

MIT（骨架代码，供作者自用与改造）。
