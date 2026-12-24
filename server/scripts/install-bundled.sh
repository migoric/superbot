#!/bin/sh
# 桌面 App 内嵌后端离线安装器（自包含在 SuperBot.app/Contents/Resources/backend/ 中）：
# 不依赖系统 Node、npm 或外网，直接把预构建 dist、预装 node_modules 与内置 Node 同步到
# ~/.superdesk/runtime，并交给 launchd 托管（~/.superdesk/data 业务数据与 env.sh 密钥原样保留）。
#
# 用法：
#   install-bundled.sh [install|start|restart|status]
#   SUPERDESK_SKIP_LAUNCHD=1 HOME=/tmp/test-home install-bundled.sh install  # 仅测试文件同步，不动 launchd

set -eu
export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
SVC_DIR="$HOME/.superdesk"
SVC_BIN="$SVC_DIR/bin"

if [ ! -f "$SELF_DIR/service.sh" ] || [ ! -f "$SELF_DIR/dist/main.js" ]; then
  echo "内嵌后端包不完整（缺少 service.sh 或 dist/main.js）" >&2
  exit 1
fi

mkdir -p "$SVC_BIN"
chmod 700 "$SVC_DIR"

if [ -f "$SELF_DIR/bin/node" ]; then
  if [ ! -x "$SVC_BIN/node" ] || ! cmp -s "$SELF_DIR/bin/node" "$SVC_BIN/node"; then
    cp "$SELF_DIR/bin/node" "$SVC_BIN/node.tmp.$$"
    chmod 755 "$SVC_BIN/node.tmp.$$"
    mv -f "$SVC_BIN/node.tmp.$$" "$SVC_BIN/node"
  fi
  export SUPERDESK_NODE_BIN="$SVC_BIN/node"
fi

export SUPERDESK_OFFLINE_BUNDLE=1
ACTION="${1:-install}"
exec /bin/sh "$SELF_DIR/service.sh" "$ACTION"
