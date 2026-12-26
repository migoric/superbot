# SuperBot

**一个入口派活、多 Bot 圆桌探讨、关键操作由人拍板的个人超级入口。**

本仓库是 `SuperBot` 的统一 Monorepo，由两个原本独立的仓库合并而来（两边的完整 git 提交历史均已保留）：

- **`client/`** —— 原生桌面与手机客户端（原 `botfloor` 仓库，NSH + TypeScript/TSX + Signals，桌面与 iOS 共用同一份视图与状态层）。
- **`server/`** —— 本地常驻 Agent 后端（原 `superdesk` 仓库，Node + TypeScript 7.1，负责 Router 分派、多引擎编程、圆桌交锋、审批放权与数据持久化）。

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
| macOS 单包内嵌后端（ad hoc，推荐自分发） | `npm run package:macos:integrated` | 无 | `dist-release/macos/` 下单包 DMG（只含 App，首启自动装后端）、更新 tar.gz、`latest.json`、`SHA256SUMS.txt` |
| macOS 本机 ad hoc 纯前端预览 | `npm run package:macos` | 无 | `client/.nsh/out/SuperBot.app`（不含后端，开发调试请配合 `npm run install:local`） |
| macOS 正式签名 + 公证 + DMG + 更新清单 | `npm run release:macos` | `APPLE_SIGNING_IDENTITY`（Developer ID Application）+ 公证凭据三选一 | `dist-release/macos/` 下 DMG、更新 tar.gz、`feed/latest.json`、`SHA256SUMS.txt` |
| iOS 模拟器实测 | `npm run package:ios-simulator`（加 `-- --run` 自动装入已启动模拟器） | 无（Xcode + iOS Simulator） | `client/.nsh/out/SuperBot.app` |
| iOS 真机 App Store IPA | `npm run package:ios:release` | `IOS_SIGNING_IDENTITY`、`IOS_PROVISIONING_PROFILE` | `dist-release/ios/*.ipa` |
| TestFlight 上传 | `TESTFLIGHT_UPLOAD=1 npm run package:ios:release` | 上述签名凭据 + `NSH_APP_STORE_ISSUER_ID`、`NSH_APP_STORE_KEY_ID`（可选 `NSH_APP_STORE_PRIVATE_KEY`） | 上传 App Store Connect 并仅进入 TestFlight |

macOS 公证凭据三选一：`APPLE_NOTARY_PROFILE`（`notarytool` keychain profile）、`APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`、或 `APP_STORE_CONNECT_KEY_ID` + `APP_STORE_CONNECT_ISSUER_ID` + `APP_STORE_CONNECT_PRIVATE_KEY_PATH`。缺凭据时正式脚本直接报错退出，绝不把 ad hoc 包冒充正式发行包。**两条 macOS 发布路径（`package:macos:integrated` 与 `release:macos`）都把后端运行时（自包含 arm64 Node、预构建 `dist`、预装生产 `node_modules`）打进 `SuperBot.app/Contents/Resources/backend`**：用户只需把 App 拖入 Applications 打开，正式打包版 App（非 `nsh run`/`nsh test` 开发包）且接口指向本机回环时会自动检测 `/healthz`，在缺失、未启动或 `runtimeBuild` 不一致时调用内嵌 `install-bundled.sh` 离线安装/热更新到 `~/.superdesk/runtime` 并托管到 launchd（无需系统 Node/npm/网络，`~/.superdesk/data` 与 `env.sh` 原样保留）。

#### GitHub Actions 默认发布：自签证书单包（参考 Meditor，无需付费开发者账号）

默认发版走 `.github/workflows/release.yml`（`name: Release`），推 `v*` tag（须等于 `client/nsh.json` 的 `version` 加 `v` 前缀）自动执行：前后端全量测试 → 导入自签代码签名证书（若配置了 `MACOS_SIGNING_CERT_P12_BASE64` Secret）→ 内嵌后端单包打包 → 强校验证书锚 designated requirement、DMG、更新包解包签名与临时 `HOME` 离线安装 → 上传源码仓 GitHub Release 归档并发布到公开 GitHub Pages 更新源 → 远端回下载核对 SHA-256 与 `latest.json`。

- **为什么用自签证书而不是 ad hoc**：ad hoc 的 designated requirement 是 `cdhash`（每次构建都变），升级后 macOS TCC 文件夹权限和钥匙串 ACL 会失配；自签证书的 DR 是 `certificate leaf = H"…"`，App（`com.superbot.app`）与内嵌后端 Node（`node`）跨版本稳定。
- **签名身份查找**：自签证书未受系统信任，`security find-identity -v` 会过滤掉；流水线与本地测试均使用证书 **SHA-1 指纹**（`security find-identity -p codesigning` 不加 `-v` 提取）传给 `codesign`，不写系统信任库。
- **首次与后续启动**：自签证书解决「跨版本权限稳定」，不等于 Apple 公证——**首次从 DMG 拖入 Applications 后需右键「打开」一次**（或 `xattr -cr /Applications/SuperBot.app`）。之后应用内「检查更新」通过 NSH updater 在本地暂存替换并校验 `codesign --verify --deep` 与 sha256，不带浏览器隔离属性，**不会再弹「无法验证开发者」**。若未配置证书 Secret，工作流回退 ad hoc 签名，不阻断发布。
- **本机证书备份与本地同证书打包**：10 年自签证书（`CN=SuperBot Self-Signed Code Signing`，SHA-256 指纹 `2E:C4:9E:F1:CE:D5:23:9E:DC:B1:EC:3E:31:0E:2B:1B:9E:1C:1A:56:C9:5D:54:7A:55:CF:89:5A:53:91:73:E5`）与密码备份在 `~/.superbot-signing/`（权限 700/600，私钥绝不进 git）。本地用同一证书打包：

```bash
security import ~/.superbot-signing/cs.p12 -k ~/Library/Keychains/login.keychain-db -P "$(cat ~/.superbot-signing/p12-password.txt)" -T /usr/bin/codesign -A
FP="$(openssl x509 -in ~/.superbot-signing/cs.crt -outform DER | shasum | awk '{print toupper($1)}')"
APPLE_SIGNING_IDENTITY="$FP" SIGNING_MODE="self-signed" npm run package:macos:integrated
```

#### 应用内自动更新的公开更新源（源码仓库私有也能匿名更新）

NSH 的 `github` 更新源请求的是 `https://github.com/<repo>/releases/latest/download/latest.json`（匿名请求）。由于 `migoric/superbot` 是 **private** 仓库，匿名访问会 404，因此 SuperBot 采用与源码仓库解耦的公开更新分发：

- **更新源地址**：`client/nsh.json` 配 `updater.url = "https://migoric.github.io/superbot-releases/latest.json"` 和 `updater.publicKey`（Ed25519 公钥），托管在公开仓库 `migoric/superbot-releases` 的 GitHub Pages（`gh-pages` 分支根目录），匿名 HTTPS 可直接访问，只存放当前版本的 DMG、更新 `tar.gz`、`latest.json`、`latest.json.sig` 等产物（约 130 MB）。
- **防篡改签名**：每次 `Release` 工作流用 NSH 私钥（GitHub Secret `UPDATE_MANIFEST_SECRET_B64`）生成 `latest.json` 与分离签名 `latest.json.sig`；App 内置 `publicKey` 验签后才安装更新包，同时校验 `sha256` 与 `codesign --verify --deep`。
- **非过期发布凭据**：CI 通过 `RELEASE_PAGES_SSH_KEY`（公开分发仓的写权限 SSH Deploy Key，不会因 OAuth 过期失效）`git push` 到 `gh-pages`，不依赖任何 8 小时过期的会话 token。源码仓库自身的 GitHub Release 也会同步上传一份归档（需 GitHub 登录下载）。

#### GitHub Actions 自动出 Developer ID 公证包（彻底免右键 / xattr 放行）

工作流：`.github/workflows/release-macos.yml`，跑在 GitHub `macos-latest`（arm64）runner 上，流程为：后端全量回归 + 前端 UI 测试 → Developer ID 签名（内嵌后端同签、保留各自 entitlements 并开启 hardened runtime）→ Apple `notarytool` 公证并 stapler 贴票 → 单包 DMG 签名公证 → 重打公证后的更新 `tar.gz` 与 `latest.json` → 严格验收（`spctl`、解包后签名票据、内嵌后端临时 `HOME` 离线安装验证）→ 自动创建/更新 GitHub Release 上传 5 个产物。

触发方式（推 tag 时 tag 必须与 `client/nsh.json` 的 `version` 一致）：
```bash
# 1. 版本号升到 0.0.2（同时更新 client/nsh.json 与根 package.json 的 version）
# 2. 提交并打 tag 推送即自动签名、公证并发布：
git tag -a v0.0.2 -m "SuperBot 0.0.2" && git push origin main v0.0.2
```
Developer ID 公证工作流**仅支持在 GitHub「Actions」页面手动运行 `release-macos (Developer ID 公证)`**（可自定义 tag，避免与默认 `Release` 推 tag 流程冲突）；勾选 `adhoc` 演练模式无需任何 Apple 密钥，只上传 workflow 构建产物（不触碰 Release）。

需要在仓库 **Settings → Secrets and variables → Actions → Repository secrets** 配置的密钥：

| Secret | 是否必填 | 说明与生成方式 |
|---|---|---|
| `APPLE_CERTIFICATE_BASE64` | 正式必填 | Developer ID Application 证书+私钥导出的 `.p12` 的 base64：`base64 -i DeveloperID.p12 \| pbcopy` |
| `APPLE_CERTIFICATE_PASSWORD` | 正式建议填 | 导出 `.p12` 时设置的密码（无密码可留空或不设） |
| `APPLE_SIGNING_IDENTITY` | 可选 | 形如 `Developer ID Application: Your Name (TEAMID)`；不配则从导入证书自动识别 |
| `APP_STORE_CONNECT_KEY_ID` | 公证二选一 | App Store Connect → Users and Access → Integrations 创建的 API Key ID（推荐方式） |
| `APP_STORE_CONNECT_ISSUER_ID` | 公证二选一 | 同页顶部的 Issuer ID |
| `APP_STORE_CONNECT_PRIVATE_KEY` | 公证二选一 | 下载的 `.p8` 文件全文（也可用 `APP_STORE_CONNECT_PRIVATE_KEY_BASE64`） |
| `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID` | 公证二选一 | 若不使用 App Store Connect API Key，可改用 Apple ID + 应用专用密码（appleid.apple.com 生成）+ 10 位 Team ID |

前置条件：需要加入 Apple Developer Program（个人/组织开发者账号，$99/年），并在 Xcode / developer.apple.com 申请到 **Developer ID Application** 证书导出 `.p12`。证书与密钥只进 GitHub Actions 临时钥匙串与临时目录，任务结束 `always()` 清理，不写入仓库。本机已有证书和公证凭据时也可直接本地跑 `npm run release:macos` 产出相同的公证单包。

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
- **数据备份**：「准则」页顶部「数据备份」或 `POST /backup` 生成标准 `gzip(tar)` 备份（默认目录 `~/Downloads/SuperBot/backups`，可用 `SUPERDESK_EXPORT_DIR` 改根目录）。备份按白名单打包任务、记忆、规矩、专员、自动化、放权与审计等非密钥数据，附带 `backup-manifest.json` 和恢复说明；**明确排除** `router-config.json`、`coder-keys.json`、`remote-access.json`、`webhooks.json`、`collab.json`、`.env`、`env.sh`，备份文件本身 0600。
- **外部 Webhook 触发**：「时刻表」页底部「外部 Webhook」可创建事件触发器，预设一段任务指令。每条 Webhook 有独立 `whk_` token（文件只存 SHA-256 哈希，完整 token 仅创建/轮换时显示一次）：
  - 外部系统调用 `POST /hooks/:id`（支持 `x-webhook-token` 或 `Bearer`）无需持有管理面 `API_KEY`；
  - 支持暂停/启用、轮换（旧 token 立即失效）、每分钟每 hook 20 次限流（错误 token 不消耗额度）、`x-delivery-id` / `x-github-delivery` 幂等去重、请求体上限 256KB；
  - 外部 payload 作为 `origin="web"` 不可信数据包裹并剥离提示注入片段后附加到预设指令，不会覆盖用户预设意图。

## 5. 多人协作模式（轻量共享空间）

适合 **3–15 人小团队共享一台 Mac 上的 SuperBot 后端**（比如团队里一台常开的 Mac mini）：不需要额外搭数据库或账号服务器，默认一个「默认空间」（`default`）开箱即用；负责人也可创建多个**工作空间**按团队/项目隔离任务看板、详情、续接上下文、审批策略、自动化与成员归属，成员令牌固定绑定所在空间。

### 成员与角色

- **负责人（owner）**：主机回环直连或持有主 `API_KEY` / 局域网 `sbp_` 配对密钥的调用方天然是负责人（主机负责人显示名可在协作页改）。也可给具体成员分配 `owner` 角色。
- **协作成员（member）**：可派活、续派、处理任务、认领/指派、写协作备注；默认不可审批（空间默认 `approvalPolicy: "owner_only"`），负责人切到 `members` 后也只能审批他人发起的任务（发起人回避，不能自审自己派出的任务）。
- **只读成员（viewer）**：可看任务、结果与备注，也能提交实名协作备注与配置本人远程推送；不能派活、续派、置顶/归档/改名、认领、取消、审批或修改空间/成员/模型配置，客户端会隐藏对应按钮与续派输入框，后端路由同样强制拦截。

| 能力 | 负责人 | 协作成员 | 只读成员 |
|---|---|---|---|
| 浏览看板 / 任务详情 / 结果 / 协作摘要 | ✓ | ✓ | ✓ |
| 添加协作备注（实名） | ✓ | ✓ | ✓ |
| 配置与测试「我的远程推送」（本人 Bark/企微/Webhook，仅回显域名） | ✓ | ✓ | ✓ |
| 个人置顶 / 归档（按成员隔离视图；改名仍共享） | ✓ | ✓ | ✗（只读保护） |
| 切换工作空间（owner 可切全部空间；成员令牌固定本空间） | ✓ | 仅所在空间 | 仅所在空间 |
| 新建/改名/删除工作空间、调整成员所属空间与月度额度 | ✓ | ✗（403） | ✗（403） |
| 认领 / 指派任务（同空间内）、派活、续派、取消任务 | ✓ | ✓ | ✗ |
| 审批任务 | ✓ | 策略为 `members` 且非本人发起时可批 | ✗ |
| 按 Mac 服务端路径读上下文附件（`POST /context/file`） | ✓ | ✗（403，可改用本机文件选择器或粘贴文本） | ✗（403，同上） |
| 审计日志（`/audit`）与记忆管理（`/memory*`） | ✓ | ✗（403，准则页显示负责人专属提示） | ✗（403，同上） |
| 空间设置、成员增删改与令牌轮换、模型/引擎密钥、全局放权、数据备份、Webhook 管理、开关局域网配对、读编程引擎凭据 | ✓ | ✗（403） | ✗（403） |

### 邀请成员与接入

1. Mac 负责人打开 **「设置 → 协作空间」**：
   - 开启「局域网共享入口」（会生成/复用主配对密钥并自动写回本机客户端，负责人身份不变）；
   - 在「成员与邀请」填姓名、选角色，点「添加成员」，得到一枚 `sbt_` 开头的独立成员令牌。邀请卡片会标明该成员的真实角色；未开启局域网共享时给出「对方暂时无法连到这台 Mac」警告，复制邀请文案也不会误带不可用地址。
   - **姓名唯一、支持改名**：成员名不可与负责人显示名（`ownerName`）或其他成员重复（冲突返回 400）；成员支持改名，历史任务的发起人/负责人姓名按成员 ID 动态解析新名字。
   - **完整令牌只在创建或轮换时返回一次**：`~/.superdesk/data/collab.json`（0600，原子写）只保存 SHA-256 哈希与尾 4 位预览。遗失请点「轮换令牌」（旧令牌立即失效）。
2. 成员在自己的客户端接入：
   - **Mac / 桌面**：「设置 → 通用 → 接口地址 / 访问密钥」，地址填 `http://<Mac局域网IP>:8788`（候选地址已过滤 `utun`/`awdl`/`bridge` 等虚拟网卡并优先私网 IPv4，另附 Bonjour 地址），访问密钥粘贴成员令牌（先真实探测通过才保存）。
   - **iPhone**：「管理 → 连接」，同样填 Mac 地址与成员令牌；保存后页面显示当前身份与角色。
   - 注意：网络白名单 `nsh.json` 需包含对应主机地址（默认开发配置已放行常用局域网段；跨网段请走 Tailscale 或按提示加入白名单）。

### 任务协作与安全边界

- **发起人记录**：`POST /dispatch` 各分支（普通、规矩、定时、圆桌）都会把当前调用成员记为任务发起人；成员手动触发自动化记为该成员，定时自动触发记为「创建人（定时）」（自动化记录 `createdByName`），Webhook 触发记为 `Webhook · <名称>`；`/board` 列表项与 `/tasks/:id` 详情均带 `collab` 摘要。
- **认领 / 指派 / 备注**：详情页「协作与跟进」卡（桌面与手机端均有）支持「我来跟进」、指派给同空间启用成员（含主机负责人；跨空间指派返回 400）或取消指派，以及最多 100 条、每条 1000 字的实名备注。桌面列表提供负责人角标、备注数角标与「我负责」本地筛选，工具栏待我审批计数也受该筛选联动；已指派给他人时点认领需两段确认（「确认从 X 接手」）。
- **审批可见性与回避**：仅当当前身份可审批该任务时才展示审批卡与列表/卡片审批按钮，并说明不可审批原因（只读身份、仅负责人策略、发起人回避）；任务指派给当前成员时会发系统横幅通知（受通知偏好约束）。
- **乐观锁防并发覆盖**：认领与指派携带当前 `expectedVersion`（详情缓存缺 `version` 时先拉详情再取版本），若期间已被其他成员改过返回 **409** 并附最新协作摘要；客户端提示冲突并自动拉取最新状态，详情轮询返回的旧缓存不会覆盖更高版本的协作摘要。
- **实名审计与归属**：成员审批时 `decidedBy` 记成员姓名（不信任请求体伪造），审批、取消、认领、指派、备注、成员管理、`/context/file` 附件读取（记文件名与完整路径）与成员手动运行自动化均写审计日志。
- **凭据严格区分、失效不误报离线**：只要请求带了非空 `x-api-key`，它就必须是主 `API_KEY` 或有效成员令牌，否则一律 **401**（本机回环也不例外，绝不因回环把错令牌升级成负责人）；停用成员令牌立即返回 **403**。遇到 401/403 时客户端保留连接状态，显示「凭据失效」引导横幅并直达「设置 → 通用」重填令牌（令牌被轮换后需向负责人索取新令牌）。
- **非负责人界面收敛**：非 owner 打开设置默认落在「协作空间」页，隐藏「编程引擎」页与「通用」页局域网配对卡；「准则」页对非 owner 隐藏记忆管理、审计、放权、网关与备份操作。
- **上下文附件路径护栏**：`POST /context/file` 除原有敏感文件黑名单外，拦截服务自身密钥/配置文件（`router-config.json`、`remote-access.json`、`collab.json`、`webhooks.json`、`settings.json` 等）与 `.ssh`、`.aws`、`.gnupg`、`.kube`、`.docker` 目录段及 kubeconfig，**负责人调用也同样拒绝**（400），防成员通过派任务诱导读取本机敏感文件。
### 多空间、额度、个人视图与实时推送（架构增强）

- **多空间隔离**：空间 CRUD 与 `approvalPolicy` 在「协作空间 → 工作空间」卡维护（默认空间不可删；仍有成员绑定的空间拒删；成员迁出后删除空间，其历史任务自动回落默认空间）。任务空间写入 `blackboard.spaceId` 与协作索引，看板、搜索、待批计数、任务详情、审批/取消/认领/指派/备注/meta/changes/diff、续接 `contextId` 上下文拼接与自动化列表/增删改/手动触发全部按空间过滤——非本空间任务一律 **404**（负责人切到 B 空间也看不到 A 空间任务，防止上下文与续派串数据）。成员令牌强制使用本人 `spaceId`，忽略伪造的 `x-space-id` 头；主密钥/本机回环可通过 `x-space-id` 头或 `?spaceId=` 切换。审批策略按任务所在空间独立判定（默认空间策略仍走 `workspace.approvalPolicy`，额外空间用各自 `spaces[].approvalPolicy`）。切换空间时客户端清空看板/详情/个人归档/分页缓存并重新拉取，空间选择持久化在 `Storage`。
- **个人置顶/归档与共享改名**：成员（非 `host-owner`）的 `pinned` / `archived` 写入 `collab.json` 的 `memberViews[memberId]` 个人视图覆盖层，只影响本人看板与归档列表，不影响其他成员或负责人；自定义标题 `title` 仍为全空间共享信息。
- **成员月度 token 额度与用量计量**：成员可设 `monthlyTokenLimit`（`null` 不限，`0` 暂停派活，正整数为上限）。后端按任务 `usageTotal` 正差值增量累计到发起人当月桶（重复同步幂等不重复计数），`GET /collab/state` 返回 `myUsage`（本月已用/上限）并在成员列表展示各人用量。成员派活（`/dispatch` 全部分支）与手动触发自动化前先同步用量并检查额度，超额返回 **429** 明确文案；主密钥/回环负责人不受成员额度限制。
- **成员自有远程推送**：任何角色（含只读成员）都能在「协作空间 → 我的远程推送」配置自己的 Bark / 企业微信 / 自定义 Webhook、独立开关与推送范围（仅待审批与失败 / 包含完成）。**不依赖全局远程推送开关**；路由规则：待审批优先推被指派负责人（未指派则推发起人），完成/失败推发起人与负责人（同一成员去重）。推送地址只存服务端 `collab.json`（0600），API 与界面只回传 `{configured, host}`（域名:端口，绝不回传 Bark key 路径）；支持未保存草稿先测试（每分钟 6 次限流）。同一任务同一状态对每位成员只推一次；指派/认领挂起任务时立即触发一次推送检查，避免「先挂起后被指派」漏通知。mock 模式下用户派出的任务同样正常走推送巡检（与看板展示口径一致），仅排除非 mock 模式下的演示种子任务。
- **事件长轮询近实时同步**：新增 `GET /collab/events?since=<seq>&timeout=<ms>`（默认最长 15s、夹紧 0.5–25s，1000 条 ring buffer，落后缓冲返回 `full:true`）。客户端常驻长轮询循环：收到变更事件立即触发看板刷新并合并并发刷新，空闲或空结果至少间隔 1.2s 防空转，异常退避 3s；原 1.5s/5s 自适应轮询保留作兜底。
- **容量与防误删保护**：启用成员上限提升至 **200** 人；任务协作索引上限提升至 **50,000** 条，超限优先淘汰「无发起人、无负责人、无备注」的空条目，带协作信息的条目不因新任务涌入被误删。
- **联测覆盖与仍保留的边界**：后端隔离回归含 `verify:collab`（26 项）与 `verify:collab-arch`（21 项，含本机非回环局域网物理网卡 IP 上的双客户端 TCP 鉴权、角色隔离与长轮询联动实测、真实本地 HTTP Bark 推送送达与去重、跨空间 contextId 防串数据、额度 429 与月度计量幂等）；前端无头 UI 测试 137 项全绿。**仍是单机共享后端的逻辑隔离而非多租户进程沙箱**：专员（bots）、模型 API 密钥、连接器和本机执行环境仍为团队共享基础设施（未按空间复制专员或隔离密钥）；成员令牌固定绑定一个空间（主密钥/本机负责人可自由切换）；实时同步使用 HTTP 长轮询而非 WebSocket；双客户端联测在本机非回环局域网 IP 上进行，尚未使用第二台独立物理设备实机联测。成员令牌请只通过可信私聊/当面渠道分发，公网访问请使用 Tailscale。

## 6. 真实任务验收与 CI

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

## 7. 目录与维护约定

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
