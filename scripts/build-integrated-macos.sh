#!/bin/bash
# macOS 单包发布（默认 ad hoc 签名）：把后端运行时内嵌进 SuperBot.app 并打成 DMG + 更新归档 + latest.json。
# 用户只需把 App 拖入 Applications 打开，首启自动安装 / 拉起 / 热更新本地后端到 ~/.superdesk/runtime。
# 有 Developer ID 证书 + 公证凭据的正式发行请用 npm run release:macos（同样内嵌后端，不再附带独立安装器）。
#
# 可选环境变量：
#   APPLE_SIGNING_IDENTITY      默认 "-"（ad hoc）；可传自签证书名（self-signed）
#   SUPERDESK_BUNDLE_NODE       指定干净自包含的 node 二进制路径（默认取 ~/.nvm 下最新版本）
#   MACOS_ARCH                  arm64 | x86_64（默认本机架构）
#   UPDATE_TAG                  更新归档下载 tag（默认 v<version>）
#   UPDATE_BASE_URL             更新归档 URL 前缀（默认 GitHub Release download 地址）
#   RELEASE_NOTES               更新说明 Markdown 路径
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.local/bin:$PATH"
OUT="${RELEASE_OUT_DIR:-$ROOT/dist-release/macos}"
IDENTITY="${APPLE_SIGNING_IDENTITY:--}"

ARCH_LABEL="$(uname -m)"
[ "$ARCH_LABEL" = "arm64" ] && ARCH_LABEL="aarch64"
MAC_ARCH_ARGS=(--arch "arm64")
if [ -n "${MACOS_ARCH:-}" ]; then
  MAC_ARCH_ARGS=(--arch "$MACOS_ARCH")
  case "$MACOS_ARCH" in
    arm64) ARCH_LABEL="aarch64" ;;
    x86_64) ARCH_LABEL="x86_64" ;;
    universal) ARCH_LABEL="universal" ;;
  esac
fi

VERSION="$(node -p "require('$ROOT/client/nsh.json').version")"
UPDATE_TAG="${UPDATE_TAG:-v$VERSION}"
BASE_URL="${UPDATE_BASE_URL:-https://github.com/migoric/superbot/releases/download/$UPDATE_TAG}"

# 1. nsh 打包前端 App
PKG_DIR="$OUT/pkg"
rm -rf "$PKG_DIR"
mkdir -p "$PKG_DIR"
echo "==> 1/5 nsh package（签名身份：${IDENTITY}）"
NSH_VERBOSE_ARGS=()
if [ "${NSH_PACKAGE_VERBOSE:-}" = "1" ]; then
  NSH_VERBOSE_ARGS=(--verbose)
fi
# bash 3.2（macOS 自带）在 set -u 下展开空数组 ${ARR[@]} 会报 unbound variable，用 + 兼容展开
(cd "$ROOT/client" && nsh package --target macos --sign "$IDENTITY" --out "$PKG_DIR" ${NSH_VERBOSE_ARGS[@]+"${NSH_VERBOSE_ARGS[@]}"} "${MAC_ARCH_ARGS[@]}")

APP_PATH="$(find "$PKG_DIR" -maxdepth 3 -name '*.app' -print | head -n 1)"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  echo "未找到打包产物 .app" >&2
  exit 1
fi

# 2. 内嵌离线后端并重签 .app
SIGNING_MODE="${SIGNING_MODE:-$([ "$IDENTITY" = "-" ] && echo "ad-hoc" || echo "self-signed")}"
echo "==> 2/5 内嵌离线后端运行时（SIGNING_MODE=${SIGNING_MODE}）"
SIGNING_MODE="$SIGNING_MODE" sh "$ROOT/scripts/embed-backend-macos.sh" "$APP_PATH" "$IDENTITY"
codesign --verify --deep --strict "$APP_PATH"

# 3. 生成只含 App + Applications 软链的 DMG
DMG_STAGE="$OUT/dmg-stage"
rm -rf "$DMG_STAGE"
mkdir -p "$DMG_STAGE"
ditto "$APP_PATH" "$DMG_STAGE/SuperBot.app"
ln -s /Applications "$DMG_STAGE/Applications"
cat > "$DMG_STAGE/安装说明.txt" <<EOF
SuperBot $VERSION 安装步骤（单包即装即用，无需单独安装后端）
1. 把 SuperBot.app 拖入 Applications。
2. 首次打开：因未做 Apple 付费开发者公证，macOS 可能提示「无法验证开发者」。
   在「应用程序」右键 SuperBot.app 选「打开」并确认即可；或在终端执行一次：
     xattr -cr /Applications/SuperBot.app
   之后使用应用内检查更新升级不会再弹此提示（本地更新不触发浏览器隔离属性）。
3. App 首次启动会自动检测并在后台安装本地引擎到 ~/.superdesk/runtime（内置 Node 与依赖，无需系统 Node/npm），
   离线横幅会显示初始化进度；业务数据保存在 ~/.superdesk/data，后续 App 升级会自动热更新本地引擎且保留数据。
4. 在「设置 → 代码/模型 → 主模型」填写 API Key，测试通过后保存即可派活；多人协作令牌在「设置 → 协作空间」管理。
EOF

DMG_PATH="$OUT/SuperBot-$VERSION-$ARCH_LABEL.dmg"
rm -f "$DMG_PATH"
echo "==> 3/5 生成 DMG"
hdiutil create -volname "SuperBot $VERSION" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_PATH" >/dev/null
codesign --force --sign "$IDENTITY" "$DMG_PATH"
codesign --verify "$DMG_PATH"

# 4. 从最终重签后的 .app 生成 NSH 更新归档
UPDATE_TAR="$OUT/SuperBot-$VERSION-macos-$ARCH_LABEL.tar.gz"
rm -f "$UPDATE_TAR"
echo "==> 4/5 生成更新归档与 latest.json"
tar -czf "$UPDATE_TAR" -C "$(dirname "$APP_PATH")" "$(basename "$APP_PATH")"

FEED_DIR="$OUT/feed"
rm -rf "$FEED_DIR"
mkdir -p "$FEED_DIR"
NOTES_FILE="${RELEASE_NOTES:-}"
if [ -z "$NOTES_FILE" ]; then
  NOTES_FILE="$FEED_DIR/notes.md"
  printf 'SuperBot %s 更新（内嵌本地引擎，自动安装与热更新后端）\n' "$VERSION" > "$NOTES_FILE"
fi
MANIFEST_ARGS=("$UPDATE_TAR" --entry "$ROOT/client" --notes "$NOTES_FILE" --base-url "$BASE_URL" -o "$FEED_DIR")
if [ -n "${UPDATE_MANIFEST_KEY:-}" ]; then
  MANIFEST_ARGS+=(--key "$UPDATE_MANIFEST_KEY")
fi
nsh update-manifest "${MANIFEST_ARGS[@]}"
cp "$FEED_DIR/latest.json" "$OUT/latest.json"
if [ -f "$FEED_DIR/latest.json.sig" ]; then
  cp "$FEED_DIR/latest.json.sig" "$OUT/latest.json.sig"
fi

# 5. 生成校验哈希与发布元数据
(
  cd "$OUT"
  shasum -a 256 "$(basename "$DMG_PATH")" "$(basename "$UPDATE_TAR")" > SHA256SUMS.txt
)
node -e '
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const out = process.argv[1], version = process.argv[2], arch = process.argv[3], identity = process.argv[4], signingMode = process.argv[5];
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(path.join(out, f))).digest("hex");
const rb = JSON.parse(fs.readFileSync(path.join(out, "pkg", "SuperBot.app", "Contents", "Resources", "backend", "runtime-build.json"), "utf8"));
fs.writeFileSync(path.join(out, "release-manifest.json"), JSON.stringify({
  version,
  builtAt: new Date().toISOString(),
  bundledBackend: true,
  runtimeBuildId: rb.buildId,
  signingMode,
  signingIdentity: identity === "-" ? "ad-hoc" : identity,
  notarized: false,
  artifacts: { dmg: sha("SuperBot-" + version + "-" + arch + ".dmg"), updateArchive: sha("SuperBot-" + version + "-macos-" + arch + ".tar.gz") },
}, null, 2) + "\n");
' "$OUT" "$VERSION" "$ARCH_LABEL" "$IDENTITY" "$SIGNING_MODE"

echo ""
echo "✓ 单包（内嵌后端）产物已生成于 $OUT"
echo "  - DMG：$(basename "$DMG_PATH")"
echo "  - 更新归档：$(basename "$UPDATE_TAR")"
echo "  - 更新清单：latest.json"
