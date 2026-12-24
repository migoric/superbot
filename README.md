# SuperBot

**一个入口派活、多 Bot 圆桌探讨、关键操作由人拍板的个人超级入口。**

本仓库是 `SuperBot` 的统一 Monorepo，由两个原本独立的仓库合并而来（两边的完整 git 提交历史均已保留）：

- **`client/`** —— 原生桌面与手机客户端（原 `botfloor` 仓库，NSH + TypeScript/TSX + Signals，桌面与 iOS 共用同一份视图与状态层）。
- **`server/`** —— 本地常驻 Agent 后端（原 `superdesk` 仓库，Node + TypeScript，负责 Router 分派、多引擎编程、圆桌交锋、审批放权与数据持久化）。

两端之间只通过本机 HTTP 通信（默认 `http://127.0.0.1:8788`），数据落盘在用户目录 `~/.superdesk/data`，不在仓库内；后端生产代码与依赖也安装在 `~/.superdesk/runtime`（仅当通过新版 `service.sh` 安装或重启后），由 launchd 直接运行该独立副本，移动或清理源码目录不影响已安装服务和业务数据。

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
│    ├── tasks/      看板投影、任务元数据、实时步骤、导出与备份  │
│    ├── automations/ 定时排期、自动派活与 Webhook 事件触发     │
│    ├── settings/   默认参数、远程推送、主模型与局域网配对配置 │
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

# 一键安装本机后端（推荐首次执行）：构建 + 同步到 ~/.superdesk/runtime + 注册 launchd 开机自启 + 健康检查
npm run install:local

# 启动 / 重启 / 查看常驻后端守护（launchd 跑 ~/.superdesk/runtime/dist/main.js，独立于源码目录）
npm run service:start
npm run service:restart
npm run service:status

# 后端开发模式（tsx 直接跑源码，可用 AGENTIA_MOCK=1 走 mock 模型）
npm run dev:server

# 前端类型检查与全量测试
npm run check:client
npm run test:client

# 后端全量回归（tsc 构建 + 全部离线套件 + 隔离 HTTP 端到端 + 真实验收用例 dry-run）
npm run test:server

# 一键全仓验证（前端类型 + 前端测试 + 后端全量回归）
npm run verify
```

### 打包与正式发布

| 目标 | 命令 | 需要的凭据 | 产物 |
|---|---|---|---|
| macOS 本机 ad hoc 预览 | `npm run package:macos` | 无 | `client/.nsh/out/SuperBot.app` 及 ad hoc 更新归档（仅供本机测试） |
| macOS 正式签名 + 公证 + DMG + 更新清单 | `npm run release:macos` | `APPLE_SIGNING_IDENTITY`（Developer ID Application）+ 公证凭据三选一 | `dist-release/macos/` 下 DMG、更新 tar.gz、`feed/latest.json`、`SHA256SUMS.txt` |
| iOS 模拟器实测 | `npm run package:ios-simulator`（加 `-- --run` 自动装入已启动模拟器） | 无（Xcode + iOS Simulator） | `client/.nsh/out/SuperBot.app` |
| iOS 真机 App Store IPA | `npm run package:ios:release` | `IOS_SIGNING_IDENTITY`、`IOS_PROVISIONING_PROFILE` | `dist-release/ios/*.ipa` |
| TestFlight 上传 | `TESTFLIGHT_UPLOAD=1 npm run package:ios:release` | 上述签名凭据 + `NSH_APP_STORE_ISSUER_ID`、`NSH_APP_STORE_KEY_ID`（可选 `NSH_APP_STORE_PRIVATE_KEY`） | 上传 App Store Connect 并仅进入 TestFlight |

macOS 公证凭据三选一：`APPLE_NOTARY_PROFILE`（`notarytool` keychain profile）、`APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`、或 `APP_STORE_CONNECT_KEY_ID` + `APP_STORE_CONNECT_ISSUER_ID` + `APP_STORE_CONNECT_PRIVATE_KEY_PATH`。缺凭据时正式脚本直接报错退出，绝不把 ad hoc 包冒充正式发行包。`release:macos` 产出的 DMG 里同时带有 `Backend-Installer/安装本地后端.command`，换一台 Mac 也能不克隆源码把后端装进 `~/.superdesk/runtime`。

### 应用内自动更新

`client/nsh.json` 已配置 NSH 官方 `updater`（源为 GitHub `migoric/superbot` Releases），设置「通用 → 应用更新」可发起检查，使用 `nsh/updater` 原生向导校验哈希与代码签名后下载替换。发布时把 `release:macos` 生成的 `tar.gz`、`feed/latest.json`（以及配置了 `UPDATE_MANIFEST_KEY` 时的 `latest.json.sig`）和 DMG 一起上传到对应 GitHub Release（正式/非草稿 Release 才会被 `releases/latest` 发现）。**首次运行 `nsh package` 生成的 tar.gz 是公证前的，发布脚本已按官方要求用 stapled 后的 `.app` 重新打包再生成清单。** 更新源指向真实 GitHub 仓库，但实际端到端自动更新替换需在首个正式签名 Release 发布后验证。

---

## 3. 首次启动与手机配对

1. **后端常驻**：执行 `npm run install:local`，服务由 launchd 以 `com.superbot.superdesk` 标签托管，监听 `127.0.0.1:8788`。默认未开启 `API_KEY` 时只接受本机回环请求（非回环直接 403）。
2. **主模型配置（不用手改环境变量）**：App 顶部若显示「尚未配置主模型」引导条，点「去配置」或进入「设置 → 代码/模型 → 主模型」填入 Anthropic 兼容 `API Key`、`Base URL`、主模型和最多 5 个备用模型，点「测试并保存」。保存前会真实请求 `/v1/messages`，失败不会覆盖旧配置；保存后立即热重建 Router。配置存于 `~/.superdesk/data/router-config.json`（0600），接口和审计只回显 `••••尾4位`。环境变量 `ANTHROPIC_API_KEY` 等仍可作为初始/回退来源；清除界面配置后精确恢复原环境变量。
3. **手机局域网配对**：
   - Mac 端：「设置 → 通用 → 手机局域网配对」点「开启局域网」，后端生成 `sbp_` 配对密钥并把监听地址切到 `0.0.0.0`，自动把密钥写入桌面客户端。**修改这个开关仅限本机回环请求**（手机或局域网设备即使持有有效密钥也返回 403）。
   - 手机端：同一 Wi-Fi 下，打开 App →「管理 → 连接」，填入设置页展示的真实局域网地址和配对密钥，点「连接并保存」（先真实探测后端，连不上不改配置）。也可由已开启配对的桌面端把地址与密钥填入后同步。外网远程建议使用 Tailscale 组网，不要把 8788 直接暴露公网。
   - 配对密钥可在桌面一键轮换，旧密钥立即失效；关闭配对会恢复回环监听和原环境鉴权状态，配置落盘 `remote-access.json`（0600），重启后保持。

## 4. 产物导出、数据备份与 Webhook

- **任务成品导出与分享**：桌面详情结果卡支持「导出 .md」（服务端写入导出目录并 Finder 显示）和「复制分享文本」；手机详情结果卡也有导出按钮（导出后复制文件路径）。`GET /tasks/:id/export` 可直接下载 `text/markdown` 附件。Markdown 包含完整原始需求与完整结果正文，不是截断摘要。导出文件权限 0600。
- **数据备份**：「准则」页顶部「数据备份」或 `POST /backup` 生成标准 `gzip(tar)` 备份（默认目录 `~/Downloads/SuperBot/backups`，可用 `SUPERDESK_EXPORT_DIR` 改根目录）。备份按白名单打包任务、记忆、规矩、专员、自动化、放权与审计等非密钥数据，附带 `backup-manifest.json` 和恢复说明；**明确排除** `router-config.json`、`coder-keys.json`、`remote-access.json`、`webhooks.json`、`.env`、`env.sh`，备份文件本身 0600。
- **外部 Webhook 触发**：「时刻表」页底部「外部 Webhook」可创建事件触发器，预设一段任务指令。每条 Webhook 有独立 `whk_` token（文件只存 SHA-256 哈希，完整 token 仅创建/轮换时显示一次）：
  - 外部系统调用 `POST /hooks/:id`（支持 `x-webhook-token` 或 `Bearer`）无需持有管理面 `API_KEY`；
  - 支持暂停/启用、轮换（旧 token 立即失效）、每分钟每 hook 20 次限流（错误 token 不消耗额度）、`x-delivery-id` / `x-github-delivery` 幂等去重、请求体上限 256KB；
  - 外部 payload 作为 `origin="web"` 不可信数据包裹并剥离提示注入片段后附加到预设指令，不会覆盖用户预设意图。

## 5. 真实任务验收与 CI

- 离线验收计划校验（已纳入 `verify:all`，不调用模型、零费用）：`npm --prefix server run verify:acceptance-plan`，校验 24 条覆盖翻译、摘要、JSON 提取、计算、改写、指令遵循等 18 类能力的文本用例、唯一 ID 与预算参数。
- **真实模型验收跑批**（需显式开启，避免误花额度）：
  ```bash
  SUPERDESK_LIVE_ACCEPTANCE=1 \
  SUPERDESK_BASE_URL=http://127.0.0.1:8788 \
  SUPERDESK_API_KEY=<如已开启配对则填> \
  SUPERDESK_LIVE_COUNT=20 SUPERDESK_LIVE_MAX_COST_USD=5 \
  npm run acceptance:live
  ```
  脚本会拒绝 MOCK 服务，顺序执行并逐条检查客观判据（要点、正则、字数、JSON 合法性、精确分类等），记录耗时、token 与估算成本，超预算即提前停止，报告写入 `SUPERDESK_LIVE_REPORT` 指定路径或系统临时目录（0600）。
- GitHub Actions：`.github/workflows/verify.yml` 在 `macos-latest` 上分别跑后端全量回归和客户端 `nsh check .` + `nsh test .`（通过官方安装脚本获取 nsh 并缓存），权限最小化为 `contents: read`，不需要任何签名密钥。

---

## 6. 目录与维护约定

```
superbot/
├── client/               # 前端独立子项目（NSH + TSX，自带 nsh.json、theme.json、tsconfig.json）
├── server/               # 后端独立子项目（自带 package.json、package-lock.json、scripts/service.sh）
├── scripts/              # 跨端编排：install-local、build-backend-installer、release-macos、package-ios-release
├── .github/workflows/    # GitHub Actions 验证流水线
├── package.json          # 根编排脚本（只转发命令，不引入额外 npm workspace 复杂度）
└── README.md             # 本文件（全局总览）
```

- **跨端改动同一提交**：接口契约变更（如新增 `client/features/core/api.ts` 的端点）必须与 `server/src/main.ts` 的路由改动放在**同一个提交**里，并同时跑 `npm run verify`。
- **提交历史追溯**：用 `git log -- client/` 或 `git log -- server/` 查看单边演进；合并前的历史完整保留（原 `botfloor` 的 `main` 分支停留在早期 v23，现行主干是原 `experiment/liquid-glass`，已合为本仓库 `main`）。
- **外部依赖**：后端 `package.json` 中 `@migor/agentia` 使用 npm registry 正式包 `^0.11.3`（带 `package-lock.json` 完整性哈希），不使用本地路径 `file:` 链接，任何机器 `npm ci` 即可复现。
