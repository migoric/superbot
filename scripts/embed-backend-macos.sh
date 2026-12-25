#!/bin/bash
# 公共步骤：把后端离线运行时（自包含 Node + dist + 预装生产 node_modules + install-bundled.sh）
# 注入到指定 .app 的 Contents/Resources/backend，并用指定身份重新签名整个 App Bundle。
# 用法：embed-backend-macos.sh <APP_PATH> <SIGN_IDENTITY>
#   SIGN_IDENTITY 为 "-" 时 ad hoc 重签；为 Developer ID 名称时重签后可继续走公证流程。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${1:-}"
IDENTITY="${2:--}"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  echo "用法：$0 <APP_PATH> [SIGN_IDENTITY]" >&2
  exit 1
fi

# 1. 选择自包含（仅链接系统框架/库）的 Node 二进制（SUPERDESK_BUNDLE_ARCH 支持跨架构打包，默认 arm64）
BUNDLE_ARCH="${SUPERDESK_BUNDLE_ARCH:-arm64}"
HOST_UNAME="$(uname -m)"
case "$HOST_UNAME" in
  arm64) HOST_ARCH="arm64" ;;
  x86_64) HOST_ARCH="x64" ;;
  *) HOST_ARCH="$HOST_UNAME" ;;
esac
MACH_ARCH="$([ "$BUNDLE_ARCH" = "x64" ] && echo "x86_64" || echo "$BUNDLE_ARCH")"
HOST_NODE="$(command -v node 2>/dev/null || true)"
if [ -z "$HOST_NODE" ] || [ ! -x "$HOST_NODE" ]; then
  echo "找不到宿主 node（用于编译 dist 与预装依赖）。" >&2
  exit 1
fi

NODE_SRC="${SUPERDESK_BUNDLE_NODE:-}"
NODE_TMP_DIR=""
if [ "$BUNDLE_ARCH" = "$HOST_ARCH" ]; then
  if [ -z "$NODE_SRC" ]; then
    NODE_SRC="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
  fi
  if [ -z "$NODE_SRC" ] || [ ! -x "$NODE_SRC" ]; then
    NODE_SRC="$HOST_NODE"
  fi
  NPM_BIN="$(dirname "$NODE_SRC")/npm"
  [ -e "$NPM_BIN" ] || NPM_BIN="$(dirname "$HOST_NODE")/npm"
  NPM_ENV_PATH="$(dirname "$NODE_SRC")"
  NODE_VER="$("$NODE_SRC" -v)"
else
  # 跨架构（如 Intel CI 交叉打 arm64 包）：下载官方目标架构 Node 发行包并校验 SHA-256；
  # 构建/预装用宿主机 node/npm 执行，目标 node 只作内嵌二进制，绝不跨架构直接运行。
  NODE_VER="${SUPERDESK_BUNDLE_NODE_VERSION:-$("$HOST_NODE" -v)}"
  NODE_TMP_DIR="$(mktemp -d /tmp/superbot-node-dist.XXXXXX)"
  trap 'rm -rf "${PRE_DIR:-}" "${NODE_ENT_SRC:-}"; if [ -n "${NODE_TMP_DIR:-}" ]; then rm -rf "$NODE_TMP_DIR"; fi' EXIT
  TARBALL="node-${NODE_VER}-darwin-${BUNDLE_ARCH}.tar.gz"
  echo "==> 交叉获取官方 Node ${NODE_VER} darwin-${BUNDLE_ARCH} 并校验 SHA-256…"
  curl -fsSL --retry 5 --retry-all-errors --connect-timeout 30 -o "$NODE_TMP_DIR/$TARBALL" "https://nodejs.org/dist/${NODE_VER}/${TARBALL}"
  curl -fsSL --retry 5 --retry-all-errors --connect-timeout 30 -o "$NODE_TMP_DIR/SHASUMS256.txt" "https://nodejs.org/dist/${NODE_VER}/SHASUMS256.txt"
  (cd "$NODE_TMP_DIR" && grep " ${TARBALL}\$" SHASUMS256.txt | shasum -a 256 -c -)
  tar -xzf "$NODE_TMP_DIR/$TARBALL" -C "$NODE_TMP_DIR"
  NODE_SRC="$NODE_TMP_DIR/node-${NODE_VER}-darwin-${BUNDLE_ARCH}/bin/node"
  NPM_BIN="$(dirname "$HOST_NODE")/npm"
  NPM_ENV_PATH="$(dirname "$HOST_NODE")"
fi
if [ -z "$NODE_SRC" ] || [ ! -x "$NODE_SRC" ]; then
  echo "找不到可用的干净 Node 二进制，请设置 SUPERDESK_BUNDLE_NODE。" >&2
  exit 1
fi
if otool -L "$NODE_SRC" | awk 'NR>1 {print $1}' | grep -Ev '^(/System/Library/|/usr/lib/)' | grep -q .; then
  echo "Node 二进制链接了非系统动态库，不能独立分发：$NODE_SRC" >&2
  otool -L "$NODE_SRC" >&2
  exit 1
fi
if command -v lipo >/dev/null 2>&1 && ! lipo -archs "$NODE_SRC" | tr ' ' '\n' | grep -q "^${MACH_ARCH}\$"; then
  echo "内嵌 Node 架构不符合目标 ${MACH_ARCH}：$(lipo -archs "$NODE_SRC")" >&2
  exit 1
fi
if [ ! -e "$NPM_BIN" ]; then
  echo "缺少 npm：$NPM_BIN" >&2
  exit 1
fi

# 2. 编译后端并在构建机预装离线生产 node_modules（用户机器无需 npm / 网络）
(cd "$ROOT/server" && npm run build)
PRE_DIR="$(mktemp -d /tmp/superbot-preinstall.XXXXXX)"
NODE_ENT_SRC="$(mktemp /tmp/superbot-node-ent.XXXXXX)"
trap 'rm -rf "${PRE_DIR:-}" "${NODE_ENT_SRC:-}"; if [ -n "${NODE_TMP_DIR:-}" ]; then rm -rf "$NODE_TMP_DIR"; fi' EXIT
cp "$ROOT/server/package.json" "$ROOT/server/package-lock.json" "$PRE_DIR/"
(
  cd "$PRE_DIR"
  PATH="$NPM_ENV_PATH:$PATH" npm_config_arch="$BUNDLE_ARCH" npm_config_platform=darwin "$NPM_BIN" ci --omit=dev --ignore-scripts --no-audit --no-fund --prefer-offline
)
if [ ! -d "$PRE_DIR/node_modules/@migor/agentia" ]; then
  echo "离线依赖预装失败：缺少 @migor/agentia" >&2
  exit 1
fi

# 3. 注入到 Contents/Resources/backend
BACKEND_DIR="$APP_PATH/Contents/Resources/backend"
rm -rf "$BACKEND_DIR"
mkdir -p "$BACKEND_DIR/bin"
cp -R "$ROOT/server/dist" "$BACKEND_DIR/dist"
cp "$ROOT/server/package.json" "$ROOT/server/package-lock.json" "$BACKEND_DIR/"
cp "$ROOT/server/scripts/service.sh" "$ROOT/server/scripts/install-bundled.sh" "$BACKEND_DIR/"
chmod 755 "$BACKEND_DIR/service.sh" "$BACKEND_DIR/install-bundled.sh"
cp -R "$PRE_DIR/node_modules" "$BACKEND_DIR/node_modules"
codesign -d --entitlements :- "$NODE_SRC" > "$NODE_ENT_SRC" 2>/dev/null || true
ditto "$NODE_SRC" "$BACKEND_DIR/bin/node"
chmod 755 "$BACKEND_DIR/bin/node"

# 构建号：按 dist JS 内容与 lock 文件计算哈希，代码不变则构建号稳定（避免无意义热更新重启）
BUILD_ID="$("$HOST_NODE" -e '
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const root = process.argv[1];
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith(".js")) files.push(p);
  }
})(path.join(root, "dist"));
const h = crypto.createHash("sha256");
for (const f of files) h.update(path.relative(root, f)).update("\0").update(fs.readFileSync(f));
h.update(fs.readFileSync(path.join(root, "package-lock.json")));
process.stdout.write(h.digest("hex").slice(0, 20));
' "$BACKEND_DIR")"
VERSION="$(node -p "require('$ROOT/client/nsh.json').version")"

cat > "$BACKEND_DIR/runtime-build.json" <<EOF
{
  "version": "$VERSION",
  "buildId": "$BUILD_ID",
  "nodeVersion": "$NODE_VER",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF

echo "==> 内嵌后端 buildId=${BUILD_ID}（Node ${NODE_VER}），以 $IDENTITY 重签 .app"
if [ "$IDENTITY" = "-" ]; then
  # ad hoc 本地自分发：直接深度重签即可
  codesign --force --deep --sign - "$APP_PATH"
else
  # 证书签名（自签证书 self-signed 或 Developer ID）：分别保留各层 entitlements，由内向外签名。
  # Node 原签名带 get-task-allow=true（调试用），发布包移除该权限，保留 JIT / 动态库加载所需权限。
  # 注意：自签证书没有 Apple Team ID，不开 hardened runtime（--options runtime），
  # 否则库校验会拦截 Node 加载第三方 .node 原生模块；Developer ID 公证包才开启。
  NODE_ENT_CLEAN="$PRE_DIR/node-entitlements.plist"
  node - "$NODE_ENT_SRC" "$NODE_ENT_CLEAN" <<'NODEEOF'
const fs = require('fs');
const [src, dst] = process.argv.slice(2);
let xml = fs.existsSync(src) ? fs.readFileSync(src, 'utf8') : '';
if (!xml.includes('<dict>')) {
  xml = '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict/></plist>';
}
xml = xml.replace(/\s*<key>com\.apple\.security\.get-task-allow<\/key>\s*<true\/>/g, '');
fs.writeFileSync(dst, xml);
NODEEOF

  APP_ENT_SRC="$PRE_DIR/app-entitlements-src.plist"
  codesign -d --entitlements :- "$APP_PATH" > "$APP_ENT_SRC" 2>/dev/null || true
  APP_ENT_ARGS=()
  if [ -s "$APP_ENT_SRC" ] && grep -q "<dict>" "$APP_ENT_SRC"; then
    APP_ENT_ARGS=(--entitlements "$APP_ENT_SRC")
  fi

  # 先签内层可执行文件，再签外层 Bundle（不使用 --deep，避免抹掉各组件独立 entitlements）
  if [ "${SIGNING_MODE:-self-signed}" = "developer-id" ]; then
    find "$BACKEND_DIR" -name "*.node" -type f | while read -r addon; do
      codesign --force --sign "$IDENTITY" --options runtime --timestamp "$addon"
    done
    codesign --force --sign "$IDENTITY" --options runtime --timestamp \
      --identifier "node" --entitlements "$NODE_ENT_CLEAN" "$BACKEND_DIR/bin/node"
    codesign --force --sign "$IDENTITY" --options runtime --timestamp \
      ${APP_ENT_ARGS[@]+"${APP_ENT_ARGS[@]}"} "$APP_PATH"
  else
    find "$BACKEND_DIR" -name "*.node" -type f | while read -r addon; do
      codesign --force --sign "$IDENTITY" "$addon"
    done
    codesign --force --sign "$IDENTITY" \
      --identifier "node" --entitlements "$NODE_ENT_CLEAN" "$BACKEND_DIR/bin/node"
    codesign --force --sign "$IDENTITY" \
      ${APP_ENT_ARGS[@]+"${APP_ENT_ARGS[@]}"} "$APP_PATH"
  fi
fi
codesign --verify --deep --strict "$APP_PATH"
if [ "$IDENTITY" != "-" ]; then
  # 证书签名必须锚定 certificate leaf（而非 ad hoc 的 cdhash），跨版本 TCC / 钥匙串 ACL 才不失效
  APP_DR="$(codesign -d --requirements - "$APP_PATH" 2>&1 | grep -E 'designated =>' | head -n 1 || true)"
  NODE_DR="$(codesign -d --requirements - "$BACKEND_DIR/bin/node" 2>&1 | grep -E 'designated =>' | head -n 1 || true)"
  echo "App designated requirement: ${APP_DR}"
  echo "Node designated requirement: ${NODE_DR}"
  case "$APP_DR" in *certificate*) ;; *) echo "App 签名缺少 certificate 锚：$APP_DR" >&2; exit 1 ;; esac
  case "$APP_DR" in *cdhash*) echo "App designated requirement 仍含 cdhash：$APP_DR" >&2; exit 1 ;; esac
  case "$NODE_DR" in *certificate*) ;; *) echo "内嵌 Node 签名缺少 certificate 锚：$NODE_DR" >&2; exit 1 ;; esac
fi
if [ "$BUNDLE_ARCH" = "$HOST_ARCH" ]; then "$BACKEND_DIR/bin/node" -v >/dev/null; fi
rm -f "$NODE_ENT_SRC"
