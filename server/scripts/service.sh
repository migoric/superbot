#!/bin/sh
# SuperBot 后端 launchd 服务管理（macOS 开机自启 + 崩溃自动拉起）
#
# 用法：
#   scripts/service.sh install     生成 ~/.superdesk/run-service.sh、env.sh 与 LaunchAgent plist 并加载启动
#   scripts/service.sh start       启动（未加载则 bootstrap，已加载则 kickstart）
#   scripts/service.sh stop        停止
#   scripts/service.sh restart     强制重启
#   scripts/service.sh status      查看运行状态与健康检查
#   scripts/service.sh uninstall   卸载 launchd 托管（不动任务数据）
#
# 安全约定：
# - API Key 等敏感环境变量写在 ~/.superdesk/env.sh（权限 0600），不写进 plist 明文；
# - env.sh 只在首次 install 时生成，后续修改密钥直接改这个文件再 service.sh restart 即可。
# 后端生产代码安装到 ~/.superdesk/runtime（独立于源码目录，仓库移动/清理不影响已安装服务）。
# 便携后端包也可直接调用本脚本 install（service.sh 与 dist/、package.json 同级时自动识别）。

set -eu
export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

LABEL="com.superbot.superdesk"
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -d "$SELF_DIR/dist" ] && [ -f "$SELF_DIR/package.json" ]; then
  PROJECT_DIR="$SELF_DIR"
else
  PROJECT_DIR="$(cd "$SELF_DIR/.." && pwd)"
fi
HOME_DIR="$HOME"
SVC_DIR="$HOME_DIR/.superdesk"
RUNTIME_DIR="$SVC_DIR/runtime"
RUN_SCRIPT="$SVC_DIR/run-service.sh"
ENV_FILE="$SVC_DIR/env.sh"
LOG_DIR="$SVC_DIR/logs"
PLIST_PATH="$HOME_DIR/Library/LaunchAgents/$LABEL.plist"
UID_NUM="$(id -u)"
DOMAIN="gui/$UID_NUM"

pick_node() {
  if [ -n "${SUPERDESK_NODE_BIN:-}" ] && [ -x "${SUPERDESK_NODE_BIN}" ]; then
    echo "$SUPERDESK_NODE_BIN"
    return 0
  fi
  # 桌面 App 内嵌后端首次安装后，Node 固定落在 ~/.superdesk/bin/node，后续维护沿用同一二进制
  if [ -x "$SVC_DIR/bin/node" ]; then
    echo "$SVC_DIR/bin/node"
    return 0
  fi
  # 优先用用户自己 nvm 下最新版本的 node，避免绑定到某个桌面 App 内部运行时路径
  local latest
  latest="$(ls -d "$HOME_DIR"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$latest" ] && [ -x "$latest" ]; then
    echo "$latest"
    return 0
  fi
  command -v node
}

is_loaded() {
  launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1
}

do_build() {
  NODE_BIN="$(pick_node)"
  if [ -f "$PROJECT_DIR/tsconfig.json" ] && [ -f "$PROJECT_DIR/node_modules/typescript/bin/tsc" ]; then
    echo "正在用 $("$NODE_BIN" -v) 构建生产产物 dist/…"
    (cd "$PROJECT_DIR" && "$NODE_BIN" "$PROJECT_DIR/node_modules/typescript/bin/tsc" -p tsconfig.json)
  elif [ -f "$PROJECT_DIR/dist/main.js" ]; then
    echo "使用预构建的 dist/main.js（便携后端包模式）"
  else
    echo "缺少 dist/main.js 与构建工具，无法准备后端运行时" >&2
    exit 1
  fi
}

pick_npm() {
  local sibling="$(dirname "$(pick_node)")/npm"
  if [ -x "$sibling" ]; then
    echo "$sibling"
    return 0
  fi
  command -v npm || true
}

# 把 dist 与生产依赖同步到 ~/.superdesk/runtime，先完整安装到 staging 再原子切换，失败不动旧运行时。
sync_runtime() {
  do_build
  local STAGE="$SVC_DIR/runtime.next.$$"
  rm -rf "$STAGE"
  mkdir -p "$STAGE"
  cp -R "$PROJECT_DIR/dist" "$STAGE/dist"
  cp "$PROJECT_DIR/package.json" "$STAGE/package.json"
  [ -f "$PROJECT_DIR/package-lock.json" ] && cp "$PROJECT_DIR/package-lock.json" "$STAGE/package-lock.json"
  [ -f "$PROJECT_DIR/runtime-build.json" ] && cp "$PROJECT_DIR/runtime-build.json" "$STAGE/runtime-build.json"
  # 源码安装也写入 runtime-build.json（按 dist 内容哈希生成 buildId）：保证健康检查一定能核对到新构建，不会被旧进程冒充
  if [ ! -f "$STAGE/runtime-build.json" ]; then
    NODE_BIN="$(pick_node)"
    [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || NODE_BIN="node"
    BUILD_ID="$("$NODE_BIN" -e '
      const fs = require("fs"), path = require("path"), crypto = require("crypto");
      const root = process.argv[1];
      const files = [];
      (function walk(d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p); else if (e.name.endsWith(".js")) files.push(p);
        }
      })(root);
      const h = crypto.createHash("sha256");
      for (const f of files) h.update(path.relative(root, f)).update("\0").update(fs.readFileSync(f)).update("\0");
      process.stdout.write(h.digest("hex").slice(0, 16));
    ' "$STAGE/dist" 2>/dev/null || true)"
    if [ -n "$BUILD_ID" ]; then
      printf '{"buildId":"%s"}\n' "$BUILD_ID" > "$STAGE/runtime-build.json"
    fi
  fi
  if [ "${SUPERDESK_OFFLINE_BUNDLE:-0}" = "1" ]; then
    if [ ! -d "$PROJECT_DIR/node_modules/@migor/agentia" ]; then
      rm -rf "$STAGE"
      echo "离线后端包缺少预装的 node_modules，无法安装" >&2
      exit 1
    fi
    echo "使用离线预装生产依赖（无需本机 npm / 网络）…"
    cp -R "$PROJECT_DIR/node_modules" "$STAGE/node_modules" || { rm -rf "$STAGE"; echo "复制离线生产依赖失败，保留原有运行时" >&2; exit 1; }
  else
    local NPM_BIN
    NPM_BIN="$(pick_npm)"
    if [ -z "$NPM_BIN" ] || [ ! -x "$NPM_BIN" ]; then
      rm -rf "$STAGE"
      echo "找不到 npm，无法安装独立后端运行时" >&2
      exit 1
    fi
    echo "正在 $STAGE 安装生产依赖（@migor/agentia 等）…"
    (
      export PATH="$(dirname "$(pick_node)"):$PATH"
      if [ -f "$STAGE/package-lock.json" ]; then
        (cd "$STAGE" && "$NPM_BIN" ci --omit=dev --ignore-scripts --no-audit --no-fund)
      else
        (cd "$STAGE" && "$NPM_BIN" install --omit=dev --ignore-scripts --no-audit --no-fund)
      fi
    ) || { rm -rf "$STAGE"; echo "生产依赖安装失败，保留原有运行时" >&2; exit 1; }
  fi
  chmod -R go-rwx "$STAGE" 2>/dev/null || true
  # 保留上一份完整运行时为 runtime.prev（不在切换后立刻删除）：供新运行时启动失败时秒级回滚
  rm -rf "$SVC_DIR/runtime.prev"
  [ -d "$RUNTIME_DIR" ] && mv "$RUNTIME_DIR" "$SVC_DIR/runtime.prev"
  mv "$STAGE" "$RUNTIME_DIR"
}

# 健康检查必须核对 runtimeBuild：仅 /healthz ok:true 可能是 8788 上还活着的旧进程冒充热更新成功
runtime_healthy_once() {
  NODE_BIN="$(pick_node)"
  [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || NODE_BIN="node"
  EXPECTED_BUILD=""
  if [ -f "$RUNTIME_DIR/runtime-build.json" ]; then
    EXPECTED_BUILD="$("$NODE_BIN" -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(r.buildId||"")}catch{}' "$RUNTIME_DIR/runtime-build.json" 2>/dev/null || true)"
  fi
  curl -fsS -m 2 "http://127.0.0.1:${PORT:-8788}/healthz" 2>/dev/null | "$NODE_BIN" -e '
    let raw = "";
    process.stdin.on("data", (c) => { raw += c; });
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(raw);
        const expected = process.argv[1] || "";
        process.exit(j && j.ok === true && (!expected || j.runtimeBuild === expected) ? 0 : 1);
      } catch { process.exit(1); }
    });
  ' "$EXPECTED_BUILD"
}

wait_runtime_healthy() {
  i=0
  while [ "$i" -lt 25 ]; do
    if runtime_healthy_once; then return 0; fi
    i=$((i + 1))
    sleep 0.5
  done
  return 1
}

rollback_runtime() {
  if [ ! -d "$SVC_DIR/runtime.prev" ]; then
    echo "无 runtime.prev 可回滚，请查看 $LOG_DIR/service-error.log" >&2
    return 1
  fi
  echo "新运行时未通过健康检查（含 runtimeBuild 核对），正在自动回滚到上一份运行时…" >&2
  FAILED_DIR="$SVC_DIR/runtime.failed.$(date +%Y%m%d%H%M%S)"
  mv "$RUNTIME_DIR" "$FAILED_DIR" || return 1
  mv "$SVC_DIR/runtime.prev" "$RUNTIME_DIR"
  reload_launchd
  if wait_runtime_healthy; then
    echo "已自动回滚并恢复健康（失败现场保留在 $FAILED_DIR）" >&2
  else
    echo "回滚后健康检查仍未通过，请查看 $LOG_DIR/service-error.log" >&2
  fi
  return 1
}

# 统一生成 run-service.sh 与 plist：install / restart / start 都会刷新，杜绝「脚本改了但线上还跑旧 tsx」脱节
write_service_files() {
  mkdir -p "$SVC_DIR" "$LOG_DIR" "$HOME_DIR/Library/LaunchAgents"
  chmod 700 "$SVC_DIR"
  NODE_BIN="$(pick_node)"

  if [ ! -f "$ENV_FILE" ]; then
    umask 077
    {
      echo "# SuperBot 后端运行环境变量（仅当前用户可读，修改后执行 service.sh restart 生效）"
      [ -n "${KIMI_BASE_URL:-}" ] && printf 'export KIMI_BASE_URL=%q\n' "$KIMI_BASE_URL"
      [ -n "${KIMI_API_KEY:-}" ] && printf 'export KIMI_API_KEY=%q\n' "$KIMI_API_KEY"
      if [ -n "${ANTHROPIC_BASE_URL:-}" ]; then
        printf 'export ANTHROPIC_BASE_URL=%q\n' "$ANTHROPIC_BASE_URL"
      elif [ -n "${KIMI_BASE_URL:-}" ]; then
        printf 'export ANTHROPIC_BASE_URL=%q\n' "$KIMI_BASE_URL"
      fi
      if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
        printf 'export ANTHROPIC_API_KEY=%q\n' "$ANTHROPIC_API_KEY"
      elif [ -n "${KIMI_API_KEY:-}" ]; then
        printf 'export ANTHROPIC_API_KEY=%q\n' "$KIMI_API_KEY"
      fi
      [ -n "${AGENTIA_MODEL:-}" ] && printf 'export AGENTIA_MODEL=%q\n' "$AGENTIA_MODEL"
    } > "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    echo "已生成 ${ENV_FILE}（0600）"
  fi

  cat > "$RUN_SCRIPT" <<EOF
#!/bin/sh
set -e
[ -f "$ENV_FILE" ] && . "$ENV_FILE"
NVM_BIN_DIR="$(dirname "$NODE_BIN")"
export PATH="\$HOME/.local/bin:\$NVM_BIN_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:\$PATH"
export AGENTIA_MOCK="\${AGENTIA_MOCK:-0}"
export PORT="\${PORT:-8788}"
export SUPERDESK_HOST="\${SUPERDESK_HOST:-127.0.0.1}"
export AGENTIA_MODEL="\${AGENTIA_MODEL:-kimi-k2.5}"
# 不导出 SUPERDESK_DATA_DIR：paths.ts 默认使用 ~/.superdesk/data 并在首次启动自动迁移旧仓库数据（显式设置会跳过迁移）
# 工作目录放在 ~/.superdesk（避开 macOS TCC 保护的 ~/Documents，消除 launchd getcwd Operation not permitted）
cd "$SVC_DIR"
exec "$NODE_BIN" "$RUNTIME_DIR/dist/main.js"
EOF
  chmod 700 "$RUN_SCRIPT"

  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>$RUN_SCRIPT</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$SVC_DIR</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/service.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/service-error.log</string>
</dict>
</plist>
EOF
}

# launchctl bootout 是异步卸载：固定 sleep 1 在系统繁忙时会撞上 launchd 尚未摘除服务而报 Bootstrap failed: 5 (EIO)。
# 这里先轮询确认 label 已真正消失，再对 bootstrap 做有限重试，避免热更新把服务永久留在未加载状态。
bootstrap_with_retry() {
  i=0
  while [ "$i" -lt 20 ]; do
    if launchctl bootstrap "$DOMAIN" "$PLIST_PATH" 2>/dev/null; then
      return 0
    fi
    i=$((i + 1))
    sleep 0.5
  done
  launchctl bootstrap "$DOMAIN" "$PLIST_PATH"
}

bootout_and_wait() {
  if is_loaded; then
    launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
    i=0
    while [ "$i" -lt 40 ] && is_loaded; do
      i=$((i + 1))
      sleep 0.25
    done
  fi
}

reload_launchd() {
  # kickstart 不会重读磁盘上的 plist；改 plist 后必须 bootout + bootstrap 才会生效
  bootout_and_wait
  bootstrap_with_retry
}

do_install() {
  sync_runtime
  write_service_files

  if [ "${SUPERDESK_SKIP_LAUNCHD:-0}" = "1" ]; then
    echo "SUPERDESK_SKIP_LAUNCHD=1：仅同步运行时与服务文件，跳过 launchd 加载（自动化测试模式）"
    do_status
    return 0
  fi

  # 若 8788 上有旧的后端进程，只停命令行确属本项目/运行时的进程；外来进程绝不盲杀，明确报错交给人处理
  if lsof -nP -iTCP:8788 -sTCP:LISTEN >/dev/null 2>&1; then
    OLD_PIDS="$(lsof -tnP -iTCP:8788 -sTCP:LISTEN 2>/dev/null || true)"
    for p in $OLD_PIDS; do
      CMD_LINE="$(ps -p "$p" -o command= 2>/dev/null || true)"
      case "$CMD_LINE" in
        *dist/main.js*|*src/main.ts*|*"$SVC_DIR"*main.js*)
          echo "停止占用 8788 的旧后端进程 pid=${p}（${CMD_LINE}）…"
          kill "$p" 2>/dev/null || true
          ;;
        *)
          echo "8788 端口被非 SuperBot 后端进程 pid=${p} 占用（${CMD_LINE}），拒绝强杀。请先自行释放 8788 端口。" >&2
          exit 1
          ;;
      esac
    done
    sleep 1.5
  fi

  if reload_launchd && wait_runtime_healthy; then
    echo "已加载并启动 launchd 服务 ${LABEL}（开机自启 + 崩溃自动拉起，健康检查通过）"
    do_status
  else
    echo "加载或健康检查未通过，尝试恢复…" >&2
    rollback_runtime || { bootout_and_wait; bootstrap_with_retry || true; }
    exit 1
  fi
}

do_start() {
  if is_loaded; then
    launchctl kickstart -k "$DOMAIN/$LABEL"
  else
    if [ ! -f "$PLIST_PATH" ]; then
      echo "尚未安装服务，先执行 install…"
      do_install
      return $?
    fi
    if [ ! -f "$RUNTIME_DIR/dist/main.js" ]; then
      sync_runtime
    fi
    write_service_files
    bootstrap_with_retry
  fi
  echo "已发送启动指令"
}

do_stop() {
  if is_loaded; then
    bootout_and_wait
    echo "已停止并从 launchd 卸载（重新 start 或开机时会再拉起）"
  else
    echo "服务当前未在 launchd 中运行"
  fi
}

do_restart() {
  sync_runtime
  write_service_files
  if [ "${SUPERDESK_SKIP_LAUNCHD:-0}" = "1" ]; then
    echo "已跳过 launchd 重启（SUPERDESK_SKIP_LAUNCHD=1）"
    return 0
  fi
  if reload_launchd && wait_runtime_healthy; then
    echo "已重启 ${LABEL} 并通过健康检查（运行独立运行时 $RUNTIME_DIR/dist/main.js）"
    do_status
  else
    echo "新运行时加载或健康检查失败，正在回滚…" >&2
    # 有 runtime.prev 时先回滚运行时；同时保证 launchd 最终一定处于已加载状态，绝不把后端丢在未加载状态
    if [ -d "$SVC_DIR/runtime.prev" ]; then
      rollback_runtime || true
    fi
    if ! is_loaded; then
      bootout_and_wait
      bootstrap_with_retry || true
    fi
    exit 1
  fi
}

do_status() {
  if is_loaded; then
    launchctl print "$DOMAIN/$LABEL" | grep -E "state =|pid =|last exit" || true
  else
    echo "launchd 未加载 $LABEL"
  fi
  curl -s -m 3 "http://127.0.0.1:${PORT:-8788}/healthz" || true
  echo ""
}

case "${1:-status}" in
  install) do_install ;;
  start) do_start ;;
  stop) do_stop ;;
  restart) do_restart ;;
  status) do_status ;;
  uninstall)
    launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
    rm -f "$PLIST_PATH"
    echo "已卸载 launchd 配置 ${PLIST_PATH}（~/.superdesk 下的配置与日志保留）"
    ;;
  *)
    echo "未知子命令：${1:-}" >&2
    exit 1
    ;;
esac
