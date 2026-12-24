#!/bin/bash
# macOS 正式发布：Developer ID 签名 → 内嵌离线后端运行时 → 公证与 stapler → 单包 DMG（签名+公证）→ 更新归档与 latest.json。
# 必需环境变量：
#   APPLE_SIGNING_IDENTITY      例如 "Developer ID Application: Your Name (TEAMID)"
# 公证凭据三选一（除非显式 SKIP_NOTARIZATION=1，否则缺省直接失败，不产出伪正式包）：
#   APPLE_NOTARY_PROFILE        notarytool keychain profile 名
#   APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID
#   APP_STORE_CONNECT_KEY_ID + APP_STORE_CONNECT_ISSUER_ID + APP_STORE_CONNECT_PRIVATE_KEY_PATH
# 可选：
#   MACOS_ARCH                  arm64 | x86_64 | universal（默认跟随 nsh 本机架构）
#   UPDATE_MANIFEST_KEY         nsh keygen 生成的 .secret 路径（配置了 updater.publicKey 时必须）
#   UPDATE_BASE_URL             更新包下载前缀（默认 https://github.com/migoric/superbot/releases/download/v<version>，可用 UPDATE_TAG 覆盖 tag）
#   RELEASE_NOTES               更新说明文件路径（默认自动写一行版本说明）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${RELEASE_OUT_DIR:-$ROOT/dist-release/macos}"
IDENTITY="${APPLE_SIGNING_IDENTITY:-}"
if [ -z "$IDENTITY" ]; then
  echo "缺少 APPLE_SIGNING_IDENTITY（Developer ID Application 证书名称）。" >&2
  echo "仅做本机 ad hoc 预览请用 npm run package:macos，不走正式发布脚本。" >&2
  exit 1
fi

ARCH_FLAGS=""
ARCH_LABEL="$(uname -m)"
if [ "${ARCH_LABEL}" = "arm64" ]; then ARCH_LABEL="aarch64"; fi
if [ -n "${MACOS_ARCH:-}" ]; then
  ARCH_FLAGS="--arch $MACOS_ARCH"
  case "$MACOS_ARCH" in
    arm64) ARCH_LABEL="aarch64" ;;
    x86_64) ARCH_LABEL="x86_64" ;;
    universal) ARCH_LABEL="universal" ;;
  esac
fi

mkdir -p "$OUT"
PKG_DIR="$OUT/pkg"
rm -rf "$PKG_DIR"
mkdir -p "$PKG_DIR"

echo "==> 1/7 nsh 打包并使用 Developer ID 签名"
(cd "$ROOT/client" && nsh package --target macos --sign "$IDENTITY" --out "$PKG_DIR" $ARCH_FLAGS "$@")

APP_PATH="$(find "$PKG_DIR" -maxdepth 3 -name '*.app' -print | head -n 1)"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  echo "未找到打包产物 .app" >&2
  exit 1
fi
VERSION="$(node -p "require('$ROOT/client/nsh.json').version")"

echo "==> 内嵌离线后端运行时到 .app（在公证前注入并重签）"
SIGNING_MODE=developer-id sh "$ROOT/scripts/embed-backend-macos.sh" "$APP_PATH" "$IDENTITY"

notary_submit() {
  local file="$1"
  if [ "${SKIP_NOTARIZATION:-0}" = "1" ]; then
    echo "⚠ SKIP_NOTARIZATION=1：跳过公证（仅内部测试，不可对外分发）" >&2
    return 0
  fi
  if [ -n "${APPLE_NOTARY_PROFILE:-}" ]; then
    xcrun notarytool submit "$file" --keychain-profile "$APPLE_NOTARY_PROFILE" --wait
  elif [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
    xcrun notarytool submit "$file" --apple-id "$APPLE_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" --team-id "$APPLE_TEAM_ID" --wait
  elif [ -n "${APP_STORE_CONNECT_KEY_ID:-}" ] && [ -n "${APP_STORE_CONNECT_ISSUER_ID:-}" ] && [ -n "${APP_STORE_CONNECT_PRIVATE_KEY_PATH:-}" ]; then
    xcrun notarytool submit "$file" --key "$APP_STORE_CONNECT_PRIVATE_KEY_PATH" --key-id "$APP_STORE_CONNECT_KEY_ID" --issuer "$APP_STORE_CONNECT_ISSUER_ID" --wait
  else
    echo "未配置公证凭据（APPLE_NOTARY_PROFILE / APPLE_ID 组合 / App Store Connect API Key 三选一）。" >&2
    exit 1
  fi
}

echo "==> 2/7 校验代码签名并公证 .app"
codesign --verify --deep --strict --verbose=2 "$APP_PATH"
NOTARY_ZIP="$OUT/notary-app.zip"
rm -f "$NOTARY_ZIP"
ditto -c -k --keepParent "$APP_PATH" "$NOTARY_ZIP"
notary_submit "$NOTARY_ZIP"
if [ "${SKIP_NOTARIZATION:-0}" != "1" ]; then
  xcrun stapler staple "$APP_PATH"
  xcrun stapler validate "$APP_PATH"
fi

echo "==> 3/7 组装单包 DMG 内容（后端已内嵌，无需独立安装器）"
DMG_STAGE="$OUT/dmg-stage"
rm -rf "$DMG_STAGE"
mkdir -p "$DMG_STAGE"
ditto "$APP_PATH" "$DMG_STAGE/SuperBot.app"
ln -s /Applications "$DMG_STAGE/Applications"
cat > "$DMG_STAGE/安装说明.txt" <<'EOF'
SuperBot 安装步骤（单包即装即用）
1. 把 SuperBot.app 拖入 Applications。
2. 直接打开 SuperBot，App 会自动在后台把内置本地引擎安装到 ~/.superdesk/runtime 并注册开机自启（无需单独安装后端，也无需本机 Node/npm）。
3. 在「设置 → 代码/模型 → 主模型」填写 API Key，测试通过后保存即可使用；手机端在「设置 → 通用 → 手机局域网配对」一键配对。
EOF

DMG_PATH="$OUT/SuperBot-$VERSION-$ARCH_LABEL.dmg"
rm -f "$DMG_PATH"
hdiutil create -volname "SuperBot $VERSION" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_PATH"

echo "==> 4/7 签名、公证并 stapler DMG"
codesign --sign "$IDENTITY" --timestamp "$DMG_PATH"
codesign --verify --verbose=2 "$DMG_PATH"
notary_submit "$DMG_PATH"
if [ "${SKIP_NOTARIZATION:-0}" != "1" ]; then
  xcrun stapler staple "$DMG_PATH"
  xcrun stapler validate "$DMG_PATH"
fi

echo "==> 5/7 用 stapled 后的 .app 重新生成 NSH 更新归档"
# NSH 打包时生成的 tar.gz 是公证前的；按官方文档必须用公证后的 .app 同名重打
PKG_TAR="$(find "$PKG_DIR" -maxdepth 2 -name '*-macos-*.tar.gz' -print | head -n 1)"
if [ -n "$PKG_TAR" ]; then
  UPDATE_TAR="$OUT/$(basename "$PKG_TAR")"
else
  UPDATE_TAR="$OUT/SuperBot-$VERSION-macos-$ARCH_LABEL.tar.gz"
fi
rm -f "$UPDATE_TAR"
tar -czf "$UPDATE_TAR" -C "$(dirname "$APP_PATH")" "$(basename "$APP_PATH")"

echo "==> 6/7 生成 latest.json 更新清单"
FEED_DIR="$OUT/feed"
rm -rf "$FEED_DIR"
mkdir -p "$FEED_DIR"
NOTES_FILE="${RELEASE_NOTES:-}"
if [ -z "$NOTES_FILE" ]; then
  NOTES_FILE="$FEED_DIR/notes.md"
  printf 'SuperBot %s 更新\n' "$VERSION" > "$NOTES_FILE"
fi
MANIFEST_ARGS=("$UPDATE_TAR" --entry "$ROOT/client" --notes "$NOTES_FILE" --base-url "${UPDATE_BASE_URL:-https://github.com/migoric/superbot/releases/download/${UPDATE_TAG:-v$VERSION}}" -o "$FEED_DIR")
if [ -n "${UPDATE_MANIFEST_KEY:-}" ]; then
  MANIFEST_ARGS+=(--key "$UPDATE_MANIFEST_KEY")
fi
nsh update-manifest "${MANIFEST_ARGS[@]}"
cp "$FEED_DIR/latest.json" "$OUT/latest.json"
if [ -f "$FEED_DIR/latest.json.sig" ]; then cp "$FEED_DIR/latest.json.sig" "$OUT/latest.json.sig"; fi

echo "==> 7/7 生成校验哈希与发布元数据"
(
  cd "$OUT"
  shasum -a 256 "$(basename "$DMG_PATH")" "$(basename "$UPDATE_TAR")" > SHA256SUMS.txt
)
node -e '
const fs = require("fs");
const path = require("path");
const out = process.argv[1], version = process.argv[2];
const sha = (f) => require("crypto").createHash("sha256").update(fs.readFileSync(path.join(out, f))).digest("hex");
fs.writeFileSync(path.join(out, "release-manifest.json"), JSON.stringify({
  version, builtAt: new Date().toISOString(), bundledBackend: true, notarized: process.env.SKIP_NOTARIZATION !== "1",
  artifacts: { dmg: sha(process.argv[3]), updateArchive: sha(process.argv[4]) },
  feedDir: path.join(out, "feed"),
}, null, 2) + "\n");
' "$OUT" "$VERSION" "$(basename "$DMG_PATH")" "$(basename "$UPDATE_TAR")"

echo ""
echo "✓ macOS 发布产物已生成于 $OUT"
echo "  - DMG（签名+公证）：$(basename "$DMG_PATH")"
echo "  - 更新归档：$(basename "$UPDATE_TAR")"
echo "  - 更新清单：feed/latest.json（上传到 GitHub Release 同名 tag 即可被应用内检查更新发现）"
