# SuperBot

**一个入口派活、多 Bot 圆桌探讨、关键操作由人拍板的个人超级入口。**

本仓库是 `SuperBot` 的统一 Monorepo，由两个原本独立的仓库合并而来（两边的完整 git 提交历史均已保留）：

- **`client/`** —— 原生桌面与手机客户端（原 `botfloor` 仓库，NSH + TypeScript/TSX + Signals，桌面与 iOS 共用同一份视图与状态层）。
- **`server/`** —— 本地常驻 Agent 后端（原 `superdesk` 仓库，Node + TypeScript，负责 Router 分派、多引擎编程、圆桌交锋、审批放权与数据持久化）。

两端之间只通过本机 HTTP 通信（默认 `http://127.0.0.1:8788`），数据落盘在用户目录 `~/.superdesk/data`，不在仓库内，移动或删除仓库代码不会丢业务数据。

---

## 1. 架构总览

```
┌────────────────────────────────────────────────────────────┐
│ client/  SuperBot 原生 App（macOS / iOS）                    │
│  App.tsx → features/<domain> → features/state → features/core│
│  （features/core/api.ts 封装全部 HTTP 请求）                  │
└───────────────────────────┬────────────────────────────────┘
                            │ HTTP  http://127.0.0.1:8788
                            ▼
┌────────────────────────────────────────────────────────────┐
│ server/  本地后端守护（launchd com.superbot.superdesk）       │
│  src/main.ts（HTTP 入口）                                    │
│    ├── router/     Router 装配、分工预判、圆桌交锋、模型降级   │
│    ├── bots/       专员定义、长期规矩、蜂巢投影、助手市场      │
│    ├── coding/     Claude / Codex / Kimi / DeepSeek 四引擎   │
│    ├── tasks/      看板投影、任务元数据、实时步骤、上下文承接  │
│    ├── automations/ 定时排期与自动派活                        │
│    ├── settings/   默认参数与远程推送偏好                     │
│    ├── runtime/    工具网关、放权白名单、记忆与审计            │
│    └── bridge/     macOS Accessibility 原生界面操作桥          │
└───────────────────────────┬────────────────────────────────┘
                            │ 读写
                            ▼
                 ~/.superdesk/data（tasks.jsonl 等）
```

更细的子项目文档：
- 客户端架构、目录树与测试说明：[`client/README.md`](client/README.md)
- 后端端点、架构决定与模块说明：[`server/README.md`](server/README.md)

---

## 2. 一键开发命令（在仓库根目录执行）

要求本机已安装：`node >= 22`（本机使用 v26）、`npm`、`nsh`（`~/.local/bin/nsh`）。

```bash
# 安装后端依赖（首次克隆或拉取后）
npm --prefix server install

# 启动 / 重启 / 查看常驻后端守护（launchd，跑编译产物 server/dist/main.js）
npm run service:start
npm run service:restart
npm run service:status

# 后端开发模式（tsx 直接跑源码，可用 AGENTIA_MOCK=1 走 mock 模型）
npm run dev:server

# 前端类型检查与全量测试（115 个用例，约 50 秒）
npm run check:client
npm run test:client

# 后端全量回归（先 tsc 构建，再顺序跑全部 9 套测试）
npm run test:server

# 一键全仓验证（前端类型 + 前端测试 + 后端全量回归）
npm run verify

# 打包 macOS 正式 App（产物在 client/.nsh/out/SuperBot.app）
npm run package:macos
rm -rf /Applications/SuperBot.app && ditto client/.nsh/out/SuperBot.app /Applications/SuperBot.app
codesign --verify --deep --strict /Applications/SuperBot.app
open /Applications/SuperBot.app
```

---

## 3. 目录与维护约定

```
superbot/
├── client/               # 前端独立子项目（自带 nsh.json、theme.json、tsconfig.json、.gitignore）
├── server/               # 后端独立子项目（自带 package.json、tsconfig.json、.gitignore、scripts/service.sh）
├── package.json          # 根编排脚本（只转发命令，不引入额外 npm workspace 复杂度）
├── .gitignore            # 根忽略规则；子目录忽略规则由 client/.gitignore 与 server/.gitignore 各自维护
└── README.md             # 本文件（全局总览）
```

- **跨端改动同一提交**：接口契约变更（如新增 `client/features/core/api.ts` 的端点）必须与 `server/src/main.ts` 的路由改动放在**同一个提交**里，并同时跑 `npm run verify`。
- **提交历史追溯**：用 `git log -- client/` 或 `git log -- server/` 查看单边演进；合并前的历史完整保留（原 `botfloor` 的 `main` 分支停留在早期 v23，现行主干是原 `experiment/liquid-glass`，已合为本仓库 `main`）。
- **外部依赖**：后端 `package.json` 中 `@migor/agentia` 通过绝对路径 `file:/Users/migor/Documents/development/ai/agentia` 引用，移动本仓库位置不影响该链接。
